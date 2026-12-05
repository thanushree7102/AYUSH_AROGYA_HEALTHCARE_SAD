const { pick, str, isMobile, isEmail, isDate } = require('../../libs/common/validate');
const { EVENTS } = require('../../libs/common/config');
const { clinical } = require('../../libs/common/internal');
const { invalid } = require('../../libs/common/http');
const { query, withTransaction } = require('./postgres');
const idempotency = require('./postgres-idempotency');

const GENDERS = [
  'Female',
  'Male',
  'Non-binary',
  'Prefer not to say',
  'Other'
];

module.exports = function install(v1, c, face) {
  const {
    uuid, now, rnd, uniqueCode, today,
    audit, checkProof, events
  } = c;

  async function registerPatient(req, res) {
    try {
      const key = req.get('Idempotency-Key');
      const previous = await idempotency.get(key, 'patients/register');

      if (previous) {
        return res.status(previous.status).json(previous.response);
      }

      const b = req.body || {};

      const name = str(pick(b, 'name', 'fullName'));
      const mobile = str(pick(b, 'mobile', 'phone'));
      const email = str(b.email) &&
        String(b.email).trim().toLowerCase();
      const dob = str(pick(b, 'dob', 'dateOfBirth'));
      const gender = str(b.gender);
      const pin = str(pick(b, 'pincode', 'postalCode'));
      const abha = str(b.abha) &&
        String(b.abha).replace(/[\s-]/g, '');
      const aadhaar = str(b.aadhaar) &&
        String(b.aadhaar).replace(/\s/g, '');
      const emergencyName = str(b.emergencyName);
      const emergencyPhone = str(b.emergencyPhone);

      const errors = {};

      if (!name) {
        errors.name = 'Full name is required';
      } else if (name.length > 150) {
        errors.name = 'Name is too long';
      }

      if (!isMobile(mobile)) {
        errors.mobile = 'Enter a valid 10-digit mobile number';
      }

      if (
        dob &&
        (!isDate(dob) || dob > today() || dob < '1900-01-01')
      ) {
        errors.dob = 'Enter a valid date of birth';
      }

      if (gender && !GENDERS.includes(gender)) {
        errors.gender = 'Choose one of the listed options';
      }

      if (email && !isEmail(email)) {
        errors.email = 'Enter a valid email';
      }

      if (pin && !/^\d{6}$/.test(pin)) {
        errors.pincode = 'Pincode must be 6 digits';
      }

      if (abha && !/^\d{14}$/.test(abha)) {
        errors.abha = 'ABHA number must be 14 digits';
      }

      if (aadhaar && !/^[2-9]\d{11}$/.test(aadhaar)) {
        errors.aadhaar =
          'Aadhaar must be 12 digits and cannot start with 0 or 1';
      }

      if (
        (emergencyName || emergencyPhone) &&
        !(emergencyName && isMobile(emergencyPhone))
      ) {
        errors.emergencyPhone =
          'Give the emergency contact a name and a valid 10-digit number';
      }

      if (!(b.consent === true || b.consent === 'true')) {
        errors.consent = 'Please accept the privacy notice';
      }

      if (
        (aadhaar || abha) &&
        !(b.identityConsent === true || b.identityConsent === 'true')
      ) {
        errors.identityConsent = 'Please agree to link the ID you entered';
      }

      if (Object.keys(errors).length) {
        return invalid(res, errors);
      }

      const existingMobile = await query(
        'SELECT 1 FROM patients WHERE mobile_number = $1 LIMIT 1',
        [mobile]
      );

      if (existingMobile.rowCount) {
        return res.status(409).json({
          message: 'This mobile number already has a record. Sign in instead.'
        });
      }

      if (email) {
        const existingEmail = await query(
          'SELECT 1 FROM patients WHERE email = $1 LIMIT 1',
          [email]
        );

        if (existingEmail.rowCount) {
          return res.status(409).json({
            message: 'This email is already used by another record.'
          });
        }
      }

      if (abha) {
        const existingAbha = await query(
          `SELECT 1 FROM patient_identity_references
            WHERE abha_number = $1
            LIMIT 1`,
          [abha]
        );

        if (existingAbha.rowCount) {
          return res.status(409).json({
            message: 'This ABHA number is already linked to a record.'
          });
        }
      }

      const otp = await checkProof(mobile, b.otp);

      if (!otp.ok) {
        return res.status(otp.status).json({
          message: otp.message,
          errors: { otp: otp.message }
        });
      }

      const patientId = uuid();
      const userId = uuid();
      const timestamp = now();

      const healthId = await uniqueCode(
        '91-',
        'patients',
        'health_id',
        () => `${rnd(4)}-${rnd(4)}-${rnd(4)}`
      );

      const maskedAadhaar = aadhaar
        ? `XXXX XXXX ${aadhaar.slice(-4)}`
        : null;

      // Reuse the same profile values and contact ID in the event.
      const addressLine = str(pick(b, 'addressLine', 'address')) || null;
      const city = str(b.city) || null;
      const state = str(b.state) || null;
      const emergencyRelationship =
        str(b.emergencyRelationship) || null;
      const emergencyContactId = emergencyName ? uuid() : null;

      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO patients (
             patient_id, health_id, full_name, date_of_birth,
             gender, mobile_number, mobile_verified, email,
             address_line, city, state, postal_code,
             account_status, created_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, 1, $7,
             $8, $9, $10, $11, 'Active', $12, $12
           )`,
          [
            patientId,
            healthId,
            name,
            dob || null,
            gender || null,
            mobile,
            email || null,
            addressLine,
            city,
            state,
            pin || null,
            timestamp
          ]
        );

        await client.query(
          `INSERT INTO user_accounts (
             user_id, mobile_number, account_type,
             linked_profile_id, created_at
           )
           VALUES ($1, $2, 'Patient', $3, $4)`,
          [userId, mobile, patientId, timestamp]
        );

        await client.query(
          `INSERT INTO consent_records (
             consent_id, user_id, subject_profile_id,
             purpose, notice_version, consent_status,
             captured_at, capture_method
           )
           VALUES (
             $1, $2, $3,
             'privacy notice and terms', 'v1', 'Granted',
             $4, 'Web'
           )`,
          [uuid(), userId, patientId, timestamp]
        );

        if (emergencyName) {
          await client.query(
            `INSERT INTO patient_emergency_contacts (
               emergency_contact_id, patient_id, contact_name,
               relationship, phone_number, is_primary, created_at
             )
             VALUES ($1, $2, $3, $4, $5, 1, $6)`,
            [
              emergencyContactId,
              patientId,
              emergencyName,
              emergencyRelationship,
              emergencyPhone,
              timestamp
            ]
          );
        }

        if (aadhaar || abha) {
          const consentId = uuid();

          await client.query(
            `INSERT INTO consent_records (
               consent_id, user_id, subject_profile_id,
               purpose, notice_version, consent_status,
               captured_at, capture_method
             )
             VALUES (
               $1, $2, $3,
               'identity linking', 'v1', 'Granted',
               $4, 'Web'
             )`,
            [consentId, userId, patientId, timestamp]
          );

          // Never store the full Aadhaar number.
          // UIDAI verification is not performed here.
          await client.query(
            `INSERT INTO patient_identity_references (
               identity_reference_id, patient_id, abha_number,
               identity_document_type, masked_document_number,
               verification_status, consent_id
             )
             VALUES ($1, $2, $3, $4, $5, 'Pending', $6)`,
            [
              uuid(),
              patientId,
              abha || null,
              aadhaar ? 'Aadhaar' : null,
              maskedAadhaar,
              consentId
            ]
          );
        }

        await audit(req, {
          actor: userId,
          action: 'CREATE',
          type: 'patient',
          ref: patientId
        }, client);
      });

      // Notify the shared event system after the database transaction commits.
      await events.publish(EVENTS.PATIENT_CREATED, patientId, {
        patientId,
        healthId,
        name,
        dateOfBirth: dob || null,
        gender: gender || null,
        mobile,
        mobileVerified: 1,
        email: email || null,
        addressLine,
        city,
        state,
        postalCode: pin || null,
        accountStatus: 'Active',
        createdAt: timestamp,
        updatedAt: timestamp,
        emergencyContact: emergencyContactId
          ? {
              emergencyContactId,
              contactName: emergencyName,
              relationship: emergencyRelationship,
              phoneNumber: emergencyPhone,
              isPrimary: 1,
              createdAt: timestamp
            }
          : null
      });

      // Ask Common Clinical Service to create the first consultation.
      // Registration remains successful if that service is unavailable.
      let consultationId = null;

      try {
        const encounter = await clinical.post(
          '/internal/encounters/ensure',
          { patientId, healthId },
          { timeout: 4000 }
        );

        consultationId = encounter.ok
          ? encounter.data.consultationId
          : null;
      } catch (e) {
        console.error('Initial consultation request failed:', e.message);
      }

      const output = {
        patientId: healthId,
        healthId,
        consultationId,
        name,
        maskedAadhaar
      };

      if (key) {
        await idempotency.set(
          key,
          'patients/register',
          201,
          output
        );
      }

      return res.status(201).json(output);
    } catch (e) {
      console.error('PostgreSQL patient registration failed:', e.message);

      if (e.code === '23505') {
        return res.status(409).json({
          message: 'A record with this mobile, email, Health ID or ABHA number already exists.'
        });
      }

      return res.status(500).json({
        message: 'Unable to complete patient registration.'
      });
    }
  }

  v1.post('/auth/register', face.faceGate, registerPatient);
  v1.post('/patients/register', face.faceGate, registerPatient);
};
