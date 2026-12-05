'use strict';

const { str } = require('../../libs/common/validate');
const { serviceOnly } = require('../../libs/common/http');
const { ROLE_OF, EVENTS, SYSTEM_NAMES } = require('../../libs/common/config');

module.exports = function install(internal, c) {
  const {
    query,
    withTransaction,
    uuid,
    now,
    audit,
    security,
    getPatient,
    doctorByCode,
    userFor,
    liveDoctor,
    liveFacility,
    grantsOf,
    adminCtx,
    events,
    grantAccess,
    revokeAccess
  } = c;

  const asyncRoute = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

  internal.use(serviceOnly);

  // ---------- Patient views ----------

  async function allergiesOf(patient, db = query) {
    const run = typeof db === 'function'
      ? db
      : db.query.bind(db);

    const result = await run(
      `SELECT allergies AS a
         FROM patient_medical_history
        WHERE patient_id = $1
          AND allergies IS NOT NULL
          AND allergies != ''
        ORDER BY recorded_at DESC`,
      [patient.patient_id]
    );

    return result.rows.map((r) => r.a).join(', ');
  }

  async function patientView(patient, db = query) {
    return {
      patientId: patient.patient_id,
      healthId: patient.health_id,
      name: patient.full_name,
      gender: patient.gender,
      dob: patient.date_of_birth,
      mobile: patient.mobile_number,
      status: patient.account_status,
      allergies: await allergiesOf(patient, db)
    };
  }

  // ---------- Access token resolution ----------
  // Called by the API Gateway to resolve a signed access token.

  internal.post(
    '/auth/resolve',
    asyncRoute(async (req, res) => {
      const token = security.verify((req.body || {}).token);

      if (!token || token.k !== 'access') {
        return res.status(401).json({
          message: 'Please sign in again.'
        });
      }

      const revoked = await query(
        'SELECT 1 FROM revoked_tokens WHERE nonce = $1 LIMIT 1',
        [token.n]
      );

      if (revoked.rowCount) {
        return res.status(401).json({
          message: 'You have been signed out. Please sign in again.'
        });
      }

      const userResult = await query(
        'SELECT * FROM user_accounts WHERE user_id = $1',
        [token.u]
      );

      const user = userResult.rows[0];

      if (!user) {
        return res.status(401).json({
          message: 'Please sign in again.'
        });
      }

      if (user.account_status !== 'Active') {
        return res.status(403).json({
          message: `This account is ${user.account_status.toLowerCase()}. Contact the administrator.`
        });
      }

      const base = {
        userId: user.user_id,
        role: ROLE_OF[user.account_type],
        type: user.account_type,
        profileId: user.linked_profile_id,
        mobile: user.mobile_number,
        perms: [],
        roles: []
      };

      if (user.account_type === 'Patient') {
        const result = await query(
          'SELECT * FROM patients WHERE patient_id = $1',
          [user.linked_profile_id]
        );

        const patient = result.rows[0];

        if (
          !patient ||
          !['Active', 'Contact Verified'].includes(patient.account_status)
        ) {
          return res.status(403).json({
            message: 'This record is not active.'
          });
        }

        return res.json({
          ...base,
          code: patient.health_id,
          name: patient.full_name
        });
      }

      if (user.account_type === 'Doctor') {
        const result = await query(
          'SELECT * FROM doctors WHERE doctor_id = $1',
          [user.linked_profile_id]
        );

        const doctor = result.rows[0];

        if (!liveDoctor(doctor)) {
          return res.status(403).json({
            message: 'Your registration is not approved or no longer active.'
          });
        }

        return res.json({
          ...base,
          code: doctor.doctor_code,
          name: doctor.full_name,
          system: doctor.ayush_system
        });
      }

      if (user.account_type === 'Facility Representative') {
        const result = await query(
          'SELECT * FROM facilities WHERE facility_id = $1',
          [user.linked_profile_id]
        );

        const facility = result.rows[0];

        if (!liveFacility(facility)) {
          return res.status(403).json({
            message: 'This clinic registration is not approved or no longer active.'
          });
        }

        return res.json({
          ...base,
          code: facility.facility_code,
          name: facility.display_name || facility.legal_name
        });
      }

      const admin = await adminCtx(user.user_id);

      if (!admin) {
        return res.status(403).json({
          message: 'This staff account is not active.'
        });
      }

      return res.json({
        ...base,
        code: admin.admin_code,
        name: admin.full_name,
        perms: [...admin.perms],
        roles: admin.roles
      });
    })
  );

  // ---------- Patient consent and role access ----------

  internal.post(
    '/access/check',
    asyncRoute(async (req, res) => {
      const {
        patient: patientRef,
        system = null,
        mode = 'read'
      } = req.body || {};

      // Never trust an actor supplied in the request body.
      // The identity must be signed by the gateway.
      const actor = security.readIdentity(req.get('X-Identity'));

      if (!actor || !actor.userId || !actor.role) {
        return res.status(401).json({
          allowed: false,
          message: 'A valid signed user identity is required.'
        });
      }

      if (!['read', 'write'].includes(mode)) {
        return res.status(400).json({
          allowed: false,
          message: 'Invalid access mode.'
        });
      }

      const patient = await getPatient(String(patientRef || ''));

      if (!patient) {
        return res.status(404).json({
          allowed: false,
          message: 'No patient found for this ID.'
        });
      }

      const view = await patientView(patient);

      const out = (allowed, reason, extra = {}) =>
        res.json({
          allowed,
          reason,
          patient: view,
          ...extra
        });

      if (actor.role === 'patient') {
        if (actor.profileId === patient.patient_id) {
          return out(true, 'own record', {
            systems: null,
            actorRole: 'patient'
          });
        }

        await audit(null, {
          actor: actor.userId,
          action: 'ACCESS',
          type: 'patient',
          ref: patient.patient_id,
          result: 'Denied',
          reason: 'another patient'
        });

        return out(false, 'You can only open your own record.');
      }

      if (actor.role === 'practitioner') {
        const denied = async (reason) => {
          await audit(null, {
            actor: actor.userId,
            action: mode === 'write'
              ? 'WRITE_SENSITIVE'
              : 'VIEW_SENSITIVE',
            type: 'patient',
            ref: patient.patient_id,
            result: 'Denied',
            reason
          });

          return out(false, reason);
        };

        // Resolve the registered practitioner.
        const doctor = await doctorByCode(actor.code);

        if (!liveDoctor(doctor)) {
          return denied(
            'Your practitioner registration is not approved or active.'
          );
        }

        // Every practitioner request must specify a valid AYUSH system.
        if (!system || !SYSTEM_NAMES.includes(system)) {
          return denied('A valid AYUSH system is required.');
        }

        // A practitioner can only work within their registered system.
        if (doctor.ayush_system !== system) {
          return denied(
            'Your registered AYUSH system does not match this clinical record.'
          );
        }

        // Check active patient consent for this particular doctor.
        const grants = await grantsOf(patient.patient_id);

        const grant = grants.find(
          (g) => g.code === doctor.doctor_code
        );

        if (!grant) {
          return denied('The patient has not shared the record with you.');
        }

        // NULL means all systems; an array restricts access to selected systems.
        if (
          grant.systems !== null &&
          !grant.systems.includes(system)
        ) {
          return denied(
            `The patient has not shared ${system} records with you.`
          );
        }

        // Consent permits authorized clinical reads and writes.
        const action = mode === 'write'
          ? 'WRITE_SENSITIVE'
          : 'VIEW_SENSITIVE';

        await audit(null, {
          actor: actor.userId,
          action,
          type: 'patient',
          ref: patient.patient_id,
          result: 'Success',
          reason: system
        });

        return out(
          true,
          mode === 'write'
            ? 'Patient consent; clinical write permitted.'
            : 'Patient consent.',
          {
            systems: grant.systems,
            actorRole: 'practitioner'
          }
        );
      }

      await audit(null, {
        actor: actor.userId,
        action: 'ACCESS',
        type: 'patient',
        ref: patient.patient_id,
        result: 'Denied',
        reason: `role ${actor.role}`
      });

      return out(false, 'Your role cannot open patient records.');
    })
  );

  // ---------- Patient lookups ----------

  internal.get(
    '/patients/by-mobile/:mobile',
    asyncRoute(async (req, res) => {
      const result = await query(
        'SELECT * FROM patients WHERE mobile_number = $1 LIMIT 1',
        [req.params.mobile]
      );

      const patient = result.rows[0];

      if (!patient) {
        return res.status(404).json({
          message: 'No patient with this number.'
        });
      }

      res.json(await patientView(patient));
    })
  );

  internal.get(
    '/patients/:ref',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);

      if (!patient) {
        return res.status(404).json({
          message: 'No patient found for this ID.'
        });
      }

      res.json(await patientView(patient));
    })
  );

  internal.get(
    '/patients/:ref/profile-data',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);

      if (!patient) {
        return res.status(404).json({
          message: 'No patient found for this ID.'
        });
      }

      const [
        view,
        history,
        concerns,
        grants
      ] = await Promise.all([
        patientView(patient),

        query(
          `SELECT
             condition_name AS "conditionName",
             allergies,
             current_medications AS "currentMedications",
             past_surgeries AS "pastSurgeries",
             family_history AS "familyHistory",
             chronic_conditions AS "chronicConditions",
             previous_treatments AS "previousTreatments",
             recorded_at AS "recordedAt"
           FROM patient_medical_history
           WHERE patient_id = $1
           ORDER BY recorded_at DESC`,
          [patient.patient_id]
        ),

        query(
          `SELECT
             symptoms,
             duration,
             notes,
             recorded_at AS "recordedAt"
           FROM patient_health_concerns
           WHERE patient_id = $1
           ORDER BY recorded_at DESC`,
          [patient.patient_id]
        ),

        grantsOf(patient.patient_id)
      ]);

      res.json({
        ...view,
        medicalHistory: history.rows,
        concerns: concerns.rows,
        sharedWith: grants.map((g) => g.code)
      });
    })
  );

  // ---------- Add patient allergies ----------

  internal.post(
    '/patients/:ref/allergies',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);
      const allergy = str((req.body || {}).allergies);

      if (!patient || !allergy) {
        return res.status(400).json({
          message: 'Patient and allergies are required.'
        });
      }

      const existing = await allergiesOf(patient);

      if (!existing.toLowerCase().includes(allergy.toLowerCase())) {
        await query(
          `INSERT INTO patient_medical_history
            (history_id, patient_id, allergies, reported_by, recorded_at)
           VALUES ($1,$2,$3,'Patient',$4)`,
          [uuid(), patient.patient_id, allergy, now()]
        );
      }

      res.json({
        allergies: await allergiesOf(patient)
      });
    })
  );

  // ---------- Doctor lookups ----------

  internal.get(
    '/doctors',
    asyncRoute(async (req, res) => {
      const result = await query(
        `SELECT
           doctor_code AS code,
           full_name AS name,
           ayush_system AS system
         FROM doctors
         WHERE profile_status IN ('Approved','Active')
         ORDER BY full_name`
      );

      res.json(result.rows);
    })
  );

  internal.get(
    '/doctors/:code',
    asyncRoute(async (req, res) => {
      const doctor = await doctorByCode(req.params.code);

      if (!doctor || !liveDoctor(doctor)) {
        return res.status(404).json({
          message: 'Doctor not found.'
        });
      }

      res.json({
        code: doctor.doctor_code,
        name: doctor.full_name,
        system: doctor.ayush_system
      });
    })
  );

  // ---------- Consent grant lookups ----------

  internal.get(
    '/patients/:ref/grants',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);

      if (!patient) {
        return res.status(404).json({
          message: 'No patient found.'
        });
      }

      res.json(await grantsOf(patient.patient_id));
    })
  );

  internal.post(
    '/patients/:ref/grants',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);
      const body = req.body || {};
      const doctor = await doctorByCode(body.doctorCode);

      if (!patient || !liveDoctor(doctor)) {
        return res.status(404).json({
          message: 'Patient or doctor not found.'
        });
      }

      const user = await userFor(patient.mobile_number, 'Patient');
      const consentId = await grantAccess(
        patient,
        user && user.user_id,
        doctor,
        {
          systems: body.systems,
          days: body.days || null,
          method: 'Mobile'
        }
      );

      res.status(201).json({ consentId });
    })
  );

  internal.post(
    '/patients/:ref/grants/revoke',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);

      const grants = patient
        ? await grantsOf(patient.patient_id)
        : [];

      const grant = grants.find(
        (g) => g.consentId === (req.body || {}).consentId
      );

      if (!grant) {
        return res.status(404).json({
          message: 'Grant not found.'
        });
      }

      const user = await userFor(patient.mobile_number, 'Patient');

      await revokeAccess(
        patient,
        user && user.user_id,
        grant
      );

      res.json({ ok: true });
    })
  );

  // ---------- Patient unregister ----------

  internal.delete(
    '/patients/:ref',
    asyncRoute(async (req, res) => {
      const patient = await getPatient(req.params.ref);

      if (!patient) {
        return res.status(404).json({
          message: 'No patient found.'
        });
      }

      const user = await userFor(patient.mobile_number, 'Patient');

      const othersResult = await query(
        `SELECT COUNT(*)::integer AS n
           FROM user_accounts
          WHERE mobile_number = $1
            AND account_type != 'Patient'`,
        [patient.mobile_number]
      );

      const others = Number(othersResult.rows[0].n || 0);

await withTransaction(async (client) => {
        const run = (sql, params) => client.query(sql, params);

        // Collect all consent IDs before deleting any dependent records.
        const consentResult = await run(
          `SELECT consent_id
             FROM consent_records
            WHERE subject_profile_id = $1
               OR user_id = $2`,
          [patient.patient_id, user ? user.user_id : null]
        );

        const consentIds = consentResult.rows.map(
          (row) => row.consent_id
        );

        if (consentIds.length) {
          // These tables have NO ACTION references to consent_records.
          await run(
            `DELETE FROM biometric_verifications
              WHERE consent_id = ANY($1::text[])`,
            [consentIds]
          );

          await run(
            `DELETE FROM patient_identity_references
              WHERE consent_id = ANY($1::text[])`,
            [consentIds]
          );

          await run(
            `DELETE FROM consent_grants
              WHERE consent_id = ANY($1::text[])`,
            [consentIds]
          );

          if (others) {
            // Preserve a face profile used by another account, but detach
            // it from consent that is being removed with this patient.
            await run(
              `UPDATE face_profiles
                  SET consent_id = NULL
                WHERE consent_id = ANY($1::text[])`,
              [consentIds]
            );
          }
        }

        // Biometric records also reference user_accounts directly.
        if (user) {
          await run(
            `DELETE FROM biometric_verifications
              WHERE user_id = $1`,
            [user.user_id]
          );
        }

        // Remove any remaining patient identity references.
        await run(
          `DELETE FROM patient_identity_references
            WHERE patient_id = $1`,
          [patient.patient_id]
        );

        // Only remove the mobile's face profile when no other account
        // shares this mobile number.
        if (!others) {
          await run(
            `DELETE FROM face_profiles
              WHERE mobile_number = $1`,
            [patient.mobile_number]
          );
        }

        if (user) {
          // Explicitly clean every NO ACTION user-account dependency.
          await run(
            `DELETE FROM admin_profiles
              WHERE user_id = $1`,
            [user.user_id]
          );

          await run(
            `DELETE FROM authentication_events
              WHERE user_id = $1`,
            [user.user_id]
          );
        }

        // Consent grants and all other consent dependents are now removed.
        await run(
          `DELETE FROM consent_records
            WHERE subject_profile_id = $1
               OR user_id = $2`,
          [patient.patient_id, user ? user.user_id : null]
        );

        if (user) {
          await run(
            `DELETE FROM user_accounts
              WHERE user_id = $1`,
            [user.user_id]
          );
        }

        // Remaining patient history/contact rows use ON DELETE CASCADE.
        await run(
          `DELETE FROM patients
            WHERE patient_id = $1`,
          [patient.patient_id]
        );

        await audit(null, {
          action: 'PATIENT_DELETED',
          type: 'patient',
          ref: patient.patient_id,
          reason: 'unregistered by the patient'
        }, client);

        await events.publish(
          EVENTS.PATIENT_DELETED,
          patient.patient_id,
          {
            patientId: patient.patient_id,
            healthId: patient.health_id,
            mobile: patient.mobile_number
          },
          client
        );
      });
      res.json({ deleted: true });
    })
  );

  // ---------- Audit reporting ----------

  internal.post(
    '/audit',
    asyncRoute(async (req, res) => {
      const body = req.body || {};

      if (!body.action) {
        return res.status(400).json({
          message: 'action is required.'
        });
      }

      await query(
        `INSERT INTO audit_logs
          (audit_log_id, actor_user_id, action, entity_type,
           entity_reference_id, timestamp, ip_reference, result, reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [
          uuid(),
          body.actor || null,
          String(body.action).slice(0, 60),
          body.type || null,
          body.ref || null,
          now(),
          body.ip || null,
          ['Success', 'Failure', 'Denied'].includes(body.result)
            ? body.result
            : 'Success',
          body.reason ? String(body.reason).slice(0, 300) : null
        ]
      );

      res.status(201).json({ ok: true });
    })
  );

  // ---------- Incoming events ----------

  internal.post(
    '/events',
    events.handler(async (event, client) => {
      if (
        event.type === EVENTS.RECORD_CREATED &&
        event.data &&
        event.data.patientId
      ) {
        await audit(null, {
          action: 'RECORD_SAVED',
          type: 'patient',
          ref: event.data.patientId,
          reason: `${event.data.system || ''} record`
        }, client);
      }
    })
  );

  internal.systemNames = SYSTEM_NAMES;
};
