// Common Clinical Service (port 5007): encounters (consultations), prescriptions / saved records, uploaded documents.
// Owns services/common-clinical-service/database/clinical.db. Identity + consent come from the Shared Platform
// (/internal/access/check); AYUSH forms live in the five domain services. Cross-service ids (patient_id, doctor code)
// are plain stable ids, never database foreign keys.
try { require('dotenv').config(); } catch (e) { /* optional */ }
process.env.SERVICE_NAME = 'clinical';
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const express = require('express');
const { createService, finish, listen, authenticate, serviceOnly, forbid, invalid, idem } = require('../../../libs/common/http');
const { openDb, uuid, now } = require('../../../libs/common/db');
const { str } = require('../../../libs/common/validate');
const { checkAccess, audit, integrations } = require('../../../libs/common/internal');
const { createEvents } = require('../../../libs/common/events');
const { SERVICES, SYSTEM_NAMES, EVENTS } = require('../../../libs/common/config');
const crypto = require('crypto');

const local = openDb(path.join(__dirname, '..', 'database'), 'clinical.db', 'common-clinical-service');
// CLINICAL_DB=supabase keeps medical records in Supabase. Appointments, event outbox and retry keys stay in the local file.
const USE_SUPABASE = process.env.CLINICAL_DB === 'supabase';
const db = USE_SUPABASE ? Object.assign(require('../../../libs/common/pgdb'), { isPostgres: true }) : local;
const STORAGE_DIR = path.resolve(process.env.CLINICAL_STORAGE_DIR || (process.env.DATA_ROOT ? path.join(process.env.DATA_ROOT, 'common-clinical-service', 'storage') : path.join(__dirname, '..', 'storage'))); // private: never served statically
fs.mkdirSync(STORAGE_DIR, { recursive: true });
const events = createEvents('clinical', local);
const ix = idem(local);

local.exec(`
CREATE TABLE IF NOT EXISTS encounters (
  encounter_id TEXT PRIMARY KEY,
  consultation_code TEXT NOT NULL UNIQUE,                 -- C-123456789, the id doctors use in the AYUSH forms
  patient_id TEXT NOT NULL,                               -- Shared Platform id (no cross-database foreign key)
  patient_health_id TEXT,
  doctor_reference_id TEXT, facility_reference_id TEXT,   -- doctor code / facility code (plain ids)
  consultation_datetime TEXT,
  consultation_mode TEXT CHECK (consultation_mode IS NULL OR consultation_mode IN ('In-person','Video','Audio','Chat')),
  reason TEXT, ayush_system TEXT, clinical_notes TEXT, follow_up_date TEXT,
  status TEXT NOT NULL DEFAULT 'Scheduled' CHECK (status IN ('Scheduled','Completed','Cancelled','No-show')),
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS prescriptions (
  prescription_id TEXT PRIMARY KEY,
  encounter_id TEXT NOT NULL REFERENCES encounters(encounter_id),
  patient_id TEXT NOT NULL,
  doctor_reference_id TEXT,
  prescription_details TEXT,                               -- JSON array of medicines
  instructions TEXT, issued_at TEXT,
  document_reference TEXT                                  -- private storage key, never a public path
);
CREATE TABLE IF NOT EXISTS patient_records (
  record_id INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id TEXT NOT NULL,
  prescription_id TEXT REFERENCES prescriptions(prescription_id),
  document_type TEXT, file_name TEXT, ayush_system TEXT,
  problem TEXT, diagnosis TEXT, prakriti TEXT, saved_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS patient_uploads (
  upload_id INTEGER PRIMARY KEY AUTOINCREMENT,
  patient_id TEXT NOT NULL,
  file_name TEXT, mime_type TEXT, size INTEGER CHECK (size IS NULL OR size >= 0),
  document_reference TEXT, uploaded_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_enc_patient ON encounters(patient_id);
CREATE INDEX IF NOT EXISTS ix_rx_patient ON prescriptions(patient_id);
CREATE INDEX IF NOT EXISTS ix_rec_patient ON patient_records(patient_id);
CREATE TABLE IF NOT EXISTS appointments (
  appointment_id TEXT PRIMARY KEY,
  patient_id TEXT NOT NULL,
  patient_health_id TEXT,
  patient_name TEXT,
  doctor_reference_id TEXT NOT NULL,
  ayush_system TEXT NOT NULL CHECK (ayush_system IN ('Ayurveda','Yoga & Naturopathy','Unani','Siddha','Homoeopathy')),
  scheduled_at TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL DEFAULT 30 CHECK (duration_minutes BETWEEN 10 AND 180),
  consultation_mode TEXT NOT NULL DEFAULT 'In-person' CHECK (consultation_mode IN ('In-person','Video','Audio','Chat')),
  reason TEXT,
  status TEXT NOT NULL DEFAULT 'Booked' CHECK (status IN ('Booked','Confirmed','Completed','Cancelled','No-show')),
  created_by_role TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_appointments_patient ON appointments(patient_id, scheduled_at);
CREATE INDEX IF NOT EXISTS ix_appointments_doctor ON appointments(doctor_reference_id, scheduled_at);
`);

