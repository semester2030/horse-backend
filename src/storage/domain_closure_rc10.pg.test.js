'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawn } = require('child_process');
const { openDomainStore } = require('./domain_repository');
const { openIdentityStore } = require('./identity_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const CHILD = path.join(__dirname, '..', '..', 'tools', 'phase3', 'domain_rc4_http_child.js');

function spawnNode(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, ...env, COMMERCE_TEST_DATABASE_URL: URL },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out, err, pid: child.pid }));
  });
}

function parseChild(result) {
  assert.equal(result.code, 0, result.err.slice(-500));
  const line = String(result.out || '').trim().split('\n').filter((row) => row.startsWith('{')).pop();
  const body = JSON.parse(line);
  assert.notEqual(body.pid, process.pid);
  return body;
}

async function resetDomain() {
  const store = await openDomainStore(URL);
  await store.rollbackMigrations();
  await store.close();
}

async function resetIdentity() {
  const store = await openIdentityStore(URL);
  await store.rollbackMigrations();
  await store.close();
}

async function withIdentity(fn) {
  const store = await openIdentityStore(URL);
  try { return await fn(store); } finally { await store.close(); }
}

async function withDomain(fn) {
  const store = await openDomainStore(URL);
  try { return await fn(store); } finally { await store.close(); }
}

async function seedAccount(id, phone) {
  await withIdentity(async (store) => {
    await store.createAdmin({
      id: 'admin-rc7',
      email: 'admin-rc7@nomas.test',
      name: 'مراجع',
      role: 'super_admin',
      active: true,
    });
    await store.createAccountAndSession({
      user: {
        id,
        phone,
        name: id,
        accountRole: 'feed_merchant',
        verificationStatus: 'pending',
      },
      accessToken: `tok-${id}`,
      refreshToken: `ref-${id}`,
    });
  });
}

test('verification commit keeps a durable notice when delivery fails', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-rc10', '0550001091');
  const failed = parseChild(await spawnNode({
    PORT: '0',
    RC10_IDENTITY: '1',
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'POST',
    RC4_PATH: '/admin/v2/users/user-rc10/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
    RC4_SECOND_PATH: '/health',
    RC4_SECOND_METHOD: 'GET',
  }));
  assert.equal(failed.first.status, 200);
  assert.equal(failed.first.json.noticeDelivery, 'pending');
  assert.equal(failed.second.status, 200);
  const saved = await withIdentity((store) => store.getUser('user-rc10'));
  assert.equal(saved.user.verificationStatus, 'approved');
  const pending = await withIdentity((store) => store.pendingNotices());
  assert.equal(pending.length, 1);
  const before = await withDomain((store) => store.readMap('messages'));
  assert.equal([...before.values()].filter((row) => String(row.id).includes('user-rc10')).length, 0);
  parseChild(await spawnNode({
    PORT: '0',
    RC10_IDENTITY: '1',
    RC4_USER: 'user-rc10',
    RC4_PATH: '/messages',
  }));
  const after = await withDomain((store) => store.readMap('messages'));
  const notes = [...after.values()].filter((row) => String(row.id).includes('user-rc10'));
  assert.equal(notes.length, 1);
  assert.match(notes[0].text, /First approval/);
  const replay = parseChild(await spawnNode({
    PORT: '0',
    RC10_IDENTITY: '1',
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'POST',
    RC4_PATH: '/admin/v2/users/user-rc10/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
  }));
  assert.equal(replay.first.json.replayed, true);
  const again = await withDomain((store) => store.readMap('messages'));
  assert.equal([...again.values()].filter((row) => String(row.id).includes('user-rc10')).length, 1);
});

test('a later approval is a new notice and the first notice is not duplicated', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-rc10b', '0550001092');
  const first = parseChild(await spawnNode({
    PORT: '0', RC10_IDENTITY: '1', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-rc10b/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
  }));
  const suspended = parseChild(await spawnNode({
    PORT: '0', RC10_IDENTITY: '1', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-rc10b/verify',
    RC4_BODY: JSON.stringify({ action: 'suspend', note: 'Hold' }),
  }));
  const second = parseChild(await spawnNode({
    PORT: '0', RC10_IDENTITY: '1', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-rc10b/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'Second approval' }),
  }));
  assert.equal(first.first.status, 200);
  assert.equal(suspended.first.status, 200);
  assert.equal(second.first.status, 200);
  assert.notEqual(first.first.json.eventId, second.first.json.eventId);
  const user = await withIdentity((store) => store.getUser('user-rc10b'));
  assert.equal(user.user.verificationStatus, 'approved');
  const messages = await withDomain((store) => store.readMap('messages'));
  const notes = [...messages.values()].filter((row) => String(row.id).includes('user-rc10b') && row.meta && row.meta.action === 'approve');
  assert.equal(notes.length, 2);
  assert.equal(notes.some((row) => String(row.text).includes('First approval')), true);
  assert.equal(notes.some((row) => String(row.text).includes('Second approval')), true);
});

test('listing badges roll back when the audit write fails', async () => {
  await resetDomain();
  await withDomain(async (store) => {
    await store.saveDoc('horses', 'horse-badge', { id: 'horse-badge', userId: 'seller-rc10', status: 'active', badges: [] }, null);
  });
  const failed = parseChild(await spawnNode({
    PORT: '0', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1', RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'PATCH', RC4_PATH: '/admin/v2/listings/horse-badge/badges',
    RC4_BODY: JSON.stringify({ badges: ['featured'] }),
    RC4_SECOND_PATH: '/health', RC4_SECOND_METHOD: 'GET',
  }));
  assert.ok(failed.first.status >= 500);
  assert.equal(failed.second.status, 200);
  const row = await withDomain((store) => store.getDoc('horses', 'horse-badge'));
  assert.deepEqual(row.payload.badges || [], []);
  const retried = parseChild(await spawnNode({
    PORT: '0', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'PATCH', RC4_PATH: '/admin/v2/listings/horse-badge/badges',
    RC4_BODY: JSON.stringify({ badges: ['featured'] }),
  }));
  assert.equal(retried.first.status, 200);
  const after = await withDomain((store) => store.getDoc('horses', 'horse-badge'));
  assert.deepEqual(after.payload.badges, ['featured']);
  const audits = await withDomain((store) => store.readMap('auditEvents'));
  assert.equal([...audits.values()].filter((item) => item.entityId === 'horse-badge').length, 1);
  const other = parseChild(await spawnNode({
    PORT: '0', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1', RC4_PATH: '/admin/v2/listings',
  }));
  const page = other.first.json;
  const items = Array.isArray(page) ? page : (page.items || page.data || []);
  const found = items.find((item) => item.id === 'horse-badge');
  assert.ok(found);
  assert.deepEqual(found.badges, ['featured']);
});
