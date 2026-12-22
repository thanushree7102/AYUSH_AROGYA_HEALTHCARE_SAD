const { Client } = require('pg');

const SOURCES = {
  Unani: ['SIDDHA_UNANI_DATABASE_URL', 'unani%'],
};

async function load(system, [envName, pattern], p) {
  let db;
  try {
    if (!process.env[envName]) throw new Error(`${envName} is not set`);
    db = new Client({ connectionString: process.env[envName], ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000 });
    await db.connect();
    const { rows } = await db.query(`
      SELECT r.record_id, r.document_type, r.problem, r.diagnosis, r.saved_at,
             x.prescription_details, x.instructions
      FROM shared_platform.patients pt
      JOIN clinical.patient_records r ON r.patient_id::text = pt.patient_id::text
      LEFT JOIN clinical.prescriptions x ON x.prescription_id::text = r.prescription_id::text
      WHERE (pt.health_id = $1 OR (pt.mobile_number = $2 AND pt.date_of_birth = $3))
        AND coalesce(r.ayush_system, $4) ILIKE $5
      ORDER BY r.saved_at DESC`,
      [p.healthId, p.mobile, p.dob, system, pattern]);
    return { items: rows.map(r => ({ ...r, system })), failed: [] };
  } catch (e) {
    console.error('[REMOTE HISTORY]', system, e.message);
    return { items: [], failed: [system] };
  } finally {
    if (db) await db.end().catch(() => {});
  }
}

module.exports = async function remoteHistory(p) {
  const results = await Promise.all(Object.entries(SOURCES).map(([s, c]) => load(s, c, p)));
  return { items: results.flatMap(r => r.items), failed: results.flatMap(r => r.failed) };
};
