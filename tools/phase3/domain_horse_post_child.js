'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index.js');

const url = process.env.COMMERCE_TEST_DATABASE_URL;
const fault = process.env.DOMAIN_FAULT || null;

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
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-horse-post-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: url,
    domainFault: fault,
  });
  runtime.store.users.set('seller-rc3', {
    id: 'seller-rc3',
    name: 'معلن',
    accountRole: 'heritage_advertiser',
  });
  runtime.store.accessTokens.set('tok-seller-rc3', { userId: 'seller-rc3' });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const headers = { authorization: 'Bearer tok-seller-rc3' };
  const first = await request(port, 'POST', '/horses', { name: 'إعلان RC3', price: 10, species: 'horse' }, headers);
  if (runtime.domainStore && fault) runtime.domainStore.setFault(null);
  const second = await request(port, 'GET', '/horses', null, {});
  console.log(JSON.stringify({ first: first.status, second: second.status, horseId: first.json && first.json.id }));
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
