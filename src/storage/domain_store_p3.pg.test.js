'use strict';

/**
 * LIVE-POSTGRES. P3 closure slice: domain documents, booking capacity,
 * OTP consumption, order anonymization, restore refusal, and token ownership.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore } = require('./domain_repository');
const { openCommerceStore } = require('./commerce_repository');
const { openIdentityStore } = require('./identity_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3full-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: url,
    ...extra,
  };
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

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
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

test('domain writes are visible to the other process and stale writes conflict', { skip: !live }, async () => {
  await resetDomain();
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions());
  const right = createApp(appOptions());
  const serverA = await listen(left.app);
  const serverB = await listen(right.app);
  const leftDomain = openDomainStore(url);
  const rightDomain = openDomainStore(url);
  try {
    await leftDomain.ready();
    await leftDomain.saveDoc('horses', 'horse-1', { id: 'horse-1', name: 'أول', userId: 'u1', status: 'active' }, null);
    const seen = await request(serverB.address().port, 'GET', '/horses/horse-1');
    assert.equal(seen.status, 200);
    assert.equal(seen.json.name, 'أول');
    await leftDomain.saveDoc('horses', 'horse-1', { id: 'horse-1', name: 'من النسخة أ', userId: 'u1', status: 'active' }, 1);
    await assert.rejects(
      () => rightDomain.saveDoc('horses', 'horse-1', { id: 'horse-1', name: 'من النسخة ب', userId: 'u1', status: 'active' }, 1),
      (err) => err.code === 'DOMAIN_VERSION_CONFLICT',
    );
    const after = await request(serverB.address().port, 'GET', '/horses/horse-1');
    assert.equal(after.json.name, 'من النسخة أ');
  } finally {
    if (serverA.listening) await new Promise((resolve) => serverA.close(resolve));
    if (serverB.listening) await new Promise((resolve) => serverB.close(resolve));
    await leftDomain.close();
    await rightDomain.close();
    await left.closeCommerce();
    await right.closeCommerce();
  }
});

test('one training seat cannot be taken twice', { skip: !live }, async () => {
  await resetDomain();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.users.set('buyer-1', { id: 'buyer-1', name: 'مشتري' });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer-1' });
  runtime.store.services.set('train-1', {
    id: 'train-1',
    providerId: 'provider-1',
    type: 'training',
    programs: [{ id: 'prog-1', capacity: 1 }],
  });
  const server = await listen(runtime.app);
  try {
    const body = {
      type: 'training',
      serviceId: 'train-1',
      programId: 'prog-1',
      details: { programId: 'prog-1' },
    };
    const [first, second] = await Promise.all([
      request(server.address().port, 'POST', '/bookings', body, { authorization: 'Bearer tok-buyer' }),
      request(server.address().port, 'POST', '/bookings', body, { authorization: 'Bearer tok-buyer' }),
    ]);
    const statuses = [first.status, second.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const rows = await request(server.address().port, 'GET', '/bookings?customerId=buyer-1', null, {
      authorization: 'Bearer tok-buyer',
    });
    assert.equal(rows.status, 200);
    const mine = Array.isArray(rows.json) ? rows.json : rows.json.items || rows.json.bookings || [];
    assert.equal(mine.length, 1);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }
});

test('anonymize keeps a status committed before the identity rewrite', { skip: !live }, async () => {
  const commerce = openCommerceStore(url);
  await commerce.ready();
  await commerce.rollbackMigrations();
  await commerce.migrate();
  try {
    await commerce.query(
      `INSERT INTO commerce_orders (id, user_id, seller_id, total, payload, version)
       VALUES ('ord-race', 'buyer-race', 'seller-race', 10, $1::jsonb, 1)`,
      [JSON.stringify({
        id: 'ord-race', userId: 'buyer-race', sellerId: 'seller-race', status: 'placed',
        paymentStatus: 'unpaid', customerName: 'اسم', customerPhone: '050',
      })],
    );
    commerce.setHook('beforeAnonymizeUpdate', async (client) => {
      await client.query(
        `UPDATE commerce_orders
           SET payload = jsonb_set(payload, '{status}', '"preparing"'),
               version = version + 1
         WHERE id = 'ord-race'`,
      );
    });
    await commerce.anonymizeUser('buyer-race');
    const row = await commerce.query(`SELECT user_id, payload, version FROM commerce_orders WHERE id = 'ord-race'`);
    assert.equal(row.rows[0].payload.status, 'preparing');
    assert.equal(String(row.rows[0].payload.userId).startsWith('deleted_'), true);
    assert.equal(row.rows[0].user_id, row.rows[0].payload.userId);
    assert.equal(row.rows[0].payload.customerName, '[redacted]');
  } finally {
    await commerce.close();
  }
});

test('otp is consumed once across two stores', { skip: !live }, async () => {
  await resetDomain();
  const first = openDomainStore(url);
  const second = openDomainStore(url);
  await first.ready();
  try {
    await first.saveOtp('+966500009301', '445566', 60000);
    const [won, lost] = await Promise.all([
      first.consumeOtp('+966500009301', '445566'),
      second.consumeOtp('+966500009301', '445566'),
    ]);
    assert.equal([won, lost].filter(Boolean).length, 1);
    const setup = 'setup-shared-1';
    await first.saveSetup(setup, { phone: '+966500009301', countryCode: 'SA' }, 60000);
    const claimed = await second.consumeSetup(setup);
    assert.equal(claimed.phone, '+966500009301');
    assert.equal(await first.consumeSetup(setup), null);
  } finally {
    await first.close();
    await second.close();
  }
});

test('json restore is refused while domain storage is the source', { skip: !live }, async () => {
  await resetDomain();
  process.env.ADMIN_SECRET = 'p3-full-admin';
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.horses.set('keep-1', { id: 'keep-1', name: 'يبقى', userId: 'u1' });
  const server = await listen(runtime.app);
  try {
    const restored = await request(server.address().port, 'POST', '/admin/restore-store', {
      horses: { other: { id: 'other', name: 'لا يدخل' } },
      users: { ghost: { id: 'ghost', name: 'شبح', email: 'ghost@example.com' } },
    }, { 'x-admin-key': 'p3-full-admin' });
    assert.equal(restored.status, 409);
    assert.equal(restored.json.code, 'RESTORE_REQUIRES_DATABASE_BACKUP');
    const horses = await request(server.address().port, 'GET', '/horses/keep-1');
    assert.equal(horses.status, 200);
    assert.equal(horses.json.name, 'يبقى');
    const missing = await request(server.address().port, 'GET', '/horses/other');
    assert.equal(missing.status, 404);
  } finally {
    delete process.env.ADMIN_SECRET;
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }
});

test('import rejects a token owned by someone else', { skip: !live }, async () => {
  const admin = openIdentityStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.migrate();
  try {
    await admin.query(
      `INSERT INTO identity_users (id, phone, email, document, version)
       VALUES ('owner-a', NULL, 'a@example.com', '{"id":"owner-a"}'::jsonb, 1)`,
    );
    await admin.query(
      `INSERT INTO identity_access_tokens (token, user_id) VALUES ('shared-token', 'owner-a')`,
    );
    await assert.rejects(
      () => admin.importFromMemory({
        users: new Map([['owner-b', { id: 'owner-b', email: 'b@example.com' }]]),
        accessTokens: new Map([['shared-token', { userId: 'owner-b' }]]),
        refreshTokens: new Map(),
        adminUsers: new Map(),
      }),
      (err) => err.code === 'IDENTITY_IMPORT_INCOMPLETE'
        && err.report.unresolved.some((row) => row.reason === 'owner_mismatch'),
    );
    const status = await admin.importStatus();
    assert.equal(status, null);
    const token = await admin.query(`SELECT user_id FROM identity_access_tokens WHERE token = 'shared-token'`);
    assert.equal(token.rows[0].user_id, 'owner-a');
  } finally {
    await admin.close();
  }
});
