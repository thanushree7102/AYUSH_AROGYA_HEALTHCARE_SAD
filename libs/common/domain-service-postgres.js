// PostgreSQL implementation for Siddha only. Does not change the shared SQLite plumbing used by Yoga.
'use strict';

const crypto = require('crypto');
const express = require('express');
const { query, withTransaction } = require('./postgres');
const { createService, finish, listen, authenticate, serviceOnly, forbid, invalid } = require('./http');
const { validateFields, str } = require('./validate');
const { checkAccess, clinical, audit } = require('./internal');
const { security } = (() => ({ security: require('./security') }))();
const { SERVICES, SYSTEMS, EVENTS } = require('./config');

module.exports = function buildSiddhaPostgresService({ parts, strict = true, extraRoutes = null, onSave = null }) {
  const key = 'siddha';
  process.env.SERVICE_NAME = key;
  const label = SYSTEMS.siddha;
  const T = 'siddha_parts';
  const A = 'siddha_assessments';
  const app = createService(key);
  const partById = Object.fromEntries(parts.map((p) => [p.id, p]));

  async function latest(cid, part) {
    const r = await query(
      `SELECT data, version, saved_at FROM ${T}
       WHERE consultation_code=$1 AND part=$2 ORDER BY version DESC LIMIT 1`,
      [cid, part]
    );
    const row = r.rows[0];
    return row ? { ...(typeof row.data === 'string' ? JSON.parse(row.data) : row.data), _version: row.version, _savedAt: row.saved_at } : null;
  }

  async function open(req, res, mode) {
    const r = await clinical.get(`/internal/encounters/by-code/${encodeURIComponent(req.params.cid)}`, { requestId: req.id });
    if (r.status === 503) { res.status(503).json({ message: 'Consultation service is not available right now. Please retry.' }); return null; }
    if (!r.ok) { res.status(404).json({ message: 'Consultation not found.' }); return null; }
    const a = await checkAccess(req, { patient: r.data.patientId, system: label, mode });
    if (a.unavailable) { res.status(503).json({ message: 'Identity service is not available right now. Please retry.' }); return null; }
    if (!a.allowed) { res.status(403).json({ message: a.reason || 'Not allowed.' }); return null; }
    return { enc: r.data, patient: a.patient };
  }

  // Durable outbox publisher: persisted in the same PostgreSQL transaction as the clinical change.
  let flushing = false;
  async function flush() {
    if (flushing) return;
    flushing = true;
    try {
      const pending = await query(
        `SELECT id,type,subject,data FROM siddha_event_outbox
         WHERE sent=false AND attempts < 40 ORDER BY at LIMIT 50`
      );
      for (const e of pending.rows) {
        try {
          const r = await fetch(`${SERVICES.bus.url}/publish`, {
            method: 'POST', signal: AbortSignal.timeout(5000),
            headers: { 'Content-Type': 'application/json', 'X-Service-Token': security.serviceToken(key) },
            body: JSON.stringify({ id: e.id, type: e.type, source: key, subject: e.subject, data: e.data || {} })
          });
          if (!r.ok) throw new Error(`bus answered ${r.status}`);
          await query('UPDATE siddha_event_outbox SET sent=true WHERE id=$1', [e.id]);
        } catch (err) {
          await query('UPDATE siddha_event_outbox SET attempts=attempts+1,last_error=$1 WHERE id=$2', [String(err.message).slice(0,200), e.id]);
          break;
        }
      }
    } catch (err) {
      console.error('[siddha] outbox flush failed:', err.message);
    } finally { flushing = false; }
  }
  const timer = setInterval(flush, 2000);
  timer.unref();

  async function publish(client, type, subject, data) {
    const id = crypto.randomUUID();
    await client.query(
      `INSERT INTO siddha_event_outbox (id,type,subject,data,at)
       VALUES ($1,$2,$3,$4::jsonb,NOW())`,
      [id, type, subject == null ? null : String(subject), JSON.stringify(data || {})]
    );
    setImmediate(flush);
    return id;
  }

  app.get('/forms', authenticate, (req, res) => res.json({
    system: label, key,
    parts: parts.map(({ id, label: l, practitionerOnly, fields, help }) =>
      ({ id, label: l, practitionerOnly: !!practitionerOnly, fields, help: help || null }))
  }));

  const ctx = { app, T, label, key, latest, open, partById, query, withTransaction };
  if (extraRoutes) extraRoutes(ctx);

  app.get('/consultations/:cid/summary', authenticate, async (req, res, next) => {
    try {
      const o = await open(req, res, 'read'); if (!o) return;
      const entries = await Promise.all(parts.map(async (p) => [p.id, await latest(req.params.cid, p.id)]));
      res.json(Object.fromEntries(entries));
    } catch (e) { next(e); }
  });

  app.get('/consultations/:cid/:part/versions', authenticate, async (req, res, next) => {
    try {
      const { cid, part } = req.params;
      if (!partById[part]) return res.status(404).json({ message: 'Unknown form.' });
      const o = await open(req, res, 'read'); if (!o) return;
      const r = await query(
        `SELECT version, saved_by AS "savedBy", saved_role AS "savedRole", saved_at AS "savedAt"
         FROM ${T} WHERE consultation_code=$1 AND part=$2 ORDER BY version DESC`,
        [cid, part]
      );
      res.json(r.rows);
    } catch (e) { next(e); }
  });

  app.get('/consultations/:cid/:part', authenticate, async (req, res, next) => {
    try {
      const { cid, part } = req.params;
      if (!partById[part]) return res.status(404).json({ message: 'Unknown form.' });
      const o = await open(req, res, 'read'); if (!o) return;
      const d = await latest(cid, part);
      return d ? res.json(d) : res.status(404).json({ message: 'Nothing saved yet.' });
    } catch (e) { next(e); }
  });

  app.post('/consultations/:cid/:part', authenticate, async (req, res, next) => {
    try {
      const { cid, part } = req.params;
      const def = partById[part];
      if (!def) return res.status(404).json({ message: 'Unknown form.' });
      if (def.practitionerOnly && req.user.role !== 'practitioner') return forbid(res, 'Only a practitioner can record this part.');
      const body = req.body;
      if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.keys(body).length) return res.status(400).json({ message: 'Nothing to save.' });
      if (strict) { const errors = validateFields(def.fields, body); if (Object.keys(errors).length) return invalid(res, errors); }
      const o = await open(req, res, 'write'); if (!o) return;
      const idemKey = req.get('Idempotency-Key');
      const route = `${cid}/${part}`;
      if (idemKey) {
        const previous = await query('SELECT status,response FROM siddha_idempotency WHERE key=$1 AND route=$2', [idemKey, route]);
        if (previous.rowCount) return res.status(previous.rows[0].status).json(previous.rows[0].response);
      }
      const savedAt = new Date().toISOString();
      const by = req.user.role === 'practitioner' ? req.user.code : req.user.role;
      const version = await withTransaction(async (client) => {
        // Lock the consultation/part version stream to avoid concurrent duplicate versions.
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`${cid}:${part}`]);
        const lastResult = await client.query(
          `SELECT COALESCE(MAX(version),0)::int AS v FROM ${T}
           WHERE consultation_code=$1 AND part=$2`,
          [cid, part]
        );
        const nextVersion = lastResult.rows[0].v + 1;
        await client.query(
          `INSERT INTO ${T}
           (id,consultation_code,patient_id,encounter_id,part,version,data,saved_by,saved_role,saved_at)
           VALUES (nextval('public.siddha_parts_id_seq'),$1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [cid, o.enc.patientId, o.enc.encounterId, part, nextVersion, JSON.stringify(body), by, req.user.role, savedAt]
        );
        const assessment = await client.query(`SELECT summary FROM ${A} WHERE encounter_id=$1 FOR UPDATE`, [o.enc.encounterId]);
        const oldSummary = assessment.rowCount
          ? (typeof assessment.rows[0].summary === 'string' ? JSON.parse(assessment.rows[0].summary) : assessment.rows[0].summary)
          : {};
        const summary = { ...oldSummary, ...(def.summary ? def.summary(body) : {}) };
        const assessedBy = req.user.role === 'practitioner' ? req.user.code : null;
        await client.query(
          `INSERT INTO ${A} (assessment_id,patient_id,encounter_id,consultation_code,summary,assessed_by,assessed_at)
           VALUES ($1,$2,$3,$4,$5::text,$6,$7)
           ON CONFLICT (encounter_id) DO UPDATE SET
             summary=EXCLUDED.summary,
             assessed_by=COALESCE(EXCLUDED.assessed_by,${A}.assessed_by),
             assessed_at=EXCLUDED.assessed_at`,
          [crypto.randomUUID(), o.enc.patientId, o.enc.encounterId, cid, JSON.stringify(summary), assessedBy, savedAt]
        );
        const eventData = {
          patientId: o.enc.patientId, healthId: o.patient.healthId, encounterId: o.enc.encounterId,
          consultationCode: cid, system: label, part, partLabel: def.label, version: nextVersion,
          doctor: assessedBy, savedBy: by, savedAt, title: `${label}: ${def.label}`,
          text: def.brief ? def.brief(body) : Object.values(body).filter((v) => typeof v === 'string' && v).slice(0, 2).join(' | ').slice(0, 200),
          diagnosisNote: part === 'diagnosis' ? [str(body.diagnosis), str(body.notes)].filter(Boolean).join('\n') || null : null
        };
        await publish(client, EVENTS.ASSESSMENT_SAVED, o.enc.patientId, eventData);
        if (idemKey) {
          const response = { ok: true, consultationId: cid, version: nextVersion, savedAt };
          await client.query(
            `INSERT INTO siddha_idempotency(key,route,status,response) VALUES($1,$2,201,$3::jsonb)
             ON CONFLICT(key,route) DO NOTHING`,
            [idemKey, route, JSON.stringify(response)]
          );
        }
        return nextVersion;
      });
      if (onSave) await onSave({ part, body, enc: o.enc, user: req.user });
      audit(req, { action: 'FORM_SAVED', type: `siddha.${part}`, ref: cid });
      res.status(201).json({ ok: true, consultationId: cid, version, savedAt });
    } catch (e) { next(e); }
  });

  const internal = express.Router();
  internal.use(serviceOnly);
  internal.get('/patients/:pid/assessments', async (req, res, next) => {
    try {
      const r = await query(
        `SELECT consultation_code AS "consultationCode", summary,
                assessed_by AS "assessedBy", assessed_at AS "assessedAt"
         FROM ${A} WHERE patient_id=$1`,
        [req.params.pid]
      );
      res.json(r.rows.map((row) => ({ ...row, summary: typeof row.summary === 'string' ? JSON.parse(row.summary) : row.summary })));
    } catch (e) { next(e); }
  });
  internal.delete('/patients/:pid', async (req, res, next) => {
    try {
      await withTransaction(async (client) => {
        await client.query(`DELETE FROM ${T} WHERE patient_id=$1`, [req.params.pid]);
        await client.query(`DELETE FROM ${A} WHERE patient_id=$1`, [req.params.pid]);
      });
      res.json({ deleted: true });
    } catch (e) { next(e); }
  });
  internal.post('/events', async (req, res, next) => {
    try {
      const e = req.body || {};
      if (!e.id || !e.type) return res.status(400).json({ message: 'Invalid event.' });
      const exists = await query('SELECT 1 FROM siddha_processed_events WHERE id=$1', [e.id]);
      if (exists.rowCount) return res.json({ ok: true, duplicate: true });
      await withTransaction(async (client) => {
        if (e.type === EVENTS.PATIENT_DELETED) {
          await client.query(`DELETE FROM ${T} WHERE patient_id=$1`, [e.data.patientId]);
          await client.query(`DELETE FROM ${A} WHERE patient_id=$1`, [e.data.patientId]);
        }
        await client.query(
          `INSERT INTO siddha_processed_events(id,type,at) VALUES($1,$2,NOW()) ON CONFLICT(id) DO NOTHING`,
          [e.id, e.type]
        );
      });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });
  app.use('/internal', internal);

  finish(app, key);
  const server = listen(app, key);
  // Event bus subscription retries asynchronously; no blocking server startup.
  (async () => {
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`${SERVICES.bus.url}/subscribe`, {
          method: 'POST', signal: AbortSignal.timeout(4000),
          headers: { 'Content-Type': 'application/json', 'X-Service-Token': security.serviceToken(key) },
          body: JSON.stringify({ name: key, url: `${SERVICES[key].url}/internal/events`, types: [EVENTS.PATIENT_DELETED] })
        });
        if (r.ok) return;
      } catch (_) {}
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    console.error('[siddha] could not register with the event bus');
  })();
  server.on('close', () => clearInterval(timer));
  return { app, server, query, flush };
};
