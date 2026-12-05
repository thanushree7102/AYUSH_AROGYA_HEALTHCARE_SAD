'use strict';

require('dotenv').config();
process.env.SERVICE_NAME = 'clinical';

const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const multer = require('multer');
const express = require('express');

const {
  createService, finish, listen, authenticate,
  serviceOnly, forbid, invalid
} = require('../../../libs/common/http');

const { str } = require('../../../libs/common/validate');
const { checkAccess, audit, integrations } = require('../../../libs/common/internal');
const { SERVICES, SYSTEM_NAMES, EVENTS } = require('../../../libs/common/config');

const pg = require('./postgres');
const idem = require('./postgres-idempotency');
const { createPostgresEvents } = require('./postgres-events');

const db = pg.query;
const events = createPostgresEvents('clinical');

const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

const STORAGE_DIR = path.resolve(
  process.env.CLINICAL_STORAGE_DIR ||
  (process.env.DATA_ROOT
    ? path.join(process.env.DATA_ROOT, 'common-clinical-service', 'storage')
    : path.join(__dirname, '..', 'storage'))
);
fs.mkdirSync(STORAGE_DIR, { recursive: true });

const EXT = {
  'application/pdf': '.pdf',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp'
};

const disk = multer({
  storage: multer.diskStorage({
    destination: (req, file, cb) => cb(null, STORAGE_DIR),
    filename: (req, file, cb) => cb(null, `${uuid()}${EXT[file.mimetype] || ''}`)
  }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) =>
    ['application/pdf', 'image/jpeg', 'image/png'].includes(file.mimetype)
      ? cb(null, true)
      : cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'Only PDF, JPG or PNG files are allowed.'))
});

const mem = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }
});

function jsonValue(value, fallback) {
  if (value == null) return fallback;
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return fallback; }
}

async function newCode(client = db) {
  const run = typeof client === 'function' ? client : client.query.bind(client);
  for (let i = 0; i < 30; i++) {
    const code = `C-${Array.from({ length: 9 }, () => crypto.randomInt(0, 10)).join('')}`;
    const r = await run(
      'SELECT 1 FROM encounters WHERE consultation_code=$1 LIMIT 1',
      [code]
    );
    if (!r.rows.length) return code;
  }
  throw new Error('Could not allocate a consultation code.');
}

async function ensurePrimary(patientId, healthId, client = db) {
  if (client === db) {
    return pg.withTransaction(tx => ensurePrimary(patientId, healthId, tx));
  }

  const run = typeof client === 'function'
    ? client
    : client.query.bind(client);

  await run('SELECT pg_advisory_xact_lock(hashtext($1))', [String(patientId)]);

  let r = await run(
    'SELECT * FROM encounters WHERE patient_id=$1 AND is_primary=1 LIMIT 1',
    [patientId]
  );

  if (!r.rows.length) {
    const id = uuid();
    const code = await newCode(client);
    await run(
      `INSERT INTO encounters
       (encounter_id,consultation_code,patient_id,patient_health_id,status,is_primary,created_at)
       VALUES($1,$2,$3,$4,'Scheduled',1,$5)`,
      [id, code, patientId, healthId || null, now()]
    );
    r = await run('SELECT * FROM encounters WHERE encounter_id=$1', [id]);
  }

  return r.rows[0];
}

const encView = e => ({
  encounterId: e.encounter_id,
  consultationId: e.consultation_code,
  patientId: e.patient_id,
  healthId: e.patient_health_id,
  doctorId: e.doctor_reference_id,
  system: e.ayush_system,
  mode: e.consultation_mode,
  reason: e.reason,
  datetime: e.consultation_datetime,
  followUpDate: e.follow_up_date,
  notes: e.clinical_notes,
  status: e.status
});

async function resolveRef(ref) {
  if (!/^C-\d+$/.test(String(ref || ''))) return ref;
  const r = await db(
    'SELECT patient_id FROM encounters WHERE consultation_code=$1',
    [ref]
  );
  return r.rows[0] ? r.rows[0].patient_id : ref;
}

async function guard(req, res, patient, system, mode) {
  const access = await checkAccess(req, { patient, system, mode });
  if (access.unavailable) {
    res.status(503).json({ message: 'Identity service is not available right now. Please retry.' });
    return null;
  }
  if (!access.allowed) {
    res.status(access.status === 404 ? 404 : 403)
      .json({ message: access.reason || 'Not allowed.' });
    return null;
  }
  return access;
}

async function recordsOf(patientId) {
  const r = await db(
    `SELECT r.record_id,r.saved_at,r.document_type,r.file_name,r.ayush_system,
            r.problem,r.diagnosis,r.prakriti,x.prescription_details,x.instructions
     FROM patient_records r
     LEFT JOIN prescriptions x ON x.prescription_id=r.prescription_id
     WHERE r.patient_id=$1 ORDER BY r.record_id`,
    [patientId]
  );
  return r.rows.map(x => ({
    recordId: `R-${x.record_id}`,
    id: x.record_id,
    savedAt: x.saved_at,
    documentType: x.document_type,
    fileName: x.file_name,
    system: x.ayush_system,
    problem: x.problem,
    diagnosis: x.diagnosis,
    prakriti: x.prakriti,
    medicines: jsonValue(x.prescription_details, []),
    advice: x.instructions || ''
  }));
}

