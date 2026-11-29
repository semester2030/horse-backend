'use strict';

/**
 * Child process for P3_STORE_5_RC3.
 * A failed seller read on either catalog route must answer 503 and leave the process alive.
 * No unhandledRejection handler and no forced exit.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index.js');

const url = process.env.COMMERCE_TEST_DATABASE_URL;
const runtime = createApp({
  dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5rc3-catalog-')),
  loadFromDisk: false,
  rebuildGeo: false,
  persistGeo: false,
  seedAdmin: false,
  enableMdns: false,
  identityDatabaseUrl: url,
});

runtime.store.catalogItems.set('rc3-item', {
  id: 'rc3-item',
  sellerId: 'seller-rc3',
  category: 'supplies',
  status: 'active',
  name: 'منتج',
  price: 10,
  createdAt: new Date().toISOString(),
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

const server = http.createServer(runtime.app);
server.listen(0, '127.0.0.1', async () => {
  const port = server.address().port;
  const out = { listDuringFault: 0, itemDuringFault: 0, listAfter: 0 };
  try {
    const created = await call(port, 'POST', '/auth/register', {
      email: 'catalog-fault@example.com', password: 'secret-pass', name: 'قارئ',
    });
    if (created.status !== 201) throw new Error(`register ${created.status}`);
    const token = created.json.idToken;
    runtime.identityStore.setFault('connect-reset', 1);
    out.listDuringFault = (await call(port, 'GET', '/catalog/items', null, token)).status;
    runtime.identityStore.setFault('connect-reset', 1);
    out.itemDuringFault = (await call(port, 'GET', '/catalog/items/rc3-item', null, token)).status;
    runtime.identityStore.setFault(null);
    out.listAfter = (await call(port, 'GET', '/catalog/items', null, token)).status;
    process.stdout.write(`${JSON.stringify(out)}\n`);
    server.close(() => {
      runtime.closeCommerce().catch((err) => {
        process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
        process.exitCode = 1;
      });
    });
  } catch (err) {
    process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
    process.exit(1);
  }
});
