// Doctors / facilities lists, doctor availability, the patient's own profile (medical history, health concerns) and
// sharing consent. Identity comes from req.user (signed token resolved by the gateway).
const { str, arr } = require('../../libs/common/validate');
const { authenticate, forbid, invalid } = require('../../libs/common/http');
const { EVENTS, SYSTEM_NAMES } = require('../../libs/common/config');

module.exports = function install(v1, c) {
  const { db, uuid, now, audit, getPatient, doctorByCode, liveDoctor, grantsOf, events } = c;

  // ----- consent core -----
  function grantAccess(patient, userId, doctor, { systems = null, days = null, method = 'Web' } = {}) {
    const t = now(); const cid = uuid();
    const sys = Array.isArray(systems) && systems.length ? [...new Set(systems.filter((s) => SYSTEM_NAMES.includes(s)))] : null;
    db.transaction(() => {
      const old = grantsOf(patient.patient_id).find((g) => g.code === doctor.doctor_code);
      if (old) db.prepare(`UPDATE consent_records SET consent_status='Withdrawn', withdrawn_at=? WHERE consent_id=?`).run(t, old.consentId);
      db.prepare(`INSERT INTO consent_records (consent_id,user_id,subject_profile_id,purpose,notice_version,consent_status,captured_at,capture_method)
                  VALUES (?,?,?, 'health-data sharing', 'v1', 'Granted', ?, ?)`).run(cid, userId, patient.patient_id, t, method);
      db.prepare('INSERT INTO consent_grants (consent_id,doctor_id,expires_at,systems) VALUES (?,?,?,?)')
        .run(cid, doctor.doctor_id, days ? new Date(Date.now() + days * 864e5).toISOString() : null, sys ? JSON.stringify(sys) : null);
      audit(null, { actor: userId, action: 'CONSENT_GRANTED', type: 'doctor', ref: doctor.doctor_id, reason: sys ? `systems: ${sys.join(', ')}` : 'all systems' });
      events.publish(EVENTS.CONSENT_GRANTED, patient.patient_id, { patientId: patient.patient_id, doctorCode: doctor.doctor_code, systems: sys });
    })();
    return cid;
  }
  function revokeAccess(patient, userId, grant) {
    db.transaction(() => {
      db.prepare(`UPDATE consent_records SET consent_status='Withdrawn', withdrawn_at=? WHERE consent_id=? AND subject_profile_id=?`).run(now(), grant.consentId, patient.patient_id);
      audit(null, { actor: userId, action: 'CONSENT_WITHDRAWN', type: 'doctor', ref: grant.doctorId });
      events.publish(EVENTS.CONSENT_WITHDRAWN, patient.patient_id, { patientId: patient.patient_id, doctorCode: grant.code });
    })();
  }
  c.grantAccess = grantAccess; c.revokeAccess = revokeAccess;

// ================= doctors / facilities =================
v1.get('/doctors', authenticate, async (req, res) => {
  const local = db.prepare(`
    SELECT doctor_code id, full_name name, ayush_system system,
           profile_status status
    FROM doctors
    WHERE profile_status IN ('Approved','Active')
    ORDER BY full_name
  `).all();

  let central;
  try {
    const fs = require('fs');
    const raw = fs.readFileSync('/etc/ayush-central-integration.env', 'utf8');
    const match = raw.match(/^CENTRAL_INTEGRATION_DATABASE_URL=(.*)$/m);
    if (!match) throw new Error('Central DB configuration unavailable');

    const { Client } = require('pg');
    central = new Client({
      connectionString: match[1].trim().replace(/^['"]|['"]$/g, ''),
      ssl: { rejectUnauthorized: false }
    });
    await central.connect();

    const remote = await central.query(`
      SELECT l.external_doctor_id AS id,
             d.display_name AS name,
             'Unani' AS system,
             'Approved' AS status
      FROM shared_platform.doctor_service_links l
      JOIN shared_platform.doctors d ON d.doctor_id = l.doctor_id
      WHERE LOWER(l.service) = 'unani'
      ORDER BY d.display_name
    `);

    const seen = new Set(local.map(d => String(d.id)));
    return res.json([...local, ...remote.rows.filter(d => !seen.has(String(d.id)))]);
  } catch (e) {
    console.error('[DOCTOR LIST CENTRAL FETCH ERROR]', e.message);
    return res.json(local);
  } finally {
    if (central) await central.end().catch(() => {});
  }
});

v1.get('/facilities/:id/practitioners', authenticate, (req, res) => {
  if (!((req.user.role === 'facility' && req.user.code === req.params.id) || req.user.role === 'admin')) return forbid(res, 'Only this clinic can see its practitioners.');
  const f = db.prepare('SELECT facility_id FROM facilities WHERE facility_code = ?').get(req.params.id);
  if (!f) return res.status(404).json({ message: 'Facility not found.' });
  res.json(db.prepare(`SELECT d.doctor_code id, d.full_name name, d.ayush_system system, d.profile_status status, fd.association_status association
                       FROM facility_doctors fd JOIN doctors d ON d.doctor_id = fd.doctor_reference_id WHERE fd.facility_id = ? ORDER BY d.full_name`).all(f.facility_id));
});

// Doctor weekly availability (report 4.5)
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
v1.get('/doctors/:id/availability', authenticate, (req, res) => {
  const d = doctorByCode(req.params.id);
  if (!d) return res.status(404).json({ message: 'Doctor not found.' });
  res.json(db.prepare('SELECT day_of_week dayOfWeek, start_time startTime, end_time endTime, consultation_mode mode, is_active isActive FROM doctor_availability WHERE doctor_id = ?').all(d.doctor_id));
});
v1.put('/doctors/:id/availability', authenticate, (req, res) => {
  const d = doctorByCode(req.params.id);
  if (!d) return res.status(404).json({ message: 'Doctor not found.' });
  if (req.user.role !== 'practitioner' || req.user.code !== d.doctor_code) return forbid(res, 'Only this doctor can change availability.');
  const slots = Array.isArray(req.body && req.body.slots) ? req.body.slots : [];
  const modes = ['In-person', 'Video', 'Audio', 'Chat'];
  for (const s of slots) {
    if (!DAYS.includes(s.dayOfWeek) || !/^\d{2}:\d{2}$/.test(s.startTime || '') || !/^\d{2}:\d{2}$/.test(s.endTime || '') || s.endTime <= s.startTime || (s.mode && !modes.includes(s.mode)))
      return res.status(400).json({ message: 'Each slot needs a weekday, a start time and a later end time.' });
  }
  db.transaction(() => {
    db.prepare('DELETE FROM doctor_availability WHERE doctor_id = ?').run(d.doctor_id);
    slots.forEach((s) => db.prepare('INSERT INTO doctor_availability (availability_id,doctor_id,day_of_week,start_time,end_time,consultation_mode) VALUES (?,?,?,?,?,?)')
      .run(uuid(), d.doctor_id, s.dayOfWeek, s.startTime, s.endTime, s.mode || null));
  })();
  res.json({ saved: slots.length });
});

// Patient profile: medical history and health concerns (report 3.4, 3.5)
// Only the signed-in patient (identity from the verified token, never from a header) can read or change their own profile.
const ownPatient = (req, res) => {
  const p = getPatient(req.params.id);
  if (!p) { res.status(404).json({ message: 'No record found for this ID.' }); return null; }
  if (req.user.role !== 'patient' || req.user.profileId !== p.patient_id) { audit(req, { action: 'PROFILE_ACCESS', type: 'patient', ref: p.patient_id, result: 'Denied' }); forbid(res, 'You can only open your own profile.'); return null; }
  return p;
};
v1.get('/patients/:id/profile', authenticate, (req, res) => {
  const p = ownPatient(req, res); if (!p) return;
  res.json({
    name: p.full_name, healthId: p.health_id, dob: p.date_of_birth, gender: p.gender, email: p.email, city: p.city, state: p.state,
    emergencyContacts: db.prepare('SELECT contact_name name, relationship, phone_number phone, is_primary isPrimary FROM patient_emergency_contacts WHERE patient_id = ?').all(p.patient_id),
    identity: db.prepare('SELECT abha_number abha, identity_document_type documentType, masked_document_number masked, verification_status status FROM patient_identity_references WHERE patient_id = ?').all(p.patient_id),
    medicalHistory: db.prepare('SELECT history_id id, condition_name conditionName, allergies, current_medications currentMedications, past_surgeries pastSurgeries, family_history familyHistory, chronic_conditions chronicConditions, previous_treatments previousTreatments, reported_by reportedBy, recorded_at recordedAt FROM patient_medical_history WHERE patient_id = ? ORDER BY recorded_at DESC').all(p.patient_id),
    concerns: db.prepare('SELECT concern_id id, symptoms, duration, notes, recorded_at recordedAt FROM patient_health_concerns WHERE patient_id = ? ORDER BY recorded_at DESC').all(p.patient_id),
  });
});
v1.get('/patients/:id/other-records', authenticate, async (req, res) => {
  const p = ownPatient(req, res); if (!p) return;
  try {
    const remoteHistory = require('./remote-history');
    res.json(await remoteHistory({ healthId: p.health_id, mobile: p.mobile_number, dob: p.date_of_birth }));
  } catch (e) {
    console.error('[OTHER RECORDS]', e.message);
    res.status(500).json({ message: 'Could not load records from other systems.' });
  }
});
v1.post('/patients/:id/medical-history', authenticate, (req, res) => {
  const p = ownPatient(req, res); if (!p) return;
  const b = req.body || {};
  const cols = ['conditionName', 'allergies', 'currentMedications', 'pastSurgeries', 'familyHistory', 'chronicConditions', 'previousTreatments'];
  if (!cols.some((c) => str(b[c]))) return invalid(res, { conditionName: 'Fill in at least one field' });
  if (str(b.conditionName) && str(b.conditionName).length > 200) return invalid(res, { conditionName: 'Keep this under 200 characters' });
  const id = uuid();
  db.prepare(`INSERT INTO patient_medical_history (history_id,patient_id,condition_name,allergies,current_medications,past_surgeries,family_history,chronic_conditions,previous_treatments,reported_by,recorded_at)
              VALUES (?,?,?,?,?,?,?,?,?, 'Patient', ?)`).run(id, p.patient_id, ...cols.map((c) => str(b[c])), now());
  audit(req, { action: 'CREATE', type: 'patient_medical_history', ref: id });
  res.status(201).json({ id });
});
v1.post('/patients/:id/health-concerns', authenticate, (req, res) => {
  const p = ownPatient(req, res); if (!p) return;
  const b = req.body || {};
  if (!str(b.symptoms)) return invalid(res, { symptoms: 'Describe the symptoms' });
  if (str(b.duration) && str(b.duration).length > 100) return invalid(res, { duration: 'Keep this under 100 characters' });
  const id = uuid();
  db.prepare(`INSERT INTO patient_health_concerns (concern_id,patient_id,symptoms,duration,notes,recorded_at,encounter_id) VALUES (?,?,?,?,?,?,?)`)
    .run(id, p.patient_id, str(b.symptoms), str(b.duration), str(b.notes), now(), null);
  res.status(201).json({ id });
});


  // ----- sharing consent: the patient decides which doctors may see the record (and, optionally, which AYUSH systems / for how long) -----
  const patientUser = (p) => db.prepare(`SELECT user_id FROM user_accounts WHERE linked_profile_id = ? AND account_type = 'Patient'`).get(p.patient_id);
  v1.get('/patients/:id/consents', authenticate, (req, res) => {
    const p = ownPatient(req, res); if (!p) return;
    res.json(grantsOf(p.patient_id).map((g) => ({ doctorId: g.code, name: g.name, systems: g.systems, expiresAt: g.exp })));
  });
  v1.post('/patients/:id/consents', authenticate, (req, res) => {
    const p = ownPatient(req, res); if (!p) return;
    const b = req.body || {};
    const ids = [...new Set(arr(b.doctorIds))];
    const valid = ids.filter((code) => liveDoctor(doctorByCode(code)));
    const days = b.days ? Math.min(Math.max(parseInt(b.days, 10) || 0, 1), 365) : null;
    const current = grantsOf(p.patient_id);
    const u = patientUser(p);
    current.filter((g) => !valid.includes(g.code)).forEach((g) => revokeAccess(p, u && u.user_id, g));
    const rescope = b.systems !== undefined || b.days !== undefined; // a new scope or duration replaces the existing grant
    valid.filter((code) => rescope || !current.some((g) => g.code === code)).forEach((code) => grantAccess(p, u && u.user_id, doctorByCode(code), { systems: b.systems, days }));
    res.json({ sharedWith: grantsOf(p.patient_id).map((g) => g.code) });
  });

  // Cross-service patient summary (consent protected)
  const { clinical } = require('../../libs/common/internal');

  v1.get('/patients/:id/summary', authenticate, async (req, res) => {
    try {
      const ref = String(req.params.id || '').trim();
      const localPatient = getPatient(ref);

      // Patients may access only their own Siddha records.
      if (req.user.role === 'patient') {
        const p = ownPatient(req, res);
        if (!p) return;

        let clinicalData = {};
        try {
          const result = await clinical.get('/internal/patients/' + encodeURIComponent(p.patient_id) + '/records');
          if (result && result.ok && result.data) clinicalData = result.data;
        } catch (e) {
          console.error('[SIDDHA PATIENT RECORDS]', e.message);
        }

        audit(req, { action: 'READ', type: 'patient_summary', ref: p.patient_id, result: 'Allowed' });

        return res.json({
          name: p.full_name,
          healthId: p.health_id,
          consultationId: clinicalData.consultationId || null,
          records: Array.isArray(clinicalData.records) ? clinicalData.records : [],
          uploads: Array.isArray(clinicalData.uploads) ? clinicalData.uploads : [],
          medicalHistory: db.prepare('SELECT history_id id, condition_name conditionName, allergies, current_medications currentMedications, past_surgeries pastSurgeries, family_history familyHistory, chronic_conditions chronicConditions, previous_treatments previousTreatments, reported_by reportedBy, recorded_at recordedAt FROM patient_medical_history WHERE patient_id = ? ORDER BY recorded_at DESC').all(p.patient_id),
          concerns: db.prepare('SELECT concern_id id, symptoms, duration, notes, recorded_at recordedAt FROM patient_health_concerns WHERE patient_id = ? ORDER BY recorded_at DESC').all(p.patient_id),
          lastExtracted: null
        });
      }

      if (req.user.role !== 'practitioner')
        return forbid(res, 'Only an approved doctor can access patient records.');

      if (localPatient) {
        const doctor = doctorByCode(req.user.code);
        if (!doctor || !liveDoctor(doctor))
          return forbid(res, 'Doctor account is not active.');

        const enc = await clinical.post('/internal/encounters/ensure', {
          patientId: localPatient.patient_id,
          healthId: localPatient.health_id
        });

        let clinicalData = {};
    try {
      const result = await clinical.get('/internal/patients/' + encodeURIComponent(localPatient.patient_id) + '/records');
      if (result && result.ok && result.data) clinicalData = result.data;
    } catch (e) {
      console.error('[SIDDHA CLINICAL RECORDS]', e.message);
    }

    return res.json({
      name: localPatient.full_name,
      healthId: localPatient.health_id,
      consultationId: clinicalData.consultationId || (enc.ok ? enc.data.consultationId : null),
      records: Array.isArray(clinicalData.records) ? clinicalData.records : [],
      uploads: Array.isArray(clinicalData.uploads) ? clinicalData.uploads : [],
      medicalHistory: [],
      concerns: [],
      lastExtracted: null
    });
      }

      const fs = require('fs');
      let centralUrl = process.env.CENTRAL_INTEGRATION_DATABASE_URL;
      if (!centralUrl) {
        const envText = fs.readFileSync('/etc/ayush-central-integration.env', 'utf8');
        const line = envText.split('\n').find(x => x.startsWith('CENTRAL_INTEGRATION_DATABASE_URL='));
        if (line) centralUrl = line.substring(line.indexOf('=') + 1).trim().replace(/^["']|["']$/g, '');
      }
      if (!centralUrl)
        return res.status(503).json({ message: 'Central integration unavailable.' });

      const { Client } = require('pg');
      const central = new Client({
        connectionString: centralUrl,
        ssl: { rejectUnauthorized: false }
      });
      await central.connect();

      try {
        const mapping = await central.query(`
          SELECT p.patient_id
          FROM shared_platform.patient_service_links pl
          JOIN shared_platform.patients p ON p.patient_id = pl.patient_id
          WHERE pl.service = 'unani' AND pl.external_patient_id = $1
          LIMIT 1
        `, [ref]);

        console.log('[REMOTE SUMMARY DEBUG]', {
          service: 'unani',
          refLength: ref.length,
          mappingCount: mapping.rows.length
        });
        if (!mapping.rows.length)
          return res.status(404).json({ message: 'No record found for this ID.' });

        const patientId = mapping.rows[0].patient_id;
        const doctor = doctorByCode(req.user.code);
        if (!doctor || !liveDoctor(doctor))
          return forbid(res, 'Doctor account is not active.');

        const doctorLink = await central.query(`
          SELECT doctor_id
          FROM shared_platform.doctor_service_links
          WHERE service = 'siddha'
            AND (
              external_doctor_id = $1
              OR external_doctor_id = $2
              OR doctor_id::text = $1
            )
          LIMIT 1
        `, [String(doctor.doctor_id), String(req.user.code || '')]);

        if (!doctorLink.rows.length)
          return res.status(403).json({ message: 'Siddha doctor is not linked to the central directory.' });

        const centralDoctorId = doctorLink.rows[0].doctor_id;

        const consent = await central.query(`
          SELECT 1
          FROM shared_platform.consent_records
          WHERE patient_id = $1
            AND doctor_id = $2
            AND source_service = 'unani'
            AND revoked_at IS NULL
            AND (expires_at IS NULL OR expires_at > NOW())
            AND record_category = 'all'
          LIMIT 1
        `, [patientId, centralDoctorId]);

        if (!consent.rows.length)
          return res.status(403).json({ message: 'Patient has not granted access to this doctor.' });

        await central.query(`
          INSERT INTO shared_platform.audit_logs
            (patient_id, doctor_id, action, source_service)
          VALUES ($1, $2, 'REMOTE_PATIENT_SUMMARY_VIEWED', 'siddha')
        `, [patientId, centralDoctorId]);

        const patientColumns = await central.query(`
          SELECT column_name
          FROM information_schema.columns
          WHERE table_schema = 'shared_platform'
            AND table_name = 'patients'
        `);

        const available = new Set(patientColumns.rows.map(r => r.column_name));
        const nameColumn = ['name', 'patient_name', 'full_name', 'display_name']
          .find(c => available.has(c));

        let patientName = 'Unani patient';
        if (nameColumn) {
          const profile = await central.query(
            `SELECT "${nameColumn}" AS patient_name
             FROM shared_platform.patients
             WHERE patient_id = $1 LIMIT 1`,
            [patientId]
          );
          patientName = profile.rows[0]?.patient_name || patientName;
        }

        let unaniHistory = [];
        try {
          const fs = require('fs');
          let unaniUrl = process.env.UNANI_DATABASE_URL;
          if (!unaniUrl) {
            const envText = fs.readFileSync('/etc/ayush-central-integration.env', 'utf8');
            const line = envText.split('\\n').find(x => x.startsWith('UNANI_DATABASE_URL='));
            if (line) unaniUrl = line.substring(line.indexOf('=') + 1).trim().replace(/^['"]|['"]$/g, '');
          }

          if (unaniUrl) {
            const { Client } = require('pg');
            const unaniDb = new Client({
              connectionString: unaniUrl,
              ssl: { rejectUnauthorized: false }
            });
            try {
              await unaniDb.connect();
              const history = await unaniDb.query(`
                SELECT r.record_id, r.document_type, r.ayush_system,
                       r.problem, r.diagnosis, r.saved_at,
                       p.prescription_details, p.instructions, p.issued_at
                FROM patient_records r
                LEFT JOIN prescriptions p ON p.prescription_id = r.prescription_id
                WHERE r.patient_id = $1
                ORDER BY r.record_id DESC
              `, [patientId]);

              unaniHistory = history.rows.map(r => {
                let medicines = [];
                try {
                  medicines = typeof r.prescription_details === 'string'
                    ? JSON.parse(r.prescription_details || '[]')
                    : (r.prescription_details || []);
                } catch (_) {}
                return {
                  recordId: r.record_id,
                  documentType: r.document_type,
                  system: r.ayush_system || 'Unani',
                  problem: r.problem,
                  diagnosis: r.diagnosis,
                  date: r.issued_at || r.saved_at,
                  medicines: Array.isArray(medicines) ? medicines : [],
                  instructions: r.instructions || ''
                };
              });
            } finally {
              await unaniDb.end();
            }
          }
        } catch (historyError) {
          console.error('[UNANI HISTORY]', historyError.message);
        }

        return res.json({
          name: patientName,
          unaniHistory,
          healthId: ref,
          consultationId: 'REMOTE-' + patientId,
          lastExtracted: null,
          sourceService: 'unani',
          remotePatientId: patientId
        });
      } finally {
        await central.end();
      }
    } catch (err) {
      console.error('Patient summary error:', err.message);
      return res.status(500).json({ message: 'Unable to load patient summary.' });
    }
  });

};