const rnd = (n) => Array.from({ length: n }, () => crypto.randomInt(0, 10)).join('');
const newCode = () => { for (;;) { const c = `C-${rnd(9)}`; if (!db.prepare('SELECT 1 FROM encounters WHERE consultation_code=?').get(c)) return c; } };
const EXT = { 'application/pdf': '.pdf', 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const disk = multer({
  storage: multer.diskStorage({ destination: (req, f, cb) => cb(null, STORAGE_DIR), filename: (req, f, cb) => cb(null, `${uuid()}${EXT[f.mimetype] || ''}`) }),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, f, cb) => (['application/pdf', 'image/jpeg', 'image/png'].includes(f.mimetype) ? cb(null, true) : cb(new multer.MulterError('LIMIT_UNEXPECTED_FILE', 'Only PDF, JPG or PNG files are allowed.'))),
});
const mem = multer({ storage: multer.memoryStorage(), limits: { fileSize: 10 * 1024 * 1024 } });

// ---------- data helpers ----------
function ensurePrimary(patientId, healthId) {
  let e = db.prepare('SELECT * FROM encounters WHERE patient_id = ? AND is_primary = 1').get(patientId);
  if (!e) {
    const id = uuid();
    db.prepare(`INSERT INTO encounters (encounter_id,consultation_code,patient_id,patient_health_id,status,is_primary,created_at) VALUES (?,?,?,?, 'Scheduled', 1, ?)`).run(id, newCode(), patientId, healthId || null, now());
    e = db.prepare('SELECT * FROM encounters WHERE encounter_id = ?').get(id);
  }
  return e;
}
const encView = (e) => ({ encounterId: e.encounter_id, consultationId: e.consultation_code, patientId: e.patient_id, healthId: e.patient_health_id, doctorId: e.doctor_reference_id, system: e.ayush_system, mode: e.consultation_mode, reason: e.reason, datetime: e.consultation_datetime, followUpDate: e.follow_up_date, notes: e.clinical_notes, status: e.status });

function createRecord(patientId, healthId, b) {
  const enc = ensurePrimary(patientId, healthId);
  const t = b.date ? `${b.date}T00:00:00.000Z` : now(); const rx = uuid();
  const meds = Array.isArray(b.medicines) ? b.medicines : Array.isArray(b.meds) ? b.meds : [];
  const system = SYSTEM_NAMES.includes(b.system) ? b.system : 'Siddha';
  const r = db.transaction(() => {
    db.prepare(`INSERT INTO prescriptions (prescription_id,encounter_id,patient_id,doctor_reference_id,prescription_details,instructions,issued_at) VALUES (?,?,?,?,?,?,?)`)
      .run(rx, enc.encounter_id, patientId, b.doctorId || null, JSON.stringify(meds), b.advice || '', t);
    const ins = db.prepare(`INSERT INTO patient_records (patient_id,prescription_id,document_type,file_name,ayush_system,problem,diagnosis,prakriti,saved_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING record_id`)
      .get(patientId, rx, b.documentType || b.docType || null, b.fileName || null, system, b.problem || '', b.diagnosis || '', b.prakriti || '', t);
    rxx.onRecordCreated({ prescriptionId: rx, patientId, meds, advice: b.advice || '', problem: b.problem || '', diagnosis: b.diagnosis || '', doctorCode: b.doctorId || null, doctorName: b.doctorName || null, system, consultationCode: enc.consultation_code, at: t, uploadId: b.uploadId, fileName: b.fileName });
    return ins;
  })();
  const recordId = `R-${r.record_id}`;
  events.publish(EVENTS.RECORD_CREATED, patientId, { patientId, healthId, recordId, encounterId: enc.encounter_id, consultationCode: enc.consultation_code, system, problem: b.problem || '', diagnosis: b.diagnosis || '', medicines: meds, savedAt: t });
  return recordId;
}
function recordsOf(patientId) {
  return db.prepare(`SELECT r.record_id, r.prescription_id, r.saved_at, r.document_type, r.file_name, r.ayush_system, r.problem, r.diagnosis, r.prakriti, x.prescription_details, x.instructions
    FROM patient_records r LEFT JOIN prescriptions x ON x.prescription_id = r.prescription_id WHERE r.patient_id = ? ORDER BY r.record_id`).all(patientId).map((r) => ({
    recordId: `R-${r.record_id}`, savedAt: r.saved_at, documentType: r.document_type, fileName: r.file_name, system: r.ayush_system, problem: r.problem, diagnosis: r.diagnosis, prakriti: r.prakriti,
    medicines: JSON.parse(r.prescription_details || '[]'), advice: r.instructions || '', ...rxx.recordExtras(r.prescription_id),
  }));
}
const uploadsOf = (patientId) => db.prepare('SELECT * FROM patient_uploads WHERE patient_id = ? ORDER BY upload_id').all(patientId)
  .map((u) => ({ uploadId: `U-${u.upload_id}`, fileName: u.file_name, documentType: u.mime_type, uploadedAt: u.uploaded_at, savedAt: u.uploaded_at, ...rxx.uploadExtras(u.upload_id) }));