async function uploadsOf(patientId) {
  const r = await db(
    'SELECT * FROM patient_uploads WHERE patient_id=$1 ORDER BY upload_id',
    [patientId]
  );
  return r.rows.map(u => ({
    uploadId: `U-${u.upload_id}`,
    id: u.upload_id,
    fileName: u.file_name,
    documentType: u.mime_type,
    size: u.size,
    system: u.ayush_system || 'Ayurveda',
    uploadedAt: u.uploaded_at,
    savedAt: u.uploaded_at
  }));
}

async function createRecord(patientId, healthId, body) {
  return pg.withTransaction(async client => {
    const enc = await ensurePrimary(patientId, healthId, client);
    const t = body.date ? `${body.date}T00:00:00.000Z` : now();
    const rx = uuid();
    const medicines = Array.isArray(body.medicines)
      ? body.medicines
      : Array.isArray(body.meds) ? body.meds : [];
    const system = SYSTEM_NAMES.includes(body.system) ? body.system : 'Yoga & Naturopathy';
    const docType = body.documentType || body.docType || null;

    await client.query(
      `INSERT INTO prescriptions
       (prescription_id,encounter_id,patient_id,doctor_reference_id,
        prescription_details,instructions,issued_at)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [rx, enc.encounter_id, patientId, body.doctorId || null,
       JSON.stringify(medicines), body.advice || '', t]
    );

    const rec = await client.query(
      `INSERT INTO patient_records
       (patient_id,prescription_id,document_type,file_name,ayush_system,
        problem,diagnosis,prakriti,saved_at)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING record_id`,
      [patientId, rx, docType, body.fileName || null, system,
       body.problem || '', body.diagnosis || '', body.prakriti || '', t]
    );

    const recordId = rec.rows[0].record_id;
    const snapshot = {
      problem: body.problem || '',
      diagnosis: body.diagnosis || '',
      advice: body.advice || '',
      medicines,
      system,
      documentType: docType,
      patientDetails: body.patientDetails || {},
      followUp: body.followUp || '',
      practitioner: body.practitioner || '',
      registration: body.registration || '',
      warnings: body.warnings || []
    };

    await client.query(
      `INSERT INTO prescription_versions
       (record_id,prescription_id,version_number,snapshot_json,doctor_id,doctor_name,updated_at)
       VALUES($1,$2,1,$3,$4,$5,$6)`,
      [recordId, rx, JSON.stringify(snapshot),
       body.doctorId || null, body.doctorName || null, t]
    );

    await events.publish(EVENTS.RECORD_CREATED, patientId, {
      patientId, healthId, recordId: `R-${recordId}`,
      encounterId: enc.encounter_id,
      consultationCode: enc.consultation_code,
      system, problem: body.problem || '',
      diagnosis: body.diagnosis || '',
      medicines, savedAt: t
    }, client);

    return `R-${recordId}`;
  });
}

const app = createService('clinical', { jsonLimit: '20mb' });

// ================= encounters =================
app.post('/encounters', authenticate, async (req, res) => {
  try {
    const b = req.body || {};
    const system = str(b.ayushSystem) || null;
    if (system && !SYSTEM_NAMES.includes(system))
      return invalid(res, { ayushSystem: 'Choose a valid AYUSH system' });
    if (b.mode && !['In-person', 'Video', 'Audio', 'Chat'].includes(b.mode))
      return invalid(res, { mode: 'Choose a valid mode' });

    const a = await guard(req, res, await resolveRef(b.patientId), system, 'write');
    if (!a) return;

    const key = req.get('Idempotency-Key');
    const prev = await idem.get(key, 'encounters');
    if (prev) return res.status(prev.status).json(prev.response);

    const p = a.patient;
    const id = uuid();
    const t = now();

    const out = await pg.withTransaction(async client => {
      const enc = await ensurePrimary(p.patientId, p.healthId, client);
      const code = await newCode(client);
      await client.query(
        `INSERT INTO encounters
         (encounter_id,consultation_code,patient_id,patient_health_id,
          doctor_reference_id,consultation_datetime,consultation_mode,
          reason,ayush_system,follow_up_date,status,created_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Scheduled',$11)`,
        [id, code, p.patientId, p.healthId || null,
         req.user.role === 'practitioner' ? req.user.code : null,
         str(b.datetime) || t, b.mode || null, str(b.reason),
         system, str(b.followUpDate), t]
      );
      await events.publish(EVENTS.ENCOUNTER_CREATED, p.patientId, {
        patientId: p.patientId, encounterId: id,
        consultationCode: code, system, reason: str(b.reason),
        doctor: req.user.role === 'practitioner' ? req.user.code : null,
        at: t
      }, client);
      return { encounterId: id, consultationId: code, status: 'Scheduled' };
    });

    await idem.set(key, 'encounters', 201, out);
    return res.status(201).json(out);
  } catch (e) {
    console.error('[clinical] create encounter:', e.message);
    return res.status(500).json({ message: 'Could not create consultation.' });
  }
});

