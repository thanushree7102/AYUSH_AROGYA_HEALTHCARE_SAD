'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dotenv = require('dotenv');

const env = dotenv.parse(
  fs.readFileSync('/etc/ayush-central-integration.env')
);

if (!env.CENTRAL_INTEGRATION_DATABASE_URL) {
  throw new Error('Central database URL missing');
}

const db = require('./shared-platform/backend/db');
const { Client } = require('pg');

const central = new Client({
  connectionString: env.CENTRAL_INTEGRATION_DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

async function main() {
  const doctors = db.prepare(`
    SELECT
      d.doctor_id,
      d.full_name,
      (
        SELECT string_agg(s.specialization_name, ', ')
        FROM doctor_specializations s
        WHERE s.doctor_id = d.doctor_id
      ) AS specialization,
      (
        SELECT r.registration_number
        FROM doctor_registrations r
        WHERE r.doctor_id = d.doctor_id
        LIMIT 1
      ) AS registration_number
    FROM doctors d
    WHERE d.profile_status IN ('Approved', 'Active')
      AND d.ayush_system = 'Siddha'
  `).all();

  await central.connect();
  await central.query('BEGIN');

  let inserted = 0;
  let existing = 0;

  try {
    for (const d of doctors) {
      const found = await central.query(
        `SELECT doctor_id
         FROM shared_platform.doctor_service_links
         WHERE service = $1 AND external_doctor_id = $2`,
        ['siddha', d.doctor_id]
      );

      if (found.rowCount) {
        existing++;
        continue;
      }

      const doctorId = crypto.randomUUID();

      await central.query(
        `INSERT INTO shared_platform.doctors
         (doctor_id, display_name)
         VALUES ($1, $2)`,
        [doctorId, d.full_name]
      );

      await central.query(
        `INSERT INTO shared_platform.doctor_service_links
         (id, doctor_id, service, external_doctor_id,
          specialization, registration_number)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          crypto.randomUUID(),
          doctorId,
          'siddha',
          d.doctor_id,
          d.specialization || null,
          d.registration_number || null
        ]
      );

      inserted++;
    }

    await central.query('COMMIT');

    console.log('SIDDHA SYNC SUCCESS');
    console.log('Approved doctors found:', doctors.length);
    console.log('New doctors synced:', inserted);
    console.log('Already present:', existing);

  } catch (error) {
    await central.query('ROLLBACK');
    throw error;
  } finally {
    await central.end();
  }
}

main().catch(error => {
  console.error('SYNC FAILED:', error.message);
  process.exitCode = 1;
});