const purge = (patientId) => db.transaction(() => {
  for (const f of db.prepare('SELECT document_reference r FROM patient_uploads WHERE patient_id = ?').all(patientId)) { try { fs.unlinkSync(path.join(STORAGE_DIR, path.basename(f.r))); } catch (e) { /* already gone */ } }
  db.prepare('DELETE FROM prescription_versions WHERE prescription_id IN (SELECT prescription_id FROM prescriptions WHERE patient_id = ?)').run(patientId);
  db.prepare('DELETE FROM prescription_files WHERE prescription_id IN (SELECT prescription_id FROM prescriptions WHERE patient_id = ?)').run(patientId);
  db.prepare('DELETE FROM doctor_visits WHERE patient_id = ?').run(patientId);
  db.prepare('DELETE FROM patient_records WHERE patient_id = ?').run(patientId);
  db.prepare('DELETE FROM prescriptions WHERE patient_id = ?').run(patientId);
  db.prepare('DELETE FROM patient_uploads WHERE patient_id = ?').run(patientId);
  db.prepare('DELETE FROM encounters WHERE patient_id = ?').run(patientId);
})();

// Ask the Shared Platform; send the right HTTP answer when access is refused.
async function guard(req, res, patient, system, mode) {
  const a = await checkAccess(req, { patient, system, mode });
  if (a.unavailable) { res.status(503).json({ message: 'Identity service is not available right now. Please retry.' }); return null; }
  if (!a.allowed) { res.status(a.status === 404 ? 404 : 403).json({ message: a.reason || 'Not allowed.' }); return null; }
  return a;
}
const resolveRef = (ref) => { const m = /^C-\d+$/.test(String(ref)) && db.prepare('SELECT patient_id FROM encounters WHERE consultation_code = ?').get(ref); return m ? m.patient_id : ref; };

// prescription versions, downloads, doctor-visit tracking (its own module + tables in clinical.db)
const rxx = require('./prescriptions')({ db, STORAGE_DIR, events, guard });

const app = createService('clinical', { jsonLimit: '20mb' });

