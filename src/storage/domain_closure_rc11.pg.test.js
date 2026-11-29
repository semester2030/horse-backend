'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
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
  assert.equal(result.code, 0, result.err.slice(-800));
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

async function withDomain(fn) {
  const store = await openDomainStore(URL);
  try { return await fn(store); } finally { await store.close(); }
}

async function withIdentity(fn) {
  const store = await openIdentityStore(URL);
  try { return await fn(store); } finally { await store.close(); }
}

async function seedAccount(id, phone) {
  await withIdentity(async (store) => {
    await store.createAdmin({
      id: 'admin-rc7', email: 'admin-rc7@nomas.test', name: 'مراجع', role: 'super_admin', active: true,
    });
    await store.createAccountAndSession({
      user: { id, phone, name: id, accountRole: 'feed_merchant', verificationStatus: 'pending' },
      accessToken: `tok-${id}`,
      refreshToken: `ref-${id}`,
    });
  });
}

function admin(env) {
  return { PORT: '0', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1', ...env };
}

test('badge and expert audits keep every distinct change', async () => {
  await resetDomain();
  await withDomain(async (store) => {
    await store.saveDoc('horses', 'horse-rc11', { id: 'horse-rc11', userId: 'seller-rc11', status: 'active', badges: [] }, null);
    await store.saveDoc('videos', 'video-rc11', { id: 'video-rc11', userId: 'seller-rc11', status: 'published', badges: [] }, null);
    await store.saveDoc('experts', 'expert-rc11', { id: 'expert-rc11', userId: 'seller-rc11', status: 'pending', phone: '0500000000', adminNote: '' }, null);
  });
  const badge = (badges) => spawnNode(admin({
    RC4_METHOD: 'PATCH', RC4_PATH: '/admin/v2/listings/horse-rc11/badges',
    RC4_BODY: JSON.stringify({ badges }),
  }));
  assert.equal(parseChild(await badge(['featured'])).first.status, 200);
  assert.equal(parseChild(await badge(['elite'])).first.status, 200);
  assert.equal(parseChild(await badge(['elite'])).first.status, 200);
  const video = (badges) => spawnNode(admin({
    RC4_METHOD: 'PATCH', RC4_PATH: '/admin/v2/videos/video-rc11/badges',
    RC4_BODY: JSON.stringify({ badges }),
  }));
  assert.equal(parseChild(await video(['featured'])).first.status, 200);
  assert.equal(parseChild(await video(['verified'])).first.status, 200);
  const note = (adminNote) => spawnNode(admin({
    RC4_METHOD: 'PATCH', RC4_PATH: '/admin/v2/experts/expert-rc11',
    RC4_BODY: JSON.stringify({ adminNote }),
  }));
  assert.equal(parseChild(await note('ملاحظة أولى')).first.status, 200);
  assert.equal(parseChild(await note('ملاحظة ثانية')).first.status, 200);
  const audits = await withDomain((store) => store.readMap('auditEvents'));
  const rows = [...audits.values()];
  const listing = rows.filter((row) => row.entityId === 'horse-rc11');
  const videos = rows.filter((row) => row.entityId === 'video-rc11');
  const experts = rows.filter((row) => row.entityId === 'expert-rc11');
  assert.equal(listing.length, 2);
  assert.equal(videos.length, 2);
  assert.equal(experts.length, 2);
  const horse = await withDomain((store) => store.getDoc('horses', 'horse-rc11'));
  assert.deepEqual(horse.payload.badges, ['elite']);
  const seen = parseChild(await spawnNode(admin({ RC4_PATH: '/admin/v2/listings' })));
  const items = seen.first.json.items || [];
  assert.deepEqual(items.find((item) => item.id === 'horse-rc11').badges, ['elite']);
});

test('json verification keeps an audit for every transition', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc11-json-'));
  const call = (body) => spawnNode(admin({
    RC11_JSON: '1', RC11_DATA_DIR: dir, RC4_USER: 'user-json',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-json/verify', RC4_BODY: JSON.stringify(body),
  }));
  assert.equal(parseChild(await call({ action: 'approve', note: 'First approval' })).first.status, 200);
  assert.equal(parseChild(await call({ action: 'suspend', note: 'Hold' })).first.status, 200);
  assert.equal(parseChild(await call({ action: 'approve', note: 'Second approval' })).first.status, 200);
  const reloaded = parseChild(await spawnNode(admin({
    RC11_JSON: '1', RC11_DATA_DIR: dir, RC11_KEEP_USER: '1', RC4_USER: 'user-json',
    RC4_PATH: '/admin/v2/audit',
  })));
  const items = reloaded.first.json.items || [];
  const actions = items.map((item) => item.action);
  assert.equal(actions.filter((action) => action === 'user.verify.approve').length, 2);
  assert.equal(actions.includes('user.verify.suspend'), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('identity without a domain store does not report the notice as delivered', async () => {
  await resetIdentity();
  await seedAccount('user-nodomain', '0550001193');
  const result = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC11_NO_DOMAIN: '1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-nodomain/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
  })));
  assert.equal(result.first.status, 200);
  assert.equal(result.first.json.noticeDelivery, 'pending');
  const pending = await withIdentity((store) => store.pendingNotices());
  assert.equal(pending.length, 1);
});

