'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index.js');

const url = process.env.COMMERCE_TEST_DATABASE_URL;

function request(port, method, reqPath, body, headers) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(headers || {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function main() {
  const runtime = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-restore-boot-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: url,
    identityDatabaseUrl: url,
    commerceDatabaseUrl: url,
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const login = await request(port, 'POST', '/auth/login', {
    email: process.env.RESTORE_EMAIL,
    password: process.env.RESTORE_PASSWORD,
  });
  const horse = await request(port, 'GET', `/horses/${process.env.RESTORE_HORSE_ID}`);
  const pending = await request(port, 'GET', `/horses/${process.env.RESTORE_PENDING_HORSE_ID}`);
  const token = login.json && login.json.idToken;
  const created = token
    ? await request(port, 'POST', '/horses', { name: 'بعد الاستعادة', price: 9, species: 'horse' }, { authorization: `Bearer ${token}` })
    : { status: 0, json: null };
  console.log(JSON.stringify({
    login: login.status,
    horse: horse.status,
    horseName: horse.json && horse.json.name,
    pending: pending.status,
    created: created.status,
  }));
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