// ================= encounters =================
app.post('/encounters', authenticate, async (req, res) => {
  const b = req.body || {};
  const system = str(b.ayushSystem) || null;
  if (system && !SYSTEM_NAMES.includes(system)) return invalid(res, { ayushSystem: 'Choose a valid AYUSH system' });
  if (b.mode && !['In-person', 'Video', 'Audio', 'Chat'].includes(b.mode)) return invalid(res, { mode: 'Choose a valid mode' });
  const a = await guard(req, res, resolveRef(b.patientId), system, 'write'); if (!a) return;
  const key = req.get('Idempotency-Key'); const prev = ix.get(key, 'encounters');
  if (prev) return res.status(prev.status).json(JSON.parse(prev.response));
  const p = a.patient; const id = uuid(); const code = newCode();
  ensurePrimary(p.patientId, p.healthId);
  db.prepare(`INSERT INTO encounters (encounter_id,consultation_code,patient_id,patient_health_id,doctor_reference_id,consultation_datetime,consultation_mode,reason,ayush_system,follow_up_date,status,created_at)
              VALUES (?,?,?,?,?,?,?,?,?,?, 'Scheduled', ?)`).run(id, code, p.patientId, p.healthId, req.user.role === 'practitioner' ? req.user.code : null, str(b.datetime) || now(), b.mode || null, str(b.reason), system, str(b.followUpDate), now());
  events.publish(EVENTS.ENCOUNTER_CREATED, p.patientId, { patientId: p.patientId, encounterId: id, consultationCode: code, system, reason: str(b.reason), doctor: req.user.role === 'practitioner' ? req.user.code : null, at: now() });
  if (req.user.role === 'practitioner') rxx.recordVisit({ patientId: p.patientId, doctorCode: req.user.code, doctorName: req.user.name, system, consultationCode: code, activity: 'Consultation', at: now() });
  const out = { encounterId: id, consultationId: code, status: 'Scheduled' };
  ix.set(key, 'encounters', 201, out);
  res.status(201).json(out);
});
app.get('/encounters', authenticate, async (req, res) => {
  const ref = resolveRef(req.query.patient);
  const a = await guard(req, res, ref, null, 'read'); if (!a) return;
  const list = db.prepare('SELECT * FROM encounters WHERE patient_id = ? ORDER BY created_at').all(a.patient.patientId)
    .filter((e) => !a.systems || !e.ayush_system || a.systems.includes(e.ayush_system)).map(encView);
  res.json(list);
});
app.get('/encounters/:code', authenticate, async (req, res) => {
  const e = db.prepare('SELECT * FROM encounters WHERE consultation_code = ?').get(req.params.code);
  if (!e) return res.status(404).json({ message: 'Consultation not found.' });
  const a = await guard(req, res, e.patient_id, e.ayush_system, 'read'); if (!a) return;
  res.json(encView(e));
});
app.patch('/encounters/:code', authenticate, async (req, res) => {
  if (req.user.role !== 'practitioner') return forbid(res, 'Only a practitioner can update a consultation.');
  const e = db.prepare('SELECT * FROM encounters WHERE consultation_code = ?').get(req.params.code);
  if (!e) return res.status(404).json({ message: 'Consultation not found.' });
  const a = await guard(req, res, e.patient_id, e.ayush_system, 'write'); if (!a) return;
  const b = req.body || {};
  if (b.status && !['Scheduled', 'Completed', 'Cancelled', 'No-show'].includes(b.status)) return invalid(res, { status: 'Choose a valid status' });
  db.prepare('UPDATE encounters SET status = COALESCE(?, status), clinical_notes = COALESCE(?, clinical_notes), follow_up_date = COALESCE(?, follow_up_date), doctor_reference_id = ? WHERE encounter_id = ?')
    .run(b.status || null, str(b.notes), str(b.followUpDate), req.user.code, e.encounter_id);
  audit(req, { action: 'ENCOUNTER_UPDATED', type: 'encounter', ref: e.encounter_id, reason: b.status || null });
  res.json(encView(db.prepare('SELECT * FROM encounters WHERE encounter_id = ?').get(e.encounter_id)));
});

// Appointments are shared clinical workflow records. Patient visibility is consent-checked;
// practitioners can only manage appointments assigned to their own verified doctor code.
const appointmentView = (a) => ({
  appointmentId: a.appointment_id, patientId: a.patient_id, patientName: a.patient_name || null, healthId: a.patient_health_id,
  doctorId: a.doctor_reference_id, system: a.ayush_system, scheduledAt: a.scheduled_at,
  durationMinutes: a.duration_minutes, mode: a.consultation_mode, reason: a.reason,
  status: a.status, createdAt: a.created_at, updatedAt: a.updated_at,
});
const APPOINTMENT_STATUSES = ['Booked', 'Confirmed', 'Completed', 'Cancelled', 'No-show'];
const APPOINTMENT_MODES = ['In-person', 'Video', 'Audio', 'Chat'];
const validDateTime = (v) => typeof v === 'string' && !Number.isNaN(Date.parse(v)) && /^\d{4}-\d{2}-\d{2}T/.test(v);

app.get('/doctors/:doctorId/booked', authenticate, (req, res) => {
  const id = req.params.doctorId;
  const botId = id === 'DR-3641-0839' ? 'D-2' : id;
  const rows = db.prepare("SELECT scheduled_at, duration_minutes FROM appointments WHERE doctor_reference_id IN (?,?) AND status NOT IN ('Cancelled','No-show')").all(id, botId);
  res.json(rows.map((r) => ({ at: r.scheduled_at, minutes: r.duration_minutes || 30 })));
});

