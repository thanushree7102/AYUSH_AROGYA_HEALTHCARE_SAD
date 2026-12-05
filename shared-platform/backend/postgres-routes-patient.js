'use strict';

const { str, arr } = require('../../libs/common/validate');
const { authenticate, forbid, invalid } = require('../../libs/common/http');
const { EVENTS, SYSTEM_NAMES } = require('../../libs/common/config');

module.exports = function install(v1, c) {
  const {
    query,
    withTransaction,
    uuid,
    now,
    audit,
    getPatient,
    doctorByCode,
    liveDoctor,
    grantsOf,
    events
  } = c;

  // Express async-route wrapper.
  const asyncRoute = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

  // ---------- Consent operations ----------

  async function grantAccessTx(
    client,
    patient,
    userId,
    doctor,
    { systems = null, days = null, method = 'Web' } = {}
  ) {
    const t = now();
    const cid = uuid();

    const sys = Array.isArray(systems) && systems.length
      ? [...new Set(systems.filter((s) => SYSTEM_NAMES.includes(s)))]
      : null;

    const oldGrants = await grantsOf(patient.patient_id, client);
    const old = oldGrants.find((g) => g.code === doctor.doctor_code);

    if (old) {
      await client.query(
        `UPDATE consent_records
            SET consent_status = 'Withdrawn', withdrawn_at = $1
          WHERE consent_id = $2`,
        [t, old.consentId]
      );
    }

    await client.query(
      `INSERT INTO consent_records
        (consent_id, user_id, subject_profile_id, purpose,
         notice_version, consent_status, captured_at, capture_method)
       VALUES ($1,$2,$3,'health-data sharing','v1','Granted',$4,$5)`,
      [cid, userId || null, patient.patient_id, t, method]
    );

    const expiresAt = days
      ? new Date(Date.now() + Number(days) * 864e5).toISOString()
      : null;

    await client.query(
      `INSERT INTO consent_grants
        (consent_id, doctor_id, expires_at, systems)
       VALUES ($1,$2,$3,$4)`,
      [cid, doctor.doctor_id, expiresAt, sys ? JSON.stringify(sys) : null]
    );

    await audit(null, {
      actor: userId,
      action: 'CONSENT_GRANTED',
      type: 'doctor',
      ref: doctor.doctor_id,
      reason: sys ? `systems: ${sys.join(', ')}` : 'all systems'
    }, client);

    await events.publish(
      EVENTS.CONSENT_GRANTED,
      patient.patient_id,
      {
        patientId: patient.patient_id,
        doctorCode: doctor.doctor_code,
        systems: sys
      },
      client
    );

    return cid;
  }

  async function grantAccess(patient, userId, doctor, options = {}) {
    return withTransaction((client) =>
      grantAccessTx(client, patient, userId, doctor, options)
    );
  }

  async function revokeAccessTx(client, patient, userId, grant) {
    await client.query(
      `UPDATE consent_records
          SET consent_status = 'Withdrawn', withdrawn_at = $1
        WHERE consent_id = $2
          AND subject_profile_id = $3`,
      [now(), grant.consentId, patient.patient_id]
    );

    await audit(null, {
      actor: userId,
      action: 'CONSENT_WITHDRAWN',
      type: 'doctor',
      ref: grant.doctorId
    }, client);

    await events.publish(
      EVENTS.CONSENT_WITHDRAWN,
      patient.patient_id,
      {
        patientId: patient.patient_id,
        doctorCode: grant.code
      },
      client
    );
  }

  async function revokeAccess(patient, userId, grant) {
    return withTransaction((client) =>
      revokeAccessTx(client, patient, userId, grant)
    );
  }

  // Internal routes use these functions too.
  c.grantAccess = grantAccess;
  c.revokeAccess = revokeAccess;

  // ---------- Doctors and facilities ----------

  v1.get('/doctors', authenticate, asyncRoute(async (req, res) => {
    const result = await query(
      `SELECT doctor_code AS id,
              full_name AS name,
              ayush_system AS system,
              profile_status AS status
         FROM doctors
        WHERE profile_status IN ('Approved','Active')
        ORDER BY full_name`
    );

    res.json(result.rows);
  }));

  v1.get(
    '/facilities/:id/practitioners',
    authenticate,
    asyncRoute(async (req, res) => {
      if (!(
        (req.user.role === 'facility' && req.user.code === req.params.id) ||
        req.user.role === 'admin'
      )) {
        return forbid(res, 'Only this clinic can see its practitioners.');
      }

      const facility = await query(
        'SELECT facility_id FROM facilities WHERE facility_code = $1',
        [req.params.id]
      );

      if (!facility.rows.length) {
        return res.status(404).json({ message: 'Facility not found.' });
      }

      const result = await query(
        `SELECT
           d.doctor_code AS id,
           d.full_name AS name,
           d.ayush_system AS system,
           d.profile_status AS status,
           fd.association_status AS association
         FROM facility_doctors fd
         JOIN doctors d ON d.doctor_id = fd.doctor_reference_id
         WHERE fd.facility_id = $1
         ORDER BY d.full_name`,
        [facility.rows[0].facility_id]
      );

      res.json(result.rows);
    })
  );

  // ---------- Doctor weekly availability ----------

  const DAYS = [
    'Monday', 'Tuesday', 'Wednesday', 'Thursday',
    'Friday', 'Saturday', 'Sunday'
  ];

  v1.get(
    '/doctors/:id/availability',
    authenticate,
    asyncRoute(async (req, res) => {
      const doctor = await doctorByCode(req.params.id);

      if (!doctor) {
        return res.status(404).json({ message: 'Doctor not found.' });
      }

      const result = await query(
        `SELECT
           day_of_week AS "dayOfWeek",
           start_time AS "startTime",
           end_time AS "endTime",
           consultation_mode AS mode,
           is_active AS "isActive"
         FROM doctor_availability
         WHERE doctor_id = $1`,
        [doctor.doctor_id]
      );

      res.json(result.rows);
    })
  );

  v1.put(
    '/doctors/:id/availability',
    authenticate,
    asyncRoute(async (req, res) => {
      const doctor = await doctorByCode(req.params.id);

      if (!doctor) {
        return res.status(404).json({ message: 'Doctor not found.' });
      }

      if (
        req.user.role !== 'practitioner' ||
        req.user.code !== doctor.doctor_code
      ) {
        return forbid(res, 'Only this doctor can change availability.');
      }

      const slots = Array.isArray(req.body && req.body.slots)
        ? req.body.slots
        : [];

      const modes = ['In-person', 'Video', 'Audio', 'Chat'];

      for (const s of slots) {
        if (
          !DAYS.includes(s.dayOfWeek) ||
          !/^\d{2}:\d{2}$/.test(s.startTime || '') ||
          !/^\d{2}:\d{2}$/.test(s.endTime || '') ||
          s.endTime <= s.startTime ||
          (s.mode && !modes.includes(s.mode))
        ) {
          return res.status(400).json({
            message: 'Each slot needs a weekday, a start time and a later end time.'
          });
        }
      }

      await withTransaction(async (client) => {
        await client.query(
          'DELETE FROM doctor_availability WHERE doctor_id = $1',
          [doctor.doctor_id]
        );

        for (const s of slots) {
          await client.query(
            `INSERT INTO doctor_availability
              (availability_id, doctor_id, day_of_week,
               start_time, end_time, consultation_mode, is_active)
             VALUES ($1,$2,$3,$4,$5,$6,1)`,
            [
              uuid(),
              doctor.doctor_id,
              s.dayOfWeek,
              s.startTime,
              s.endTime,
              s.mode || null
            ]
          );
        }
      });

      res.json({ saved: slots.length });
    })
  );

  // ---------- Patient ownership ----------

  async function ownPatient(req, res) {
    const patient = await getPatient(req.params.id);

    if (!patient) {
      res.status(404).json({ message: 'No record found for this ID.' });
      return null;
    }

    if (
      req.user.role !== 'patient' ||
      req.user.profileId !== patient.patient_id
    ) {
      await audit(req, {
        action: 'PROFILE_ACCESS',
        type: 'patient',
        ref: patient.patient_id,
        result: 'Denied'
      });

      forbid(res, 'You can only open your own profile.');
      return null;
    }

    return patient;
  }

  // ---------- Patient profile ----------

  v1.get(
    '/patients/:id/profile',
    authenticate,
    asyncRoute(async (req, res) => {
      const patient = await ownPatient(req, res);
      if (!patient) return;

      const [
        emergency,
        identity,
        history,
        concerns
      ] = await Promise.all([
        query(
          `SELECT
             contact_name AS name,
             relationship,
             phone_number AS phone,
             is_primary AS "isPrimary"
           FROM patient_emergency_contacts
           WHERE patient_id = $1`,
          [patient.patient_id]
        ),

        query(
          `SELECT
             abha_number AS abha,
             identity_document_type AS "documentType",
             masked_document_number AS masked,
             verification_status AS status
           FROM patient_identity_references
           WHERE patient_id = $1`,
          [patient.patient_id]
        ),

        query(
          `SELECT
             history_id AS id,
             condition_name AS "conditionName",
             allergies,
             current_medications AS "currentMedications",
             past_surgeries AS "pastSurgeries",
             family_history AS "familyHistory",
             chronic_conditions AS "chronicConditions",
             previous_treatments AS "previousTreatments",
             reported_by AS "reportedBy",
             recorded_at AS "recordedAt"
           FROM patient_medical_history
           WHERE patient_id = $1
           ORDER BY recorded_at DESC`,
          [patient.patient_id]
        ),

        query(
          `SELECT
             concern_id AS id,
             symptoms,
             duration,
             notes,
             recorded_at AS "recordedAt"
           FROM patient_health_concerns
           WHERE patient_id = $1
           ORDER BY recorded_at DESC`,
          [patient.patient_id]
        )
      ]);

      res.json({
        name: patient.full_name,
        healthId: patient.health_id,
        dob: patient.date_of_birth,
        gender: patient.gender,
        email: patient.email,
        city: patient.city,
        state: patient.state,
        emergencyContacts: emergency.rows,
        identity: identity.rows,
        medicalHistory: history.rows,
        concerns: concerns.rows
      });
    })
  );

  // ---------- Medical history ----------

  v1.post(
    '/patients/:id/medical-history',
    authenticate,
    asyncRoute(async (req, res) => {
      const patient = await ownPatient(req, res);
      if (!patient) return;

      const b = req.body || {};

      const cols = [
        'conditionName',
        'allergies',
        'currentMedications',
        'pastSurgeries',
        'familyHistory',
        'chronicConditions',
        'previousTreatments'
      ];

      if (!cols.some((key) => str(b[key]))) {
        return invalid(res, {
          conditionName: 'Fill in at least one field'
        });
      }

      if (str(b.conditionName).length > 200) {
        return invalid(res, {
          conditionName: 'Keep this under 200 characters'
        });
      }

      const id = uuid();

      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO patient_medical_history
            (history_id, patient_id, condition_name, allergies,
             current_medications, past_surgeries, family_history,
             chronic_conditions, previous_treatments, reported_by,
             recorded_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Patient',$10)`,
          [
            id,
            patient.patient_id,
            ...cols.map((key) => str(b[key])),
            now()
          ]
        );

        await audit(req, {
          action: 'CREATE',
          type: 'patient_medical_history',
          ref: id
        }, client);
      });

      res.status(201).json({ id });
    })
  );

  // ---------- Health concerns ----------

  v1.post(
    '/patients/:id/health-concerns',
    authenticate,
    asyncRoute(async (req, res) => {
      const patient = await ownPatient(req, res);
      if (!patient) return;

      const b = req.body || {};

      if (!str(b.symptoms)) {
        return invalid(res, { symptoms: 'Describe the symptoms' });
      }

      if (str(b.duration).length > 100) {
        return invalid(res, {
          duration: 'Keep this under 100 characters'
        });
      }

      const id = uuid();

      await query(
        `INSERT INTO patient_health_concerns
          (concern_id, patient_id, symptoms, duration,
           notes, recorded_at, encounter_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)`,
        [
          id,
          patient.patient_id,
          str(b.symptoms),
          str(b.duration),
          str(b.notes),
          now(),
          null
        ]
      );

      res.status(201).json({ id });
    })
  );

  // ---------- Sharing consent ----------

  async function patientUser(patient, db = query) {
    const run = typeof db === 'function'
      ? db
      : db.query.bind(db);

    const result = await run(
      `SELECT user_id
         FROM user_accounts
        WHERE linked_profile_id = $1
          AND account_type = 'Patient'
        LIMIT 1`,
      [patient.patient_id]
    );

    return result.rows[0] || null;
  }

  v1.get(
    '/patients/:id/consents',
    authenticate,
    asyncRoute(async (req, res) => {
      const patient = await ownPatient(req, res);
      if (!patient) return;

      const grants = await grantsOf(patient.patient_id);

      res.json(grants.map((g) => ({
        doctorId: g.code,
        name: g.name,
        systems: g.systems,
        expiresAt: g.exp
      })));
    })
  );

  v1.post(
    '/patients/:id/consents',
    authenticate,
    asyncRoute(async (req, res) => {
      const patient = await ownPatient(req, res);
      if (!patient) return;

      const b = req.body || {};
      const ids = [...new Set(arr(b.doctorIds))];

      const valid = [];

      for (const code of ids) {
        const doctor = await doctorByCode(code);

        if (liveDoctor(doctor)) {
          valid.push({ code, doctor });
        }
      }

      const days = b.days
        ? Math.min(Math.max(parseInt(b.days, 10) || 0, 1), 365)
        : null;

      const rescope =
        b.systems !== undefined || b.days !== undefined;

      const updated = await withTransaction(async (client) => {
        const current = await grantsOf(patient.patient_id, client);
        const user = await patientUser(patient, client);
        const userId = user && user.user_id;

        // Withdraw grants no longer selected.
        for (const grant of current) {
          if (!valid.some((v) => v.code === grant.code)) {
            await revokeAccessTx(
              client,
              patient,
              userId,
              grant
            );
          }
        }

        // Create new grants or replace grants whose scope/duration changed.
        for (const item of valid) {
          const existing = current.find(
            (grant) => grant.code === item.code
          );

          if (rescope || !existing) {
            await grantAccessTx(
              client,
              patient,
              userId,
              item.doctor,
              {
                systems: b.systems,
                days
              }
            );
          }
        }

        const remaining = await grantsOf(patient.patient_id, client);

        return remaining.map((g) => g.code);
      });

      res.json({ sharedWith: updated });
    })
  );
};
