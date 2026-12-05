'use strict';

// PostgreSQL Shared Platform server.
// The original server.js remains unchanged as a rollback option.

try {
  require('dotenv').config();
} catch (error) {
  // dotenv is optional when environment variables are already supplied.
}

process.env.SERVICE_NAME = 'platform';

const express = require('express');
const {
  createService,
  finish,
  listen
} = require('../../libs/common/http');

const { SERVICES } = require('../../libs/common/config');
const { isMobile } = require('../../libs/common/validate');

const c = require('./postgres-context');

function createApp() {
  const app = createService('platform');
  const v1 = express.Router();
  const internal = express.Router();

  // Face recognition shared by all account types.
  const face = require('./postgres-face')(v1, {
    checkOtp: c.checkProof,
    audit: c.audit,
    isMobile
  });

  // Demo Aadhaar and ABHA format validation.
  const aadhaar = require('./postgres-aadhaar');
  aadhaar(v1, c);
  aadhaar.installAbha(v1);

  // Registration routes.
  require('./postgres-routes-registration-patient')(v1, c, face);
  require('./postgres-routes-registration-practitioner')(v1, c, face);
  require('./postgres-routes-registration-facility')(v1, c, face);
  require('./postgres-routes-registration-admin')(v1, c, face);

  // Authentication routes.
  require('./postgres-routes-auth-session')(v1, c);
  require('./postgres-routes-auth-login')(v1, c, face);
  require('./postgres-routes-auth-me')(v1, c, face);

  // Patient, administration and internal service routes.
  require('./postgres-routes-patient')(v1, c);
  require('./postgres-routes-admin')(v1, c);
  require('./postgres-routes-internal')(internal, c);

  app.use('/internal', internal);
  app.use('/', v1);

  finish(app, 'platform');

  return app;
}

if (require.main === module) {
  const app = createApp();

  listen(app, 'platform');

  c.events.subscribe(
    'platform',
    `${SERVICES.platform.url}/internal/events`,
    ['clinical.record.created']
  );

  console.log('[platform] PostgreSQL server entry point loaded.');
}

module.exports = { createApp };