app.get('/encounters', authenticate, async (req, res) => {
  try {
    const a = await guard(req, res, await resolveRef(req.query.patient), null, 'read');
    if (!a) return;
    const r = await db(
      'SELECT * FROM encounters WHERE patient_id=$1 ORDER BY created_at',
      [a.patient.patientId]
    );
    return res.json(r.rows
      .filter(e => !a.systems || !e.ayush_system || a.systems.includes(e.ayush_system))
      .map(encView));
  } catch (e) {
    console.error('[clinical] list encounters:', e.message);
    return res.status(500).json({ message: 'Could not load consultations.' });
  }
});

app.get('/encounters/:code', authenticate, async (req, res) => {
  try {
    const r = await db('SELECT * FROM encounters WHERE consultation_code=$1', [req.params.code]);
    const e = r.rows[0];
    if (!e) return res.status(404).json({ message: 'Consultation not found.' });
    const a = await guard(req, res, e.patient_id, e.ayush_system, 'read');
    if (!a) return;
    return res.json(encView(e));
  } catch (e) {
    console.error('[clinical] get encounter:', e.message);
    return res.status(500).json({ message: 'Could not load consultation.' });
  }
});

app.patch('/encounters/:code', authenticate, async (req, res) => {
  try {
    if (req.user.role !== 'practitioner')
      return forbid(res, 'Only a practitioner can update a consultation.');
    const r = await db('SELECT * FROM encounters WHERE consultation_code=$1', [req.params.code]);
    const e = r.rows[0];
    if (!e) return res.status(404).json({ message: 'Consultation not found.' });
    const a = await guard(req, res, e.patient_id, e.ayush_system, 'write');
    if (!a) return;

    const b = req.body || {};
    if (b.status && !['Scheduled', 'Completed', 'Cancelled', 'No-show'].includes(b.status))
      return invalid(res, { status: 'Choose a valid status' });

    const updated = await db(
      `UPDATE encounters SET
       status=COALESCE($1,status),
       clinical_notes=COALESCE($2,clinical_notes),
       follow_up_date=COALESCE($3,follow_up_date),
       doctor_reference_id=$4
       WHERE encounter_id=$5 RETURNING *`,
      [b.status || null, str(b.notes), str(b.followUpDate), req.user.code, e.encounter_id]
    );
    audit(req, { action: 'ENCOUNTER_UPDATED', type: 'encounter', ref: e.encounter_id, reason: b.status || null });
    return res.json(encView(updated.rows[0]));
  } catch (e) {
    console.error('[clinical] update encounter:', e.message);
    return res.status(500).json({ message: 'Could not update consultation.' });
  }
});

// ================= appointment management =================
const appointmentView = a => ({
  appointmentId: a.appointment_id,
  patientId: a.patient_id,
  patientName: a.patient_name || null,
  healthId: a.patient_health_id,
  doctorId: a.doctor_reference_id,
  system: a.ayush_system,
  scheduledAt: a.scheduled_at,
  durationMinutes: a.duration_minutes,
  mode: a.consultation_mode,
  reason: a.reason,
  status: a.status,
  createdAt: a.created_at,
  updatedAt: a.updated_at
});

const APPOINTMENT_STATUSES = ['Booked', 'Confirmed', 'Completed', 'Cancelled', 'No-show'];
const APPOINTMENT_MODES = ['In-person', 'Video', 'Audio', 'Chat'];
const validDateTime = v =>
  typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v);

app.post('/appointments', authenticate, async (req, res) => {
  try {
    const b = req.body || {};
    if (!['patient', 'practitioner'].includes(req.user.role)) return forbid(res);
    if (!b.patientId || !b.doctorId || !validDateTime(b.scheduledAt))
      return invalid(res, { patientId: 'Patient is required', doctorId: 'Doctor is required', scheduledAt: 'Provide a valid ISO date/time' });
    if (!SYSTEM_NAMES.includes(b.system))
      return invalid(res, { system: `Choose a supported AYUSH system: ${SYSTEM_NAMES.join(', ')}` });
    if (b.mode && !APPOINTMENT_MODES.includes(b.mode))
      return invalid(res, { mode: 'Choose a valid consultation mode' });

    const duration = Number(b.durationMinutes || 30);
    if (!Number.isInteger(duration) || duration < 10 || duration > 180)
      return invalid(res, { durationMinutes: 'Duration must be 10–180 minutes' });
    if (req.user.role === 'practitioner' && req.user.code !== b.doctorId)
      return forbid(res, 'Practitioners can only book appointments under their own doctor account.');

    const a = await guard(req, res, await resolveRef(b.patientId), b.system, 'write');
    if (!a) return;

    const doctor = String(b.doctorId).trim();
    const slot = new Date(b.scheduledAt).toISOString();
    const id = uuid();
    const t = now();

    const out = await pg.withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`appointment:${doctor}:${slot}`]);
      const conflict = await client.query(
        `SELECT 1 FROM appointments WHERE doctor_reference_id=$1
         AND scheduled_at=$2 AND status NOT IN ('Cancelled','No-show') LIMIT 1`,
        [doctor, slot]
      );
      if (conflict.rows.length)
        return null;

      const r = await client.query(
        `INSERT INTO appointments
         (appointment_id,patient_id,patient_health_id,patient_name,doctor_reference_id,
          ayush_system,scheduled_at,duration_minutes,consultation_mode,reason,status,
          created_by_role,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'Booked',$11,$12,$12)
         RETURNING *`,
        [id, a.patient.patientId, a.patient.healthId || null,
         a.patient.name || a.patient.fullName || null, doctor, b.system,
         slot, duration, b.mode || 'In-person', str(b.reason), req.user.role, t]
      );
      return r.rows[0];
    });

    if (!out)
      return res.status(409).json({ message: 'This doctor already has an appointment at that time. Please choose another slot.' });

    audit(req, { action: 'APPOINTMENT_BOOKED', type: 'appointment', ref: id, reason: b.system });
    return res.status(201).json(appointmentView(out));
  } catch (e) {
    console.error('[clinical] book appointment:', e.message);
    return res.status(500).json({ message: 'Could not book appointment.' });
  }
});

