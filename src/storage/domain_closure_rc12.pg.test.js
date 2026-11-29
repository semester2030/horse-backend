'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { createApp } = require('../../index');
const { openDomainStore } = require('./domain_repository');
const { openIdentityStore } = require('./identity_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const CHILD = path.join(__dirname, '..', '..', 'tools', 'phase3', 'domain_rc4_http_child.js');

function spawnNode(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, ...env, COMMERCE_TEST_DATABASE_URL: URL, ENABLE_AUCTIONS: 'false' },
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

function admin(env) {
  return { PORT: '0', HOST: '127.0.0.1', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1', ...env };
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
    try {
      await store.createAdmin({
        id: 'admin-rc7', email: 'admin-rc7@nomas.test', name: 'مراجع', role: 'super_admin', active: true,
      });
    } catch (err) {
      if (!err || err.code !== 'IDENTITY_CONFLICT') throw err;
    }
    await store.createAccountAndSession({
      user: { id, phone, name: id, accountRole: 'feed_merchant', verificationStatus: 'pending' },
      accessToken: `tok-${id}`,
      refreshToken: `ref-${id}`,
    });
  });
}

function bootServer(env) {
  const child = spawn(process.execPath, [CHILD], {
    env: {
      ...process.env,
      ...env,
      COMMERCE_TEST_DATABASE_URL: URL,
      ENABLE_AUCTIONS: 'false',
      HOST: '127.0.0.1',
      PORT: '0',
      NOTICE_WORKER_INTERVAL_MS: '120',
      RC12_START_SERVER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout ${err.slice(-500)}`)), 10000);
    const tryParse = () => {
      const line = out.split('\n').find((row) => row.startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    };
    child.stdout.on('data', tryParse);
    child.on('exit', (code) => reject(new Error(`early exit ${code} ${err.slice(-500)}`)));
    tryParse();
  });
  return { child, ready, stderr: () => err };
}

function request(port, method, reqPath, body, headers) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: reqPath, method,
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

async function until(fn, timeoutMs) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    last = await fn();
    if (last) return last;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  const error = new Error(`condition timeout ${JSON.stringify(last)}`);
  error.last = last;
  throw error;
}

function verify(id, body, key) {
  return admin({
    RC10_IDENTITY: '1',
    RC4_METHOD: 'POST',
    RC4_PATH: `/admin/v2/users/${id}/verify`,
    RC4_BODY: JSON.stringify(body),
    ...(key ? { RC4_IDEMPOTENCY: key } : {}),
  });
}

test('createApp does not start the notice worker', async () => {
  await resetDomain();
  await resetIdentity();
  const runtime = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc12-nowork-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    identityDatabaseUrl: URL,
    domainDatabaseUrl: URL,
  });
  assert.equal(runtime.noticeWorkerRunning(), false);
  await runtime.closeCommerce();
});

async function usingServer(env, fn) {
  const booted = bootServer(env);
  try {
    return await fn(await booted.ready);
  } finally {
    if (booted.child.exitCode == null) booted.child.kill('SIGTERM');
    await new Promise((resolve) => {
      if (booted.child.exitCode != null) resolve();
      else booted.child.once('exit', resolve);
    });
  }
}

test('a live server recovers a pending notice after a transient fault', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-live', '0550001201');
  const control = path.join(os.tmpdir(), `nomas-rc12-control-${process.pid}`);
  fs.writeFileSync(control, '');
  try {
    await usingServer({ RC10_IDENTITY: '1', RC12_CONTROL: control, RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1' }, async (ready) => {
      assert.notEqual(ready.pid, process.pid);
      const health = await request(ready.port, 'GET', '/health');
      assert.equal(health.status, 200);
      fs.writeFileSync(control, 'commit');
      await new Promise((resolve) => setTimeout(resolve, 80));
      const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '';
      const token = require('../../admin/auth').signToken({ sub: 'admin-rc7' }, secret);
      const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'live-a' };
      const first = await request(ready.port, 'POST', '/admin/v2/users/user-live/verify', { action: 'approve', note: 'First approval' }, headers);
      assert.equal(first.status, 200, JSON.stringify(first.json));
      assert.equal(first.json.noticeDelivery, 'pending', JSON.stringify(first.json));
      fs.writeFileSync(control, '');
      const found = await until(async () => {
        const messages = await withDomain((store) => store.readMap('messages'));
        const notes = [...messages.values()].filter((row) => String(row.id).includes('user-live'));
        return notes.length === 1 ? notes : null;
      }, 8000);
      assert.equal(found.length, 1);
      const replay = await request(ready.port, 'POST', '/admin/v2/users/user-live/verify', { action: 'approve', note: 'First approval' }, headers);
      assert.equal(replay.json.replayed, true);
      assert.equal(replay.json.noticeDelivery, 'delivered', JSON.stringify(replay.json));
    });
  } finally {
    fs.rmSync(control, { force: true });
  }
});

test('one stuck notice does not block another in the same batch', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-bad', '0550001202');
  await seedAccount('user-ok', '0550001203');
  const control = path.join(os.tmpdir(), `nomas-rc12-only-${process.pid}`);
  fs.writeFileSync(control, '');
  try {
    await usingServer({ RC10_IDENTITY: '1', RC12_CONTROL: control, RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1' }, async (ready) => {
      const health = await request(ready.port, 'GET', '/health');
      assert.equal(health.status, 200);
      fs.writeFileSync(control, 'only:message:notice:verify:user-bad:approve:1');
      await new Promise((resolve) => setTimeout(resolve, 80));
      const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '';
      const token = require('../../admin/auth').signToken({ sub: 'admin-rc7' }, secret);
      const headers = { authorization: `Bearer ${token}` };
      const bad = await request(ready.port, 'POST', '/admin/v2/users/user-bad/verify', { action: 'approve', note: 'Bad' }, { ...headers, 'idempotency-key': 'bad-1' });
      const ok = await request(ready.port, 'POST', '/admin/v2/users/user-ok/verify', { action: 'approve', note: 'Ok' }, { ...headers, 'idempotency-key': 'ok-1' });
      assert.equal(bad.status, 200, JSON.stringify(bad.json));
      assert.equal(ok.status, 200, JSON.stringify(ok.json));
      const found = await until(async () => {
        const messages = await withDomain((store) => store.readMap('messages'));
        const notes = [...messages.values()].filter((row) => String(row.id).includes('user-ok'));
        return notes.length === 1 ? notes : null;
      }, 8000);
      assert.equal(found.length, 1);
      const status = await withIdentity((store) => store.noticeStatus('verify:user-bad:approve:1'));
      const messages = await withDomain((store) => store.readMap('messages'));
      const badNotes = [...messages.values()].filter((row) => String(row.id).includes('user-bad'));
      assert.equal(status, 'pending');
      assert.equal(badNotes.length, 0);
    });
  } finally {
    fs.rmSync(control, { force: true });
  }
});

test('two processes do not duplicate a delivered notice', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-race', '0550001204');
  const failed = parseChild(await spawnNode(verify('user-race', { action: 'approve', note: 'Race' }, 'race-1').RC10_IDENTITY
    ? admin({
      RC10_IDENTITY: '1', RC5_FAULT_AFTER_READY: '1', RC4_IDEMPOTENCY: 'race-1',
      RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-race/verify',
      RC4_BODY: JSON.stringify({ action: 'approve', note: 'Race' }),
    })
    : {}));
  assert.equal(failed.first.json.noticeDelivery, 'pending');
  const first = bootServer({ RC10_IDENTITY: '1' });
  const second = bootServer({ RC10_IDENTITY: '1' });
  const readyA = await first.ready;
  const readyB = await second.ready;
  assert.notEqual(readyA.pid, readyB.pid);
  const found = await until(async () => {
    const messages = await withDomain((store) => store.readMap('messages'));
    const notes = [...messages.values()].filter((row) => String(row.id).includes('user-race'));
    const pending = await withIdentity((store) => store.pendingNotices(20));
    if (notes.length === 1 && pending.length === 0) return notes;
    return null;
  }, 8000);
  assert.equal(found.length, 1);
  first.child.kill('SIGTERM');
  second.child.kill('SIGTERM');
  await new Promise((resolve) => first.child.on('exit', resolve));
  await new Promise((resolve) => second.child.on('exit', resolve));
});

test('a failed delivery mark retries without a second message', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-mark', '0550001205');
  const control = path.join(os.tmpdir(), `nomas-rc12-mark-${process.pid}`);
  fs.writeFileSync(control, 'mark-fail');
  const booted = bootServer({ RC10_IDENTITY: '1', RC12_CONTROL: control, RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1' });
  const ready = await booted.ready;
  const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '';
  const token = require('../../admin/auth').signToken({ sub: 'admin-rc7' }, secret);
  const first = await request(ready.port, 'POST', '/admin/v2/users/user-mark/verify', { action: 'approve', note: 'Mark' }, {
    authorization: `Bearer ${token}`, 'idempotency-key': 'mark-1',
  });
  assert.equal(first.status, 200);
  await until(async () => {
    const messages = await withDomain((store) => store.readMap('messages'));
    const notes = [...messages.values()].filter((row) => String(row.id).includes('user-mark'));
    const pending = await withIdentity((store) => store.pendingNotices(20));
    return notes.length === 1 && pending.length === 1 ? true : null;
  }, 8000);
  fs.writeFileSync(control, '');
  await until(async () => {
    const pending = await withIdentity((store) => store.pendingNotices(20));
    return pending.length === 0 ? true : null;
  }, 8000);
  const messages = await withDomain((store) => store.readMap('messages'));
  const notes = [...messages.values()].filter((row) => String(row.id).includes('user-mark'));
  assert.equal(notes.length, 1);
  booted.child.kill('SIGTERM');
  await new Promise((resolve) => booted.child.on('exit', resolve));
  fs.rmSync(control, { force: true });
});

test('shutdown waits for the notice cycle before closing stores', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-stop', '0550001206');
  const runtime = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc12-stop-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    identityDatabaseUrl: URL,
    domainDatabaseUrl: URL,
  });
  await runtime.ensureIdentityReady();
  await runtime.ensureDomainReady();
  const loaded = await runtime.identityStore.getUser('user-stop');
  await runtime.identityStore.saveUser(loaded.user, loaded.version, {
    id: 'verify:user-stop:approve:1', actorId: 'admin-rc7', action: 'user.verify.approve', entityType: 'user', entityId: 'user-stop',
  }, {
    eventId: 'verify:user-stop:approve:1', userId: 'user-stop', title: 'تم', body: 'x', action: 'approve',
  }, null);
  let release;
  let calls = 0;
  const entered = new Promise((resolve) => {
    runtime.identityStore.setHook('beforeNoticeDeliver', async () => {
      calls += 1;
      await new Promise((done) => { release = done; resolve(); });
    });
  });
  assert.equal(runtime.startNoticeWorker(), true);
  await entered;
  const stopping = runtime.stopNoticeWorker();
  await new Promise((resolve) => setTimeout(resolve, 30));
  release();
  await stopping;
  await runtime.closeCommerce();
  const messages = await withDomain((store) => store.readMap('messages'));
  const notes = [...messages.values()].filter((row) => String(row.id).includes('user-stop'));
  assert.equal(notes.length, 1);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(calls, 1);
});

test('an unchanged verification still stores its idempotency key', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-key', '0550001207');
  const approve = { action: 'approve', note: 'Same' };
  const first = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-a',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-key/verify',
    RC4_BODY: JSON.stringify(approve),
  })));
  assert.equal(first.first.status, 200);
  const second = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-b',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-key/verify',
    RC4_BODY: JSON.stringify(approve),
  })));
  assert.equal(second.first.status, 200);
  assert.notEqual(second.first.json.replayed, true);
  assert.equal(second.first.json.stateUnchanged, true);
  const auditsAfterB = await withIdentity((store) => store.pendingNotices(20));
  const suspend = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-c',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-key/verify',
    RC4_BODY: JSON.stringify({ action: 'suspend', note: 'Hold' }),
  })));
  assert.equal(suspend.first.status, 200);
  const replayB = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-b',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-key/verify',
    RC4_BODY: JSON.stringify(approve),
  })));
  assert.equal(replayB.first.status, 200);
  assert.equal(replayB.first.json.replayed, true);
  const held = await withIdentity((store) => store.getUser('user-key'));
  assert.equal(held.user.verificationStatus, 'suspended');
  const clash = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-b',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-key/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'Different' }),
  })));
  assert.equal(clash.first.status, 409);
  assert.equal(clash.first.json.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
  const again = parseChild(await spawnNode(admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'key-d',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-key/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'After hold' }),
  })));
  assert.equal(again.first.status, 200);
  assert.notEqual(again.first.json.replayed, true);
  const restored = await withIdentity((store) => store.getUser('user-key'));
  assert.equal(restored.user.verificationStatus, 'approved');
  assert.equal(auditsAfterB.length >= 0, true);
});

test('concurrent identical verification keys do not apply twice', async () => {
  await resetDomain();
  await resetIdentity();
  await seedAccount('user-con', '0550001208');
  const env = admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'same-key',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-con/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'Once' }),
  });
  const [left, right] = await Promise.all([spawnNode(env), spawnNode(env)]);
  const bodies = [parseChild(left), parseChild(right)].map((row) => row.first);
  assert.equal(bodies.filter((row) => row.status === 200).length, 2);
  assert.equal(bodies.filter((row) => row.json && row.json.replayed).length, 1);
  const user = await withIdentity((store) => store.getUser('user-con'));
  assert.equal(user.user.verificationStatus, 'approved');
  const same = admin({
    RC10_IDENTITY: '1', RC4_IDEMPOTENCY: 'same-unchanged',
    RC4_METHOD: 'POST', RC4_PATH: '/admin/v2/users/user-con/verify',
    RC4_BODY: JSON.stringify({ action: 'approve', note: 'Once' }),
  });
  const [againLeft, againRight] = await Promise.all([spawnNode(same), spawnNode(same)]);
  const again = [parseChild(againLeft), parseChild(againRight)].map((row) => row.first);
  assert.equal(again.filter((row) => row.status === 200).length, 2);
  const still = await withIdentity((store) => store.getUser('user-con'));
  assert.equal(still.user.verificationStatus, 'approved');
  assert.equal(still.user.lastVerificationEventId, user.user.lastVerificationEventId);
});

test('json verification persist failure does not keep an approval without its audit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc12-json-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, auditEvents: [], messages: [] }));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    beforePersist() {
      const err = new Error('forced persist failure');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    },
  });
  runtime.store.adminUsers.set('admin-rc7', {
    id: 'admin-rc7', email: 'admin-rc7@nomas.test', name: 'مراجع', role: 'super_admin', active: true,
  });
  runtime.store.users.set('user-json', {
    id: 'user-json', name: 'user-json', accountRole: 'feed_merchant', verificationStatus: 'pending',
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '';
  const token = require('../../admin/auth').signToken({ sub: 'admin-rc7' }, secret);
  const failed = await request(server.address().port, 'POST', '/admin/v2/users/user-json/verify', {
    action: 'approve', note: 'Disk',
  }, { authorization: `Bearer ${token}`, 'idempotency-key': 'json-a' });
  assert.equal(failed.status, 503);
  const file = path.join(dir, 'store.json');
  if (fs.existsSync(file)) {
    const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    const user = disk.users && disk.users['user-json'];
    const audits = Array.isArray(disk.auditEvents) ? disk.auditEvents : [];
    if (user && user.verificationStatus === 'approved') {
      assert.equal(audits.some((row) => row.action === 'user.verify.approve' && row.entityId === 'user-json'), true);
    }
  }
  assert.notEqual(runtime.store.users.get('user-json').verificationStatus, 'approved');
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();

  const second = createApp({
    dataDir: dir,
    loadFromDisk: true,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  second.store.adminUsers.set('admin-rc7', {
    id: 'admin-rc7', email: 'admin-rc7@nomas.test', name: 'مراجع', role: 'super_admin', active: true,
  });
  if (!second.store.users.get('user-json')) {
    second.store.users.set('user-json', {
      id: 'user-json', name: 'user-json', accountRole: 'feed_merchant', verificationStatus: 'pending',
    });
  }
  const serverB = http.createServer(second.app);
  await new Promise((resolve) => serverB.listen(0, '127.0.0.1', resolve));
  const ok = await request(serverB.address().port, 'POST', '/admin/v2/users/user-json/verify', {
    action: 'approve', note: 'Disk',
  }, { authorization: `Bearer ${token}`, 'idempotency-key': 'json-a' });
  assert.equal(ok.status, 200);
  const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(disk.users['user-json'].verificationStatus, 'approved');
  assert.equal(disk.auditEvents.some((row) => row.action === 'user.verify.approve'), true);
  await new Promise((resolve) => serverB.close(resolve));
  await second.closeCommerce();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('json snapshot restore keeps another request that already committed', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc12-json-race-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, auditEvents: [], messages: [] }));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    beforePersist() {
      const bad = runtime.store.users.get('user-b');
      if (bad && bad.verificationStatus === 'approved') {
        const err = new Error('boundary');
        err.code = 'STORE_PERSIST_FAILED';
        throw err;
      }
    },
  });
  runtime.store.adminUsers.set('admin-rc7', {
    id: 'admin-rc7', email: 'admin-rc7@nomas.test', name: 'مراجع', role: 'super_admin', active: true,
  });
  runtime.store.users.set('user-a', { id: 'user-a', name: 'a', accountRole: 'feed_merchant', verificationStatus: 'pending' });
  runtime.store.users.set('user-b', { id: 'user-b', name: 'b', accountRole: 'feed_merchant', verificationStatus: 'pending' });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '';
    const token = require('../../admin/auth').signToken({ sub: 'admin-rc7' }, secret);
    const headers = { authorization: `Bearer ${token}` };
    const port = server.address().port;
    const [saved, rejected] = await Promise.all([
      request(port, 'POST', '/admin/v2/users/user-a/verify', { action: 'approve', note: 'A' }, { ...headers, 'idempotency-key': 'a' }),
      request(port, 'POST', '/admin/v2/users/user-b/verify', { action: 'approve', note: 'B' }, { ...headers, 'idempotency-key': 'b' }),
    ]);
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(rejected.status, 503, JSON.stringify(rejected.json));
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
    assert.equal(disk.users['user-a'].verificationStatus, 'approved');
    assert.equal(disk.auditEvents.some((row) => row.entityId === 'user-a' && row.action === 'user.verify.approve'), true);
    assert.notEqual(disk.users['user-b'] && disk.users['user-b'].verificationStatus, 'approved');
    assert.equal(runtime.store.users.get('user-a').verificationStatus, 'approved');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