app.get('/patients/:id/notifications', authenticate, async (req, res) => {
  if (req.user.role !== 'patient') return forbid(res);
  const a = await guard(req, res, resolveRef(req.params.id), null, 'read'); if (!a) return;
  const list = db.prepare("SELECT appointment_id, status, scheduled_at, updated_at FROM appointments WHERE patient_id=? AND status IN ('Confirmed','Cancelled')").all(a.patient.patientId)
    .map((x) => ({ key: x.appointment_id + x.status, type: 'appointment', status: x.status, scheduledAt: x.scheduled_at, at: x.updated_at }));
  try {
    recordsOf(a.patient.patientId).forEach((r, i) => {
      const p = r.prescription || r;
      if (p.edited && p.updatedAt) list.push({ key: 'rx' + i + p.updatedAt, type: 'prescription', at: p.updatedAt });
    });
  } catch (e) { console.error('[notifications]', e.message); }
  res.json(list.sort((x, y) => new Date(y.at) - new Date(x.at)).slice(0, 20));
});

const feedbackHits = new Map();
app.post('/feedback', (req, res) => {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const hits = (feedbackHits.get(ip) || []).filter((t) => Date.now() - t < 3600000);
  if (hits.length >= 5) return res.status(429).json({ message: 'Too many submissions. Please try again later.' });
  const b = req.body || {};
  const rating = Number(b.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ message: 'Please choose a rating from 1 to 5.' });
  const clean = (v, n) => (typeof v === 'string' ? v.trim().slice(0, n) : '') || null;
  try {
    db.prepare('INSERT INTO site_feedback (feedback_id,rating,message,name,created_at) VALUES (?,?,?,?,?)')
      .run(uuid(), rating, clean(b.message, 2000), clean(b.name, 80), now());
  } catch (e) { console.error('[feedback]', e.message); return res.status(500).json({ message: 'Could not save feedback.' }); }
  hits.push(Date.now()); feedbackHits.set(ip, hits);
  res.status(201).json({ saved: true });
});

app.post('/appointments', authenticate, async (req, res) => {
  const b = req.body || {};
  if (!['patient', 'practitioner'].includes(req.user.role)) return forbid(res);
  if (!b.patientId || !b.doctorId || !validDateTime(b.scheduledAt)) return invalid(res, { patientId: 'Patient is required', doctorId: 'Doctor is required', scheduledAt: 'Provide a valid ISO date/time' });
  if (!SYSTEM_NAMES.includes(b.system)) return invalid(res, { system: `Choose the AYUSH system supported by this application: ${SYSTEM_NAMES.join(', ')}` });
  if (b.mode && !APPOINTMENT_MODES.includes(b.mode)) return invalid(res, { mode: 'Choose a valid consultation mode' });
  const duration = Number(b.durationMinutes || 30);
  if (!Number.isInteger(duration) || duration < 10 || duration > 180) return invalid(res, { durationMinutes: 'Duration must be 10–180 minutes' });
  if (req.user.role === 'practitioner' && req.user.code !== b.doctorId) return forbid(res, 'Practitioners can only book appointments under their own doctor account.');
  const a = await guard(req, res, resolveRef(b.patientId), b.system, 'write'); if (!a) return;
  const doctor = String(b.doctorId).trim();
  const slot = new Date(b.scheduledAt).toISOString();
  const conflict = db.prepare(`SELECT 1 FROM appointments WHERE doctor_reference_id=? AND scheduled_at=? AND status NOT IN ('Cancelled','No-show')`).get(doctor, slot);
  if (conflict) return res.status(409).json({ message: 'This doctor already has an appointment at that time. Please choose another slot.' });
  const id = uuid(); const t = now();
  db.prepare(`INSERT INTO appointments (appointment_id,patient_id,patient_health_id,patient_name,doctor_reference_id,ayush_system,scheduled_at,duration_minutes,consultation_mode,reason,status,created_by_role,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,'Booked',?,?,?)`)
    .run(id, a.patient.patientId, a.patient.healthId || null, a.patient.name || a.patient.fullName || null, doctor, b.system, slot, duration, b.mode || 'In-person', str(b.reason), req.user.role, t, t);
  audit(req, { action: 'APPOINTMENT_BOOKED', type: 'appointment', ref: id, reason: b.system });
  res.status(201).json(appointmentView(db.prepare('SELECT * FROM appointments WHERE appointment_id=?').get(id)));
});

app.get('/patients/:id/appointments', authenticate, async (req, res) => {
  const a = await guard(req, res, resolveRef(req.params.id), null, 'read'); if (!a) return;
  const rows = db.prepare('SELECT * FROM appointments WHERE patient_id=? ORDER BY scheduled_at DESC').all(a.patient.patientId)
    .filter((x) => !a.systems || a.systems.includes(x.ayush_system));
  res.json({ appointments: rows.map(appointmentView), restricted: !!a.systems });
});

