'use strict';

/**
 * LIVE-POSTGRES. P3_STORE_5_RC2.
 * The independent review reproduced these cases with a storage double.
 * This file proves the fixes against nomas_p3_store_isolated.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openIdentityStore } = require('./identity_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5rc2-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    identityDatabaseUrl: url,
    commerceDatabaseUrl: url,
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
    else if (runtime && runtime.identityStore) await runtime.identityStore.close();
  }
  if (admin) await admin.close();
}

function sourceOf(user, token) {
  return {
    users: new Map([[user.id, user]]),
    accessTokens: new Map(token ? [[token, { userId: user.id }]] : []),
    refreshTokens: new Map(),
    adminUsers: new Map(),
  };
}

test('identity reads and writes survive a second instance', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.ADMIN_JWT_SECRET = 'p3s5rc2-admin';
  process.env.ADMIN_EMAIL = 'rc2-owner@example.com';
  process.env.ADMIN_PASSWORD = 'owner-pass-9';
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions({ seedAdmin: true }));
  const right = createApp(appOptions({ seedAdmin: true }));
  const serverA = await listen(left.app);
  const serverB = await listen(right.app);
  const docPath = path.join(os.tmpdir(), `nomas-p3s5rc2-doc-${process.pid}.txt`);
  fs.writeFileSync(docPath, 'verification-file');
  try {
    const created = await request(serverA.address().port, 'POST', '/auth/register', {
      email: 'listed@example.com', password: 'secret-pass', name: 'ظاهر',
    });
    assert.equal(created.status, 201);
    const other = await request(serverA.address().port, 'POST', '/auth/register', {
      email: 'other@example.com', password: 'secret-pass', name: 'آخر',
    });
    assert.equal(other.status, 201);
    const owner = await request(serverA.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'rc2-owner@example.com', password: 'owner-pass-9',
    });
    assert.equal(owner.status, 200);
    const list = await request(serverB.address().port, 'GET', '/admin/v2/users', null, owner.json.token);
    assert.equal(list.status, 200);
    assert.equal(list.json.items.some((user) => user.id === created.json.userId), true);
    const detail = await request(
      serverB.address().port, 'GET', `/admin/v2/users/${created.json.userId}`, null, owner.json.token,
    );
    assert.equal(detail.status, 200);
    assert.equal(detail.json.user.name, 'ظاهر');
    const approved = await request(
      serverA.address().port, 'POST', `/admin/v2/users/${created.json.userId}/verify`,
      { action: 'approve', note: 'تم' }, owner.json.token,
    );
    assert.equal(approved.status, 200);
    assert.equal(approved.json.verificationStatus, 'approved');
    const saved = await admin.query(
      `SELECT document->>'verificationStatus' AS status FROM identity_users WHERE id = $1`,
      [created.json.userId],
    );
    assert.equal(saved.rows[0].status, 'approved');
    const blocked = await request(serverA.address().port, 'POST', '/users/me/moderation', {
      action: 'block_user', targetUserId: other.json.userId,
    }, created.json.idToken);
    assert.equal(blocked.status, 200);
    const prefs = await request(serverB.address().port, 'GET', '/users/me/moderation', null, created.json.idToken);
    assert.equal(prefs.status, 200);
    assert.deepEqual(prefs.json.blockedUserIds, [other.json.userId]);
    const row = await left.identityStore.getUser(created.json.userId);
    row.user.verificationDocuments = [{
      id: 'doc-1', path: docPath, filename: 'proof.txt', mimeType: 'text/plain',
    }];
    await left.identityStore.saveUser(row.user, row.version);
    const support = await request(serverA.address().port, 'POST', '/admin/v2/team', {
      email: 'rc2-support@example.com', password: 'support-pass', name: 'دعم', role: 'support',
    }, owner.json.token);
    assert.equal(support.status, 201);
    const supportLogin = await request(serverA.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'rc2-support@example.com', password: 'support-pass',
    });
    assert.equal(supportLogin.status, 200);
    const docPathQuery = `/admin/v2/users/${created.json.userId}/documents/doc-1`;
    const byHeader = await request(serverA.address().port, 'GET', docPathQuery, null, supportLogin.json.token);
    const byQuery = await request(
      serverA.address().port, 'GET', `${docPathQuery}?t=${encodeURIComponent(supportLogin.json.token)}`,
    );
    assert.equal(byHeader.status, 403);
    assert.equal(byQuery.status, 403);
    const disabled = await request(
      serverB.address().port, 'PATCH', `/admin/v2/team/${support.json.id}`,
      { active: false }, owner.json.token,
    );
    assert.equal(disabled.status, 200);
    const staleHeader = await request(serverA.address().port, 'GET', docPathQuery, null, supportLogin.json.token);
    const staleQuery = await request(
      serverA.address().port, 'GET', `${docPathQuery}?t=${encodeURIComponent(supportLogin.json.token)}`,
    );
    assert.equal(staleHeader.status, 401);
    assert.equal(staleQuery.status, 401);
    const removed = await request(
      serverB.address().port, 'DELETE', `/admin/v2/users/${created.json.userId}`, null, owner.json.token,
    );
    assert.equal(removed.status, 200);
    const gone = await admin.query('SELECT id FROM identity_users WHERE id = $1', [created.json.userId]);
    assert.equal(gone.rows.length, 0);
    const session = await request(serverA.address().port, 'GET', '/auth/me', null, created.json.idToken);
    assert.equal(session.status, 401);
  } finally {
    fs.rmSync(docPath, { force: true });
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [serverA, serverB], [left, right]);
  }
});

test('account deletion from the other instance can fail and then resume', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions());
  const right = createApp(appOptions());
  const serverA = await listen(left.app);
  const serverB = await listen(right.app);
  try {
    const created = await request(serverA.address().port, 'POST', '/auth/register', {
      email: 'erase@example.com', password: 'secret-pass', name: 'يُحذف', phone: '+966500009001',
    });
    assert.equal(created.status, 201);
    await right.commerceStore.migrate();
    await right.commerceStore.query(
      `INSERT INTO commerce_orders (id, user_id, seller_id, total, payload)
       VALUES ($1, $2, $3, 10, $4::jsonb)`,
      [ `ord-${created.json.userId}`, created.json.userId, 'seller-x', JSON.stringify({ customerName: 'يُحذف', customerPhone: '+966500009001' }) ],
    );
    right.commerceStore.setFault('anonymize-fail');
    const failed = await request(serverB.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(failed.status, 503);
    const still = await admin.query('SELECT id FROM identity_users WHERE id = $1', [created.json.userId]);
    assert.equal(still.rows.length, 1);
    right.commerceStore.setFault(null);
    const retried = await request(serverB.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(retried.status, 200);
    const gone = await admin.query('SELECT id FROM identity_users WHERE id = $1', [created.json.userId]);
    assert.equal(gone.rows.length, 0);
    const tokens = await admin.query(
      `SELECT
         (SELECT COUNT(*)::int FROM identity_access_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS access_open,
         (SELECT COUNT(*)::int FROM identity_refresh_tokens WHERE user_id = $1 AND revoked_at IS NULL) AS refresh_open`,
      [created.json.userId],
    );
    assert.equal(tokens.rows[0].access_open, 0);
    assert.equal(tokens.rows[0].refresh_open, 0);
    const order = await right.commerceStore.query(
      'SELECT user_id, payload->>\'customerName\' AS name FROM commerce_orders WHERE id = $1',
      [`ord-${created.json.userId}`],
    );
    assert.equal(order.rows[0].user_id.startsWith('deleted_'), true);
    assert.equal(order.rows[0].name, '[redacted]');
    const again = await request(serverA.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(again.status, 401);
  } finally {
    await closeAll(admin, [serverA, serverB], [left, right]);
  }
});

test('profile edits cannot change role or verification and do not return a password', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const server = await listen(runtime.app);
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'guard@example.com', password: 'secret-pass', name: 'حارس',
    });
    assert.equal(created.status, 201);
    const put = await request(server.address().port, 'PUT', `/users/${created.json.userId}`, {
      name: 'اسم', accountRole: 'vet_clinic', verificationStatus: 'approved', password: 'stolen',
    }, created.json.idToken);
    assert.equal(put.status, 400);
    assert.equal(put.json.code, 'PROFILE_FIELD_FORBIDDEN');
    const patched = await request(server.address().port, 'PATCH', `/users/${created.json.userId}`, {
      verificationStatus: 'rejected',
      accountRole: 'vet_clinic',
    }, created.json.idToken);
    assert.equal(patched.status, 400);
    const ok = await request(server.address().port, 'PUT', `/users/${created.json.userId}`, {
      name: 'اسم جديد',
    }, created.json.idToken);
    assert.equal(ok.status, 200);
    assert.equal(Object.prototype.hasOwnProperty.call(ok.json, 'password'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(ok.json, 'passwordHash'), false);
    const row = await admin.query(
      `SELECT document->>'accountRole' AS role, document->>'verificationStatus' AS status, document->>'name' AS name
         FROM identity_users WHERE id = $1`,
      [created.json.userId],
    );
    assert.equal(row.rows[0].role, 'buyer');
    assert.equal(row.rows[0].status, 'approved');
    assert.equal(row.rows[0].name, 'اسم جديد');
  } finally {
    await closeAll(admin, [server], [runtime]);
  }
});

test('setting the account role rolls back when the session cannot be issued', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const server = await listen(runtime.app);
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'role@example.com', password: 'secret-pass', name: 'دور',
    });
    assert.equal(created.status, 201);
    runtime.identityStore.setHook('beforeIssueTokens', async () => {
      const err = new Error('تعذر إصدار الجلسة');
      err.status = 503;
      err.code = 'IDENTITY_WRITE_FAILED';
      throw err;
    });
    const failed = await request(server.address().port, 'POST', '/auth/account-role/set', {
      accountRole: 'heritage_advertiser',
    }, created.json.idToken);
    assert.equal(failed.status, 503);
    const pending = await admin.query(
      `SELECT document->>'accountRoleSetAt' AS set_at FROM identity_users WHERE id = $1`,
      [created.json.userId],
    );
    assert.equal(pending.rows[0].set_at, null);
    runtime.identityStore.setHook('beforeIssueTokens', null);
    const retried = await request(server.address().port, 'POST', '/auth/account-role/set', {
      accountRole: 'heritage_advertiser',
    }, created.json.idToken);
    assert.equal(retried.status, 200);
    assert.equal(retried.json.accountRole, 'heritage_advertiser');
    const done = await admin.query(
      `SELECT document->>'accountRole' AS role, document->>'accountRoleSetAt' AS set_at
         FROM identity_users WHERE id = $1`,
      [created.json.userId],
    );
    assert.equal(done.rows[0].role, 'heritage_advertiser');
    assert.ok(done.rows[0].set_at);
  } finally {
    await closeAll(admin, [server], [runtime]);
  }
});

test('an admin update stays successful when the JSON mirror fails after commit', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.ADMIN_JWT_SECRET = 'p3s5rc2-admin';
  process.env.ADMIN_EMAIL = 'mirror@example.com';
  process.env.ADMIN_PASSWORD = 'owner-pass-9';
  let mirrorArmed = false;
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions({
    seedAdmin: true,
    beforePersist() {
      if (!mirrorArmed) return;
      const err = new Error('تعذر حفظ JSON');
      err.code = 'ENOSPC';
      throw err;
    },
  }));
  const server = await listen(runtime.app);
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'mirror-user@example.com', password: 'secret-pass', name: 'قبل',
    });
    assert.equal(created.status, 201);
    const owner = await request(server.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'mirror@example.com', password: 'owner-pass-9',
    });
    assert.equal(owner.status, 200);
    runtime.identityStore.setFault('identity-write-fail');
    const rejected = await request(server.address().port, 'PATCH', `/admin/v2/users/${created.json.userId}`, {
      name: 'لن يُحفظ',
    }, owner.json.token);
    assert.equal(rejected.status, 503);
    const unchanged = await admin.query(
      `SELECT document->>'name' AS name FROM identity_users WHERE id = $1`,
      [created.json.userId],
    );
    assert.equal(unchanged.rows[0].name, 'قبل');
    runtime.identityStore.setFault(null);
    mirrorArmed = true;
    const accepted = await request(server.address().port, 'PATCH', `/admin/v2/users/${created.json.userId}`, {
      name: 'بعد',
    }, owner.json.token);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.name, 'بعد');
    const saved = await admin.query(
      `SELECT document->>'name' AS name FROM identity_users WHERE id = $1`,
      [created.json.userId],
    );
    assert.equal(saved.rows[0].name, 'بعد');
    const audit = await admin.query(
      `SELECT COUNT(*)::int AS n FROM identity_audit_events WHERE entity_id = $1 AND action = 'user.update'`,
      [created.json.userId],
    );
    assert.equal(audit.rows[0].n, 1);
  } finally {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [server], [runtime]);
  }
});

test('a completed import is not repeated and conflicts are not skipped', { skip: !live }, async () => {
  const admin = await freshAdmin();
  try {
    const first = {
      id: 'keep-1', phone: '+966500001111', email: 'keep@example.com', name: 'يبقى', password: 'secret-pass',
    };
    const imported = await admin.importFromMemory(sourceOf(first, 'tk-keep'));
    assert.equal(imported.status, 'complete');
    assert.deepEqual(imported.report.sourceIds, ['keep-1']);
    await admin.deleteUser('keep-1');
    const repeated = await admin.importFromMemory(sourceOf(first, 'tk-keep'));
    assert.equal(repeated.alreadyImported, true);
    assert.equal(await admin.getUser('keep-1'), null);
    const token = await admin.query(
      'SELECT token FROM identity_access_tokens WHERE token = $1',
      ['tk-keep'],
    );
    assert.equal(token.rows.length, 0);
    await admin.rollbackMigrations();
    await admin.migrate();
    await admin.query(`INSERT INTO identity_deleted_users (user_id) VALUES ('gone-1')`);
    const excluded = await admin.importFromMemory(sourceOf(
      { id: 'gone-1', phone: '+966500002222', email: 'gone@example.com', name: 'محذوف' },
      'tk-gone',
    ));
    assert.deepEqual(excluded.excludedDeleted, ['gone-1']);
    assert.equal(await admin.getUser('gone-1'), null);
    const revived = await admin.query(
      'SELECT token FROM identity_access_tokens WHERE token = $1',
      ['tk-gone'],
    );
    assert.equal(revived.rows.length, 0);
    await admin.rollbackMigrations();
    await admin.migrate();
    await assert.rejects(
      () => admin.importFromMemory({
        users: new Map([
          ['a', { id: 'a', phone: '+966500003333', email: 'a@example.com' }],
          ['b', { id: 'b', phone: '+966500003333', email: 'b@example.com' }],
        ]),
        accessTokens: new Map(),
        refreshTokens: new Map(),
        adminUsers: new Map(),
      }),
      (err) => err.code === 'IDENTITY_IMPORT_CONFLICT',
    );
    const count = await admin.query('SELECT COUNT(*)::int AS n FROM identity_users');
    assert.equal(count.rows[0].n, 0);
    const state = await admin.importStatus();
    assert.equal(state, null);
    let interrupted = false;
    admin.setHook('beforeImportCommit', async () => {
      if (interrupted) return;
      interrupted = true;
      throw new Error('انقطع الترحيل');
    });
    await assert.rejects(() => admin.importFromMemory(sourceOf(
      { id: 'late-1', phone: '+966500004444', email: 'late@example.com', name: 'لاحق' },
      'tk-late',
    )));
    assert.equal((await admin.query('SELECT COUNT(*)::int AS n FROM identity_users')).rows[0].n, 0);
    admin.setHook('beforeImportCommit', null);
    const finished = await admin.importFromMemory(sourceOf(
      { id: 'late-1', phone: '+966500004444', email: 'late@example.com', name: 'لاحق' },
      'tk-late',
    ));
    assert.equal(finished.status, 'complete');
    assert.equal((await admin.getUser('late-1')).user.email, 'late@example.com');
  } finally {
    await admin.close();
  }
});

test('a failed first connection is retried and two instances migrate once', { skip: !live }, async () => {
  const cleaner = await freshAdmin();
  await cleaner.rollbackMigrations();
  await cleaner.close();
  const broken = openIdentityStore(url);
  broken.setFault('connect-fail');
  await assert.rejects(() => broken.ready(), (err) => err.causeCode === 'ECONNRESET' || err.code === 'IDENTITY_CONNECT_FAILED');
  broken.setFault(null);
  await broken.ready();
  const left = openIdentityStore(url);
  const right = openIdentityStore(url);
  await left.rollbackMigrations();
  const migrated = await Promise.all([left.ready(), right.ready()]);
  const applied = migrated.flat();
  assert.equal(applied.filter((id) => id === '005_identity_lifecycle').length, 1);
  const rows = await left.query(`SELECT COUNT(*)::int AS n FROM identity_schema_migrations`);
  assert.equal(rows.rows[0].n, 2);
  left.setFault('migrate-fail');
  await left.rollbackMigrations();
  left.setFault('migrate-fail');
  await assert.rejects(() => left.ready());
  const missing = await right.query(`SELECT to_regclass('public.identity_users') AS name`);
  assert.equal(missing.rows[0].name, null);
  left.setFault(null);
  await left.ready();
  const back = await left.query(`SELECT to_regclass('public.identity_users') AS name`);
  assert.equal(back.rows[0].name, 'identity_users');
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions({ identityFault: 'connect-fail' }));
  const server = await listen(runtime.app);
  const first = await request(server.address().port, 'POST', '/auth/register', {
    email: 'retry@example.com', password: 'secret-pass', name: 'إعادة',
  });
  assert.equal(first.status, 503);
  runtime.identityStore.setFault(null);
  const second = await request(server.address().port, 'POST', '/auth/register', {
    email: 'retry@example.com', password: 'secret-pass', name: 'إعادة',
  });
  assert.equal(second.status, 201);
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
  await broken.close();
  await left.close();
  await right.close();
});
