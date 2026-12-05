'use strict';

// PostgreSQL-only helpers for Shared Platform.
// Existing SQLite context.js remains unchanged until all routes are converted.

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const multer = require('multer');

const pg = require('./postgres');
const { query, withTransaction } = pg;
const security = require('../../libs/common/security');
const otpStore = require('./otp');
const { createPostgresEvents } = require('./postgres-events');
const { maskMobile } = require('../../libs/common/validate');

const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

const OTP_MAX_FAILS = 5;
const OTP_LOCK_MINUTES = 15;
const ACCESS_TTL = Number(process.env.ACCESS_TOKEN_MINUTES || 60) * 60;
const SESSION_MAX = Number(process.env.SESSION_MAX_HOURS || 12);

const STORAGE_DIR = path.resolve(
  process.env.PLATFORM_STORAGE_DIR ||
  (process.env.DATA_ROOT
    ? path.join(process.env.DATA_ROOT, 'shared-platform', 'storage')
    : path.join(__dirname, '..', 'storage'))
);

fs.mkdirSync(STORAGE_DIR, { recursive: true });

const events = createPostgresEvents('platform');

const rnd = (n) =>
  Array.from({ length: n }, () => crypto.randomInt(0, 10)).join('');

const today = () => now().slice(0, 10);

// Convert either the default query function or a PostgreSQL
// transaction client into a query function.
function runner(db = query) {
  return typeof db === 'function' ? db : db.query.bind(db);
}

// Only these table/column pairs may be used for generated public codes.
const CODE_TARGETS = new Set([
  'patients.health_id',
  'doctors.doctor_code',
  'facilities.facility_code',
  'admin_profiles.admin_code'
]);

async function uniqueCode(prefix, table, col, gen, db = query) {
  const target = `${table}.${col}`;

  if (!CODE_TARGETS.has(target)) {
    throw new Error(`Unsupported unique-code target: ${target}`);
  }

  const run = runner(db);

  for (let attempt = 0; attempt < 20; attempt++) {
    const code = `${prefix}${gen()}`;

    const result = await run(
      `SELECT 1 FROM ${table} WHERE ${col} = $1 LIMIT 1`,
      [code]
    );

    if (result.rowCount === 0) return code;
  }

  throw new Error(`Could not generate a unique code for ${target}`);
}

// ---------- audit logging ----------

async function audit(
  req,
  {
    actor = null,
    action,
    type = null,
    ref = null,
    result = 'Success',
    reason = null
  },
  db = query
) {
  const run = runner(db);

  await run(
    `INSERT INTO audit_logs
      (audit_log_id, actor_user_id, action, entity_type,
       entity_reference_id, timestamp, ip_reference, result, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [
      uuid(),
      actor || (req && req.user && req.user.userId) || null,
      action,
      type,
      ref,
      now(),
      req && req.ip ? req.ip : null,
      result,
      reason
    ]
  );
}

// ---------- OTP verification ----------
// Every attempt is recorded. Five wrong attempts within the lock window
// lock the mobile number for 15 minutes.

async function checkOtp(mobile, otp, userId = null, db = query) {
  const run = runner(db);
  const dest = maskMobile(mobile);

  const since = new Date(
    Date.now() - OTP_LOCK_MINUTES * 60000
  ).toISOString();

  const lastOkResult = await run(
    `SELECT COALESCE(MAX(created_at), '') AS t
       FROM authentication_events
      WHERE destination_masked = $1
        AND event_status = 'Successful'`,
    [dest]
  );

  const lastOk = lastOkResult.rows[0].t || '';

  const failsResult = await run(
    `SELECT COUNT(*)::integer AS c
       FROM authentication_events
      WHERE destination_masked = $1
        AND event_status = 'Failed'
        AND created_at > $2
        AND created_at > $3`,
    [dest, since, lastOk]
  );

  const fails = Number(failsResult.rows[0].c || 0);

  const recordEvent = async (status, attempts) => {
    await run(
      `INSERT INTO authentication_events
        (auth_event_id, user_id, method, destination_masked,
         event_status, attempt_count, created_at, expires_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [uuid(), userId, 'SMS_OTP', dest, status, attempts, now(), null]
    );
  };

  if (fails >= OTP_MAX_FAILS) {
    await recordEvent('Locked', fails);

    return {
      ok: false,
      status: 429,
      message: `Too many wrong OTPs. Try again in ${OTP_LOCK_MINUTES} minutes.`
    };
  }

  if (!otpStore.verify(mobile, otp)) {
    await recordEvent('Failed', fails + 1);

    return {
      ok: false,
      status: 401,
      message: "That OTP isn't right or has expired. Ask for a new one."
    };
  }

  await recordEvent('Successful', fails);
  otpStore.prove(mobile);

  return { ok: true };
}

async function checkProof(mobile, otp, userId = null, db = query) {
  if (otpStore.isProven(mobile)) return { ok: true };
  return checkOtp(mobile, otp, userId, db);
}

// ---------- private file storage ----------

const EXT = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png'
};

const fileFilter = (req, file, cb) => {
  if (EXT[file.mimetype]) return cb(null, true);

  cb(new multer.MulterError(
    'LIMIT_UNEXPECTED_FILE',
    'Only PDF, JPG or PNG files are allowed.'
  ));
};

