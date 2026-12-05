const { query } = require('./postgres');

async function get(key, route, db = query) {
  if (!key) return null;
  const r = await db(
    'SELECT status,response FROM idempotency WHERE key=$1 AND route=$2 LIMIT 1',
    [key, route]
  );
  if (!r.rows.length) return null;
  let response = r.rows[0].response;
  if (typeof response === 'string') {
    try { response = JSON.parse(response); } catch {}
  }
  return { status: r.rows[0].status, response };
}

async function set(key, route, status, response, db = query) {
  if (!key) return;
  await db(
    `INSERT INTO idempotency(key,route,status,response)
     VALUES($1,$2,$3,$4)
     ON CONFLICT(key,route) DO UPDATE
     SET status=EXCLUDED.status,response=EXCLUDED.response`,
    [key, route, status, JSON.stringify(response)]
  );
}

module.exports = { get, set };