app.get('/patients/:id/appointments', authenticate, async (req, res) => {
  try {
    const a = await guard(req, res, await resolveRef(req.params.id), null, 'read');
    if (!a) return;
    const r = await db(
      'SELECT * FROM appointments WHERE patient_id=$1 ORDER BY scheduled_at DESC',
      [a.patient.patientId]
    );
    const rows = r.rows.filter(x => !a.systems || a.systems.includes(x.ayush_system));
    return res.json({ appointments: rows.map(appointmentView), restricted: !!a.systems });
  } catch (e) {
    console.error('[clinical] patient appointments:', e.message);
    return res.status(500).json({ message: 'Could not load appointments.' });
  }
});

app.get('/doctors/:doctorId/appointments', authenticate, async (req, res) => {
  try {
    if (req.user.role !== 'practitioner' || req.user.code !== req.params.doctorId)
      return forbid(res, 'You can only view your own appointments.');
    const r = await db(
      'SELECT * FROM appointments WHERE doctor_reference_id=$1 ORDER BY scheduled_at',
      [req.params.doctorId]
    );
    return res.json({ appointments: r.rows.map(appointmentView) });
  } catch (e) {
    console.error('[clinical] doctor appointments:', e.message);
    return res.status(500).json({ message: 'Could not load appointments.' });
  }
});

app.patch('/appointments/:id', authenticate, async (req, res) => {
  try {
    const r = await db('SELECT * FROM appointments WHERE appointment_id=$1', [req.params.id]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ message: 'Appointment not found.' });

    const isPatient = req.user.role === 'patient';
    const isDoctor = req.user.role === 'practitioner' && req.user.code === row.doctor_reference_id;
    if (!isPatient && !isDoctor) return forbid(res, 'You cannot update this appointment.');
    if (isPatient && req.user.profileId !== row.patient_id)
      return forbid(res, 'You can only update your own appointment.');

    const b = req.body || {};
    if (b.status && !APPOINTMENT_STATUSES.includes(b.status))
      return invalid(res, { status: 'Choose a valid appointment status' });
    if (b.scheduledAt !== undefined && !validDateTime(b.scheduledAt))
      return invalid(res, { scheduledAt: 'Provide a valid ISO date/time' });
    if (b.mode && !APPOINTMENT_MODES.includes(b.mode))
      return invalid(res, { mode: 'Choose a valid consultation mode' });
    if (isPatient && b.status && b.status !== 'Cancelled')
      return forbid(res, 'Patients may only cancel their own appointment.');
    if (isPatient && row.status === 'Completed')
      return res.status(409).json({ message: 'Completed appointments cannot be changed.' });

    const scheduledAt = b.scheduledAt ? new Date(b.scheduledAt).toISOString() : row.scheduled_at;
    const duration = b.durationMinutes === undefined ? row.duration_minutes : Number(b.durationMinutes);
    if (!Number.isInteger(duration) || duration < 10 || duration > 180)
      return invalid(res, { durationMinutes: 'Duration must be 10–180 minutes' });

    const status = b.status || row.status;
    const updated = await pg.withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`appointment:${row.doctor_reference_id}:${scheduledAt}`]);
      if (scheduledAt !== row.scheduled_at && row.status !== 'Cancelled') {
        const conflict = await client.query(
          `SELECT 1 FROM appointments WHERE doctor_reference_id=$1
           AND scheduled_at=$2 AND appointment_id<>$3
           AND status NOT IN ('Cancelled','No-show') LIMIT 1`,
          [row.doctor_reference_id, scheduledAt, row.appointment_id]
        );
        if (conflict.rows.length) return null;
      }
      const u = await client.query(
        `UPDATE appointments SET scheduled_at=$1,duration_minutes=$2,
         consultation_mode=$3,reason=$4,status=$5,updated_at=$6
         WHERE appointment_id=$7 RETURNING *`,
        [scheduledAt, duration, b.mode || row.consultation_mode,
         b.reason === undefined ? row.reason : str(b.reason),
         status, now(), row.appointment_id]
      );
      return u.rows[0];
    });

    if (!updated)
      return res.status(409).json({ message: 'This doctor already has an appointment at that time.' });

    audit(req, { action: status === 'Cancelled' ? 'APPOINTMENT_CANCELLED' : 'APPOINTMENT_UPDATED', type: 'appointment', ref: row.appointment_id, reason: status });
    return res.json(appointmentView(updated));
  } catch (e) {
    console.error('[clinical] update appointment:', e.message);
    return res.status(500).json({ message: 'Could not update appointment.' });
  }
});

