const {
  pick, str, arr, isMobile, isEmail, isDate
} = require('../../libs/common/validate');
const { SYSTEM_NAMES } = require('../../libs/common/config');
const { query, withTransaction } = require('./postgres');

const OWNERSHIP = [
  'Government', 'Private', 'Trust', 'Society', 'Other'
];

module.exports = function install(v1, c, face) {
  const {
    uuid, now, rnd, uniqueCode, audit,
    checkProof, disk, dropFile, userFor
  } = c;

  async function registerFacility(req, res) {
    const file = req.file;

    try {
      const b = req.body || {};
      const name = str(pick(b, 'name', 'facilityName'));
      const mobile = str(pick(b, 'mobile', 'phone'));
      const email = str(b.email) && String(b.email).trim().toLowerCase();
      const systems = arr(b.systems).filter(
        system => SYSTEM_NAMES.includes(system)
      );
      const year = str(b.establishmentYear);
      const issue = str(b.issueDate);
      const expiry = str(b.expiryDate);
      const regNo = str(
        pick(b, 'licenceNo', 'registrationNo', 'registrationNumber')
      );

      const errors = {};

      if (!name) errors.name = 'Facility name is required';
      if (!isMobile(mobile)) {
        errors.mobile = 'Enter a valid 10-digit mobile number';
      }
      if (email && !isEmail(email)) {
        errors.email = 'Enter a valid email';
      }
      if (!str(b.facilityType)) {
        errors.facilityType = 'Choose a facility type';
      }
      if (b.ownershipType && !OWNERSHIP.includes(b.ownershipType)) {
        errors.ownershipType = 'Choose one of the listed options';
      }
      if (
        year &&
        (!/^\d{4}$/.test(year) ||
          +year < 1800 ||
          +year > new Date().getFullYear())
      ) {
        errors.establishmentYear = 'Enter a valid 4-digit year';
      }
      if (!systems.length) {
        errors.systems = 'Choose at least one system';
      }
      if (!regNo) {
        errors.licenceNo = 'Licence / registration number is required';
      }
      if (!str(pick(b, 'address', 'addressLine'))) {
        errors.address = 'Address is required';
      }
      if (b.pincode && !/^\d{6}$/.test(String(b.pincode))) {
        errors.pincode = 'Pincode must be 6 digits';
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
      if (!file) {
        errors.certificate = 'Upload the licence document';
      }

      if (Object.keys(errors).length) {
        dropFile(file);
        return res.status(400).json({
          message: 'Please check the highlighted fields.',
          errors
        });
      }

      const existingUser = await userFor(
        mobile,
        'Facility Representative'
      );

      if (existingUser) {
        dropFile(file);
        return res.status(409).json({
          message: 'This mobile number is already registered.'
        });
      }

      const otp = await checkProof(mobile, b.otp);

      if (!otp.ok) {
        dropFile(file);
        return res.status(otp.status).json({
          message: otp.message,
          errors: { otp: otp.message }
        });
      }

      const facilityId = uuid();
      const userId = uuid();
      const timestamp = now();

      const facilityCode = await uniqueCode(
        'F-',
        'facilities',
        'facility_code',
        () => rnd(4)
      );

      const address = str(pick(b, 'address', 'addressLine'));
      const infrastructure = arr(b.infrastructure);

      await withTransaction(async client => {
        await client.query(
          `INSERT INTO user_accounts (
             user_id, mobile_number, account_type,
             linked_profile_id, created_at
           )
           VALUES ($1, $2, 'Facility Representative', $3, $4)`,
          [userId, mobile, facilityId, timestamp]
        );

        await client.query(
          `INSERT INTO facilities (
             facility_id, facility_code, legal_name, display_name,
             facility_type, ownership_type, establishment_year,
             description, official_phone, official_email, website,
             facility_status, created_at, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8, $9, $10, $11, 'Submitted', $12, $12
           )`,
          [
            facilityId,
            facilityCode,
            name,
            str(b.displayName) || name,
            str(b.facilityType),
            str(b.ownershipType) || null,
            year ? Number(year) : null,
            str(b.description) || null,
            mobile,
            email || null,
            str(b.website) || null,
            timestamp
          ]
        );

        await client.query(
          `INSERT INTO facility_addresses (
             facility_address_id, facility_id, address_line,
             city, district, state, postal_code, is_primary
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
          [
            uuid(),
            facilityId,
            address,
            str(b.city) || null,
            str(b.district) || null,
            str(b.state) || null,
            str(b.pincode) || null
          ]
        );

        await client.query(
          `INSERT INTO facility_registrations (
             facility_registration_id, facility_id,
             registration_number, registration_authority,
             registration_type, issue_date, expiry_date,
             document_reference
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            uuid(),
            facilityId,
            regNo,
            str(b.authority) || null,
            str(b.registrationType) || null,
            issue || null,
            expiry || null,
            file.filename
          ]
        );

        for (const system of systems) {
          await client.query(
            `INSERT INTO facility_services (
               facility_service_id, facility_id,
               ayush_system, service_name
             )
             VALUES ($1, $2, $3, $4)`,
            [
              uuid(),
              facilityId,
              system,
              `${system} consultation`
            ]
          );
        }

        for (const item of infrastructure) {
          await client.query(
            `INSERT INTO facility_infrastructure (
               infrastructure_id, facility_id,
               item_type, is_available
             )
             VALUES ($1, $2, $3, 1)`,
            [uuid(), facilityId, String(item)]
          );
        }

        await client.query(
          `INSERT INTO verification_cases (
             verification_case_id, subject_type,
             subject_reference_id, verification_type,
             status, submitted_at
           )
           VALUES ($1, 'FACILITY', $2, 'Facility licence', 'Pending', $3)`,
          [uuid(), facilityId, timestamp]
        );

        await audit(req, {
          actor: userId,
          action: 'CREATE',
          type: 'facility',
          ref: facilityId
        }, client);
      });

      return res.status(201).json({
        id: facilityCode,
        facilityId: facilityCode,
        status: 'Submitted',
        needsApproval: true,
        idLabel: 'Facility ID (share it with your doctors)',
        message: 'Submitted for admin verification.'
      });
    } catch (error) {
      console.error(
        'PostgreSQL facility registration failed:',
        error.message
      );

      if (file) dropFile(file);

      if (error.code === '23505') {
        return res.status(409).json({
          message: 'This mobile number or facility registration is already registered.'
        });
      }

      return res.status(500).json({
        message: 'Unable to complete facility registration.'
      });
    }
  }

  v1.post(
    '/auth/register/facility',
    disk.single('certificate'),
    face.faceGate,
    registerFacility
  );
};
