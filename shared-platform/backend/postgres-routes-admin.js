const path = require('path');
const fs = require('fs');
const { str } = require('../../libs/common/validate');
const { authenticate, forbid } = require('../../libs/common/http');
const { EVENTS } = require('../../libs/common/config');
const { query, withTransaction } = require('./postgres');

module.exports = function install(v1, c) {
  const {
    now, audit, adminCtx, need, doctorByCode,
    STORAGE_DIR, events
  } = c;

  const DECISIONS = {
    start_review: {
      case: 'Under Review',
      profile: 'Under Review',
      docs: null,
      needReason: false
    },
    approve: {
      case: 'Approved',
      profile: 'Approved',
      docs: 'Verified',
      needReason: false
    },
    reject: {
      case: 'Rejected',
      profile: 'Rejected',
      docs: 'Rejected',
      needReason: true
    },
    request_info: {
      case: 'More Information Required',
      profile: 'More Information Required',
      docs: 'Needs More Information',
      needReason: true
    }
  };

  const KIND = {
    practitioner: 'DOCTOR',
    doctor: 'DOCTOR',
    facility: 'FACILITY',
    clinic: 'FACILITY'
  };

  async function queueRows(perms) {
    const rows = [];

    if (perms.has('doctor.verify')) {
      const result = await query(
        `SELECT
           c.verification_case_id AS "caseId",
           c.status,
           c.submitted_at AS "submittedAt",
           c.decision_reason AS reason,
           d.doctor_code AS id,
           d.full_name AS name,
           d.ayush_system AS sys,
           r.registration_number AS reg,
           r.council_authority AS council,
           q.degree_name AS degree,
           q.certificate_reference AS doc
         FROM verification_cases c
         JOIN doctors d
           ON d.doctor_id = c.subject_reference_id
         LEFT JOIN doctor_registrations r
           ON r.doctor_id = d.doctor_id
         LEFT JOIN doctor_qualifications q
           ON q.doctor_id = d.doctor_id
         WHERE c.subject_type = 'DOCTOR'
           AND c.status IN ('Pending', 'Under Review')`
      );

      result.rows.forEach(x => rows.push({
        kind: 'practitioner',
        id: x.id,
        caseId: x.caseId,
        name: x.name,
        status: x.status,
        detail: `${x.sys} · ${x.degree || '-'} · Reg ${x.reg || '-'} (${x.council || '-'})`,
        hasDocument: !!x.doc,
        submittedAt: x.submittedAt
      }));
    }

    if (perms.has('facility.approve')) {
      const result = await query(
        `SELECT
           c.verification_case_id AS "caseId",
           c.status,
           c.submitted_at AS "submittedAt",
           f.facility_code AS id,
           f.legal_name AS name,
           f.facility_type AS type,
           r.registration_number AS reg,
           r.document_reference AS doc
         FROM verification_cases c
         JOIN facilities f
           ON f.facility_id = c.subject_reference_id
         LEFT JOIN facility_registrations r
           ON r.facility_id = f.facility_id
         WHERE c.subject_type = 'FACILITY'
           AND c.status IN ('Pending', 'Under Review')`
      );

      result.rows.forEach(x => rows.push({
        kind: 'facility',
        id: x.id,
        caseId: x.caseId,
        name: x.name,
        status: x.status,
        detail: `${x.type || 'Facility'} · Reg ${x.reg || '-'}`,
        hasDocument: !!x.doc,
        submittedAt: x.submittedAt
      }));
    }

    return rows.sort((a, b) =>
      String(a.submittedAt).localeCompare(String(b.submittedAt))
    );
  }

  // Verification queue
  v1.get('/admin/pending', authenticate, async (req, res, next) => {
    try {
      const admin = req.user.role === 'admin'
        ? await adminCtx(req.user.userId)
        : null;

      if (
        !admin ||
        !(
          admin.perms.has('doctor.verify') ||
          admin.perms.has('facility.approve') ||
          admin.perms.has('audit.view')
        )
      ) {
        return forbid(res, 'Administrators only.');
      }

      return res.json(await queueRows(admin.perms));
    } catch (error) {
      return next(error);
    }
  });

  // Audit log
  v1.get(
    '/admin/audit',
    authenticate,
    need('audit.view'),
    async (req, res, next) => {
      try {
        const result = await query(
          `SELECT
             a.timestamp AS at,
             a.action,
             a.entity_type AS kind,
             a.entity_reference_id AS "targetId",
             a.result,
             a.reason,
             COALESCE(
               ap.full_name,
               p.full_name,
               d.full_name,
               f.legal_name,
               'System'
             ) AS by_name
           FROM audit_logs a
           LEFT JOIN user_accounts u
             ON u.user_id = a.actor_user_id
           LEFT JOIN admin_profiles ap
             ON ap.admin_id = u.linked_profile_id
             AND u.account_type = 'Admin'
           LEFT JOIN patients p
             ON p.patient_id = u.linked_profile_id
             AND u.account_type = 'Patient'
           LEFT JOIN doctors d
             ON d.doctor_id = u.linked_profile_id
             AND u.account_type = 'Doctor'
           LEFT JOIN facilities f
             ON f.facility_id = u.linked_profile_id
             AND u.account_type = 'Facility Representative'
           ORDER BY a.timestamp DESC
           LIMIT 500`
        );

        return res.json(result.rows.map(r => ({
          at: r.at,
          by: r.by_name,
          decision: r.action,
          action: r.action,
          kind: r.kind,
          targetId: r.targetId,
          result: r.result,
          reason: r.reason
        })));
      } catch (error) {
        return next(error);
      }
    }
  );

  // Sensitive registration documents
  v1.get(
    '/admin/documents/:kind/:id',
    authenticate,
    need('document.view'),
    async (req, res, next) => {
      try {
        const subject = KIND[req.params.kind];
        let entity = null;
        let reference = null;

        if (subject === 'DOCTOR') {
          const doctor = await doctorByCode(req.params.id);
          entity = doctor && doctor.doctor_id;

          if (entity) {
            const result = await query(
              `SELECT certificate_reference AS reference
               FROM doctor_qualifications
               WHERE doctor_id = $1
                 AND certificate_reference IS NOT NULL
               LIMIT 1`,
              [entity]
            );
            reference = result.rows[0]?.reference || null;
          }
        } else if (subject === 'FACILITY') {
          const result = await query(
            `SELECT facility_id
             FROM facilities
             WHERE facility_code = $1
             LIMIT 1`,
            [req.params.id]
          );

          entity = result.rows[0]?.facility_id || null;

          if (entity) {
            const document = await query(
              `SELECT document_reference AS reference
               FROM facility_registrations
               WHERE facility_id = $1
                 AND document_reference IS NOT NULL
               LIMIT 1`,
              [entity]
            );
            reference = document.rows[0]?.reference || null;
          }
        }

        const filename = reference
          ? path.basename(reference)
          : null;

        const file = filename
          ? path.join(STORAGE_DIR, filename)
          : null;

        if (
          !file ||
          !fs.existsSync(file) ||
          !fs.statSync(file).isFile()
        ) {
          return res.status(404).json({
            message: 'No document on file.'
          });
        }

        await audit(req, {
          actor: req.admin.user_id,
          action: 'VIEW_SENSITIVE',
          type: subject.toLowerCase(),
          ref: entity,
          reason: 'verification document'
        });

        return res.sendFile(file);
      } catch (error) {
        return next(error);
      }
    }
  );

  // Verification decisions
  v1.post(
    '/admin/decisions',
    authenticate,
    async (req, res, next) => {
      try {
        const admin = req.user.role === 'admin'
          ? await adminCtx(req.user.userId)
          : null;

        if (!admin) {
          return forbid(res, 'Administrators only.');
        }

        const body = req.body || {};
        const { kind, id } = body;
        const decision = String(body.decision || '');
        const reason = str(body.reason);
        const subject = KIND[kind];

        if (!subject) {
          return res.status(400).json({
            message: 'Unknown kind.'
          });
        }

        const permission = subject === 'DOCTOR'
          ? 'doctor.verify'
          : 'facility.approve';

        if (!admin.perms.has(permission)) {
          await audit(req, {
            actor: admin.user_id,
            action: decision.toUpperCase(),
            type: subject.toLowerCase(),
            ref: id,
            result: 'Denied',
            reason: permission
          });

          return forbid(
            res,
            'Your role cannot approve or reject this. Auditors can view only.'
          );
        }

        const rule = DECISIONS[decision];

        if (!rule) {
          return res.status(400).json({
            message: 'Decision must be start_review, approve, reject or request_info.'
          });
        }

        if (rule.needReason && !reason) {
          return res.status(400).json({
            message: 'Please give a reason.',
            errors: { reason: 'A reason is required' }
          });
        }

        const timestamp = now();

        const outcome = await withTransaction(async client => {
          const profileResult = subject === 'DOCTOR'
            ? await client.query(
                `SELECT doctor_id AS eid, profile_status AS st
                 FROM doctors
                 WHERE doctor_code = $1
                 FOR UPDATE`,
                [id]
              )
            : await client.query(
                `SELECT facility_id AS eid, facility_status AS st
                 FROM facilities
                 WHERE facility_code = $1
                 FOR UPDATE`,
                [id]
              );

          const profile = profileResult.rows[0];

          if (!profile) {
            return { error: 'NOT_FOUND' };
          }

          const caseResult = await client.query(
            `SELECT *
             FROM verification_cases
             WHERE subject_type = $1
               AND subject_reference_id = $2
               AND status IN ('Pending', 'Under Review')
             ORDER BY submitted_at DESC
             LIMIT 1
             FOR UPDATE`,
            [subject, profile.eid]
          );

          const verificationCase = caseResult.rows[0];

          if (!verificationCase) {
            return {
              error: 'ALREADY_DECIDED',
              status: profile.st
            };
          }

          if (
            decision === 'start_review' &&
            verificationCase.status === 'Under Review'
          ) {
            return { error: 'ALREADY_REVIEWING' };
          }

          const final = decision !== 'start_review';

          await client.query(
            `UPDATE verification_cases
             SET status = $1,
                 assigned_admin_id = $2,
                 decision_reason = COALESCE($3, decision_reason),
                 decided_at = $4
             WHERE verification_case_id = $5`,
            [
              rule.case,
              admin.admin_id,
              reason || null,
              final ? timestamp : null,
              verificationCase.verification_case_id
            ]
          );

          if (subject === 'DOCTOR') {
            await client.query(
              `UPDATE doctors
               SET profile_status = $1,
                   updated_at = $2
               WHERE doctor_id = $3`,
              [rule.profile, timestamp, profile.eid]
            );

            if (rule.docs) {
              await client.query(
                `UPDATE doctor_registrations
                 SET verification_status = $1,
                     verified_by_admin_id = $2,
                     verified_at = $3
                 WHERE doctor_id = $4`,
                [
                  rule.docs,
                  admin.admin_id,
                  timestamp,
                  profile.eid
                ]
              );

              await client.query(
                `UPDATE doctor_qualifications
                 SET verification_status = $1
                 WHERE doctor_id = $2`,
                [
                  rule.docs === 'Needs More Information'
                    ? 'Pending'
                    : rule.docs,
                  profile.eid
                ]
              );
            }

            if (decision === 'approve') {
              await client.query(
                `UPDATE facility_doctors
                 SET association_status = 'Active',
                     start_date = $1
                 WHERE doctor_reference_id = $2
                   AND association_status = 'Pending'`,
                [timestamp.slice(0, 10), profile.eid]
              );
            }

            if (decision === 'reject') {
              await client.query(
                `UPDATE facility_doctors
                 SET association_status = 'Rejected'
                 WHERE doctor_reference_id = $1
                   AND association_status = 'Pending'`,
                [profile.eid]
              );
            }
          } else {
            await client.query(
              `UPDATE facilities
               SET facility_status = $1,
                   updated_at = $2
               WHERE facility_id = $3`,
              [rule.profile, timestamp, profile.eid]
            );

            if (rule.docs) {
              await client.query(
                `UPDATE facility_registrations
                 SET verification_status = $1
                 WHERE facility_id = $2`,
                [rule.docs, profile.eid]
              );
            }
          }

          await audit(req, {
            actor: admin.user_id,
            action:
              decision === 'start_review' ? 'REVIEW' :
              decision === 'approve' ? 'APPROVE' :
              decision === 'reject' ? 'REJECT' :
              'REQUEST_INFO',
            type: subject.toLowerCase(),
            ref: profile.eid,
            reason
          }, client);

          return {
            status: rule.profile,
            caseStatus: rule.case
          };
        });

        if (outcome.error === 'NOT_FOUND') {
          return res.status(404).json({ message: 'Not found.' });
        }

        if (outcome.error === 'ALREADY_DECIDED') {
          return res.status(409).json({
            message: `Already ${outcome.status}.`
          });
        }

        if (outcome.error === 'ALREADY_REVIEWING') {
          return res.status(409).json({
            message: 'Already under review.'
          });
        }

        await events.publish(
          EVENTS.PRACTITIONER_DECIDED,
          id,
          {
            kind: subject,
            code: id,
            decision,
            status: outcome.status
          }
        );

        return res.json({
          status: outcome.status,
          caseStatus: outcome.caseStatus
        });
      } catch (error) {
        return next(error);
      }
    }
  );
};
