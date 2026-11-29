'use strict';

/**
 * Child process for P3_STORE_5.
 * A failed identity read must answer 503 and leave the process able to serve the next request.
 * No unhandledRejection handler.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index.js');

const url = process.env.COMMERCE_TEST_DATABASE_URL;
const runtime = createApp({
  dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5-child-')),
  loadFromDisk: false,
  rebuildGeo: false,
  persistGeo: false,
  seedAdmin: false,
  enableMdns: false,
  identityDatabaseUrl: url,
});

function call(port, method, reqPath, body, token) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {}),
      },
    }, (res) => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

runtime.identityStore.rollbackMigrations()
  .then(() => runtime.identityStore.migrate())
  .then(() => new Promise((resolve) => {
    const server = http.createServer(runtime.app);
    server.listen(0, '127.0.0.1', () => resolve(server));
  }))
  .then(async (server) => {
    const port = server.address().port;
    const created = await call(port, 'POST', '/auth/register', {
      email: 'child-user@example.com',
      password: 'secret-pass',
      name: 'ابن',
    });
    runtime.identityStore.setFault('identity-read-fail');
    const failed = await call(port, 'POST', '/auth/login', {
      email: 'child-user@example.com',
      password: 'secret-pass',
    });
    runtime.identityStore.setFault(null);
    const next = await call(port, 'POST', '/auth/login', {
      email: 'child-user@example.com',
      password: 'secret-pass',
    });
    const users = await runtime.identityStore.query(
      'SELECT COUNT(*)::int AS n FROM identity_users WHERE email = $1',
      ['child-user@example.com'],
    );
    console.log(`RESULT ${JSON.stringify({
      created,
      failed,
      next,
      users: users.rows[0].n,
      alive: true,
    })}`);
    server.close(() => runtime.identityStore.close().then(() => process.exit(0)));
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
