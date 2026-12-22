const { Client } = require('pg');

module.exports = async function remoteHistory(p) {
  let db;
  try {
    db = new Client({ connectionString: process.env.SIDDHA_UNANI_DATABASE_URL,
      ssl: { rejectUnauthorized: false }, connectionTimeoutMillis: 10000 });
    await db.connect();
    const { rows } = await db.query(`
      SELECT e.encounter_id AS record_id, 'Consultation' AS document_type,
             e.reason AS problem, e.diagnosis, e.consultation_datetime AS saved_at,
             string_agg(x.prescription_details::text, '; ') AS prescription_details,
             string_agg(x.instructions::text, '; ') AS instructions
      FROM shared_platform.patients pt
      JOIN clinical.encounters e ON e.patient_id::text = pt.patient_id::text
      LEFT JOIN clinical.prescriptions x ON x.encounter_id::text = e.encounter_id::text
      WHERE (pt.health_id::text = $1 OR (pt.mobile_number = $2 AND pt.date_of_birth = $3))
        AND coalesce(e.ayush_system::text, 'Unani') ILIKE 'unani%'
      GROUP BY e.encounter_id, e.reason, e.diagnosis, e.consultation_datetime
      ORDER BY e.consultation_datetime DESC`,
      [p.healthId, p.mobile, p.dob]);
    return { items: rows.map(r => ({ ...r, system: 'Unani' })), failed: [] };
  } catch (e) {
    console.error('[REMOTE HISTORY] Unani', e.message);
    return { items: [], failed: ['Unani'] };
  } finally {
    if (db) await db.end().catch(() => {});
  }
};
