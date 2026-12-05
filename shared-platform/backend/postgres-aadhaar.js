'use strict';

const { Router } = require('express');
const { bool } = require('../../libs/common/validate');

const D = [
  [0,1,2,3,4,5,6,7,8,9],
  [1,2,3,4,0,6,7,8,9,5],
  [2,3,4,0,1,7,8,9,5,6],
  [3,4,0,1,2,8,9,5,6,7],
  [4,0,1,2,3,9,5,6,7,8],
  [5,9,8,7,6,0,4,3,2,1],
  [6,5,9,8,7,1,0,4,3,2],
  [7,6,5,9,8,2,1,0,4,3],
  [8,7,6,5,9,3,2,1,0,4],
  [9,8,7,6,5,4,3,2,1,0]
];

const P = [
  [0,1,2,3,4,5,6,7,8,9],
  [1,5,7,6,2,8,3,0,9,4],
  [5,8,0,3,7,9,6,1,4,2],
  [8,9,1,6,0,4,3,5,2,7],
  [9,4,5,3,1,2,6,8,7,0],
  [4,2,8,6,5,7,3,9,0,1],
  [2,7,9,3,8,0,6,4,1,5],
  [7,0,4,6,9,1,3,2,5,8]
];

const INV = [0,4,3,2,1,5,6,7,8,9];

function verhoeffValid(value) {
  const digits = String(value || '').split('').reverse().map(Number);

  if (!digits.length || digits.some(n =>
    !Number.isInteger(n) || n < 0 || n > 9
  )) return false;

  let check = 0;

  for (let i = 0; i < digits.length; i++) {
    check = D[check][P[i % 8][digits[i]]];
  }

  return INV[check] === 0;
}

function withCheckDigit(base11) {
  for (let digit = 0; digit <= 9; digit++) {
    if (verhoeffValid(base11 + digit)) return base11 + digit;
  }
  throw new Error('Unable to generate demo Aadhaar check digit');
}

function installPostgresAadhaar(v1, c) {
  if (!v1 || !c || typeof c.query !== 'function' || typeof c.audit !== 'function') {
    throw new Error('PostgreSQL Aadhaar module requires v1 and PostgreSQL context');
  }

  v1.get('/aadhaar/demo', async (req, res) => {
    try {
      if (process.env.DEMO_AADHAAR_HINT === '0') {
        return res.json([]);
      }

      const result = await c.query(`
        SELECT aadhaar, full_name
        FROM demo_aadhaar
        ORDER BY full_name
      `);

      return res.json(result.rows.map(row => ({
        aadhaar: row.aadhaar,
        name: row.full_name
      })));
    } catch (error) {
      console.error('Demo Aadhaar lookup failed:', error.message);
      return res.status(500).json({ message: 'Unable to load demo Aadhaar directory.' });
    }
  });

  v1.post('/aadhaar/fetch', async (req, res) => {
    try {
      const aadhaar = String((req.body && req.body.aadhaar) || '')
        .replace(/\s/g, '');

      if (!/^[2-9]\d{11}$/.test(aadhaar) || !verhoeffValid(aadhaar)) {
        return res.status(400).json({ message: 'Enter a valid 12-digit Aadhaar number.' });
      }

      if (!bool(req.body && req.body.consent)) {
        return res.status(400).json({ message: 'Consent is required before fetching Aadhaar demo details.' });
      }

      const masked = `XXXX XXXX ${aadhaar.slice(-4)}`;

      const result = await c.query(
        `SELECT full_name, date_of_birth, gender, address_line,
                city, state, pincode, email
         FROM demo_aadhaar
         WHERE aadhaar = $1
         LIMIT 1`,
        [aadhaar]
      );

      if (!result.rows.length) {
        await c.audit(req, {
          action: 'AADHAAR_FETCH',
          type: 'identity',
          result: 'Failure',
          reason: `not found ${masked}`
        });

        return res.status(404).json({
          message: 'No details found for this number in the demo directory. Try one of the demo numbers.'
        });
      }

      const row = result.rows[0];

      await c.audit(req, {
        action: 'AADHAAR_FETCH',
        type: 'identity',
        ref: masked
      });

      return res.json({
        demo: true,
        maskedAadhaar: masked,
        name: row.full_name,
        dob: row.date_of_birth,
        gender: row.gender,
        addressLine: row.address_line,
        city: row.city,
        state: row.state,
        pincode: row.pincode,
        email: row.email || ''
      });
    } catch (error) {
      console.error('Aadhaar demo fetch failed:', error.message);
      return res.status(500).json({ message: 'Unable to fetch Aadhaar demo details.' });
    }
  });
}

function installAbha(v1) {
  v1.post('/abha/validate', (req, res) => {
    const abha = String((req.body && req.body.abha) || '')
      .replace(/[\s-]/g, '');

    if (!/^\d{14}$/.test(abha)) {
      return res.status(400).json({
        valid: false,
        message: 'Enter a 14-digit ABHA number.'
      });
    }

    return res.json({
      valid: true,
      demo: true,
      formatted: `${abha.slice(0, 2)}-${abha.slice(2, 6)}-${abha.slice(6, 10)}-${abha.slice(10, 14)}`,
      message: 'Format is valid. This is a demo format check, not an ABDM / ABHA verification.'
    });
  });
}

module.exports = installPostgresAadhaar;
module.exports.installAbha = installAbha;
module.exports.verhoeffValid = verhoeffValid;
module.exports.withCheckDigit = withCheckDigit;
