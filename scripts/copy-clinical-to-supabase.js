// One-time copy of the medical records already in the local clinical.db into Supabase.
// Preview:  node scripts/copy-clinical-to-supabase.js
// Copy:     node scripts/copy-clinical-to-supabase.js --apply
// Only adds rows. record_id / upload_id get new numbers in Supabase. Safe to run again.
try { require('dotenv').config(); } catch (e) { /* optional */ }
const path = require('path');
const { openDb } = require('../libs/common/db');
const pg = require('../libs/common/pgdb');
const APPLY = process.argv.includes('--apply');
const local = openDb(path.join(__dirname, '..', 'services', 'common-clinical-service', 'database'), 'clinical.db', 'common-clinical-service');
const TABLES = [ // [table, columns that identify a row, auto-numbered column]
  ['encounters', ['encounter_id']],
  ['prescriptions', ['prescription_id']],
  ['patient_uploads', ['patient_id', 'document_reference'], 'upload_id'],
  ['prescription_versions', ['prescription_id', 'version_no']],
  ['prescription_files', ['prescription_id']],
  ['patient_records', ['patient_id', 'prescription_id', 'saved_at'], 'record_id'],
  ['doctor_visits', ['patient_id', 'doctor_code', 'visit_date', 'ayush_system']],
];
const uploadIds = new Map();
let failed = 0;
for (const [table, key, auto] of TABLES) {
  const cols = pg.prepare("SELECT column_name AS c, column_default AS d, is_identity AS i FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ?").all(table);
  if (!cols.length) { console.log('MISSING table in Supabase:', table); failed++; continue; }
  if (auto) { // new records need Supabase to number them
    const col = cols.find((x) => x.c === auto);
    const numbered = col.i === 'YES' || String(col.d).startsWith('nextval');
    if (!numbered) console.log(`${table}.${auto} has no automatic numbering${APPLY ? ', adding it' : ' (will be added)'}`);
    if (APPLY) {
      if (!numbered) {
        pg.prepare(`CREATE SEQUENCE IF NOT EXISTS ${table}_${auto}_auto`).run();
        pg.prepare(`ALTER TABLE ${table} ALTER COLUMN ${auto} SET DEFAULT nextval('${table}_${auto}_auto')`).run();
      }
      pg.prepare(`SELECT setval(pg_get_serial_sequence('${table}', '${auto}'), GREATEST(COALESCE(MAX(${auto}), 0), 1)) FROM ${table}`).all();
      if (!numbered) pg.prepare(`SELECT setval('${table}_${auto}_auto', GREATEST(COALESCE(MAX(${auto}), 0), 1)) FROM ${table}`).all();
    }
  }
  const remote = new Set(cols.map((x) => x.c));
  let added = 0; let present = 0;
  for (const row of local.prepare(`SELECT * FROM ${table}`).all()) {
    const data = { ...row };
    if (table === 'prescription_files') data.upload_id = uploadIds.get(row.upload_id);
    try {
      const where = key.map((k) => `${k} IS NOT DISTINCT FROM ?`).join(' AND ');
      let found = pg.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...key.map((k) => data[k]));
      if (found) present++;
      else {
        added++;
        if (APPLY) {
          const names = Object.keys(data).filter((n) => remote.has(n) && n !== auto);
          pg.prepare(`INSERT INTO ${table} (${names.join(',')}) VALUES (${names.map(() => '?').join(',')})`).run(...names.map((n) => data[n]));
          found = pg.prepare(`SELECT * FROM ${table} WHERE ${where}`).get(...key.map((k) => data[k]));
        }
      }
      if (table === 'patient_uploads') uploadIds.set(row.upload_id, found ? found.upload_id : row.upload_id);
    } catch (e) { failed++; console.log('FAILED', table, '-', e.message); }
  }
  console.log(`${table.padEnd(22)} ${APPLY ? 'copied' : 'to copy'}: ${added}   already in Supabase: ${present}`);
}
console.log(APPLY ? `Done. Failures: ${failed}` : 'PREVIEW ONLY. Nothing was written.');
process.exit(failed ? 1 : 0);