// ================= records / uploads =================
app.post('/records/extract', authenticate, mem.single('file'), async (req, res) => {
  try {
    if (!['patient', 'practitioner'].includes(req.user.role)) return forbid(res);
    if (!req.file) return res.status(400).json({ message: 'No file received.' });
    if (!['application/pdf', 'image/jpeg', 'image/png'].includes(req.file.mimetype))
      return res.status(400).json({ message: 'Only JPG, PNG or PDF files are allowed.' });

    const requestedSystem = String(req.body?.system || '');
    const yoga = requestedSystem === 'Yoga & Naturopathy' ||
      /^Yoga|Naturopathy|Wellness/i.test(String(req.body?.documentType || ''));

    const r = await integrations.post(
      '/internal/reader/read',
      {
        mime: req.file.mimetype,
        base64: req.file.buffer.toString('base64'),
        system: yoga ? 'yoga' : 'ayurveda'
      },
      { timeout: 90000, requestId: req.id }
    );

    if (!r.ok) {
      console.error('[records/extract] Reader service failed:', { requestId: req.id, status: r.status });
      return res.status(r.status === 503 ? 503 : 500).json({
        message: r.status === 503 ? 'The document reader is not available right now.' : 'Could not read the file.'
      });
    }

    const ex = r.data.ex || {};
    const raw = r.data.raw || '';

    if (yoga) {
      return res.json({
        documentType: req.body?.documentType || 'Yoga session note',
        system: 'Yoga & Naturopathy',
        problem: ex.wellnessGoal || ex.complaint || '',
        diagnosis: ex.assessment || '',
        medicines: (ex.practices || []).map(m => ({
          name: m.name || '',
          dose: m.dose || '',
          timing: m.timing || '',
          duration: m.duration || ''
        })),
        advice: ex.lifestyleAdvice || '',
        patientDetails: ex.patient || {},
        followUp: ex.followUp || '',
        practitioner: ex.practitioner || '',
        registration: ex.registration || '',
        warnings: ex.warnings || [],
        readWithAi: false,
        note: ex._note || 'Read with the offline English OCR reader. Please verify every field before saving. Handwriting and Hindi may be missed.'
      });
    }

    const ai = ex._engine === 'AI vision';
    const prak = ['vata', 'pitta', 'kapha']
      .filter(x => new RegExp(`\\b${x}\\b`, 'i').test((ex.findings && ex.findings.Prakriti) || raw))
      .map(x => x[0].toUpperCase() + x.slice(1)).join('-');

    let note = ai ? '' : 'Read with the offline English OCR reader. Handwriting and Hindi may be missed. Please verify every field before saving.';
    if (!ai && ex._note && /PDF/.test(ex._note)) note = ex._note;

    return res.json({
      documentType: (req.body && req.body.documentType) || 'Prescription',
      system: 'Ayurveda',
      problem: ex.complaint || '',
      diagnosis: ex.diagnosis || '',
      prakriti: prak,
      medicines: (ex.medicines || []).map(m => ({
        name: m.name || '', dose: m.dose || '',
        timing: m.freq || (m.extra && m.extra.Kala) || '',
        duration: m.duration || ''
      })),
      advice: ex.advice || '',
      readWithAi: ai,
      note
    });
  } catch (e) {
    console.error('[clinical] extract record:', e.message);
    return res.status(500).json({ message: 'Could not read the file.' });
  }
});

app.post('/records', authenticate, async (req, res) => {
  try {
    const b = req.body || {};
    const system = SYSTEM_NAMES.includes(b.system) ? b.system : 'Yoga & Naturopathy';
    const a = await guard(req, res, await resolveRef(b.healthId), system, 'write');
    if (!a) return;

    const key = req.get('Idempotency-Key');
    const prev = await idem.get(key, 'records');
    if (prev) return res.status(prev.status).json(prev.response);

    const recordId = await createRecord(
      a.patient.patientId,
      a.patient.healthId,
      {
        ...b,
        system,
        doctorId: req.user.role === 'practitioner' ? req.user.code : null,
        doctorName: req.user.role === 'practitioner' ? req.user.name : null
      }
    );
    const out = { recordId };
    await idem.set(key, 'records', 201, out);
    return res.status(201).json(out);
  } catch (e) {
    console.error('[clinical] create record:', e.message);
    return res.status(500).json({ message: 'Could not save the record.' });
  }
});

app.get('/patients/:id/records', authenticate, async (req, res) => {
  try {
    const a = await guard(req, res, await resolveRef(req.params.id), null, 'read');
    if (!a) return;
    const [records, uploads] = await Promise.all([
      recordsOf(a.patient.patientId),
      uploadsOf(a.patient.patientId)
    ]);
    return res.json({
      records: records.filter(r => !a.systems || a.systems.includes(r.system)),
      uploads: uploads.filter(u => !a.systems || a.systems.includes(u.system))
    });
  } catch (e) {
    console.error('[clinical] list records:', e.message);
    return res.status(500).json({ message: 'Could not load records.' });
  }
});

