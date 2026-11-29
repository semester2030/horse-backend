'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index');
const { openDomainStore } = require('./domain_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const OUT = path.join(__dirname, '..', '..', 'evidence', 'audit_rc14');
const findings = [];

function record(row) {
  findings.push(row);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'defect-observations.json'), JSON.stringify(findings, null, 2));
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

function adminToken() {
  return require('../../admin/auth').signToken(
    { sub: 'audit-admin' },
    process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || 'audit-rc14-local-only',
  );
}

async function listen(runtime) {
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

test('mixed approval persist failure does not leave a replayable success in the same process', async () => {
  const domain = await openDomainStore(URL);
  await domain.rollbackMigrations();
  await domain.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-mix-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, messages: [], auditEvents: [] }));
  let fail = true;
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    domainDatabaseUrl: URL,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    beforePersist() {
      if (!fail) return;
      const err = new Error('forced persist failure');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    },
  });
  runtime.store.users.set('user-mix', {
    id: 'user-mix', name: 'user-mix', accountRole: 'heritage_advertiser', verificationStatus: 'pending',
  });
  runtime.store.adminUsers.set('audit-admin', {
    id: 'audit-admin', email: 'audit@nomas.test', name: 'مدقق', role: 'super_admin', active: true,
  });
  const server = await listen(runtime);
  const observed = { id: 'AUDIT-STORE-01', scenario: 'mixed-save-failure-same-process' };
  try {
    const headers = { authorization: `Bearer ${adminToken()}`, 'idempotency-key': 'mix-key' };
    const first = await request(server.address().port, 'POST', '/admin/v2/users/user-mix/verify', { action: 'approve', note: 'قبول' }, headers);
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
    const memoryUser = runtime.store.users.get('user-mix');
    const memoryKey = runtime.store.verificationOps && runtime.store.verificationOps.keys
      ? runtime.store.verificationOps.keys['admin-verify:audit-admin:user-mix:mix-key']
      : null;
    observed.firstStatus = first.status;
    observed.memoryStatus = memoryUser && memoryUser.verificationStatus;
    observed.memoryKey = Boolean(memoryKey);
    observed.diskStatus = disk.users && disk.users['user-mix'] ? disk.users['user-mix'].verificationStatus : null;
    observed.diskKey = Boolean(disk.verificationOps && disk.verificationOps.keys && disk.verificationOps.keys['admin-verify:audit-admin:user-mix:mix-key']);
    fail = false;
    const second = await request(server.address().port, 'POST', '/admin/v2/users/user-mix/verify', { action: 'approve', note: 'قبول' }, headers);
    observed.secondStatus = second.status;
    observed.secondReplayed = second.json && second.json.replayed;
    observed.secondUser = second.json && second.json.verificationStatus;
    const falseReplay = observed.memoryStatus !== 'approved' && observed.secondReplayed === true && observed.secondUser === 'approved';
    observed.falseReplay = falseReplay;
    record(observed);
    assert.equal(falseReplay, false);
    assert.notEqual(observed.memoryStatus, 'approved');
    assert.equal(observed.memoryKey, false);
    assert.equal(observed.diskKey, false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }
});

test('JSON approval without a prior file does not keep a failed key or a false replay', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-empty-'));
  const legacy = path.join(__dirname, '..', '..', 'data', 'store.json');
  const observed = {
    id: 'AUDIT-STORE-02',
    scenario: 'json-no-prior-file',
    legacyExists: fs.existsSync(legacy),
    legacyBytes: fs.existsSync(legacy) ? fs.statSync(legacy).size : 0,
  };
  let fail = true;
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    beforePersist() {
      if (!fail) return;
      const err = new Error('forced persist failure');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    },
  });
  observed.copiedFile = fs.existsSync(path.join(dir, 'store.json'));
  observed.loadedUsers = runtime.store.users.size;
  runtime.store.users.set('user-empty', {
    id: 'user-empty', name: 'user-empty', accountRole: 'heritage_advertiser', verificationStatus: 'pending',
  });
  runtime.store.adminUsers.set('audit-admin', {
    id: 'audit-admin', email: 'audit@nomas.test', name: 'مدقق', role: 'super_admin', active: true,
  });
  const server = await listen(runtime);
  try {
    const headers = { authorization: `Bearer ${adminToken()}`, 'idempotency-key': 'empty-key' };
    const first = await request(server.address().port, 'POST', '/admin/v2/users/user-empty/verify', { action: 'approve', note: 'قبول' }, headers);
    const memoryUser = runtime.store.users.get('user-empty');
    const key = runtime.store.verificationOps && runtime.store.verificationOps.keys
      ? runtime.store.verificationOps.keys['admin-verify:audit-admin:user-empty:empty-key']
      : null;
    observed.firstStatus = first.status;
    observed.memoryStatus = memoryUser && memoryUser.verificationStatus;
    observed.memoryKey = Boolean(key);
    fail = false;
    const second = await request(server.address().port, 'POST', '/admin/v2/users/user-empty/verify', { action: 'approve', note: 'قبول' }, headers);
    observed.secondStatus = second.status;
    observed.secondReplayed = second.json && second.json.replayed;
    observed.falseReplay = observed.memoryStatus !== 'approved' && observed.secondReplayed === true;
    record(observed);
    assert.equal(observed.copiedFile, false);
    assert.equal(observed.falseReplay, false);
    assert.equal(observed.memoryKey, false);
    assert.equal(observed.memoryStatus, 'pending');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }
});

