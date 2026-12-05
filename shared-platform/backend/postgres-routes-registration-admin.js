const {
  pick, str, isMobile, isEmail
} = require('../../libs/common/validate');
const { invalid } = require('../../libs/common/http');
const { query, withTransaction } = require('./postgres');

const SELF_ASSIGNABLE_ROLES = [
  'Doctor Verification Admin',
  'Facility Verification Admin',
  'Patient Support Admin',
  'Auditor'
];

module.exports = function install(v1, c, face) {
  const {
    uuid, now, rnd, uniqueCode, audit,
    checkProof, userFor
  } = c;

  const ADMIN_INVITE =
    process.env.ADMIN_INVITE || 'AYUSH-ADMIN-2026';

  async function registerAdmin(req, res) {
    try {
      const b = req.body || {};

      if (
        pick(b, 'inviteCode', 'invite', 'code') !== ADMIN_INVITE
      ) {
        return res.status(403).json({
          message: 'Invalid admin invite code.',
          errors: { inviteCode: 'Invalid invite code' }
        });
      }

      const name = str(pick(b, 'name', 'fullName'));
      const mobile = str(pick(b, 'mobile', 'phone'));
      const email =
        str(b.email) && String(b.email).trim().toLowerCase();

      const roleName =
        str(pick(b, 'adminType', 'role')) || 'Auditor';

      const errors = {};

      if (!name) errors.name = 'Full name is required';

      if (!isMobile(mobile)) {
        errors.mobile = 'Enter a valid 10-digit mobile number';
      }

      if (!isEmail(email)) {
        errors.email = 'Enter your official email';
      }

      const roleResult = await query(
        'SELECT role_id FROM roles WHERE role_name = $1 LIMIT 1',
        [roleName]
      );

      const roleRow = roleResult.rows[0] || null;

      if (
        !roleRow ||
        !SELF_ASSIGNABLE_ROLES.includes(roleName)
      ) {
        errors.adminType =
          'Choose one of the staff roles (Super Admin cannot be self-assigned)';
      }

      if (Object.keys(errors).length) {
        return invalid(res, errors);
      }

      const existingUser = await userFor(mobile, 'Admin');

      if (existingUser) {
        return res.status(409).json({
          message: 'This mobile number is already registered.'
        });
      }

      const existingEmail = await query(
        'SELECT 1 FROM admin_profiles WHERE official_email = $1 LIMIT 1',
        [email]
      );

      if (existingEmail.rowCount) {
        return res.status(409).json({
          message: 'This email is already registered.'
        });
      }

      const otp = await checkProof(mobile, b.otp);

      if (!otp.ok) {
        return res.status(otp.status).json({
          message: otp.message,
          errors: { otp: otp.message }
        });
      }

      const userId = uuid();
      const adminId = uuid();
      const timestamp = now();

      const adminCode = await uniqueCode(
        'A-',
        'admin_profiles',
        'admin_code',
        () => rnd(4)
      );

      await withTransaction(async client => {
        await client.query(
          `INSERT INTO user_accounts (
             user_id, mobile_number, account_type,
             linked_profile_id, created_at
           )
           VALUES ($1, $2, 'Admin', $3, $4)`,
          [userId, mobile, adminId, timestamp]
        );

        await client.query(
          `INSERT INTO admin_profiles (
             admin_id, admin_code, user_id, full_name,
             official_email, work_phone, department,
             designation, activation_date
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
          [
            adminId,
            adminCode,
            userId,
            name,
            email,
            mobile,
            str(b.department) || null,
            str(b.designation) || null,
            timestamp.slice(0, 10)
          ]
        );

        await client.query(
          `INSERT INTO user_role_assignments (
             user_role_id, user_id, role_id, assigned_at
           )
           VALUES ($1, $2, $3, $4)`,
          [uuid(), userId, roleRow.role_id, timestamp]
        );

        await audit(req, {
          actor: userId,
          action: 'CREATE',
          type: 'admin',
          ref: adminId,
          reason: `role ${roleName}`
        }, client);
      });

      return res.status(201).json({
        id: adminCode,
        adminId: adminCode,
        role: roleName,
        status: 'created',
        message: 'Staff account created.',
        idLabel: 'Admin ID'
      });
    } catch (error) {
      console.error(
        'PostgreSQL admin registration failed:',
        error.message
      );

      if (error.code === '23505') {
        return res.status(409).json({
          message: 'This mobile number or email is already registered.'
        });
      }

      return res.status(500).json({
        message: 'Unable to complete admin registration.'
      });
    }
  }

  v1.post(
    '/auth/register/admin',
    face.faceGate,
    registerAdmin
  );
};
