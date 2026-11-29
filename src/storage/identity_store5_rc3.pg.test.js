'use strict';

/**
 * LIVE-POSTGRES. P3_STORE_5_RC3.
 * Proves the five remaining RC2 findings against nomas_p3_store_isolated.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openIdentityStore } = require('./identity_repository');
const { openCommerceStore } = require('./commerce_repository');
const { clientArgs, findBinary } = require('./pg_tools');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5rc3-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    ...extra,
  };
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function request(port, method, reqPath, body, token) {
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
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function freshAdmin() {
  const admin = openIdentityStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  const applied = await admin.migrate();
  assert.deepEqual(applied, ['004_identity', '005_identity_lifecycle', '008_identity_notice_outbox', '009_identity_notice_retry']);
  return admin;
}

async function closeAll(admin, servers, runtimes) {
  for (const server of servers) {
    if (server && server.listening) await new Promise((resolve) => server.close(resolve));
  }
  for (const runtime of runtimes) {
    if (runtime && runtime.closeCommerce) await runtime.closeCommerce();
  }
  if (admin && admin.close) await admin.close();
}

test('catalog seller read failure stays inside the process', { skip: !live }, async () => {
  const admin = await freshAdmin();
  await admin.close();
  const childPath = path.join(__dirname, '../../tools/phase3/identity_catalog_fault_child.js');
  const child = spawn(process.execPath, [childPath], {
    env: { ...process.env, COMMERCE_TEST_DATABASE_URL: url },
    cwd: path.join(__dirname, '../..'),
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, stderr);
  const line = stdout.trim().split('\n').find((row) => row.includes('"listDuringFault"'));
  const out = JSON.parse(line);
  assert.equal(out.listDuringFault, 503);
  assert.equal(out.itemDuringFault, 503);
  assert.equal(out.listAfter, 200);
});

test('JSON deletion failure keeps the account and resume does not need a revoked session', { skip: !live }, async () => {
  const { createApp } = require('../../index.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5rc3-json-'));
  let failSave = false;
  const first = createApp(appOptions({
    dataDir,
    loadFromDisk: true,
    beforePersist() {
      if (!failSave) return;
      const err = new Error('امتلأ القرص');
      err.code = 'ENOSPC';
      throw err;
    },
  }));
  const server = await listen(first.app);
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'json-delete@example.com', password: 'secret-pass', name: 'يبقى', phone: '+966500009111',
    });
    assert.equal(created.status, 201);
    first.store.horses.set('horse-json', { id: 'horse-json', userId: created.json.userId, name: 'حصان' });
    first.saveStore();
    failSave = true;
    const failed = await request(server.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(failed.status, 503);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
    assert.equal(Boolean(disk.users[created.json.userId]), true);
    assert.equal(Boolean(disk.accessTokens[created.json.idToken]), true);
    assert.equal(Boolean(disk.horses['horse-json']), true);
    await new Promise((resolve) => server.close(resolve));
    failSave = false;
    const second = createApp(appOptions({ dataDir, loadFromDisk: true }));
    const again = await listen(second.app);
    const resumed = await request(again.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(resumed.status, 200);
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
    assert.equal(after.users[created.json.userId], undefined);
    assert.equal(after.accessTokens[created.json.idToken], undefined);
    assert.equal(after.horses['horse-json'], undefined);
    await new Promise((resolve) => again.close(resolve));
    await second.closeCommerce();
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await first.closeCommerce();
  }
});

test('identity deletion resumes after restart without the revoked session', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5rc3-resume-'));
  let failSave = false;
  const first = createApp(appOptions({
    dataDir,
    loadFromDisk: true,
    identityDatabaseUrl: url,
    commerceDatabaseUrl: url,
    beforePersist() {
      if (!failSave) return;
      const err = new Error('تعذر الحفظ');
      err.code = 'ENOSPC';
      throw err;
    },
  }));
  const server = await listen(first.app);
  let userId = '';
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'resume@example.com', password: 'secret-pass', name: 'يُستكمل', phone: '+966500009112',
    });
    assert.equal(created.status, 201);
    userId = created.json.userId;
    first.store.horses.set('horse-resume', { id: 'horse-resume', userId, name: 'حصان' });
    first.saveStore();
    failSave = true;
    const failed = await request(server.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(failed.status, 503);
    const disk = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
    assert.equal(Boolean(disk.horses['horse-resume']), true);
    const job = await admin.getDeletion(userId);
    assert.equal(job.phase, 'content');
    assert.equal(job.snapshot.password, undefined);
    assert.equal(job.snapshot.email, undefined);
    assert.equal(job.snapshot.name, undefined);
    const still = await admin.getUser(userId);
    assert.equal(Boolean(still), true);
  } finally {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await first.closeCommerce();
  }
  failSave = false;
  const second = createApp(appOptions({
    dataDir,
    loadFromDisk: true,
    identityDatabaseUrl: url,
    commerceDatabaseUrl: url,
  }));
  const resumed = await listen(second.app);
  try {
    const ping = await request(resumed.address().port, 'GET', '/catalog/items');
    assert.equal(ping.status, 401);
    const gone = await admin.getUser(userId);
    assert.equal(gone, null);
    const done = await admin.getDeletion(userId);
    assert.equal(done.phase, 'done');
    assert.deepEqual(done.snapshot, { id: userId });
    const tokens = await admin.query(
      'SELECT COUNT(*)::int AS n FROM identity_access_tokens WHERE user_id = $1',
      [userId],
    );
    assert.equal(tokens.rows[0].n, 0);
    const after = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
    assert.equal(after.horses['horse-resume'], undefined);
  } finally {
    await closeAll(admin, [resumed], [second]);
  }
});

test('checkout order anonymization stays in the payload after a later write', { skip: !live }, async () => {
  const commerce = openCommerceStore(url);
  await commerce.ready();
  await commerce.rollbackMigrations();
  await commerce.close();
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions({ identityDatabaseUrl: url, commerceDatabaseUrl: url }));
  const server = await listen(runtime.app);
  try {
    const seller = await request(server.address().port, 'POST', '/auth/register', {
      email: 'seller-rc3@example.com', password: 'secret-pass', name: 'بائع', phone: '+966500009113',
    });
    const buyer = await request(server.address().port, 'POST', '/auth/register', {
      email: 'buyer-rc3@example.com', password: 'secret-pass', name: 'مشتري', phone: '+966500009114',
    });
    assert.equal(seller.status, 201);
    assert.equal(buyer.status, 201);
    await runtime.commerceStore.migrate();
    await runtime.commerceStore.upsertCatalog({
      id: 'rc3-bridle',
      sellerId: seller.json.userId,
      category: 'supplies',
      status: 'active',
      name: 'لجام',
      price: 40,
      stockQuantity: 3,
      inStock: true,
      images: [],
    });
    const added = await request(server.address().port, 'POST', '/cart/items', {
      catalogItemId: 'rc3-bridle', quantity: 1, clientMutationId: 'rc3-add',
    }, buyer.json.idToken);
    assert.equal(added.status, 200);
    const checked = await request(server.address().port, 'POST', '/orders/checkout', {
      idempotencyKey: 'rc3-checkout-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض', line1: 'شارع' },
    }, buyer.json.idToken);
    assert.equal(checked.status, 201, checked.text);
    const orderId = checked.json.orders[0].id;
    const removed = await request(server.address().port, 'DELETE', '/users/me?confirm=DELETE', null, buyer.json.idToken);
    assert.equal(removed.status, 200);
    const sellerGone = await request(server.address().port, 'DELETE', '/users/me?confirm=DELETE', null, seller.json.idToken);
    assert.equal(sellerGone.status, 200);
    const order = await runtime.commerceStore.getOrder(orderId);
    assert.equal(String(order.userId).startsWith('deleted_'), true);
    assert.equal(String(order.sellerId).startsWith('deleted_'), true);
    assert.equal(order.customerName, '[redacted]');
    await runtime.commerceStore.saveOrderAndStock(order, []);
    const row = await admin.query(
      'SELECT user_id, seller_id, payload FROM commerce_orders WHERE id = $1',
      [orderId],
    );
    assert.equal(row.rows[0].user_id, order.userId);
    assert.equal(row.rows[0].seller_id, order.sellerId);
    assert.equal(row.rows[0].payload.userId, order.userId);
    assert.equal(row.rows[0].payload.sellerId, order.sellerId);
    assert.equal(row.rows[0].user_id.includes(buyer.json.userId), false);
    assert.equal(row.rows[0].seller_id.includes(seller.json.userId), false);
  } finally {
    await closeAll(admin, [server], [runtime]);
  }
});

test('team creation commits the admin and its audit together', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { hashPassword } = require('../../admin/auth');
  const known = hashPassword('owner-pass-9');
  await admin.bootstrapAdmin({
    id: 'adm-rc3',
    email: 'rc3-owner@example.com',
    name: 'مالك',
    role: 'super_admin',
    permissions: ['*'],
    passwordSalt: known.salt,
    passwordHash: known.hash,
    active: true,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const { createApp } = require('../../index.js');
  process.env.ADMIN_JWT_SECRET = 'p3s5rc3-admin';
  let failMirror = false;
  const runtime = createApp(appOptions({
    identityDatabaseUrl: url,
    beforePersist() {
      if (!failMirror) return;
      const err = new Error('تعذر مرآة JSON');
      err.code = 'ENOSPC';
      throw err;
    },
  }));
  const server = await listen(runtime.app);
  try {
    const owner = await request(server.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'rc3-owner@example.com', password: 'owner-pass-9',
    });
    assert.equal(owner.status, 200);
    failMirror = true;
    const created = await request(server.address().port, 'POST', '/admin/v2/team', {
      email: 'member-rc3@example.com', password: 'member-pass-9', name: 'عضو', role: 'support',
    }, owner.json.token);
    assert.equal(created.status, 201, created.text);
    const audits = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_audit_events WHERE action = 'team.create'`,
    );
    assert.equal(audits.rows[0].n, 1);
    const members = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_admin_users WHERE email = 'member-rc3@example.com'`,
    );
    assert.equal(members.rows[0].n, 1);
    runtime.identityStore.setFault('identity-write-fail');
    const rejected = await request(server.address().port, 'POST', '/admin/v2/team', {
      email: 'other-rc3@example.com', password: 'member-pass-9', name: 'آخر', role: 'support',
    }, owner.json.token);
    assert.equal(rejected.status, 503);
    const missing = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_admin_users WHERE email = 'other-rc3@example.com'`,
    );
    assert.equal(missing.rows[0].n, 0);
    const noAudit = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_audit_events WHERE action = 'team.create' AND entity_id NOT IN (
         SELECT id FROM identity_admin_users WHERE email = 'member-rc3@example.com'
       )`,
    );
    assert.equal(noAudit.rows[0].n, 0);
    runtime.identityStore.setFault(null);
    const retried = await request(server.address().port, 'POST', '/admin/v2/team', {
      email: 'other-rc3@example.com', password: 'member-pass-9', name: 'آخر', role: 'support',
    }, owner.json.token);
    assert.equal(retried.status, 201);
    const once = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_admin_users WHERE email = 'other-rc3@example.com'`,
    );
    assert.equal(once.rows[0].n, 1);
    const bothAudits = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_audit_events WHERE action = 'team.create'`,
    );
    assert.equal(bothAudits.rows[0].n, 2);
  } finally {
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [server], [runtime]);
  }
});

test('identity reads ignore a stale memory copy', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions({ identityDatabaseUrl: url, commerceDatabaseUrl: url }));
  const right = createApp(appOptions({ identityDatabaseUrl: url, commerceDatabaseUrl: url }));
  const serverA = await listen(left.app);
  const serverB = await listen(right.app);
  try {
    const created = await request(serverA.address().port, 'POST', '/auth/register', {
      email: 'stale@example.com', password: 'secret-pass', name: 'قديم', phone: '+966500009115',
    });
    assert.equal(created.status, 201);
    left.store.users.set(created.json.userId, {
      id: created.json.userId,
      name: 'قديم',
      phone: '+966500009115',
      location: { lat: 24.7, lng: 46.6, city: 'قديم' },
    });
    left.store.experts.set('ex-rc3', {
      id: 'ex-rc3', userId: 'expert-user', status: 'approved', acceptingRequests: true, name: 'خبير', phone: '050',
    });
    const asked = await request(serverA.address().port, 'POST', '/experts/requests', {
      expertId: 'ex-rc3', listingId: 'listing-rc3', message: 'سؤال',
    }, created.json.idToken);
    assert.equal(asked.status, 201, asked.text);
    const renamed = await request(serverB.address().port, 'PATCH', `/users/${created.json.userId}`, {
      name: 'جديد',
      location: { lat: 21.5, lng: 39.2, city: 'جدة' },
    }, created.json.idToken);
    assert.equal(renamed.status, 200, renamed.text);
    const mine = await request(serverA.address().port, 'GET', '/experts/requests/mine', null, created.json.idToken);
    assert.equal(mine.status, 200);
    assert.equal(mine.json.asRequester[0].fromUserName, 'جديد');
    await left.commerceStore.migrate();
    await left.commerceStore.upsertCatalog({
      id: 'rc3-place',
      sellerId: created.json.userId,
      category: 'supplies',
      status: 'active',
      name: 'موقع',
      price: 15,
      stockQuantity: 2,
      inStock: true,
      images: [],
    });
    const listed = await request(
      serverA.address().port,
      'GET',
      '/catalog/items?lat=24.7&lng=46.6',
      null,
      created.json.idToken,
    );
    assert.equal(listed.status, 200);
    const item = listed.json.find((row) => row.id === 'rc3-place');
    assert.equal(item.location.city, 'جدة');
    left.store.professionalEntities.set('ent-rc3', {
      id: 'ent-rc3',
      ownerUserId: created.json.userId,
      displayName: 'معرض',
      publicSlug: 'rc3-stable',
      entityType: 'stable',
      contactPolicy: 'phone',
      publicationStatus: 'active',
      version: 1,
    });
    const removed = await admin.query('DELETE FROM identity_users WHERE id = $1', [created.json.userId]);
    assert.equal(removed.rowCount, 1);
    const afterDelete = await request(serverA.address().port, 'GET', '/experts/requests/mine', null, created.json.idToken);
    assert.notEqual(afterDelete.status, 200);
    const viewer = await request(serverB.address().port, 'POST', '/auth/register', {
      email: 'viewer-rc3@example.com', password: 'secret-pass', name: 'مشاهد', phone: '+966500009116',
    });
    assert.equal(viewer.status, 201);
    const catalog = await request(
      serverA.address().port,
      'GET',
      '/catalog/items?lat=24.7&lng=46.6',
      null,
      viewer.json.idToken,
    );
    const staleItem = catalog.json.find((row) => row.id === 'rc3-place');
    assert.notEqual(staleItem.location && staleItem.location.city, 'قديم');
    assert.equal(staleItem.distanceKm, undefined);
    const pub = await request(serverA.address().port, 'GET', '/professional-entities/public/rc3-stable');
    assert.equal(JSON.stringify(pub.json).includes('قديم'), false);
    assert.equal(JSON.stringify(pub.json).includes('+966500009115'), false);
  } finally {
    await closeAll(admin, [serverA, serverB], [left, right]);
  }
});

test('import refuses sessions whose user was not saved', { skip: !live }, async () => {
  const admin = await freshAdmin();
  try {
    await assert.rejects(
      () => admin.importFromMemory({
        users: new Map(),
        accessTokens: new Map([['orphan-access', { userId: 'missing-user' }]]),
        refreshTokens: new Map([['orphan-refresh', { userId: 'missing-user', phone: '', email: '' }]]),
        adminUsers: new Map(),
      }),
      (err) => err.code === 'IDENTITY_IMPORT_INCOMPLETE' && err.report.unresolved.length === 2,
    );
    const status = await admin.importStatus();
    assert.equal(status, null);
    const tokens = await admin.query('SELECT COUNT(*)::int AS n FROM identity_access_tokens');
    assert.equal(tokens.rows[0].n, 0);
  } finally {
    await admin.close();
  }
});

test('backup restores deletion, import, and audit state', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const dumpPath = path.join(os.tmpdir(), `nomas-p3s5rc3-identity-${process.pid}.sql`);
  try {
    await admin.query(
      `INSERT INTO identity_users (id, phone, email, document, version)
       VALUES ('alive-rc3', NULL, 'alive-rc3@example.com', '{"id":"alive-rc3"}'::jsonb, 1)`,
    );
    await admin.query(
      `INSERT INTO identity_deleted_users (user_id) VALUES ('gone-rc3')`,
    );
    await admin.query(
      `INSERT INTO identity_account_deletions (user_id, phase, snapshot)
       VALUES ('pending-rc3', 'content', '{"id":"pending-rc3","phone":"+966500000000"}'::jsonb)`,
    );
    await admin.query(
      `INSERT INTO identity_audit_events (id, actor_id, action, entity_type, entity_id, note, document)
       VALUES ('audit-rc3', 'adm', 'team.create', 'admin', 'adm-2', '', '{"id":"audit-rc3"}'::jsonb)`,
    );
    await admin.query(
      `INSERT INTO identity_import_state (id, status, report, finished_at)
       VALUES ('store-json', 'complete', '{"ok":true}'::jsonb, NOW())`,
    );
    const conn = clientArgs(url);
    const dump = spawn(findBinary('pg_dump'), [
      ...conn.args,
      '--data-only',
      '--column-inserts',
      '-t', 'identity_users',
      '-t', 'identity_access_tokens',
      '-t', 'identity_refresh_tokens',
      '-t', 'identity_admin_users',
      '-t', 'identity_import_state',
      '-t', 'identity_deleted_users',
      '-t', 'identity_account_deletions',
      '-t', 'identity_audit_events',
      '-f', dumpPath,
    ], { env: conn.env });
    assert.equal(await new Promise((resolve) => dump.on('close', resolve)), 0);
    await admin.rollbackMigrations();
    await admin.migrate();
    const restore = spawn(findBinary('psql'), [
      ...conn.args, '-v', 'ON_ERROR_STOP=1', '-f', dumpPath,
    ], { env: conn.env });
    assert.equal(await new Promise((resolve) => restore.on('close', resolve)), 0);
    const deleted = await admin.query(`SELECT user_id FROM identity_deleted_users WHERE user_id = 'gone-rc3'`);
    assert.equal(deleted.rows.length, 1);
    const imported = await admin.importFromMemory({
      users: new Map([['gone-rc3', { id: 'gone-rc3', phone: '+966500009199', email: 'gone@example.com', name: 'محذوف' }]]),
      accessTokens: new Map([['tk-gone-rc3', { userId: 'gone-rc3' }]]),
      refreshTokens: new Map(),
      adminUsers: new Map(),
    });
    assert.equal(imported.alreadyImported, true);
    const revived = await admin.query(`SELECT id FROM identity_users WHERE id = 'gone-rc3'`);
    assert.equal(revived.rows.length, 0);
    const pending = await admin.getDeletion('pending-rc3');
    assert.equal(pending.phase, 'content');
    const audit = await admin.query(`SELECT action FROM identity_audit_events WHERE id = 'audit-rc3'`);
    assert.equal(audit.rows[0].action, 'team.create');
    const state = await admin.importStatus();
    assert.equal(state.status, 'complete');
  } finally {
    fs.rmSync(dumpPath, { force: true });
    await admin.close();
  }
});
