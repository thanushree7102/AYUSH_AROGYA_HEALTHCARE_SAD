'use strict';
const { parentPort } = require('worker_threads');
const path = require('path');
const fs = require('fs');
require('dotenv').config({ path: path.resolve(__dirname, '../../.env') });
const { Client, types } = require('pg');
types.setTypeParser(20, (v) => Number(v));
const client = new Client({
  host: process.env.SUPABASE_DB_HOST,
  port: Number(process.env.SUPABASE_DB_PORT),
  database: process.env.SUPABASE_DB_NAME,
  user: process.env.SUPABASE_DB_USER,
  password: Buffer.from(process.env.SUPABASE_DB_PASSWORD_B64 || '', 'base64').toString('utf8'),
  ssl: { rejectUnauthorized: true, ca: fs.readFileSync('/home/ubuntu/prod-ca-2021.crt', 'utf8') },
});
const ready = client.connect();
ready.catch((e) => console.error('[pg-worker] connect failed:', e.message));
parentPort.on('message', async ({ sab, port, sql, params }) => {
  const flag = new Int32Array(sab);
  let out;
  try {
    await ready;
    const r = await client.query(sql, params);
    out = { result: { rows: r.rows, rowCount: r.rowCount } };
  } catch (e) {
    out = { error: { message: e.message, code: e.code } };
  }
  port.postMessage(out);
  port.close();
  Atomics.store(flag, 0, 1);
  Atomics.notify(flag, 0);
});
