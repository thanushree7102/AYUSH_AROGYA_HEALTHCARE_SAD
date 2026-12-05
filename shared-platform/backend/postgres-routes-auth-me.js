const { authenticate } = require('../../libs/common/http');
const { query } = require('./postgres');

module.exports = function install(v1, c, face) {
  const { audit } = c;

  v1.get('/me', authenticate, async (req, res) => {
    try {
      const result = await query(
        'SELECT * FROM user_accounts WHERE user_id = $1',
        [req.user.userId]
      );

      const user = result.rows[0];

      if (!user || user.account_status !== 'Active') {
        return res.status(403).json({
          message: 'This account is not active.'
        });
      }

      const [faceProfile, otherRoles] = await Promise.all([
        user.mobile_number
          ? face.profileFor(user.mobile_number)
          : Promise.resolve(null),
        query(
          `SELECT account_type
             FROM user_accounts
            WHERE mobile_number = $1
              AND user_id <> $2`,
          [user.mobile_number, user.user_id]
        )
      ]);

      const base = {
        role: face.ROLE_OF[user.account_type],
        mobile: user.mobile_number,
        faceRegistered: !!faceProfile,
        lastLogin: user.last_login_at,
        otherRoles: otherRoles.rows
          .map(row => face.ROLE_OF[row.account_type])
          .filter(Boolean)
      };

      await audit(req, {
        actor: user.user_id,
        action: 'VIEW',
        type: 'own details',
        ref: user.user_id
      });

      if (user.account_type === 'Patient') {
        const pResult = await query(
          'SELECT * FROM patients WHERE patient_id = $1',
          [user.linked_profile_id]
        );

        const p = pResult.rows[0];

        if (!p) {
          return res.status(404).json({
            message: 'Patient profile not found.'
          });
        }

        const [identity, emergency, records] = await Promise.all([
          query(
            `SELECT masked_document_number, abha_number
               FROM patient_identity_references
              WHERE patient_id = $1
              LIMIT 1`,
            [p.patient_id]
          ),
          query(
            `SELECT contact_name, phone_number
               FROM patient_emergency_contacts
              WHERE patient_id = $1
              LIMIT 1`,
            [p.patient_id]
          ),
          query(
            `SELECT COUNT(*)::integer AS count
               FROM audit_logs
              WHERE action = 'RECORD_SAVED'
                AND entity_reference_id = $1`,
            [p.patient_id]
          )
        ]);

        const identityRow = identity.rows[0] || {};
        const emergencyRow = emergency.rows[0];

        return res.json({
          ...base,
          name: p.full_name,
          code: p.health_id,
          codeLabel: 'Health Record ID',
          details: {
            'Date of birth': p.date_of_birth,
            Gender: p.gender,
            Email: p.email,
            Address: p.address_line,
            City: p.city,
            State: p.state,
            Pincode: p.postal_code,
            'Aadhaar (masked)': identityRow.masked_document_number,
            'ABHA number': identityRow.abha_number,
            'Emergency contact': emergencyRow
              ? `${emergencyRow.contact_name} (${emergencyRow.phone_number})`
              : undefined,
            'Records saved': records.rows[0].count
          }
        });
      }

      if (user.account_type === 'Doctor') {
        const dResult = await query(
          'SELECT * FROM doctors WHERE doctor_id = $1',
          [user.linked_profile_id]
        );

        const d = dResult.rows[0];

        if (!d) {
          return res.status(404).json({
            message: 'Practitioner profile not found.'
          });
        }

        const [registration, qualifications] = await Promise.all([
          query(
            `SELECT registration_number, council_authority
               FROM doctor_registrations
              WHERE doctor_id = $1
              LIMIT 1`,
            [d.doctor_id]
          ),
          query(
            `SELECT degree_name
               FROM doctor_qualifications
              WHERE doctor_id = $1`,
            [d.doctor_id]
          )
        ]);

        const reg = registration.rows[0] || {};

        return res.json({
          ...base,
          name: d.full_name,
          code: d.doctor_code,
          codeLabel: 'Doctor ID',
          details: {
            'System of medicine': d.ayush_system,
            Qualification: qualifications.rows
              .map(row => row.degree_name)
              .filter(Boolean)
              .join(', '),
            'Council registration': reg.registration_number,
            Council: reg.council_authority,
            Status: d.profile_status,
            Email: d.professional_email,
            City: d.city,
            State: d.state,
            Languages: d.languages,
            'Experience (years)': d.experience_years
          }
        });
      }

      if (user.account_type === 'Facility Representative') {
        const fResult = await query(
          'SELECT * FROM facilities WHERE facility_id = $1',
          [user.linked_profile_id]
        );

        const f = fResult.rows[0];

        if (!f) {
          return res.status(404).json({
            message: 'Facility profile not found.'
          });
        }

        const [address, registration, services] = await Promise.all([
          query(
            `SELECT address_line, city, state
               FROM facility_addresses
              WHERE facility_id = $1
              LIMIT 1`,
            [f.facility_id]
          ),
          query(
            `SELECT registration_number
               FROM facility_registrations
              WHERE facility_id = $1
              LIMIT 1`,
            [f.facility_id]
          ),
          query(
            `SELECT DISTINCT ayush_system
               FROM facility_services
              WHERE facility_id = $1`,
            [f.facility_id]
          )
        ]);

        const a = address.rows[0] || {};
        const reg = registration.rows[0] || {};

        return res.json({
          ...base,
          name: f.display_name || f.legal_name,
          code: f.facility_code,
          codeLabel: 'Facility ID',
          details: {
            'Legal name': f.legal_name,
            Type: f.facility_type,
            Ownership: f.ownership_type,
            Licence: reg.registration_number,
            Status: f.facility_status,
            Address: a.address_line,
            City: a.city,
            State: a.state,
            Email: f.official_email,
            Phone: f.official_phone,
            Systems: services.rows
              .map(row => row.ayush_system)
              .join(', ')
          }
        });
      }

      if (user.account_type === 'Admin') {
        const aResult = await query(
          'SELECT * FROM admin_profiles WHERE admin_id = $1',
          [user.linked_profile_id]
        );

        const a = aResult.rows[0];

        if (!a) {
          return res.status(404).json({
            message: 'Admin profile not found.'
          });
        }

        const roles = await query(
          `SELECT r.role_name
             FROM user_role_assignments x
             JOIN roles r ON r.role_id = x.role_id
            WHERE x.user_id = $1`,
          [user.user_id]
        );

        return res.json({
          ...base,
          name: a.full_name,
          code: a.admin_code,
          codeLabel: 'Admin ID',
          details: {
            Role: roles.rows.map(row => row.role_name).join(', '),
            Designation: a.designation,
            Department: a.department,
            'Official email': a.official_email
          }
        });
      }

      return res.status(403).json({
        message: 'Unsupported account type.'
      });
    } catch (e) {
      console.error('PostgreSQL /me failed:', e.message);
      return res.status(500).json({
        message: 'Unable to load your profile.'
      });
    }
  });
};
