require('dotenv').config();

const { Pool } = require('pg');

const required = [
  'YOGA_PGHOST',
  'YOGA_PGDATABASE',
  'YOGA_PGUSER',
  'YOGA_PGPASSWORD'
];

for (const key of required) {
  if (!process.env[key]) {
    throw new Error(`Missing required environment variable: ${key}`);
  }
}

const pool = new Pool({
  host: process.env.YOGA_PGHOST,
  port: Number(process.env.YOGA_PGPORT || 5432),
  database: process.env.YOGA_PGDATABASE,
  user: process.env.YOGA_PGUSER,
  password: process.env.YOGA_PGPASSWORD,
  ssl: { rejectUnauthorized: false },
  options: '-c search_path=shared_platform,public',
  connectionTimeoutMillis: 10000,
  idleTimeoutMillis: 30000,
  max: 10
});

pool.on('error', (err) => {
  console.error('[Shared Platform PostgreSQL] Pool error:', err.message);
});

async function query(text, params = []) {
  return pool.query(text, params);
}

async function withTransaction(callback) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');
    const result = await callback(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackError) {
      console.error('[Shared Platform PostgreSQL] Rollback failed:', rollbackError.message);
    }
    throw err;
  } finally {
    client.release();
  }
}

async function close() {
  await pool.end();
}

module.exports = {
  pool,
  query,
  withTransaction,
  close
};
