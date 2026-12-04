'use strict';
const { Worker, MessageChannel, receiveMessageOnPort } = require('worker_threads');
const path = require('path');
const worker = new Worker(path.join(__dirname, 'pg-worker.js'));
worker.unref();
const flag = new Int32Array(new SharedArrayBuffer(4));
const CAMEL = { consentid: 'consentId', doctorid: 'doctorId' };
function call(sql, params) {
  const { port1, port2 } = new MessageChannel();
  Atomics.store(flag, 0, 0);
  worker.postMessage({ sab: flag.buffer, port: port2, sql, params }, [port2]);
  if (Atomics.wait(flag, 0, 0, 30000) === 'timed-out') throw new Error('Database timed out: ' + sql.slice(0, 80));
  const m = receiveMessageOnPort(port1);
  port1.close();
  if (!m) throw new Error('No database response');
  if (m.message.error) throw Object.assign(new Error(m.message.error.message), { code: m.message.error.code });
  return m.message.result;
}
function translate(sql) {
  let s = sql.trim().replace(/;\s*$/, '');
  let ignore = false;
  if (/^INSERT\s+OR\s+IGNORE\s+INTO/i.test(s)) { s = s.replace(/^INSERT\s+OR\s+IGNORE\s+INTO/i, 'INSERT INTO'); ignore = true; }
  if (/INSERT\s+OR\s+REPLACE/i.test(s)) throw new Error('INSERT OR REPLACE needs a manual ON CONFLICT rewrite: ' + s.slice(0, 90));
  let i = 0;
  s = s.replace(/\?/g, () => '$' + (++i));
  return ignore ? s + ' ON CONFLICT DO NOTHING' : s;
}
const fix = (row) => {
  if (!row) return row;
  for (const k of Object.keys(row)) if (CAMEL[k]) { row[CAMEL[k]] = row[k]; delete row[k]; }
  return row;
};
const args = (p) => p.flat().map((v) => (v === undefined ? null : v));
let depth = 0;
const db = {
  prepare(sql) {
    const t = translate(sql);
    return {
      get: (...p) => fix(call(t, args(p)).rows[0]),
      all: (...p) => call(t, args(p)).rows.map(fix),
      run: (...p) => ({ changes: call(t, args(p)).rowCount, lastInsertRowid: null }),
    };
  },
  exec(sql) {
    if (/CREATE\s+(TABLE|INDEX|UNIQUE)|ALTER\s+TABLE|PRAGMA/i.test(sql)) return db;
    call(sql.trim(), []);
    return db;
  },
  pragma() { return []; },
  close() {},
  transaction(fn) {
    return (...a) => {
      if (depth > 0) return fn(...a);
      call('BEGIN', []);
      depth++;
      try { const r = fn(...a); call('COMMIT', []); return r; }
      catch (e) { try { call('ROLLBACK', []); } catch (x) {} throw e; }
      finally { depth--; }
    };
  },
};
module.exports = db;