test('pending verificationOps are not recovered on restart without another verify call', async () => {
  const domain = await openDomainStore(URL);
  await domain.rollbackMigrations();
  await domain.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-recover-'));
  const control = path.join(dir, 'control.txt');
  fs.writeFileSync(control, '');
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, messages: [], auditEvents: [] }));
  const { spawn } = require('child_process');
  const childPath = path.join(__dirname, '..', '..', 'tools', 'phase3', 'domain_rc4_http_child.js');
  function boot(env) {
    const child = spawn(process.execPath, [childPath], {
      env: {
        ...process.env,
        ...env,
        COMMERCE_TEST_DATABASE_URL: URL,
        ENABLE_AUCTIONS: 'false',
        HOST: '127.0.0.1',
        PORT: '0',
        RC12_START_SERVER: '1',
        RC7_ADMIN: '1',
        RC7_ADMIN_AUTH: '1',
        RC13_MIXED: '1',
        RC11_DATA_DIR: dir,
        RC4_USER: 'user-recover',
        RC13_USER_STATUS: 'pending',
        RC12_CONTROL: control,
        NOTICE_WORKER_INTERVAL_MS: '150',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(err.slice(-400))), 12000);
      const tryParse = () => {
        const line = out.split('\n').find((row) => row.startsWith('{'));
        if (!line) return;
        clearTimeout(timer);
        resolve(JSON.parse(line));
      };
      child.stdout.on('data', tryParse);
      child.on('exit', () => reject(new Error('early exit')));
    });
    return { child, ready };
  }
  const observed = { id: 'AUDIT-STORE-03', scenario: 'verificationOps-restart-without-replay' };
  const first = boot({});
  try {
    const ready = await first.ready;
    await request(ready.port, 'GET', '/health', null, {});
    fs.writeFileSync(control, 'commit');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const blocked = await request(ready.port, 'POST', '/admin/v2/users/user-recover/verify', { action: 'approve', note: 'قبول' }, {
      authorization: `Bearer ${require('../../admin/auth').signToken({ sub: 'admin-rc7' }, process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '')}`,
      'idempotency-key': 'recover-key',
    });
    observed.firstStatus = blocked.status;
    observed.firstDelivery = blocked.json && blocked.json.noticeDelivery;
  } finally {
    first.child.kill('SIGTERM');
    await new Promise((resolve) => first.child.once('exit', resolve));
  }
  fs.writeFileSync(control, '');
  const second = boot({ RC11_KEEP_USER: '1' });
  try {
    await second.ready;
    await new Promise((resolve) => setTimeout(resolve, 500));
  } finally {
    second.child.kill('SIGTERM');
    await new Promise((resolve) => second.child.once('exit', resolve));
  }
  const after = await openDomainStore(URL);
  const messages = await after.withUnit(['messages'], async (local) => (local.messages || []).filter((row) => String(row.id).includes('user-recover')));
  await after.close();
  observed.messagesAfterRestart = messages.length;
  observed.recoveredWithoutReplay = messages.length === 1;
  record(observed);
  assert.equal(messages.length, 1);
});

test('a failed no-change key save keeps the server alive', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-nochg-'));
  const failFile = path.join(dir, 'persist.txt');
  fs.writeFileSync(failFile, '');
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, messages: [], auditEvents: [] }));
  const { spawn } = require('child_process');
  const childPath = path.join(__dirname, '..', '..', 'tools', 'phase3', 'domain_rc4_http_child.js');
  const child = spawn(process.execPath, [childPath], {
    env: {
      ...process.env,
      COMMERCE_TEST_DATABASE_URL: URL,
      ENABLE_AUCTIONS: 'false',
      HOST: '127.0.0.1',
      PORT: '0',
      RC12_START_SERVER: '1',
      RC7_ADMIN: '1',
      RC7_ADMIN_AUTH: '1',
      RC11_JSON: '1',
      RC11_DATA_DIR: dir,
      RC4_USER: 'user-nochg',
      RC13_USER_STATUS: 'pending',
      RC13_PERSIST_FILE: failFile,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const observed = { id: 'AUDIT-STORE-04', scenario: 'no-change-key-persist-failure' };
  try {
    const ready = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(err.slice(-400))), 12000);
      const tryParse = () => {
        const line = out.split('\n').find((row) => row.startsWith('{'));
        if (!line) return;
        clearTimeout(timer);
        resolve(JSON.parse(line));
      };
      child.stdout.on('data', tryParse);
    });
    const headers = {
      authorization: `Bearer ${require('../../admin/auth').signToken({ sub: 'admin-rc7' }, process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '')}`,
    };
    const first = await request(ready.port, 'POST', '/admin/v2/users/user-nochg/verify', { action: 'approve', note: 'قبول' }, { ...headers, 'idempotency-key': 'key-a' });
    fs.writeFileSync(failFile, 'fail');
    const failed = await request(ready.port, 'POST', '/admin/v2/users/user-nochg/verify', { action: 'approve', note: 'قبول' }, { ...headers, 'idempotency-key': 'key-b' });
    const health = await request(ready.port, 'GET', '/health', null, {});
    observed.firstStatus = first.status;
    observed.failedStatus = failed.status;
    observed.health = health.status;
    observed.alive = child.exitCode == null;
    record(observed);
    assert.equal(first.status, 200);
    assert.equal(failed.status, 503);
    assert.equal(health.status, 200);
    assert.equal(observed.alive, true);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
  }
});
