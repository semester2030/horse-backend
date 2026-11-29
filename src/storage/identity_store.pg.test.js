'use strict';

/**
 * LIVE-POSTGRES. Not a double.
 * Identity and sessions on nomas_p3_store_isolated only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openIdentityStore } = require('./identity_repository');
const { verifyPassword, hashPassword } = require('../../admin/auth');
const { findBinary, clientArgs } = require('./pg_tools');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;
const backend = path.join(__dirname, '..', '..');

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s5-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    identityDatabaseUrl: url,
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
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function onceBarrier(n) {
  let pending = [];
  let seen = 0;
  let done = false;
  return function pass() {
    if (done) return undefined;
    seen += 1;
    if (seen >= n) {
      done = true;
      const waiting = pending;
      pending = [];
      for (const resolve of waiting) resolve();
      return undefined;
    }
    return new Promise((resolve) => pending.push(resolve));
  };
}

async function freshAdmin() {
  const admin = openIdentityStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  const applied = await admin.migrate();
  assert.deepEqual(applied, ['004_identity', '005_identity_lifecycle', '008_identity_notice_outbox', '009_identity_notice_retry']);
  const again = await admin.migrate();
  assert.deepEqual(again, []);
  return admin;
}

async function closeAll(admin, servers, runtimes) {
  for (const server of servers) {
    if (server && server.listening) await new Promise((resolve) => server.close(resolve));
  }
  for (const runtime of runtimes) {
    if (runtime && runtime.identityStore) await runtime.identityStore.close();
  }
  if (admin && admin !== runtimes.find((runtime) => runtime && runtime.identityStore === admin)) {
    await admin.close();
  }
}

test('a read failure returns 503 and the process serves the next login', { skip: !live }, async () => {
  const child = spawn(process.execPath, ['tools/phase3/identity_read_fault_child.js'], {
    cwd: backend,
    env: { ...process.env, COMMERCE_TEST_DATABASE_URL: url },
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, out);
  assert.equal(out.includes('Unhandled'), false, out);
  const line = out.split('\n').find((row) => row.startsWith('RESULT '));
  const result = JSON.parse(line.slice('RESULT '.length));
  assert.equal(result.created, 201);
  assert.equal(result.failed, 503);
  assert.equal(result.next, 200);
  assert.equal(result.users, 1);
  assert.equal(result.alive, true);
});

test('session works across instances and after restart', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const first = createApp(appOptions());
  const second = createApp(appOptions());
  const serverA = await listen(first.app);
  const serverB = await listen(second.app);
  const portA = serverA.address().port;
  const portB = serverB.address().port;
  let restarted = null;
  let serverC = null;
  try {
    const created = await request(portA, 'POST', '/auth/register', {
      email: 'session@example.com',
      password: 'secret-pass',
      name: 'جلسة',
    });
    assert.equal(created.status, 201);
    const me = await request(portB, 'GET', '/auth/me', null, created.json.idToken);
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, 'session@example.com');
    await new Promise((resolve) => serverA.close(resolve));
    await first.identityStore.close();
    restarted = createApp(appOptions());
    serverC = await listen(restarted.app);
    const refreshed = await request(serverC.address().port, 'POST', '/auth/refresh', {
      refreshToken: created.json.refreshToken,
    });
    assert.equal(refreshed.status, 200);
    const again = await request(portB, 'GET', '/auth/me', null, refreshed.json.idToken);
    assert.equal(again.status, 200);
    const rows = await admin.query(
      'SELECT COUNT(*)::int AS n FROM identity_refresh_tokens WHERE revoked_at IS NULL',
    );
    assert.equal(rows.rows[0].n, 1);
    const saved = JSON.parse(fs.readFileSync(path.join(first.options.dataDir, 'store.json'), 'utf8'));
    assert.equal(Object.prototype.hasOwnProperty.call(saved, 'users'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(saved, 'accessTokens'), false);
  } finally {
    await closeAll(admin, [serverB, serverC], [second, restarted]);
  }
});

test('profile and role changes are visible on both instances', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.ADMIN_JWT_SECRET = 'p3s5-admin-secret';
  process.env.ADMIN_EMAIL = 'owner@example.com';
  process.env.ADMIN_PASSWORD = 'owner-pass-9';
  const { createApp } = require('../../index.js');
  const writer = createApp(appOptions({ seedAdmin: true }));
  const reader = createApp(appOptions({ seedAdmin: true }));
  const serverA = await listen(writer.app);
  const serverB = await listen(reader.app);
  try {
    const created = await request(serverA.address().port, 'POST', '/auth/register', {
      email: 'profile@example.com',
      password: 'secret-pass',
      name: 'قديم',
    });
    assert.equal(created.status, 201);
    const patched = await request(serverA.address().port, 'PATCH', `/users/${created.json.userId}`, {
      name: 'جديد',
      city: 'الرياض',
    }, created.json.idToken);
    assert.equal(patched.status, 200);
    const seen = await request(serverB.address().port, 'GET', `/users/${created.json.userId}`, null, created.json.idToken);
    assert.equal(seen.status, 200);
    assert.equal(seen.json.name, 'جديد');
    assert.equal(seen.json.city, 'الرياض');
    const login = await request(serverA.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'owner@example.com',
      password: 'owner-pass-9',
    });
    assert.equal(login.status, 200);
    const role = await request(serverA.address().port, 'PATCH', `/admin/v2/users/${created.json.userId}`, {
      accountRole: 'supplies_merchant',
    }, login.json.token);
    assert.equal(role.status, 200);
    const roleSeen = await request(serverB.address().port, 'GET', `/users/${created.json.userId}`, null, created.json.idToken);
    assert.equal(roleSeen.json.accountRole, 'supplies_merchant');
    const row = await admin.query('SELECT document->>\'accountRole\' AS role FROM identity_users WHERE id = $1', [created.json.userId]);
    assert.equal(row.rows[0].role, 'supplies_merchant');
  } finally {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [serverA, serverB], [writer, reader]);
  }
});

test('disabled admin and permission changes apply on both instances', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.ADMIN_JWT_SECRET = 'p3s5-admin-secret';
  process.env.ADMIN_EMAIL = 'owner@example.com';
  process.env.ADMIN_PASSWORD = 'owner-pass-9';
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions({ seedAdmin: true }));
  const right = createApp(appOptions({ seedAdmin: true }));
  const serverA = await listen(left.app);
  const serverB = await listen(right.app);
  try {
    const owner = await request(serverA.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'owner@example.com',
      password: 'owner-pass-9',
    });
    assert.equal(owner.status, 200);
    const created = await request(serverA.address().port, 'POST', '/admin/v2/team', {
      email: 'support@example.com',
      password: 'support-pass',
      name: 'دعم',
      role: 'support',
    }, owner.json.token);
    assert.equal(created.status, 201);
    const support = await request(serverB.address().port, 'POST', '/admin/v2/auth/login', {
      email: 'support@example.com',
      password: 'support-pass',
    });
    assert.equal(support.status, 200);
    assert.equal(support.json.admin.permissions.includes('orders:write'), true);
    const changed = await request(serverA.address().port, 'PATCH', `/admin/v2/team/${created.json.id}`, {
      role: 'analyst',
    }, owner.json.token);
    assert.equal(changed.status, 200);
    const me = await request(serverB.address().port, 'GET', '/admin/v2/auth/me', null, support.json.token);
    assert.equal(me.status, 200);
    assert.equal(me.json.admin.permissions.includes('orders:write'), false);
    assert.equal(me.json.admin.permissions.includes('reports:export'), true);
    const disabled = await request(serverA.address().port, 'PATCH', `/admin/v2/team/${created.json.id}`, {
      active: false,
    }, owner.json.token);
    assert.equal(disabled.status, 200);
    const deniedA = await request(serverA.address().port, 'GET', '/admin/v2/auth/me', null, support.json.token);
    const deniedB = await request(serverB.address().port, 'GET', '/admin/v2/auth/me', null, support.json.token);
    assert.equal(deniedA.status, 401);
    assert.equal(deniedB.status, 401);
    const active = await admin.query('SELECT active FROM identity_admin_users WHERE email = $1', ['support@example.com']);
    assert.equal(active.rows[0].active, false);
  } finally {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [serverA, serverB], [left, right]);
  }
});

test('concurrent registration of the same email creates one account', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const gate = onceBarrier(2);
  runtime.identityStore.setHook('beforeCreateInsert', gate);
  const server = await listen(runtime.app);
  try {
    const pair = await Promise.all([
      request(server.address().port, 'POST', '/auth/register', {
        email: 'race@example.com', password: 'secret-pass', name: 'أ',
      }),
      request(server.address().port, 'POST', '/auth/register', {
        email: 'race@example.com', password: 'secret-pass', name: 'ب',
      }),
    ]);
    const statuses = pair.map((item) => item.status).sort();
    assert.deepEqual(statuses, [201, 400]);
    const count = await admin.query(
      'SELECT COUNT(*)::int AS n FROM identity_users WHERE lower(email) = $1',
      ['race@example.com'],
    );
    assert.equal(count.rows[0].n, 1);
  } finally {
    runtime.identityStore.setHook('beforeCreateInsert', null);
    await closeAll(admin, [server], [runtime]);
  }
});

test('a write failure does not report success and the next write recovers', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const server = await listen(runtime.app);
  try {
    runtime.identityStore.setFault('identity-write-fail');
    const failed = await request(server.address().port, 'POST', '/auth/register', {
      email: 'write-fail@example.com', password: 'secret-pass', name: 'فشل',
    });
    assert.equal(failed.status, 503);
    const none = await admin.query(
      'SELECT COUNT(*)::int AS n FROM identity_users WHERE email = $1',
      ['write-fail@example.com'],
    );
    assert.equal(none.rows[0].n, 0);
    runtime.identityStore.setFault(null);
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'write-fail@example.com', password: 'secret-pass', name: 'نجح',
    });
    assert.equal(created.status, 201);
    const one = await admin.query(
      'SELECT COUNT(*)::int AS n FROM identity_users WHERE email = $1',
      ['write-fail@example.com'],
    );
    assert.equal(one.rows[0].n, 1);
  } finally {
    await closeAll(admin, [server], [runtime]);
  }
});

test('concurrent profile updates keep an accepted change or return a conflict', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const gate = onceBarrier(2);
  const server = await listen(runtime.app);
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'patch@example.com', password: 'secret-pass', name: 'قبل',
    });
    assert.equal(created.status, 201);
    runtime.identityStore.setHook('beforeUserUpdate', gate);
    const pair = await Promise.all([
      request(server.address().port, 'PATCH', `/users/${created.json.userId}`, { name: 'ألف' }, created.json.idToken),
      request(server.address().port, 'PATCH', `/users/${created.json.userId}`, { city: 'جدة' }, created.json.idToken),
    ]);
    const statuses = pair.map((item) => item.status).sort();
    assert.deepEqual(statuses, [200, 409]);
    const loser = pair.find((item) => item.status === 409);
    assert.equal(loser.json.code, 'IDENTITY_VERSION_CONFLICT');
    const winner = pair.find((item) => item.status === 200);
    const retryBody = winner.json.name === 'ألف' ? { city: 'جدة' } : { name: 'ألف' };
    const retried = await request(
      server.address().port,
      'PATCH',
      `/users/${created.json.userId}`,
      retryBody,
      created.json.idToken,
    );
    assert.equal(retried.status, 200);
    const row = await admin.query(
      'SELECT document->>\'name\' AS name, document->>\'city\' AS city FROM identity_users WHERE id = $1',
      [created.json.userId],
    );
    assert.equal(row.rows[0].name, 'ألف');
    assert.equal(row.rows[0].city, 'جدة');
  } finally {
    runtime.identityStore.setHook('beforeUserUpdate', null);
    await closeAll(admin, [server], [runtime]);
  }
});

test('refresh rejection, account revocation, and admin token expiry follow the adopted rules', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.ADMIN_JWT_SECRET = 'p3s5-admin-secret';
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const server = await listen(runtime.app);
  try {
    const missing = await request(server.address().port, 'POST', '/auth/refresh', { refreshToken: 'missing' });
    assert.equal(missing.status, 401);
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'revoke@example.com', password: 'secret-pass', name: 'حذف',
    });
    assert.equal(created.status, 201);
    const still = await request(server.address().port, 'GET', '/auth/me', null, created.json.idToken);
    assert.equal(still.status, 200);
    const removed = await request(server.address().port, 'DELETE', '/users/me?confirm=DELETE', null, created.json.idToken);
    assert.equal(removed.status, 200);
    const after = await request(server.address().port, 'GET', '/auth/me', null, created.json.idToken);
    assert.equal(after.status, 401);
    const refresh = await request(server.address().port, 'POST', '/auth/refresh', {
      refreshToken: created.json.refreshToken,
    });
    assert.equal(refresh.status, 401);
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify({ sub: 'missing', exp: Date.now() - 1000 })).toString('base64url');
    const sig = crypto.createHmac('sha256', 'p3s5-admin-secret').update(`${header}.${body}`).digest('base64url');
    const expired = await request(server.address().port, 'GET', '/admin/v2/auth/me', null, `${header}.${body}.${sig}`);
    assert.equal(expired.status, 401);
    const users = await admin.query('SELECT COUNT(*)::int AS n FROM identity_users WHERE email = $1', ['revoke@example.com']);
    assert.equal(users.rows[0].n, 0);
  } finally {
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [server], [runtime]);
  }
});

test('migration rerun and backup restore keep the same identity rows', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  const server = await listen(runtime.app);
  const dumpPath = path.join(os.tmpdir(), `nomas-p3s5-identity-${process.pid}.sql`);
  try {
    const created = await request(server.address().port, 'POST', '/auth/register', {
      email: 'restore@example.com', password: 'secret-pass', name: 'استعادة',
    });
    assert.equal(created.status, 201);
    const before = await admin.query(
      'SELECT id FROM identity_users WHERE email = $1',
      ['restore@example.com'],
    );
    const imported = await admin.importFromMemory({
      users: new Map(),
      accessTokens: new Map(),
      refreshTokens: new Map(),
      adminUsers: new Map(),
    });
    assert.deepEqual(imported.skipped, []);
    const still = await admin.query('SELECT COUNT(*)::int AS n FROM identity_users WHERE email = $1', ['restore@example.com']);
    assert.equal(still.rows[0].n, 1);
    const known = hashPassword('known-admin-pass');
    const boot = await admin.bootstrapAdmin({
      id: 'adm-known',
      email: 'known-admin@example.com',
      name: 'مدير معروف',
      role: 'super_admin',
      permissions: [],
      passwordSalt: known.salt,
      passwordHash: known.hash,
      active: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    assert.equal(boot.created, true);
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
    const dumpCode = await new Promise((resolve) => dump.on('close', resolve));
    assert.equal(dumpCode, 0);
    await admin.rollbackMigrations();
    await admin.migrate();
    const restore = spawn(findBinary('psql'), [
      ...conn.args,
      '-v', 'ON_ERROR_STOP=1',
      '-f', dumpPath,
    ], { env: conn.env });
    const restoreCode = await new Promise((resolve) => restore.on('close', resolve));
    assert.equal(restoreCode, 0);
    const after = await admin.query('SELECT id FROM identity_users WHERE email = $1', ['restore@example.com']);
    assert.equal(after.rows[0].id, before.rows[0].id);
    const rerun = await admin.migrate();
    assert.deepEqual(rerun, []);
    const hashes = await admin.query(
      `SELECT document->>'passwordHash' AS hash FROM identity_admin_users WHERE email = $1`,
      ['known-admin@example.com'],
    );
    assert.equal(hashes.rows.length, 1);
    assert.equal(hashes.rows[0].hash, known.hash);
    assert.equal(verifyPassword('known-admin-pass', known.salt, hashes.rows[0].hash), true);
  } finally {
    fs.rmSync(dumpPath, { force: true });
    await closeAll(admin, [server], [runtime]);
  }
});

test('otp and setup tokens stay in memory and are not a multi-instance flow', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.OTP_DEV_PHONES = '+966511100001';
  process.env.OTP_DEV_CODE = '445566';
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions());
  const right = createApp(appOptions());
  const serverA = await listen(left.app);
  const serverB = await listen(right.app);
  try {
    const tables = await admin.query(
      `SELECT to_regclass('public.identity_users') AS users, to_regclass('public.otp_codes') AS otp`,
    );
    assert.equal(tables.rows[0].users, 'identity_users');
    assert.equal(tables.rows[0].otp, null);
    const sent = await request(serverA.address().port, 'POST', '/auth/otp/send', { phone: '0511100001' });
    assert.equal(sent.status, 200);
    const other = await request(serverB.address().port, 'POST', '/auth/otp/verify', {
      phone: '0511100001', code: '445566',
    });
    assert.equal(other.status, 401);
    const same = await request(serverA.address().port, 'POST', '/auth/otp/verify', {
      phone: '0511100001', code: '445566',
    });
    assert.equal(same.status, 200);
    assert.equal(same.json.isNewUser, true);
    await new Promise((resolve) => serverA.close(resolve));
    await left.identityStore.close();
    const restarted = createApp(appOptions());
    const serverC = await listen(restarted.app);
    const lost = await request(serverC.address().port, 'POST', '/auth/onboarding/complete', {
      setupToken: same.json.setupToken,
      accountRole: 'buyer',
      name: 'جديد',
    });
    assert.equal(lost.status, 401);
    await closeAll(null, [serverC], [restarted]);
  } finally {
    delete process.env.OTP_DEV_PHONES;
    delete process.env.OTP_DEV_CODE;
    await closeAll(admin, [serverB], [right]);
  }
});

test('concurrent admin bootstrap creates one account and ignores the historical default password', { skip: !live }, async () => {
  const admin = await freshAdmin();
  process.env.ADMIN_JWT_SECRET = 'p3s5-admin-secret';
  process.env.ADMIN_EMAIL = 'boot@example.com';
  process.env.ADMIN_PASSWORD = 'boot-pass-9';
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions({ seedAdmin: true }));
  const right = createApp(appOptions({ seedAdmin: true }));
  try {
    await Promise.all([left.ensureIdentityReady(), right.ensureIdentityReady()]);
    const count = await admin.query('SELECT COUNT(*)::int AS n, MIN(document->>\'passwordHash\') AS hash, MIN(document->>\'passwordSalt\') AS salt FROM identity_admin_users');
    assert.equal(count.rows[0].n, 1);
    assert.equal(verifyPassword('boot-pass-9', count.rows[0].salt, count.rows[0].hash), true);
    assert.equal(verifyPassword('NomasAdmin2026!', count.rows[0].salt, count.rows[0].hash), false);
  } finally {
    delete process.env.ADMIN_EMAIL;
    delete process.env.ADMIN_PASSWORD;
    delete process.env.ADMIN_JWT_SECRET;
    await closeAll(admin, [], [left, right]);
  }
});
