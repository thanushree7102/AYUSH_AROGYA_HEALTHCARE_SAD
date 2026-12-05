'use strict';

// PostgreSQL implementation of Shared Platform face authentication.
// Original SQLite face.js is deliberately left unchanged.

const fs = require('fs');
const security = require('../../libs/common/security');
const { bool } = require('../../libs/common/validate');
const { ROLE_OF } = require('../../libs/common/config');
const c = require('./postgres-context');

const {
  query,
  withTransaction,
  uuid,
  now,
  checkOtp,
  audit
} = c;

const THRESHOLD = Number(process.env.FACE_THRESHOLD || 0.5);
const MAX_FAILS = 5;
const LOCK_MINUTES = 15;
const REQUIRED = process.env.FACE_REQUIRED !== '0';
const TOKEN_TTL = 10 * 60;

const usedTokens = new Map();

function markUsed(payload) {
  usedTokens.set(payload.n, payload.exp);
  for (const [key, expiry] of usedTokens) {
    if (expiry < Date.now() / 1000) usedTokens.delete(key);
  }
}

function validTemplate(d) {
  return Array.isArray(d) &&
    d.length === 128 &&
    d.every(x => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) < 5) &&
    d.some(x => Math.abs(x) > 1e-4);
}

function distance(a, b) {
  return Math.sqrt(a.reduce((sum, x, i) => sum + (x - b[i]) ** 2, 0));
}

async function accountsFor(mobile) {
  const r = await query(
    'SELECT * FROM user_accounts WHERE mobile_number = $1 ORDER BY created_at DESC',
    [mobile]
  );
  return r.rows;
}

async function profileFor(mobile) {
  const r = await query(
    'SELECT * FROM face_profiles WHERE mobile_number = $1 LIMIT 1',
    [mobile]
  );
  return r.rows[0] || null;
}

async function locked(mobile) {
  const since = new Date(Date.now() - LOCK_MINUTES * 60000).toISOString();

  const r = await query(
    `SELECT
       COUNT(*) FILTER (
         WHERE outcome = 'Failed'
           AND created_at > $2
           AND created_at > COALESCE(
             (SELECT MAX(created_at)
                FROM face_attempts
               WHERE mobile_number = $1
                 AND outcome = 'Passed'),
             ''
           )
       )::int AS fails
     FROM face_attempts
     WHERE mobile_number = $1`,
    [mobile, since]
  );

  const fails = Number(r.rows[0]?.fails || 0);
  return { fails, locked: fails >= MAX_FAILS };
}

async function recordBiometric(mobile, status, purpose, consentId = null, db = query) {
  const run = typeof db === 'function' ? db : db.query.bind(db);

  const accounts = await run(
    'SELECT user_id FROM user_accounts WHERE mobile_number = $1 ORDER BY created_at DESC LIMIT 1',
    [mobile]
  );

  const userId = accounts.rows[0]?.user_id;
  if (!userId) return;

  await run(
    `INSERT INTO biometric_verifications
      (biometric_verification_id, user_id, biometric_type, purpose,
       provider_or_device_reference, verification_status, consent_id, verified_at)
     VALUES ($1, $2, 'FACE', $3, $4, $5, $6, $7)`,
    [
      uuid(),
      userId,
      purpose,
      'browser face-api.js (128-d template)',
      status,
      consentId,
      now()
    ]
  );
}