test('a restarted process delivers the pending notice without opening messages', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-drain', '0550001194');
  const failed = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-drain/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
    RC4_SECOND_PATH: '/health', RC4_SECOND_METHOD: 'GET',
  })));
  assert.equal(failed.first.json.noticeDelivery, 'pending');
  assert.equal(failed.second.status, 200);
  const child = spawn(process.execPath, [CHILD], {
    env: {
      ...process.env,
      COMMERCE_TEST_DATABASE_URL: URL,
      ENABLE_AUCTIONS: 'false',
      HOST: '127.0.0.1',
      NOTICE_WORKER_INTERVAL_MS: '150',
      PORT: '0',
      RC10_IDENTITY: '1',
      RC12_START_SERVER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const ready = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout ${err}`)), 8000);
    child.stdout.on('data', () => {
      const line = out.split('\n').find((row) => row.startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    });
    child.on('exit', (code) => reject(new Error(`exit ${code} ${err}`)));
  });
  assert.notEqual(ready.pid, process.pid);
  const started = Date.now();
  let notes = [];
  while (Date.now() - started < 8000) {
    const messages = await withDomain((store) => store.readMap('messages'));
    notes = [...messages.values()].filter((row) => String(row.id).includes('user-drain'));
    if (notes.length === 1) break;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  child.kill('SIGTERM');
  await new Promise((resolve) => child.on('exit', resolve));
  assert.equal(notes.length, 1);
  assert.equal(String(out).includes('deliverIdentityNotices'), false);
});

test('an old verification key does not undo a later suspension', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-idem', '0550001195');
  const approve = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-approve-1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-idem/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
  })));
  assert.equal(approve.first.status, 200);
  const again = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-approve-1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-idem/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
  })));
  assert.equal(again.first.json.replayed, true);
  assert.equal(parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-idem/verify',
    RC4_BODY: JSON.stringify({ action: 'suspend', note: 'Hold' }),
  }))).first.status, 200);
  const stale = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-approve-1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-idem/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'First approval' }),
  })));
  assert.equal(stale.first.json.replayed, true);
  const held = await withIdentity((store) => store.getUser('user-idem'));
  assert.equal(held.user.verificationStatus, 'suspended');
  const conflict = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-approve-1',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-idem/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'Other note' }),
  })));
  assert.equal(conflict.first.status, 409);
  assert.equal(conflict.first.json.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
  const fresh = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-approve-2',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-idem/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'Second approval' }),
  })));
  assert.equal(fresh.first.status, 200);
  assert.notEqual(fresh.first.json.replayed, true);
  const user = await withIdentity((store) => store.getUser('user-idem'));
  assert.equal(user.user.verificationStatus, 'approved');
  const messages = await withDomain((store) => store.readMap('messages'));
  const approvals = [...messages.values()].filter((row) => String(row.id).includes('user-idem') && row.meta && row.meta.action === 'approve');
  assert.equal(approvals.length, 2);
});
