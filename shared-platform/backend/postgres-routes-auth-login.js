const { isMobile } = require('../../libs/common/validate');
const { ACCOUNT_TYPE } = require('../../libs/common/config');
const { query } = require('./postgres');

module.exports = function install(v1, c, face) {
  const {
    now, audit, checkOtp, otpStore, userFor,
    liveDoctor, adminCtx, issueAccessToken, ACCESS_TTL
  } = c;

  // Login using OTP or face + OTP.
  v1.post('/auth/login', async (req, res) => {
    try {
      const { mobile, otp, faceToken } = req.body || {};
      const want = String((req.body || {}).role || 'patient').toLowerCase();
      const type = ACCOUNT_TYPE[want];

      if (!type) {
        return res.status(400).json({ message: 'Unknown role.' });
      }

      if (!isMobile(mobile)) {
        return res.status(400).json({
          message: 'Enter a valid 10-digit mobile number.'
        });
      }

      const user = await userFor(mobile, type);

      const byFace = !!faceToken &&
        await face.peekFaceLogin(faceToken, mobile);

      if (faceToken && !byFace) {
        return res.status(401).json({
          message: 'The face check expired. Please scan your face again.'
        });
      }

      let otpResult;

      if (
        byFace &&
        !otp &&
        user &&
        Date.now() - Date.parse(user.created_at) < 120000 &&
        otpStore.useProof(mobile)
      ) {
        otpResult = { ok: true };
      } else {
        otpResult = await checkOtp(
          mobile,
          otp,
          user ? user.user_id : null
        );
      }

      if (!otpResult.ok) {
        await audit(req, {
          actor: user && user.user_id,
          action: 'LOGIN',
          type: 'user',
          result: 'Failure',
          reason: faceToken ? 'face + otp' : 'otp'
        });

        return res.status(otpResult.status).json({
          message: otpResult.message
        });
      }

      if (byFace) {
        const consumed = await face.consumeFaceLogin(faceToken, mobile);

        if (!consumed) {
          return res.status(401).json({
            message: 'The face check expired. Please scan your face again.'
          });
        }
      }

      const fail = async (status, message) => {
        await audit(req, {
          actor: user && user.user_id,
          action: 'LOGIN',
          type: 'user',
          ref: user && user.user_id,
          result: 'Denied',
          reason: message
        });

        return res.status(status).json({ message });
      };

      if (!user) {
        return await fail(404, 'No account found for this number and role.');
      }

      if (user.account_status !== 'Active') {
        return await fail(
          403,
          `This account is ${user.account_status.toLowerCase()}. Contact the administrator.`
        );
      }

      const statusMsg = async (status, kind) => {
        if (['Submitted', 'Under Review', 'Draft'].includes(status)) {
          return 'Your registration is waiting for admin approval.';
        }

        if (status === 'More Information Required') {
          const result = await query(
            `SELECT decision_reason AS reason
               FROM verification_cases
              WHERE subject_reference_id = $1
                AND subject_type = $2
              ORDER BY submitted_at DESC
              LIMIT 1`,
            [user.linked_profile_id, kind]
          );

          const reason = result.rows[0] && result.rows[0].reason;

          return `The administrator needs more information: ${
            reason || 'please contact the administrator.'
          }`;
        }

        if (status === 'Rejected') {
          return 'Your registration was rejected. Contact the administrator.';
        }

        if (status === 'Suspended' || status === 'Expired') {
          return `Your registration is ${status.toLowerCase()}. Contact the administrator.`;
        }

        return null;
      };

      let output;

      if (type === 'Patient') {
        const result = await query(
          'SELECT * FROM patients WHERE patient_id = $1',
          [user.linked_profile_id]
        );

        const patient = result.rows[0];

        if (
          !patient ||
          !['Active', 'Contact Verified'].includes(patient.account_status)
        ) {
          return await fail(403, 'This record is not active.');
        }

        output = {
          role: 'patient',
          name: patient.full_name,
          healthId: patient.health_id
        };
      } else if (type === 'Doctor') {
        const result = await query(
          'SELECT * FROM doctors WHERE doctor_id = $1',
          [user.linked_profile_id]
        );

        const doctor = result.rows[0];

        if (!liveDoctor(doctor)) {
          return await fail(
            403,
            await statusMsg(doctor && doctor.profile_status, 'DOCTOR') ||
              'Not allowed.'
          );
        }

        output = {
          role: 'practitioner',
          name: doctor.full_name,
          doctorId: doctor.doctor_code,
          system: doctor.ayush_system
        };
      } else if (type === 'Facility Representative') {
        const result = await query(
          'SELECT * FROM facilities WHERE facility_id = $1',
          [user.linked_profile_id]
        );

        const facility = result.rows[0];

        if (!facility || !['Approved', 'Active'].includes(facility.facility_status)) {
          return await fail(
            403,
            await statusMsg(facility && facility.facility_status, 'FACILITY') ||
              'Not allowed.'
          );
        }

        output = {
          role: 'facility',
          name: facility.display_name || facility.legal_name,
          facilityId: facility.facility_code
        };
      } else {
        const result = await query(
          'SELECT * FROM admin_profiles WHERE admin_id = $1',
          [user.linked_profile_id]
        );

        const admin = result.rows[0];

        if (!admin || admin.admin_status !== 'Active') {
          return await fail(403, 'This staff account is not active.');
        }

        const context = await adminCtx(user.user_id);

        if (!context) {
          return await fail(403, 'This staff account is not active.');
        }

        output = {
          role: 'admin',
          name: admin.full_name,
          adminId: admin.admin_code,
          adminType: context.roles[0] || 'Admin',
          permissions: [...context.perms]
        };
      }

      await query(
        'UPDATE user_accounts SET last_login_at = $1 WHERE user_id = $2',
        [now(), user.user_id]
      );

      await audit(req, {
        actor: user.user_id,
        action: 'LOGIN',
        type: 'user',
        ref: user.user_id,
        reason: byFace ? 'face + otp' : 'otp'
      });

      const faceProfile = await face.profileFor(mobile);

      return res.json({
        ...output,
        mobile,
        method: byFace ? 'face + otp' : 'otp',
        faceRegistered: !!faceProfile,
        token: issueAccessToken(user),
        expiresIn: ACCESS_TTL
      });
    } catch (e) {
      console.error('PostgreSQL login failed:', e.message);
      return res.status(500).json({
        message: 'Unable to sign in. Please try again.'
      });
    }
  });
};
