'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Pool } = require('pg');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore } = require('./domain_repository');
const { openCommerceStore } = require('./commerce_repository');
const { openIdentityStore } = require('./identity_repository');
const { eraseUserAccount, resumePendingDeletions } = require('../../account_lifecycle');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function spawnNode(script, env, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...(args || [])], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function appOptions() {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3rc2-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: url,
    identityDatabaseUrl: url,
    commerceDatabaseUrl: url,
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

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

test('two processes cannot drop a committed horse while another update waits', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('horses', 'horse-1', { id: 'horse-1', name: 'قبل', userId: 'u1', status: 'active' }, null);
  await seed.close();
  const barrier = path.join(os.tmpdir(), `nomas-horse-barrier-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const hold = spawnNode(path.join(__dirname, '../../tools/phase3/domain_horse_hold.js'), {
    COMMERCE_TEST_DATABASE_URL: url,
    DOMAIN_FLUSH_WAIT: '1',
    DOMAIN_FLUSH_BARRIER: barrier,
  });
  const inserted = await spawnNode(path.join(__dirname, '../../tools/phase3/domain_horse_insert.js'), {
    COMMERCE_TEST_DATABASE_URL: url,
    DOMAIN_FLUSH_BARRIER: barrier,
  });
  const held = await hold;
  assert.equal(inserted.code, 0, inserted.stderr);
  assert.equal(held.code, 0, held.stderr);
  const check = openDomainStore(url);
  await check.ready();
  const first = await check.getDoc('horses', 'horse-1');
  const second = await check.getDoc('horses', 'horse-2');
  assert.equal(first.payload.name, 'بعد التحديث');
  assert.equal(second.payload.name, 'الثاني');
  await check.close();
  fs.rmSync(barrier, { force: true });
});

test('booking retry keeps one row and feed stock is deducted once', { skip: !live }, async () => {
  await resetDomain();
  const { createApp } = require('../../index.js');
  const runtime = createApp({ ...appOptions(), identityDatabaseUrl: undefined, commerceDatabaseUrl: undefined });
  runtime.store.users.set('buyer-1', { id: 'buyer-1', name: 'مشتري' });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer-1' });
  runtime.store.services.set('feed-1', {
    id: 'feed-1',
    providerId: 'provider-1',
    type: 'feed',
    products: [{ id: 'p1', availableQuantity: 5, active: true }],
  });
  const server = await listen(runtime.app);
  let probe;
  try {
    const body = { type: 'feed', serviceId: 'feed-1', productId: 'p1', quantity: 2, details: { productId: 'p1', quantity: 2 } };
    const headers = { authorization: 'Bearer tok-buyer', 'idempotency-key': 'feed-key-1' };
    const first = await request(server.address().port, 'POST', '/bookings', body, headers);
    const second = await request(server.address().port, 'POST', '/bookings', body, headers);
    const mismatch = await request(server.address().port, 'POST', '/bookings', { ...body, quantity: 1, details: { productId: 'p1', quantity: 1 } }, headers);
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    assert.equal(second.json.id, first.json.id);
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
    probe = openDomainStore(url);
    await probe.ready();
    const stock = await probe.getDoc('services', 'feed-1');
    assert.equal(stock.payload.products[0].availableQuantity, 3);
    const keys = await probe.readMap('idempotencyKeys');
    assert.equal(keys.size, 1);
    const cancelled = await request(server.address().port, 'PATCH', `/bookings/${first.json.id}`, { status: 'cancelled' }, { authorization: 'Bearer tok-buyer' });
    assert.equal(cancelled.status, 200);
    const restored = await probe.getDoc('services', 'feed-1');
    assert.equal(restored.payload.products[0].availableQuantity, 5);
    const again = await request(server.address().port, 'PATCH', `/bookings/${first.json.id}`, { status: 'cancelled' }, { authorization: 'Bearer tok-buyer' });
    assert.equal(again.status, 200);
    const still = await probe.getDoc('services', 'feed-1');
    assert.equal(still.payload.products[0].availableQuantity, 5);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    if (probe) await probe.close();
    await runtime.closeCommerce();
  }
});

test('account deletion waits for content and resumes the stored audit', { skip: !live }, async () => {
  await resetDomain();
  const identity = openIdentityStore(url);
  await identity.ready();
  await identity.rollbackMigrations();
  await identity.migrate();
  const domain = openDomainStore(url);
  await domain.ready();
  try {
    await identity.query(
      `INSERT INTO identity_users (id, phone, email, document, version)
       VALUES ('user-del', '050', NULL, '{"id":"user-del","phone":"050"}'::jsonb, 1)`,
    );
    await domain.saveDoc('horses', 'horse-del', { id: 'horse-del', name: 'يُحذف', userId: 'user-del' }, null);
    await domain.saveDoc('horses', 'horse-keep', { id: 'horse-keep', name: 'يبقى', userId: 'other' }, null);
    const store = { horses: new Map(), users: new Map(), accessTokens: new Map(), refreshTokens: new Map(), favorites: new Map(), services: new Map(), videos: new Map(), catalogItems: new Map(), carts: new Map(), orders: new Map(), bookings: new Map(), messages: [], auditEvents: [], videoComments: {}, professionalEntities: new Map(), imageAssets: new Map(), contentReports: [] };
    domain.setFault('purge');
    await assert.rejects(() => eraseUserAccount({
      store,
      saveStore() {},
      identityStore: identity,
      domainStore: domain,
      deletionAudit: { id: 'user.delete:user-del', actorId: 'admin-1', action: 'user.delete', entityType: 'user', entityId: 'user-del', note: 'admin' },
    }, 'user-del'));
    assert.equal((await domain.getDoc('horses', 'horse-del')).payload.name, 'يُحذف');
    assert.equal((await identity.getUser('user-del')).user.id, 'user-del');
    const pending = await identity.getDeletion('user-del');
    assert.equal(pending.phase, 'content');
    assert.equal(pending.snapshot.audit.actorId, 'admin-1');
    domain.setFault(null);
    await resumePendingDeletions({
      store,
      saveStore() {},
      identityStore: identity,
      domainStore: domain,
    });
    assert.equal(await domain.getDoc('horses', 'horse-del'), null);
    assert.equal((await domain.getDoc('horses', 'horse-keep')).payload.name, 'يبقى');
    assert.equal(await identity.getUser('user-del'), null);
    const audits = await identity.query(`SELECT id FROM identity_audit_events WHERE id = 'user.delete:user-del'`);
    assert.equal(audits.rowCount, 1);
    await resumePendingDeletions({ store, saveStore() {}, identityStore: identity, domainStore: domain });
    const auditsAgain = await identity.query(`SELECT id FROM identity_audit_events WHERE id = 'user.delete:user-del'`);
    assert.equal(auditsAgain.rowCount, 1);
  } finally {
    await domain.close();
    await identity.close();
  }
});

test('domain import rejects the same id with a different owner', { skip: !live }, async () => {
  await resetDomain();
  const domain = openDomainStore(url);
  await domain.ready();
  try {
    await domain.saveDoc('horses', 'horse-x', { id: 'horse-x', name: 'أصلي', userId: 'owner-a' }, null);
    await assert.rejects(
      () => domain.importFromMemory({
        horses: new Map([
          ['horse-x', { id: 'horse-x', name: 'مختلف', userId: 'owner-b' }],
          ['horse-x', { id: 'horse-x', name: 'مكرر', userId: 'owner-b' }],
        ]),
      }),
      (err) => err.code === 'DOMAIN_IMPORT_INCOMPLETE',
    );
    const state = await domain.query(`SELECT status FROM domain_import_state WHERE id = 'store-json'`);
    assert.equal(state.rowCount, 0);
    const row = await domain.getDoc('horses', 'horse-x');
    assert.equal(row.payload.userId, 'owner-a');
  } finally {
    await domain.close();
  }
});

test('anonymize keeps a status committed on another connection', { skip: !live }, async () => {
  const commerce = openCommerceStore(url);
  await commerce.ready();
  await commerce.rollbackMigrations();
  await commerce.migrate();
  const pool = new Pool({ connectionString: url, max: 2 });
  const client = await pool.connect();
  try {
    await commerce.query(
      `INSERT INTO commerce_orders (id, user_id, seller_id, total, payload, version)
       VALUES ('ord-live', 'buyer-live', 'seller-live', 10, $1::jsonb, 1)`,
      [JSON.stringify({ id: 'ord-live', userId: 'buyer-live', sellerId: 'seller-live', status: 'placed', paymentStatus: 'unpaid', customerName: 'اسم' })],
    );
    await client.query('BEGIN');
    await client.query(`SELECT id FROM commerce_orders WHERE id = 'ord-live' FOR UPDATE`);
    await client.query(`UPDATE commerce_orders SET payload = jsonb_set(payload, '{status}', '"preparing"'), version = version + 1 WHERE id = 'ord-live'`);
    const anonymize = commerce.anonymizeUser('buyer-live');
    await new Promise((resolve) => setTimeout(resolve, 50));
    await client.query('COMMIT');
    await anonymize;
    const row = await commerce.query(`SELECT payload, user_id FROM commerce_orders WHERE id = 'ord-live'`);
    assert.equal(row.rows[0].payload.status, 'preparing');
    assert.equal(String(row.rows[0].payload.userId).startsWith('deleted_'), true);
    assert.equal(row.rows[0].user_id, row.rows[0].payload.userId);
  } finally {
    client.release();
    await pool.end();
    await commerce.close();
  }
});

test('two processes accept one transport request', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  const now = new Date().toISOString();
  await seed.saveDoc('services', 'svc-t', { id: 'svc-t', providerId: 'provider-1', type: 'transportation', name: 'نقل' }, null);
  await seed.saveDoc('transportRequests', 'req-1', {
    id: 'req-1', customerId: 'customer-1', status: 'open', animalType: 'horse', animalCount: 1, createdAt: now,
  }, null);
  await seed.saveDoc('negotiations', 'neg-1', { id: 'neg-1', requestId: 'req-1', customerId: 'customer-1', status: 'open' }, null);
  await seed.saveDoc('offers', 'off-1', {
    id: 'off-1', requestId: 'req-1', negotiationId: 'neg-1', providerId: 'provider-1', serviceId: 'svc-t',
    actor: 'provider', status: 'pending', amount: 100, currency: 'SAR', expiresAt: new Date(Date.now() + 3600000).toISOString(),
  }, null);
  await seed.saveDoc('offers', 'off-2', {
    id: 'off-2', requestId: 'req-1', negotiationId: 'neg-1', providerId: 'provider-2', serviceId: 'svc-t',
    actor: 'provider', status: 'pending', amount: 90, currency: 'SAR', expiresAt: new Date(Date.now() + 3600000).toISOString(),
  }, null);
  await seed.close();
  const [a, b] = await Promise.all([
    spawnNode(path.join(__dirname, '../../tools/phase3/domain_offer_accept.js'), { COMMERCE_TEST_DATABASE_URL: url }, ['off-1']),
    spawnNode(path.join(__dirname, '../../tools/phase3/domain_offer_accept.js'), { COMMERCE_TEST_DATABASE_URL: url }, ['off-2']),
  ]);
  assert.equal(a.code, 0, a.stderr);
  assert.equal(b.code, 0, b.stderr);
  const check = openDomainStore(url);
  await check.ready();
  const bookings = await check.readMap('bookings');
  assert.equal(bookings.size, 1);
  const request = await check.getDoc('transportRequests', 'req-1');
  assert.equal(request.payload.status, 'converted');
  await check.close();
});

test('domain rows restore into the other isolated database without media bytes', { skip: !live }, async () => {
  const { execFileSync } = require('child_process');
  const restoreName = 'nomas_p2_rc2c_isolated';
  const restoreUrl = `postgresql://127.0.0.1:5432/${restoreName}`;
  assertIsolatedTestDatabase(restoreUrl);
  const exists = execFileSync('psql', ['-h', '127.0.0.1', '-d', 'postgres', '-tAc', `SELECT 1 FROM pg_database WHERE datname='${restoreName}'`], { encoding: 'utf8' });
  if (!String(exists).includes('1')) {
    execFileSync('createdb', ['-h', '127.0.0.1', restoreName]);
  }
  await resetDomain();
  const source = openDomainStore(url);
  await source.ready();
  await source.saveDoc('horses', 'backup-horse', { id: 'backup-horse', name: 'نسخة', userId: 'u' }, null);
  await source.saveDoc('idempotencyKeys', 'u::k', {
    bookingId: 'b1', userId: 'u', key: 'k', operation: 'booking.create', fingerprint: 'fp',
  }, null);
  await source.saveDoc('imageAssets', 'img-1', {
    id: 'img-1', url: 'https://example.test/img.jpg', ownerUserId: 'u',
  }, null);
  const tables = (await source.query(
    `SELECT tablename FROM pg_tables
     WHERE schemaname = 'public' AND (tablename LIKE 'domain_%' OR tablename LIKE 'auth_%')
     ORDER BY tablename`,
  )).rows.map((row) => row.tablename);
  const dest = new Pool({ connectionString: restoreUrl, max: 2 });
  try {
    await dest.query('DROP SCHEMA IF EXISTS p3_restore_rc2 CASCADE');
    await dest.query('CREATE SCHEMA p3_restore_rc2');
    for (const table of tables) {
      if (!/^[a-z0-9_]+$/.test(table)) throw new Error('unexpected table');
      const cols = await source.query(
        `SELECT column_name, udt_name FROM information_schema.columns
         WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
        [table],
      );
      const defs = cols.rows.map((col) => {
        const sqlType = col.udt_name === 'jsonb' ? 'JSONB' : col.udt_name === 'int4' ? 'INTEGER' : col.udt_name === 'timestamptz' ? 'TIMESTAMPTZ' : 'TEXT';
        return `"${col.column_name}" ${sqlType}`;
      }).join(', ');
      await dest.query(`CREATE TABLE p3_restore_rc2."${table}" (${defs})`);
      const data = await source.query(`SELECT * FROM "${table}"`);
      for (const row of data.rows) {
        const names = Object.keys(row);
        const values = names.map((name) => row[name]);
        await dest.query(
          `INSERT INTO p3_restore_rc2."${table}" (${names.map((name) => `"${name}"`).join(', ')}) VALUES (${names.map((_, index) => `$${index + 1}`).join(', ')})`,
          values,
        );
      }
    }
    const horse = await dest.query(`SELECT payload->>'name' AS name FROM p3_restore_rc2.domain_horses WHERE id = 'backup-horse'`);
    assert.equal(horse.rows[0].name, 'نسخة');
    const idem = await dest.query(`SELECT payload->>'operation' AS op FROM p3_restore_rc2.domain_idempotency_keys WHERE id = 'u::k'`);
    assert.equal(idem.rows[0].op, 'booking.create');
    const bytes = await dest.query(
      `SELECT column_name FROM information_schema.columns
       WHERE table_schema = 'p3_restore_rc2' AND table_name = 'domain_image_assets' AND udt_name = 'bytea'`,
    );
    assert.equal(bytes.rowCount, 0);
    const image = await dest.query(`SELECT payload->>'url' AS url FROM p3_restore_rc2.domain_image_assets WHERE id = 'img-1'`);
    assert.equal(image.rows[0].url, 'https://example.test/img.jpg');
  } finally {
    await dest.query('DROP SCHEMA IF EXISTS p3_restore_rc2 CASCADE');
    await dest.end();
    await source.close();
  }
});