async function saveProfile(mobile, sealed, liveness, userId) {
  const consentId = uuid();
  const timestamp = now();

  await withTransaction(async client => {
    await client.query(
      `INSERT INTO consent_records
        (consent_id, user_id, subject_profile_id, purpose,
         notice_version, consent_status, captured_at, capture_method)
       VALUES ($1, $2, NULL, 'face recognition', 'v1', 'Granted', $3, 'Web')`,
      [consentId, userId, timestamp]
    );

    await client.query(
      `INSERT INTO face_profiles
        (face_id, mobile_number, template_enc, liveness_checked, consent_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [uuid(), mobile, sealed, liveness ? 1 : 0, consentId, timestamp]
    );

    await recordBiometric(mobile, 'Passed', 'Enrolment', consentId, client);
  });
}

module.exports = function install(v1, { checkOtp: suppliedCheckOtp, audit: suppliedAudit, isMobile }) {
  const check = suppliedCheckOtp || checkOtp;
  const writeAudit = suppliedAudit || audit;

  // Face status
  v1.post('/face/status', async (req, res, next) => {
    try {
      const mobile = String((req.body || {}).mobile || '');
      if (!isMobile(mobile)) {
        return res.status(400).json({ message: 'Enter a valid 10-digit mobile number.' });
      }

      const [profile, accounts] = await Promise.all([
        profileFor(mobile),
        accountsFor(mobile)
      ]);

      return res.json({
        faceRegistered: !!profile,
        accounts: [...new Set(
          accounts
            .filter(a => a.account_status === 'Active')
            .map(a => ROLE_OF[a.account_type])
            .filter(Boolean)
        )]
      });
    } catch (err) {
      next(err);
    }
  });

  // Face enrolment
  v1.post('/face/enroll', async (req, res, next) => {
    try {
      const b = req.body || {};
      const mobile = String(b.mobile || '');

      if (!isMobile(mobile)) {
        return res.status(400).json({ message: 'Enter a valid 10-digit mobile number.' });
      }
      if (!bool(b.consent)) {
        return res.status(400).json({ message: 'Please agree to face recognition first.' });
      }
      if (b.liveness !== true) {
        return res.status(400).json({
          message: 'The liveness check did not pass. Please try the face step again.',
          errors: { liveness: 'Liveness check required' }
        });
      }
      if (!validTemplate(b.descriptor)) {
        return res.status(400).json({ message: 'The face could not be read. Please try again in good light.' });
      }

      if (await profileFor(mobile)) {
        return res.status(409).json({
          message: 'A face is already registered for this number. Use "Scan my face" to continue.'
        });
      }

      const otp = await check(mobile, b.otp);
      if (!otp.ok) {
        return res.status(otp.status).json({ message: otp.message });
      }

      const sealed = security.seal(b.descriptor);
      const existing = (await accountsFor(mobile))[0];

      if (existing) {
        await saveProfile(mobile, sealed, true, existing.user_id);
        await writeAudit(req, {
          actor: existing.user_id,
          action: 'FACE_ENROLLED',
          type: 'user',
          ref: existing.user_id
        });

        return res.status(201).json({
          faceToken: security.sign({ k: 'verify', m: mobile }, TOKEN_TTL),
          attached: true
        });
      }

      const tokenId = uuid();

      await query(
        `INSERT INTO face_pending
          (token_id, mobile_number, template_enc, liveness_checked, expires_at)
         VALUES ($1, $2, $3, 1, $4)`,
        [
          tokenId,
          mobile,
          sealed,
          new Date(Date.now() + TOKEN_TTL * 1000).toISOString()
        ]
      );

      return res.status(201).json({
        faceToken: security.sign({ k: 'enroll', m: mobile, t: tokenId }, TOKEN_TTL),
        attached: false
      });
    } catch (err) {
      next(err);
    }
  });

  // Face verification
  v1.post('/face/verify', async (req, res, next) => {
    try {
      const b = req.body || {};
      const mobile = String(b.mobile || '');

      if (!isMobile(mobile)) {
        return res.status(400).json({ message: 'Enter a valid 10-digit mobile number.' });
      }
      if (!validTemplate(b.descriptor)) {
        return res.status(400).json({ message: 'The face could not be read. Please try again in good light.' });
      }
      if (b.liveness !== true) {
        return res.status(400).json({
          message: 'The liveness check did not pass. Please try again.',
          errors: { liveness: 'Liveness check required' }
        });
      }

      const profile = await profileFor(mobile);
      if (!profile) {
        return res.status(404).json({ message: 'No face is registered for this number.' });
      }

      const lock = await locked(mobile);
      if (lock.locked) {
        return res.status(429).json({
          message: `Too many face attempts. Use the OTP option, or try again in ${LOCK_MINUTES} minutes.`
        });
      }

      const stored = security.open(profile.template_enc);
      const d = distance(stored, b.descriptor);
      const ok = d <= THRESHOLD;

      await withTransaction(async client => {
        await client.query(
          `INSERT INTO face_attempts
            (attempt_id, mobile_number, outcome, distance, created_at)
           VALUES ($1, $2, $3, $4, $5)`,
          [uuid(), mobile, ok ? 'Passed' : 'Failed', d, now()]
        );

        await recordBiometric(mobile, ok ? 'Passed' : 'Failed', 'Sign-in', null, client);
      });

      if (!ok) {
        await writeAudit(req, {
          action: 'FACE_VERIFY',
          type: 'user',
          result: 'Failure',
          reason: 'no match'
        });

        return res.status(401).json({
          message: 'This face does not match the one registered for this number.',
          attemptsLeft: Math.max(0, MAX_FAILS - lock.fails - 1)
        });
      }

      return res.json({
        ok: true,
        faceToken: security.sign({ k: 'verify', m: mobile }, TOKEN_TTL)
      });
    } catch (err) {
      next(err);
    }
  });

  // Registration gate
  function faceGate(req, res, next) {
    const mobile = String((req.body || {}).mobile || '');
    const payload = security.verify(req.get('X-Face-Token'));

    const dropFile = () => {
      if (req.file) fs.unlink(req.file.path, () => {});
    };

    if (!payload) {
      dropFile();
      if (!REQUIRED) return next();
      return res.status(400).json({
        message: 'Please complete the face step first.',
        errors: { face: 'Face registration is required' }
      });
    }

    if (!['enroll', 'verify'].includes(payload.k) || payload.m !== mobile) {
      dropFile();
      return res.status(403).json({
        message: 'The face step was done for a different mobile number.',
        errors: { face: 'Face does not belong to this number' }
      });
    }

    res.on('finish', () => {
      if (res.statusCode !== 201) return;

      void (async () => {
        try {
          const accounts = await query(
            `SELECT * FROM user_accounts
              WHERE mobile_number = $1
              ORDER BY created_at DESC
              LIMIT 1`,
            [mobile]
          );

          const user = accounts.rows[0];

          if (payload.k === 'enroll' && user && !(await profileFor(mobile))) {
            const pending = await query(
              `SELECT * FROM face_pending
                WHERE token_id = $1
                  AND mobile_number = $2
                  AND expires_at > $3`,
              [payload.t, mobile, now()]
            );

            if (pending.rows[0]) {
              await saveProfile(
                mobile,
                pending.rows[0].template_enc,
                pending.rows[0].liveness_checked,
                user.user_id
              );

              await writeAudit(null, {
                actor: user.user_id,
                action: 'FACE_ENROLLED',
                type: 'user',
                ref: user.user_id
              });
            }
          }

          if (payload.k === 'enroll') {
            await query('DELETE FROM face_pending WHERE token_id = $1', [payload.t]);
          }
        } catch (err) {
          console.error('PostgreSQL face save failed:', err.message);
        }
      })();
    });

    return next();
  }

  // Face login tokens
  async function peekFaceLogin(token, mobile) {
    const payload = security.verify(token);

    if (!payload || payload.m !== mobile || usedTokens.has(payload.n)) {
      return false;
    }

    if (payload.k === 'verify') return true;
    if (payload.k === 'enroll') return !!(await profileFor(mobile));

    return false;
  }

  async function consumeFaceLogin(token, mobile) {
    if (!(await peekFaceLogin(token, mobile))) return false;

    const payload = security.verify(token);
    if (!payload) return false;

    markUsed(payload);
    return true;
  }

  return {
    faceGate,
    consumeFaceLogin,
    peekFaceLogin,
    profileFor,
    ROLE_OF
  };
};