// A practitioner prescription edit is versioned and creates a patient notification.
app.patch('/records/:recordId', authenticate, async (req, res) => {
  try {
    if (req.user.role !== 'practitioner')
      return forbid(res, 'Only the treating doctor can update a prescription.');

    const n = Number(String(req.params.recordId).replace(/^R-/, ''));
    if (!Number.isInteger(n) || n <= 0)
      return res.status(400).json({ message: 'Invalid record ID.' });

    const found = await db(
      `SELECT r.*,p.prescription_id,p.prescription_details,p.instructions,p.doctor_reference_id
       FROM patient_records r JOIN prescriptions p ON p.prescription_id=r.prescription_id
       WHERE r.record_id=$1`,
      [n]
    );
    const row = found.rows[0];
    if (!row) return res.status(404).json({ message: 'Prescription record not found.' });

    const a = await guard(req, res, row.patient_id, row.ayush_system || 'Ayurveda', 'write');
    if (!a) return;

    const b = req.body || {};
    const medicines = Array.isArray(b.medicines)
      ? b.medicines.filter(m => m && String(m.name || '').trim()).map(m => ({
          name: str(m.name), dose: str(m.dose),
          timing: str(m.timing), duration: str(m.duration)
        }))
      : null;
    if (!medicines) return invalid(res, { medicines: 'Provide a medicines array.' });

    const t = now();
    const result = await pg.withTransaction(async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [n]);
      const current = await client.query(
        'SELECT COALESCE(MAX(version_number),0)::int AS n FROM prescription_versions WHERE record_id=$1',
        [n]
      );
      const version = current.rows[0].n + 1;
      const snapshot = {
        problem: str(b.problem) || '',
        diagnosis: str(b.diagnosis) || '',
        advice: str(b.advice) || '',
        medicines,
        system: row.ayush_system || 'Ayurveda',
        documentType: row.document_type
      };

      await client.query(
        `UPDATE prescriptions SET prescription_details=$1,instructions=$2,
         doctor_reference_id=$3,issued_at=$4 WHERE prescription_id=$5`,
        [JSON.stringify(medicines), snapshot.advice, req.user.code, t, row.prescription_id]
      );
      await client.query(
        'UPDATE patient_records SET problem=$1,diagnosis=$2,saved_at=$3 WHERE record_id=$4',
        [snapshot.problem, snapshot.diagnosis, t, n]
      );
      await client.query(
        `INSERT INTO prescription_versions
         (record_id,prescription_id,version_number,snapshot_json,doctor_id,doctor_name,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [n, row.prescription_id, version, JSON.stringify(snapshot),
         req.user.code, req.user.name || req.user.code, t]
      );
      await client.query(
        `INSERT INTO patient_notifications
         (patient_id,notification_type,title,message,record_id,created_at)
         VALUES($1,'PRESCRIPTION_UPDATED','Prescription updated',$2,$3,$4)`,
        [row.patient_id,
         `Your prescription was updated by ${req.user.name || req.user.code}. Version ${version} is available.`,
         n, t]
      );
      return version;
    });

    audit(req, { action: 'PRESCRIPTION_UPDATED', type: 'record', ref: `R-${n}`, reason: `version ${result}` });
    return res.json({
      recordId: `R-${n}`, version: result, updatedAt: t,
      doctorId: req.user.code, doctorName: req.user.name || req.user.code
    });
  } catch (e) {
    console.error('[clinical] update prescription:', e.message);
    return res.status(500).json({ message: 'Could not update prescription.' });
  }
});

app.get('/records/:recordId/versions', authenticate, async (req, res) => {
  try {
    const n = Number(String(req.params.recordId).replace(/^R-/, ''));
    if (!Number.isInteger(n) || n <= 0)
      return res.status(400).json({ message: 'Invalid record ID.' });
    const found = await db(
      'SELECT patient_id,ayush_system FROM patient_records WHERE record_id=$1',
      [n]
    );
    const row = found.rows[0];
    if (!row) return res.status(404).json({ message: 'Record not found.' });
    const a = await guard(req, res, row.patient_id, row.ayush_system || 'Ayurveda', 'read');
    if (!a) return;

    const r = await db(
      `SELECT version_number,snapshot_json,doctor_id,doctor_name,updated_at
       FROM prescription_versions WHERE record_id=$1 ORDER BY version_number DESC`,
      [n]
    );
    return res.json({
      versions: r.rows.map(v => ({
        version: v.version_number,
        ...jsonValue(v.snapshot_json, {}),
        doctorId: v.doctor_id,
        doctorName: v.doctor_name,
        updatedAt: v.updated_at
      }))
    });
  } catch (e) {
    console.error('[clinical] list versions:', e.message);
    return res.status(500).json({ message: 'Could not load prescription history.' });
  }
});

app.get('/patients/:id/notifications', authenticate, async (req, res) => {
  try {
    const a = await guard(req, res, await resolveRef(req.params.id), null, 'read');
    if (!a) return;
    if (req.user.role !== 'patient' || req.user.profileId !== a.patient.patientId)
      return forbid(res, 'Only the patient can view their notifications.');

    const r = await db(
      'SELECT * FROM patient_notifications WHERE patient_id=$1 ORDER BY created_at DESC LIMIT 100',
      [a.patient.patientId]
    );
    const items = r.rows.map(x => ({
      id: x.notification_id,
      type: x.notification_type,
      title: x.title,
      message: x.message,
      recordId: x.record_id ? `R-${x.record_id}` : null,
      createdAt: x.created_at,
      readAt: x.read_at
    }));
    return res.json({ notifications: items, unread: items.filter(x => !x.readAt).length });
  } catch (e) {
    console.error('[clinical] notifications:', e.message);
    return res.status(500).json({ message: 'Could not load notifications.' });
  }
});

app.patch('/notifications/:id/read', authenticate, async (req, res) => {
  try {
    if (req.user.role !== 'patient') return forbid(res);
    const r = await db(
      'UPDATE patient_notifications SET read_at=$1 WHERE notification_id=$2 AND patient_id=$3 RETURNING notification_id',
      [now(), Number(req.params.id), req.user.profileId]
    );
    if (!r.rows.length) return res.status(404).json({ message: 'Notification not found.' });
    return res.json({ read: true });
  } catch (e) {
    console.error('[clinical] mark notification:', e.message);
    return res.status(500).json({ message: 'Could not update notification.' });
  }
});

app.get('/uploads/:uploadId/file', authenticate, async (req, res) => {
  try {
    const r = await db('SELECT * FROM patient_uploads WHERE upload_id=$1', [Number(req.params.uploadId)]);
    const row = r.rows[0];
    if (!row) return res.status(404).json({ message: 'Uploaded report not found.' });
    const a = await guard(req, res, row.patient_id, row.ayush_system || 'Ayurveda', 'read');
    if (!a) return;

    const file = path.resolve(STORAGE_DIR, path.basename(row.document_reference || ''));
    if (!file.startsWith(STORAGE_DIR + path.sep) || !fs.existsSync(file))
      return res.status(404).json({ message: 'Original file is unavailable.' });

    res.setHeader('Content-Type', row.mime_type || 'application/octet-stream');
    res.setHeader('Content-Disposition',
      `${req.query.download === '1' ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeURIComponent(row.file_name || 'patient-report')}`);
    return fs.createReadStream(file).pipe(res);
  } catch (e) {
    console.error('[clinical] download upload:', e.message);
    return res.status(500).json({ message: 'Could not retrieve uploaded report.' });
  }
});

app.post('/patients/:id/prescriptions', authenticate, disk.single('file'), async (req, res) => {
  const drop = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
  try {
    const a = await guard(req, res, await resolveRef(req.params.id), null, 'write');
    if (!a) return drop();
    if (!req.file) return res.status(400).json({ message: 'No file received.' });

    const r = await db(
      `INSERT INTO patient_uploads
       (patient_id,file_name,mime_type,size,document_reference,uploaded_at)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING upload_id`,
      [a.patient.patientId, req.file.originalname, req.file.mimetype,
       req.file.size, req.file.filename, now()]
    );
    return res.status(201).json({
      uploadId: `U-${r.rows[0].upload_id}`,
      fileName: req.file.originalname
    });
  } catch (e) {
    drop();
    console.error('[clinical] upload prescription:', e.message);
    return res.status(500).json({ message: 'Could not save uploaded report.' });
  }
});

// ================= internal service routes =================
async function purgeRows(patientId, client) {
  const files = await client.query(
    'SELECT document_reference FROM patient_uploads WHERE patient_id=$1',
    [patientId]
  );

  await client.query('DELETE FROM patient_notifications WHERE patient_id=$1', [patientId]);
  await client.query(
    'DELETE FROM prescription_versions WHERE record_id IN (SELECT record_id FROM patient_records WHERE patient_id=$1)',
    [patientId]
  );
  await client.query('DELETE FROM patient_records WHERE patient_id=$1', [patientId]);
  await client.query('DELETE FROM prescriptions WHERE patient_id=$1', [patientId]);
  await client.query('DELETE FROM patient_uploads WHERE patient_id=$1', [patientId]);
  await client.query('DELETE FROM encounters WHERE patient_id=$1', [patientId]);

  return files.rows.map(x => x.document_reference).filter(Boolean);
}

async function purge(patientId) {
  const files = await pg.withTransaction(client => purgeRows(patientId, client));
  for (const ref of files) {
    const file = path.resolve(STORAGE_DIR, path.basename(ref));
    if (file.startsWith(STORAGE_DIR + path.sep)) {
      try { await fs.promises.unlink(file); } catch (e) {
        if (e.code !== 'ENOENT') console.error('[clinical] file cleanup:', e.message);
      }
    }
  }
}

const internal = express.Router();
internal.use(serviceOnly);

internal.post('/encounters/ensure', async (req, res) => {
  try {
    const { patientId, healthId } = req.body || {};
    if (!patientId) return res.status(400).json({ message: 'patientId is required.' });
    const e = await ensurePrimary(patientId, healthId);
    return res.json({ encounterId: e.encounter_id, consultationId: e.consultation_code });
  } catch (e) {
    console.error('[clinical] internal ensure encounter:', e.message);
    return res.status(500).json({ message: 'Could not ensure consultation.' });
  }
});

internal.get('/encounters/by-code/:code', async (req, res) => {
  try {
    const r = await db('SELECT * FROM encounters WHERE consultation_code=$1', [req.params.code]);
    return r.rows[0] ? res.json(encView(r.rows[0])) : res.status(404).json({ message: 'Consultation not found.' });
  } catch (e) {
    return res.status(500).json({ message: 'Could not load consultation.' });
  }
});

internal.get('/patients/:pid/records', async (req, res) => {
  try {
    const [enc, records, uploads] = await Promise.all([
      db('SELECT consultation_code FROM encounters WHERE patient_id=$1 AND is_primary=1 LIMIT 1', [req.params.pid]),
      recordsOf(req.params.pid),
      uploadsOf(req.params.pid)
    ]);
    return res.json({
      consultationId: enc.rows[0] ? enc.rows[0].consultation_code : null,
      records, uploads
    });
  } catch (e) {
    return res.status(500).json({ message: 'Could not load patient records.' });
  }
});

internal.post('/records', async (req, res) => {
  try {
    const { patientId, healthId, record } = req.body || {};
    if (!patientId || !record)
      return res.status(400).json({ message: 'patientId and record are required.' });
    const recordId = await createRecord(patientId, healthId, record);
    return res.status(201).json({ recordId });
  } catch (e) {
    console.error('[clinical] internal create record:', e.message);
    return res.status(500).json({ message: 'Could not save record.' });
  }
});

internal.post('/uploads', async (req, res) => {
  let filePath = null;
  try {
    const { patientId, fileName, mime, base64 } = req.body || {};
    if (!patientId || !EXT[mime] || typeof base64 !== 'string' || !base64)
      return res.status(400).json({ message: 'patientId, mime and base64 are required.' });
    if (base64.length > 14 * 1024 * 1024)
      return res.status(413).json({ message: 'File is larger than 10 MB.' });

    const buf = Buffer.from(base64, 'base64');
    if (!buf.length || buf.length > 10 * 1024 * 1024)
      return res.status(400).json({ message: 'Invalid or oversized file.' });

    const file = `${uuid()}${EXT[mime]}`;
    filePath = path.join(STORAGE_DIR, file);
    await fs.promises.writeFile(filePath, buf, { flag: 'wx' });

    const r = await db(
      `INSERT INTO patient_uploads
       (patient_id,file_name,mime_type,size,document_reference,uploaded_at)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING upload_id`,
      [patientId, fileName || `upload${EXT[mime]}`, mime, buf.length, file, now()]
    );
    return res.status(201).json({ uploadId: r.rows[0].upload_id });
  } catch (e) {
    if (filePath) {
      try { await fs.promises.unlink(filePath); } catch {}
    }
    console.error('[clinical] internal upload:', e.message);
    return res.status(500).json({ message: 'Could not save upload.' });
  }
});

internal.get('/patients/:pid/uploads/count', async (req, res) => {
  try {
    const r = await db('SELECT COUNT(*)::int AS n FROM patient_uploads WHERE patient_id=$1', [req.params.pid]);
    return res.json({ n: r.rows[0].n });
  } catch (e) {
    return res.status(500).json({ message: 'Could not count uploads.' });
  }
});

internal.delete('/patients/:pid', async (req, res) => {
  try {
    await purge(req.params.pid);
    return res.json({ deleted: true });
  } catch (e) {
    console.error('[clinical] purge patient:', e.message);
    return res.status(500).json({ message: 'Could not delete patient clinical data.' });
  }
});

internal.post('/events', events.handler(async (e, client) => {
  const d = e.data || {};

  if (e.type === EVENTS.PATIENT_CREATED && d.patientId) {
    await ensurePrimary(d.patientId, d.healthId, client);
  } else if (e.type === EVENTS.PATIENT_DELETED && d.patientId) {
    const files = await purgeRows(d.patientId, client);
    for (const ref of files) {
      const file = path.resolve(STORAGE_DIR, path.basename(ref));
      if (file.startsWith(STORAGE_DIR + path.sep)) {
        try { await fs.promises.unlink(file); } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
      }
    }
  } else if (e.type === EVENTS.ASSESSMENT_SAVED && d.consultationCode) {
    await client.query(
      `UPDATE encounters SET
       doctor_reference_id=COALESCE($1,doctor_reference_id),
       ayush_system=COALESCE(ayush_system,$2),
       clinical_notes=COALESCE($3,clinical_notes)
       WHERE consultation_code=$4`,
      [d.doctor || null, d.system || null, d.diagnosisNote || null, d.consultationCode]
    );
  }
}));

app.use('/internal', internal);

finish(app, 'clinical');

const server = listen(app, 'clinical');

events.subscribe(
  'clinical',
  `${SERVICES.clinical.url}/internal/events`,
  [EVENTS.PATIENT_CREATED, EVENTS.PATIENT_DELETED, EVENTS.ASSESSMENT_SAVED]
).catch(e => console.error('[clinical] event subscription:', e.message));

async function shutdown() {
  console.log('[clinical] shutting down');
  server.close();
  try {
    await pg.close();
    process.exit(0);
  } catch (e) {
    console.error('[clinical] shutdown error:', e.message);
    process.exit(1);
  }
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

module.exports = app;