const disk = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, STORAGE_DIR),
    filename: (req, file, cb) =>
      cb(null, `${uuid()}${EXT[file.mimetype] || ''}`)
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter
});

const dropFile = (file) => {
  if (file) fs.unlink(file.path, () => {});
};

// ---------- lookups ----------

// All lookup helpers accept either the default query function
// or a transaction client. This allows related operations to
// participate in the same PostgreSQL transaction.

async function getPatient(ref, db = query) {
  const run = runner(db);

  const result = await run(
    `SELECT * FROM patients
      WHERE health_id = $1 OR patient_id = $1
      LIMIT 1`,
    [ref]
  );

  return result.rows[0] || null;
}

async function doctorByCode(code, db = query) {
  const run = runner(db);

  const result = await run(
    'SELECT * FROM doctors WHERE doctor_code = $1 LIMIT 1',
    [code]
  );

  return result.rows[0] || null;
}

async function userFor(mobile, type, db = query) {
  const run = runner(db);

  const result = await run(
    `SELECT * FROM user_accounts
      WHERE mobile_number = $1 AND account_type = $2
      LIMIT 1`,
    [mobile, type]
  );

  return result.rows[0] || null;
}

const liveDoctor = (doctor) =>
  !!doctor && ['Approved', 'Active'].includes(doctor.profile_status);

const liveFacility = (facility) =>
  !!facility && ['Approved', 'Active'].includes(facility.facility_status);

// ---------- active health-data-sharing grants ----------
// A NULL systems value means all AYUSH systems.
// Malformed systems JSON is treated as no permitted systems.

async function grantsOf(patientId, db = query) {
  const run = runner(db);

  const result = await run(
    `SELECT
       cr.consent_id AS "consentId",
       d.doctor_id AS "doctorId",
       d.doctor_code AS code,
       d.full_name AS name,
       g.expires_at AS exp,
       g.systems
     FROM consent_records cr
     JOIN consent_grants g ON g.consent_id = cr.consent_id
     JOIN doctors d ON d.doctor_id = g.doctor_id
     WHERE cr.subject_profile_id = $1
       AND cr.purpose = 'health-data sharing'
       AND cr.consent_status = 'Granted'
       AND (g.expires_at IS NULL OR g.expires_at > $2)`,
    [patientId, now()]
  );

  return result.rows.map((row) => {
    let systems = null;

    if (row.systems !== null && row.systems !== '') {
      try {
        const parsed = JSON.parse(row.systems);
        systems = Array.isArray(parsed) ? parsed : [];
      } catch {
        systems = [];
      }
    }

    return { ...row, systems };
  });
}

// ---------- admin access: roles -> permissions ----------

async function adminCtx(userId, db = query) {
  if (!userId) return null;

  const run = runner(db);

  const adminResult = await run(
    `SELECT ap.*, ua.account_status
       FROM admin_profiles ap
       JOIN user_accounts ua ON ua.user_id = ap.user_id
      WHERE ap.user_id = $1
      LIMIT 1`,
    [userId]
  );

  const admin = adminResult.rows[0];

  if (
    !admin ||
    admin.admin_status !== 'Active' ||
    admin.account_status !== 'Active'
  ) {
    return null;
  }

  const permsResult = await run(
    `SELECT DISTINCT p.permission_code AS code
       FROM user_role_assignments ura
       JOIN role_permissions rp ON rp.role_id = ura.role_id
       JOIN permissions p ON p.permission_id = rp.permission_id
      WHERE ura.user_id = $1
        AND (ura.expires_at IS NULL OR ura.expires_at > $2)`,
    [admin.user_id, now()]
  );

  const rolesResult = await run(
    `SELECT r.role_name AS name
       FROM user_role_assignments ura
       JOIN roles r ON r.role_id = ura.role_id
      WHERE ura.user_id = $1`,
    [admin.user_id]
  );

  return {
    ...admin,
    perms: new Set(permsResult.rows.map((row) => row.code)),
    roles: rolesResult.rows.map((row) => row.name)
  };
}

const need = (permission) => async (req, res, next) => {
  try {
    const admin = req.user && req.user.role === 'admin'
      ? await adminCtx(req.user.userId)
      : null;

    if (!admin || !admin.perms.has(permission)) {
      await audit(req, {
        actor: admin && admin.user_id,
        action: 'ACCESS',
        type: 'permission',
        reason: permission,
        result: 'Denied'
      });

      return res.status(403).json({
        message: 'You do not have permission for this.'
      });
    }

    req.admin = admin;
    return next();
  } catch (error) {
    return next(error);
  }
};

// ---------- access tokens ----------

const issueAccessToken = (
  user,
  sessionStart = Math.floor(Date.now() / 1000)
) => security.sign(
  {
    k: 'access',
    u: user.user_id,
    t: user.account_type,
    m: user.mobile_number,
    s0: sessionStart
  },
  ACCESS_TTL
);

module.exports = {
  pool: pg.pool,
  query,
  withTransaction,
  uuid,
  now,
  rnd,
  uniqueCode,
  today,
  audit,
  checkOtp,
  checkProof,
  otpStore,
  events,
  security,
  STORAGE_DIR,
  disk,
  dropFile,
  EXT,
  getPatient,
  doctorByCode,
  userFor,
  liveDoctor,
  liveFacility,
  grantsOf,
  adminCtx,
  need,
  issueAccessToken,
  ACCESS_TTL,
  SESSION_MAX
};