function pullBotBookings(doctorId) {
  try {
    const remote = require('../../../libs/common/pgdb');
    const rows = remote.prepare('SELECT * FROM appointments WHERE doctor_reference_id=?').all(doctorId === 'DR-3641-0839' ? 'D-2' : doctorId);
    const add = local.prepare('INSERT OR IGNORE INTO appointments (appointment_id,patient_id,patient_health_id,patient_name,doctor_reference_id,ayush_system,scheduled_at,duration_minutes,consultation_mode,reason,status,created_by_role,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
    const iso = (v) => new Date(v || Date.now()).toISOString();
    let added = 0;
    for (const r of rows) {
      try {
        if (!r.appointment_id || !r.scheduled_at) { console.log('[bot-sync] columns:', Object.keys(r).join(',')); continue; }
        added += add.run(r.appointment_id, r.patient_id, r.patient_health_id || null, r.patient_name || null, doctorId,
          SYSTEM_NAMES.includes(r.ayush_system) ? r.ayush_system : 'Siddha', iso(/(Z|[+-]\d\d:\d\d)$/.test(r.scheduled_at) ? r.scheduled_at : r.scheduled_at + '+05:30'), r.duration_minutes || 30, APPOINTMENT_MODES.includes(r.consultation_mode) ? r.consultation_mode : 'In-person',
          r.reason || null, APPOINTMENT_STATUSES.includes(r.status) ? r.status : 'Booked', r.created_by_role || 'patient', iso(r.created_at), iso(r.updated_at)).changes;
      } catch (e) { console.error('[bot-sync] skipped:', e.message); }
    }
    console.log('[bot-sync] found ' + rows.length + ', added ' + added);
  } catch (e) { console.error('[bot-sync]', e.message); }
}

app.get('/doctors/:doctorId/appointments', authenticate, async (req, res) => {
  if (req.user.role !== 'practitioner' || req.user.code !== req.params.doctorId) return forbid(res, 'You can only view your own appointments.');
  // Appointment requests expose only the minimum booking details to the assigned doctor.
  // Clinical records remain separately protected by patient consent in their own endpoints.
  if (req.params.doctorId === 'DR-3641-0839') db.prepare("UPDATE appointments SET doctor_reference_id=? WHERE doctor_reference_id='D-2'").run(req.params.doctorId);
  const rows = db.prepare('SELECT * FROM appointments WHERE doctor_reference_id=? ORDER BY scheduled_at').all(req.params.doctorId);
  res.json({ appointments: rows.map(appointmentView) });
});

app.patch('/appointments/:id', authenticate, async (req, res) => {
  const row = db.prepare('SELECT * FROM appointments WHERE appointment_id=?').get(req.params.id);
  if (!row) return res.status(404).json({ message: 'Appointment not found.' });
  const isPatient = req.user.role === 'patient';
  const isDoctor = req.user.role === 'practitioner' && req.user.code === row.doctor_reference_id;
  if (!isPatient && !isDoctor) return forbid(res, 'You cannot update this appointment.');
  // Appointment management is separate from clinical-record consent. The assigned doctor may
  // confirm/decline their booking; a patient may update only their own booking.
  if (isPatient && req.user.profileId !== row.patient_id) return forbid(res, 'You can only update your own appointment.');
  const b = req.body || {};
  if (b.status && !APPOINTMENT_STATUSES.includes(b.status)) return invalid(res, { status: 'Choose a valid appointment status' });
  if (b.scheduledAt !== undefined && !validDateTime(b.scheduledAt)) return invalid(res, { scheduledAt: 'Provide a valid ISO date/time' });
  if (b.mode && !APPOINTMENT_MODES.includes(b.mode)) return invalid(res, { mode: 'Choose a valid consultation mode' });
  if (isPatient && b.status && b.status !== 'Cancelled') return forbid(res, 'Patients may only cancel their own appointment.');
  if (isPatient && row.status === 'Completed') return res.status(409).json({ message: 'Completed appointments cannot be changed.' });
  const scheduledAt = b.scheduledAt ? new Date(b.scheduledAt).toISOString() : row.scheduled_at;
  if (scheduledAt !== row.scheduled_at && row.status !== 'Cancelled') {
    const conflict = db.prepare(`SELECT 1 FROM appointments WHERE doctor_reference_id=? AND scheduled_at=? AND appointment_id<>? AND status NOT IN ('Cancelled','No-show')`).get(row.doctor_reference_id, scheduledAt, row.appointment_id);
    if (conflict) return res.status(409).json({ message: 'This doctor already has an appointment at that time.' });
  }
  const duration = b.durationMinutes === undefined ? row.duration_minutes : Number(b.durationMinutes);
  if (!Number.isInteger(duration) || duration < 10 || duration > 180) return invalid(res, { durationMinutes: 'Duration must be 10–180 minutes' });
  const status = b.status || row.status;
  db.prepare('UPDATE appointments SET scheduled_at=?, duration_minutes=?, consultation_mode=?, reason=?, status=?, updated_at=? WHERE appointment_id=?')
    .run(scheduledAt, duration, b.mode || row.consultation_mode, b.reason === undefined ? row.reason : str(b.reason), status, now(), row.appointment_id);
  audit(req, { action: status === 'Cancelled' ? 'APPOINTMENT_CANCELLED' : 'APPOINTMENT_UPDATED', type: 'appointment', ref: row.appointment_id, reason: status });
  res.json(appointmentView(db.prepare('SELECT * FROM appointments WHERE appointment_id=?').get(row.appointment_id)));
});

// ================= records / uploads =================
// Reads a prescription / report photo and returns a DRAFT the patient checks before saving (the reader lives in Integrations).
app.post('/records/extract', authenticate, mem.single('file'), async (req, res) => {
  if (!['patient', 'practitioner'].includes(req.user.role)) return forbid(res);
  if (!req.file) return res.status(400).json({ message: 'No file received.' });
  if (!['application/pdf', 'image/jpeg', 'image/png'].includes(req.file.mimetype)) return res.status(400).json({ message: 'Only JPG, PNG or PDF files are allowed.' });
  const r = await integrations.post('/internal/reader/read', { mime: req.file.mimetype, base64: req.file.buffer.toString('base64') }, { timeout: 90000, requestId: req.id });
  if (!r.ok) return res.status(r.status === 503 ? 503 : 500).json({ message: r.status === 503 ? 'The document reader is not available right now.' : 'Could not read the file.' });
  const ex = r.data.ex; const raw = r.data.raw || '';
  const ai = ex._engine === 'AI vision';
  // Udal Thegi (constitution) in Siddha terms: Vali / Azhal / Iyya (Vatham / Pitham / Kabam are accepted spellings too)
  const thegiSrc = String((ex.findings && (ex.findings['Udal Thegi'] || ex.findings.Mukkutram)) || raw);
  const prak = [['Vali', /\b(?:vali|vatham|vata)\b/i], ['Azhal', /\b(?:azhal|pitham|pitta)\b/i], ['Iyya', /\b(?:iyam|iyyam|iyya|kabam|kapham|kapha)\b/i]].filter(([, re]) => re.test(thegiSrc)).map(([n]) => n).join('-');
  const sys = { ayurveda: 'Ayurveda', yoga: 'Yoga & Naturopathy', unani: 'Unani', siddha: 'Siddha', homoeopathy: 'Homoeopathy' }[ex.system] || 'Siddha';
  let note = ai ? '' : 'Read with the offline English OCR reader. Handwriting and Hindi may be missed. AI vision is not configured on this server; add ANTHROPIC_API_KEY to .env to enable it. Please verify every field before saving.';
  if (!ai && ex._note && /PDF/.test(ex._note)) note = ex._note;
  res.json({
    documentType: (req.body && req.body.documentType) || 'Prescription', system: sys, problem: ex.complaint || '', diagnosis: ex.diagnosis || '', prakriti: prak,
    medicines: (ex.medicines || []).map((m) => ({ name: m.name || '', dose: m.dose || '', timing: m.freq || (m.extra && m.extra.Kala) || '', duration: m.duration || '' })), advice: ex.advice || '', readWithAi: ai, note,
  });
});

app.post('/records', authenticate, async (req, res) => {
  const b = req.body || {};
  const system = SYSTEM_NAMES.includes(b.system) ? b.system : 'Siddha';
  const a = await guard(req, res, resolveRef(b.healthId), system, 'write'); if (!a) return;
  const key = req.get('Idempotency-Key'); const prev = ix.get(key, 'records');
  if (prev) return res.status(prev.status).json(JSON.parse(prev.response));
  const recordId = createRecord(a.patient.patientId, a.patient.healthId, { ...b, system, doctorId: req.user.role === 'practitioner' ? req.user.code : null, doctorName: req.user.role === 'practitioner' ? req.user.name : null });
  const out = { recordId };
  ix.set(key, 'records', 201, out);
  res.status(201).json(out);
});
app.get('/patients/:id/records', authenticate, async (req, res) => {
  const a = await guard(req, res, resolveRef(req.params.id), null, 'read'); if (!a) return;
  res.json({ records: recordsOf(a.patient.patientId).filter((r) => !a.systems || a.systems.includes(r.system)), uploads: uploadsOf(a.patient.patientId) });
});
app.post('/patients/:id/prescriptions', authenticate, disk.single('file'), async (req, res) => {
  const drop = () => { if (req.file) fs.unlink(req.file.path, () => {}); };
  const a = await guard(req, res, resolveRef(req.params.id), null, 'write'); if (!a) return drop();
  if (!req.file) return res.status(400).json({ message: 'No file received.' });
  const r = db.prepare('INSERT INTO patient_uploads (patient_id,file_name,mime_type,size,document_reference,uploaded_at) VALUES (?,?,?,?,?,?) RETURNING upload_id')
    .get(a.patient.patientId, req.file.originalname, req.file.mimetype, req.file.size, req.file.filename, now());
  res.status(201).json({ uploadId: `U-${r.upload_id}`, fileName: req.file.originalname });
});

// ================= internal (other services only) =================
const internal = express.Router();
internal.use(serviceOnly);
internal.post('/encounters/ensure', (req, res) => {
  const { patientId, healthId } = req.body || {};
  if (!patientId) return res.status(400).json({ message: 'patientId is required.' });
  const e = ensurePrimary(patientId, healthId);
  res.json({ encounterId: e.encounter_id, consultationId: e.consultation_code });
});
internal.get('/encounters/by-code/:code', (req, res) => {
  const e = db.prepare('SELECT * FROM encounters WHERE consultation_code = ?').get(req.params.code);
  return e ? res.json(encView(e)) : res.status(404).json({ message: 'Consultation not found.' });
});
internal.get('/patients/:pid/records', (req, res) => {
  const e = db.prepare('SELECT consultation_code c FROM encounters WHERE patient_id = ? AND is_primary = 1').get(req.params.pid);
  res.json({ consultationId: e ? e.c : null, records: recordsOf(req.params.pid), uploads: uploadsOf(req.params.pid) });
});
internal.post('/records', (req, res) => {
  const { patientId, healthId, record } = req.body || {};
  if (!patientId || !record) return res.status(400).json({ message: 'patientId and record are required.' });
  res.status(201).json({ recordId: createRecord(patientId, healthId, record) });
});
internal.post('/uploads', (req, res) => {
  const { patientId, fileName, mime, base64 } = req.body || {};
  if (!patientId || !EXT[mime] || !base64) return res.status(400).json({ message: 'patientId, mime and base64 are required.' });
  const buf = Buffer.from(base64, 'base64'); const file = `${uuid()}${EXT[mime]}`;
  fs.writeFileSync(path.join(STORAGE_DIR, file), buf);
  const r = db.prepare('INSERT INTO patient_uploads (patient_id,file_name,mime_type,size,document_reference,uploaded_at) VALUES (?,?,?,?,?,?) RETURNING upload_id').get(patientId, fileName || `upload${EXT[mime]}`, mime, buf.length, file, now());
  res.status(201).json({ uploadId: r.upload_id });
});
internal.get('/patients/:pid/uploads/count', (req, res) => res.json({ n: db.prepare('SELECT COUNT(*) n FROM patient_uploads WHERE patient_id = ?').get(req.params.pid).n }));
internal.delete('/patients/:pid', (req, res) => { purge(req.params.pid); res.json({ deleted: true }); });
internal.post('/events', events.handler(async (e) => {
  const d = e.data || {};
  if (e.type === EVENTS.PATIENT_CREATED) ensurePrimary(d.patientId, d.healthId);
  else if (e.type === EVENTS.PATIENT_DELETED) purge(d.patientId);
  else if (e.type === EVENTS.ASSESSMENT_SAVED && d.consultationCode) { // the doctor who saved a form and the diagnosis note appear on the encounter
    db.prepare('UPDATE encounters SET doctor_reference_id = COALESCE(?, doctor_reference_id), ayush_system = COALESCE(ayush_system, ?), clinical_notes = COALESCE(?, clinical_notes) WHERE consultation_code = ?')
      .run(d.doctor || null, d.system || null, d.diagnosisNote || null, d.consultationCode);
    if (d.doctor) rxx.recordVisit({ patientId: d.patientId, doctorCode: d.doctor, system: d.system, consultationCode: d.consultationCode, activity: 'Assessment', at: d.savedAt });
  }
}));
rxx.mountInternal(internal);
app.use('/internal', internal);
rxx.mount(app);

finish(app, 'clinical');
listen(app, 'clinical');
events.subscribe('clinical', `${SERVICES.clinical.url}/internal/events`, [EVENTS.PATIENT_CREATED, EVENTS.PATIENT_DELETED, EVENTS.ASSESSMENT_SAVED]);
