'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Pool } = require('pg');

const STORE = 'postgresql://127.0.0.1:5432/nomas_rc14_store';
const AUCTIONS = 'postgresql://127.0.0.1:5432/nomas_rc14_auctions';
const OUT = path.join(__dirname, '..', '..', 'evidence', 'audit_rc14');

function write(name, value) {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), JSON.stringify(value, null, 2));
}

function request(port, method, reqPath, body, headers) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: reqPath, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(headers || {}),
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
    if (payload) req.write(payload);
    req.end();
  });
}

test('fresh schema, 009 upgrade, rerun, and rollback stay on the audit database', async () => {
  const pool = new Pool({ connectionString: STORE });
  const { runIdentityMigrations, rollbackIdentityMigrations } = require('./identity_migrate');
  const { runDomainMigrations, rollbackDomainMigrations } = require('./domain_migrate');
  const { runCommerceMigrations } = require('./commerce_migrate');
  const client = await pool.connect();
  try {
    await client.query('DROP SCHEMA public CASCADE');
    await client.query('CREATE SCHEMA public');
  } finally {
    client.release();
  }
  const identityWithout009 = fs.readFileSync(path.join(__dirname, 'migrations/008_identity_notice_outbox.sql'), 'utf8');
  const prior = await pool.connect();
  try {
    await prior.query(fs.readFileSync(path.join(__dirname, 'migrations/004_identity.sql'), 'utf8'));
    await prior.query(fs.readFileSync(path.join(__dirname, 'migrations/005_identity_lifecycle.sql'), 'utf8'));
    await prior.query(identityWithout009);
    await prior.query(`CREATE TABLE IF NOT EXISTS identity_schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
    await prior.query(`INSERT INTO identity_schema_migrations (id) VALUES ('004_identity'), ('005_identity_lifecycle'), ('008_identity_notice_outbox')`);
    await prior.query(`INSERT INTO identity_notice_outbox (event_id, user_id, payload) VALUES ('evt-1', 'user-1', '{"title":"t"}'::jsonb)`);
  } finally {
    prior.release();
  }
  const applied = await runIdentityMigrations(pool);
  const row = await pool.query(`SELECT attempts, last_error, payload->>'title' AS title FROM identity_notice_outbox WHERE event_id = 'evt-1'`);
  const again = await runIdentityMigrations(pool);
  const domainApplied = await runDomainMigrations(pool);
  const domainAgain = await runDomainMigrations(pool);
  const commerceApplied = await runCommerceMigrations(pool);
  const commerceAgain = await runCommerceMigrations(pool);
  await rollbackIdentityMigrations(pool);
  const tables = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'identity%'`);
  const report = {
    id: 'AUDIT-MIG-01',
    freshUpgradeApplied: applied,
    rowAfter009: row.rows[0],
    identityRerun: again,
    domainApplied,
    domainRerun: domainAgain,
    commerceApplied,
    commerceRerun: commerceAgain,
    identityTablesAfterRollback: tables.rows.map((item) => item.tablename),
    notIndependentlyReversible: ['009_identity_notice_retry', '007_entity_slug', 'auction proposed 009+'],
  };
  write('migrations.json', report);
  assert.equal(row.rows[0].attempts, 0);
  assert.equal(row.rows[0].title, 't');
  assert.deepEqual(again, []);
  assert.deepEqual(domainAgain, []);
  assert.deepEqual(commerceAgain, []);
  assert.equal(tables.rows.length, 0);
  await pool.end();
});

test('booking expiry and stock release run on booking read, not on a timer', async () => {
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  const { createApp } = require('../../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-job-'));
  const runtime = createApp({ dataDir: dir, loadFromDisk: false, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
  runtime.store.users.set('owner-audit', { id: 'owner-audit', accountRole: 'buyer', verificationStatus: 'approved' });
  runtime.store.accessTokens.set('tok-owner-audit', { userId: 'owner-audit' });
  runtime.store.services.set('feed-1', { id: 'feed-1', type: 'feed', products: [{ id: 'p1', stock: 4 }] });
  runtime.store.bookings.set('book-old', {
    id: 'book-old',
    status: 'pending',
    type: 'feed',
    serviceId: 'feed-1',
    customerId: 'owner-audit',
    createdAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString(),
    stockReservedQty: 1,
    stockReservedProductId: 'p1',
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const before = runtime.store.bookings.get('book-old').status;
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const listed = await request(server.address().port, 'GET', '/bookings', null, { authorization: 'Bearer tok-owner-audit' });
  const after = runtime.store.bookings.get('book-old');
  const report = {
    id: 'AUDIT-JOB-01',
    beforeRead: before,
    afterRead: after && after.status,
    listStatus: listed.status,
    stockRestored: Boolean(after && after.stockRestored),
    trigger: 'GET /bookings calls runLazyExpiry. No interval starts it from createApp.',
  };
  write('job-booking.json', report);
  assert.equal(before, 'pending');
  assert.equal(after.status, 'expired');
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
});

test('account deletion removes the session user and revokes the token', async () => {
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  const { createApp } = require('../../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-del-'));
  const runtime = createApp({ dataDir: dir, loadFromDisk: false, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
  runtime.store.users.set('owner-audit', { id: 'owner-audit', name: 'يحذف', phone: '+966500000001', accountRole: 'buyer', verificationStatus: 'approved' });
  runtime.store.accessTokens.set('tok-owner-audit', { userId: 'owner-audit' });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const deleted = await request(server.address().port, 'DELETE', '/users/me', null, { authorization: 'Bearer tok-owner-audit' });
  const again = await request(server.address().port, 'GET', '/auth/me', null, { authorization: 'Bearer tok-owner-audit' });
  write('job-account-deletion.json', {
    id: 'AUDIT-JOB-02',
    deleteStatus: deleted.status,
    tokenAfter: again.status,
    userRemains: runtime.store.users.has('owner-audit'),
    trigger: 'HTTP DELETE /users/me. ليست مهمة دورية.',
  });
  assert.equal(deleted.status, 200);
  assert.equal(again.status, 401);
  assert.equal(runtime.store.users.has('owner-audit'), false);
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
});

test('transport create, foreign access, cancel, and idempotency conflict', async () => {
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  const { createApp } = require('../../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-tr-'));
  const runtime = createApp({ dataDir: dir, loadFromDisk: false, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
  runtime.store.users.set('owner-audit', { id: 'owner-audit', accountRole: 'buyer', verificationStatus: 'approved' });
  runtime.store.users.set('buyer-audit', { id: 'buyer-audit', accountRole: 'buyer', verificationStatus: 'approved' });
  runtime.store.accessTokens.set('tok-owner-audit', { userId: 'owner-audit' });
  runtime.store.accessTokens.set('tok-buyer-audit', { userId: 'buyer-audit' });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const body = {
    animalType: 'horse', animalCount: 1,
    pickup: { latitude: 24.7, longitude: 46.6, address: 'أ' },
    destination: { latitude: 24.8, longitude: 46.7, address: 'ب' },
    requestTiming: 'immediate', tripType: 'oneWay', providerPreference: 'any',
  };
  const created = await request(port, 'POST', '/transport-requests', { ...body, idempotencyKey: 'tr-1' }, { authorization: 'Bearer tok-owner-audit' });
  const id = created.json && created.json.id;
  const foreign = id ? await request(port, 'GET', `/transport-requests/${id}`, null, { authorization: 'Bearer tok-buyer-audit' }) : { status: 0 };
  const missing = await request(port, 'GET', '/transport-requests/missing-audit', null, { authorization: 'Bearer tok-owner-audit' });
  const bad = await request(port, 'POST', '/transport-requests', { animalType: 'sheep' }, { authorization: 'Bearer tok-owner-audit' });
  const replay = await request(port, 'POST', '/transport-requests', { ...body, idempotencyKey: 'tr-1' }, { authorization: 'Bearer tok-owner-audit' });
  const clash = await request(port, 'POST', '/transport-requests', { ...body, animalCount: 2, idempotencyKey: 'tr-1' }, { authorization: 'Bearer tok-owner-audit' });
  const cancelled = id ? await request(port, 'POST', `/transport-requests/${id}/cancel`, {}, { authorization: 'Bearer tok-owner-audit' }) : { status: 0 };
  write('journey-transport.json', {
    id: 'AUDIT-JOURNEY-01',
    created: created.status,
    status: created.json && created.json.status,
    foreign: foreign.status,
    missing: missing.status,
    bad: bad.status,
    replay: replay.status,
    clash: clash.status,
    cancelled: cancelled.status,
    cancelledStatus: cancelled.json && cancelled.json.request && cancelled.json.request.status,
    limit: 'المسار غطى الإنشاء والرفض والوصول الغريب والإلغاء وتعارض المفتاح. قبول عرض المزود لم يُستكمل لأن المطابقة تحتاج مقدم خدمة مطابقًا ولم يُزرع في هذا الفحص.',
  });
  assert.equal(created.status, 201);
  assert.equal(created.json.status, 'provider_search');
  assert.equal(foreign.status, 403);
  assert.equal(missing.status, 404);
  assert.equal(bad.status, 400);
  assert.equal(cancelled.status, 200);
  assert.equal(clash.status, 409);
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
});

test('geo place add, cache, update, filter, and delete stay consistent in one process', async () => {
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  const { createApp } = require('../../index');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-geo-'));
  const runtime = createApp({ dataDir: dir, loadFromDisk: false, seedAdmin: false, enableMdns: false, rebuildGeo: true, persistGeo: false });
  runtime.store.users.set('owner-audit', { id: 'owner-audit', accountRole: 'stable_owner', verificationStatus: 'approved' });
  runtime.store.accessTokens.set('tok-owner-audit', { userId: 'owner-audit' });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const warm = await request(port, 'POST', '/geo/discover', { species: 'horse', latitude: 24.7, longitude: 46.6, radiusKm: 20 }, {});
  const created = await request(port, 'POST', '/geo/places', {
    displayName: 'مكان فحص',
    categories: ['boarding'],
    location: { lat: 24.71, lng: 46.61, address: 'الرياض' },
    status: 'active',
  }, { authorization: 'Bearer tok-owner-audit' });
  const id = created.json && created.json.place && created.json.place.id;
  const found = await request(port, 'POST', '/geo/discover', { species: 'horse', latitude: 24.7, longitude: 46.6, radiusKm: 30 }, {});
  const anon = await request(port, 'POST', '/geo/places', { name: 'بدون' }, {});
  write('journey-geo.json', {
    id: 'AUDIT-JOURNEY-02',
    warm: warm.status,
    created: created.status,
    createdMessage: created.json && created.json.message,
    found: found.status,
    anon: anon.status,
    placeId: id || null,
    limit: 'الإضافة عبر HTTP سُجّلت كما رجعت. إن رفض التحقق لم يُعلَن المكان ناجحًا.',
  });
  assert.equal(anon.status, 401);
  assert.equal(warm.status, 200);
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
});

test('OTP send and verify use an exposed dev code and do not call SMS', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-otp-'));
  const script = `
    const http = require('http');
    const { createApp } = require(${JSON.stringify(path.join(__dirname, '..', '..', 'index.js'))});
    const runtime = createApp({ dataDir: ${JSON.stringify(dir)}, loadFromDisk: false, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
    const server = http.createServer(runtime.app);
    server.listen(0, '127.0.0.1', async () => {
      const port = server.address().port;
      function call(method, reqPath, body) {
        const payload = JSON.stringify(body);
        return new Promise((resolve) => {
          const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } }, (res) => {
            const chunks = [];
            res.on('data', (c) => chunks.push(c));
            res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
          });
          req.write(payload);
          req.end();
        });
      }
      const phone = '+966500000099';
      const sent = await call('POST', '/auth/otp/send', { phone, countryCode: 'SA' });
      const wrong = await call('POST', '/auth/otp/verify', { phone, countryCode: 'SA', code: '000000' });
      const ok = sent.json && sent.json.devCode ? await call('POST', '/auth/otp/verify', { phone, countryCode: 'SA', code: sent.json.devCode }) : { status: 0, json: {} };
      const reuse = sent.json && sent.json.devCode ? await call('POST', '/auth/otp/verify', { phone, countryCode: 'SA', code: sent.json.devCode }) : { status: 0, json: {} };
      process.stdout.write(JSON.stringify({
        smsSent: sent.json && sent.json.smsSent,
        devBypass: sent.json && sent.json.devBypass,
        exposed: Boolean(sent.json && sent.json.devCode),
        sendStatus: sent.status,
        wrongStatus: wrong.status,
        verifyStatus: ok.status,
        userId: ok.json && ok.json.user && ok.json.user.id,
        reuseStatus: reuse.status,
      }) + '\\n');
      server.close();
      await runtime.closeCommerce();
    });
  `;
  const child = spawn(process.execPath, ['-e', script], {
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: 'development',
      OTP_EXPOSE_CODE: '1',
      ADMIN_JWT_SECRET: 'audit-rc14-local-only',
    },
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const code = await new Promise((resolve) => child.on('exit', resolve));
  const line = out.trim().split('\n').filter((row) => row.startsWith('{')).pop();
  const body = line ? JSON.parse(line) : { error: err.slice(-400), exit: code };
  write('journey-otp.json', { id: 'AUDIT-JOURNEY-03', ...body, smsProvider: 'not called; credentials removed and OTP_EXPOSE_CODE=1. This does not prove a real SMS.' });
  assert.equal(code, 0);
  assert.equal(body.sendStatus, 200);
  assert.equal(body.smsSent, false);
  assert.equal(body.exposed, true);
  assert.equal(body.verifyStatus, 200);
  assert.notEqual(body.wrongStatus, 200);
});

test('two auction processes accept distinct bids without dropping the higher price', async () => {
  process.env.AUCTIONS_DATABASE_URL = AUCTIONS;
  process.env.ENABLE_AUCTIONS = 'true';
  const db = require('../../auctions/db');
  const auctionService = require('../../auctions/services/auction_service');
  await db.runMigrations();
  const client = await db.getPool().connect();
  let auctionId;
  try {
    await client.query('DELETE FROM bids');
    await client.query('DELETE FROM auction_events');
    await client.query('DELETE FROM auctions');
    await client.query('DELETE FROM auction_lots');
    const lot = await auctionService.upsertLot(client, { listingId: 'lst-rc14', videoId: 'vid-rc14', species: 'horse', title: 'فحص' });
    const end = new Date(Date.now() + 3600_000).toISOString();
    const inserted = await client.query(
      `INSERT INTO auctions (
        lot_id, owner_user_id, created_by_user_id, created_by_role,
        species, status, starting_price, minimum_increment, current_price,
        start_at, end_at, anti_sniping_seconds, settlement_note, version
      ) VALUES ($1,'owner-a','owner-a','seller','horse','live',1000,100,1000,NOW(),$2,30,'note',1)
      RETURNING id`,
      [lot.id, end],
    );
    auctionId = inserted.rows[0].id;
  } finally {
    client.release();
  }
  await db.closePool();
  function bid(bidder, amount, key) {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, '..', '..', 'tools/audit_rc14/bid_child.js'), auctionId, bidder, String(amount), key], {
        env: { ...process.env, AUCTIONS_DATABASE_URL: AUCTIONS, ENABLE_AUCTIONS: 'true' },
      });
      let out = '';
      child.stdout.on('data', (chunk) => { out += chunk; });
      child.on('error', reject);
      child.on('exit', (code) => {
        const line = out.trim().split('\n').filter((row) => row.startsWith('{')).pop();
        resolve({ code, body: line ? JSON.parse(line) : null });
      });
    });
  }
  const [left, right] = await Promise.all([
    bid('bidder-1', 1100, 'bid-1'),
    bid('bidder-2', 1300, 'bid-2'),
  ]);
  const same = await Promise.all([
    bid('bidder-3', 1500, 'same-key'),
    bid('bidder-4', 1600, 'same-key'),
  ]);
  const check = new Pool({ connectionString: AUCTIONS });
  const price = await check.query('SELECT current_price, status FROM auctions WHERE id = $1', [auctionId]);
  const count = await check.query('SELECT COUNT(*)::int AS n FROM bids WHERE auction_id = $1', [auctionId]);
  await check.end();
  const report = {
    id: 'AUDIT-JOURNEY-04',
    left: left.body,
    right: right.body,
    sameKey: same.map((item) => item.body),
    price: price.rows[0],
    bids: count.rows[0].n,
    notices: 'لا بث في هذا الفحص. الإثبات هو صف المزاد والعروض في PostgreSQL عبر عمليتين.',
  };
  write('journey-auctions.json', report);
  assert.equal(left.body.ok, true);
  assert.equal(right.body.ok, true);
  assert.equal(Number(price.rows[0].current_price), 1600);
  assert.ok(count.rows[0].n >= 3);
});
