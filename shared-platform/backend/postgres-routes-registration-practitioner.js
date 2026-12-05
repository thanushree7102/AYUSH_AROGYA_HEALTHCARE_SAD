const {
  pick, str, isMobile, isEmail, isDate
} = require('../../libs/common/validate');
const { SYSTEM_NAMES } = require('../../libs/common/config');
const { invalid } = require('../../libs/common/http');
const { query, withTransaction } = require('./postgres');

module.exports = function install(v1, c, face) {
  const {
    qualificationId, now, rnd, uniqueCode, audit,
    checkProof, disk, dropFile, userFor, events
  } = c;

  async function registerPractitioner(req, res) {
    const file = req.file;

    try {
      const b = req.body || {};
      const name = str(pick(b, 'name', 'fullName'));
      const mobile = str(pick(b, 'mobile', 'phone'));
      const system = str(pick(b, 'system', 'ayushSystem')) || 'Ayurveda';
      const rawEmail = pick(b, 'email', 'professionalEmail');
      const email = str(rawEmail) && String(rawEmail).trim().toLowerCase();
      const regNo = str(pick(b, 'registrationNo', 'registrationNumber', 'regNo'));
      const year = str(b.graduationYear);
      const experience = str(b.experience);
      const issue = str(b.issueDate);
      const expiry = str(b.expiryDate);
      const facilityCode = str(b.facilityId);

      const errors = {};

      if (!name) errors.name = 'Full name is required';
      if (!SYSTEM_NAMES.includes(system)) {
        errors.system = 'Choose a system of medicine';
      }
      if (!isMobile(mobile)) {
        errors.mobile = 'Enter a valid 10-digit mobile number';
      }
      if (email && !isEmail(email)) {
        errors.email = 'Enter a valid email';
      }
      if (!str(b.qualification)) {
        errors.qualification = 'Qualification is required';
      }
      if (!regNo) errors.registrationNo = 'Registration number is required';
      if (!str(b.council)) {
        errors.council = 'Registering council is required';
      }

      if (
        year &&
        (!/^\d{4}$/.test(year) ||
          +year < 1950 ||
          +year > new Date().getFullYear())
      ) {
        errors.graduationYear = 'Enter a valid 4-digit year';
      }

      if (experience && !/^\d{1,2}(\.\d)?$/.test(experience)) {
        errors.experience = 'Enter years as a number';
      }

      if (issue && !isDate(issue)) {
        errors.issueDate = 'Enter a valid date';
      }
      if (expiry && !isDate(expiry)) {
        errors.expiryDate = 'Enter a valid date';
      }
      if (
        issue && expiry &&
        isDate(issue) && isDate(expiry) &&
        expiry < issue
      ) {
        errors.expiryDate = 'Expiry cannot be before the issue date';
      }
      if (b.pincode && !/^\d{6}$/.test(String(b.pincode))) {
        errors.pincode = 'Pincode must be 6 digits';
      }
      if (!file) {
        errors.certificate = 'Upload your registration certificate';
      }

      let facility = null;

      if (facilityCode) {
        const result = await query(
          'SELECT * FROM facilities WHERE facility_code = $1 LIMIT 1',
          [facilityCode]
        );

        facility = result.rows[0] || null;

        if (!facility) {
          errors.facilityId = 'No clinic / hospital has this ID';
        }
      }

      if (Object.keys(errors).length) {
        dropFile(file);
        return invalid(res, errors);
      }

      const existingUser = await userFor(mobile, 'Doctor');

      const existingDoctor = await query(
        'SELECT 1 FROM doctors WHERE mobile_number = $1 LIMIT 1',
        [mobile]
      );

      if (existingUser || existingDoctor.rowCount) {
        dropFile(file);
        return res.status(409).json({
          message: 'This mobile number is already registered.'
        });
      }

      if (email) {
        const existingEmail = await query(
          'SELECT 1 FROM doctors WHERE professional_email = $1 LIMIT 1',
          [email]
        );

        if (existingEmail.rowCount) {
          dropFile(file);
          return res.status(409).json({
            message: 'This email is already registered.'
          });
        }
      }

      const otp = await checkProof(mobile, b.otp);

      if (!otp.ok) {
        dropFile(file);
        return res.status(otp.status).json({
          message: otp.message,
          errors: { otp: otp.message }
        });
      }

      const doctorId = uuid();
      const userId = uuid();
      const timestamp = now();

      const doctorCode = await uniqueCode(
        'DR-',
        'doctors',
        'doctor_code',
        () => `${rnd(4)}-${rnd(4)}`
      );

      const specializations = [
        ...new Set(
          String(b.specializations || '')
            .split(',')
            .map(s => s.trim())
            .filter(Boolean)
        )
      ];
const qualificationId = uuid();
const registrationId = uuid();

const specializationRows = specializations.map(s => ({
  doctor_specialization_id: uuid(),
  specialization_name: s
}));

      await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO user_accounts (
             user_id, mobile_number, account_type,
             linked_profile_id, created_at
           )
           VALUES ($1, $2, 'Doctor', $3, $4)`,
          [userId, mobile, doctorId, timestamp]
        );

        await client.query(
          `INSERT INTO doctors (
             doctor_id, doctor_code, full_name, mobile_number,
             professional_email, address_line, city, state,
             ayush_system, experience_years, languages,
             profile_status, created_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, 'Submitted', $12, $12
           )`,
          [
            doctorId,
            doctorCode,
            name,
            mobile,
            email || null,
            str(b.addressLine) || null,
            str(b.city) || null,
            str(b.state) || null,
            system,
            experience ? Number(experience) : null,
            str(b.languages) || null,
            timestamp
          ]
        );

        await client.query(
          `INSERT INTO doctor_qualifications (
             qualification_id, doctor_id, degree_name,
             institution_name, university_name,
             graduation_year, certificate_reference
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            uuid(),
            doctorId,
            str(b.qualification),
            str(b.institution) || null,
            str(b.university) || null,
            year ? Number(year) : null,
            file.filename
          ]
        );

        await client.query(
          `INSERT INTO doctor_registrations (
             registration_id, doctor_id, registration_number,
             council_authority, registration_category,
             issue_date, expiry_date
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7)`,
          [
            uuid(),
            doctorId,
            regNo,
            str(b.council),
            system,
            issue || null,
            expiry || null
          ]
        );

        for (const specialization of specializations) {
          await client.query(
            `INSERT INTO doctor_specializations (
               doctor_specialization_id, doctor_id, specialization_name
             )
             VALUES ($1, $2, $3)`,
            [uuid(), doctorId, specialization]
          );
        }

        if (facility) {
          await client.query(
            `INSERT INTO facility_doctors (
               facility_doctor_id, facility_id,
               doctor_reference_id, association_type,
               association_status
             )
             VALUES ($1, $2, $3, 'Other', 'Pending')`,
            [uuid(), facility.facility_id, doctorId]
          );
        }

        await client.query(
          `INSERT INTO verification_cases (
             verification_case_id, subject_type,
             subject_reference_id, verification_type,
             status, submitted_at
           )
           VALUES ($1, 'DOCTOR', $2, 'Professional registration', 'Pending', $3)`,
          [uuid(), doctorId, timestamp]
        );

        await audit(req, {
          actor: userId,
          action: 'CREATE',
          type: 'doctor',
          ref: doctorId
        }, client);
      });

      return res.status(201).json({
        id: doctorCode,
        doctorId: doctorCode,
        status: 'Submitted',
        needsApproval: true,
        idLabel: 'Doctor ID',
        message: 'Submitted for admin verification.'
      });
    } catch (e) {
      console.error('PostgreSQL practitioner registration failed:', e.message);

      if (file) dropFile(file);

      if (e.code === '23505') {
        return res.status(409).json({
          message: 'This mobile number, email or registration record is already registered.'
        });
      }

      return res.status(500).json({
        message: 'Unable to complete practitioner registration.'
      });
    }
  }

  v1.post(
    '/auth/register/practitioner',
    disk.single('certificate'),
    face.faceGate,
    registerPractitioner
  );
};
