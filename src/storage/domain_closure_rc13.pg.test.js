'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { openDomainStore } = require('./domain_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const CHILD = path.join(__dirname, '..', '..', 'tools', 'phase3', 'domain_rc4_http_child.js');

function bootServer(env) {
  const child = spawn(process.execPath, [CHILD], {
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
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let err = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { err += chunk; });
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`boot timeout ${err.slice(-600)}`)), 12000);
    const tryParse = () => {
      const line = out.split('\n').find((row) => row.startsWith('{'));
      if (!line) return;
      clearTimeout(timer);
      resolve(JSON.parse(line));
    };
    child.stdout.on('data', tryParse);
    child.on('exit', (code) => reject(new Error(`early exit ${code} ${err.slice(-600)}`)));
    tryParse();
  });
  return { child, ready };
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
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function usingServer(env, fn) {
  const boot = bootServer(env);
  try {
    const ready = await boot.ready;
    assert.notEqual(ready.pid, process.pid);
    return await fn(ready.port);
  } finally {
    boot.child.kill('SIGTERM');
    await new Promise((resolve) => boot.child.once('exit', resolve));
  }
}

function token() {
  return require('../../admin/auth').signToken({ sub: 'admin-rc7' }, process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '');
}

function authHeaders(extra) {
  return { authorization: `Bearer ${token()}`, ...(extra || {}) };
}

function emptyStore(dir) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, messages: [], auditEvents: [] }));
}

function readStore(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
}

test('JSON no-change key failure stays inside HTTP and does not erase a saved approval', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc13-json-'));
  const failFile = path.join(dir, 'persist.txt');
  fs.writeFileSync(failFile, '');
  emptyStore(dir);
  const env = {
    RC11_JSON: '1',
    RC11_DATA_DIR: dir,
    RC4_USER: 'user-a',
    RC13_USER_STATUS: 'pending',
    RC13_PERSIST_FILE: failFile,
  };
  await usingServer(env, async (port) => {
    const first = await request(port, 'POST', '/admin/v2/users/user-a/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'key-a' }));
    assert.equal(first.status, 200);
    assert.equal(first.json.verificationStatus, 'approved');
    fs.writeFileSync(failFile, 'fail');
    const failed = await request(port, 'POST', '/admin/v2/users/user-a/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'key-b' }));
    assert.equal(failed.status, 503);
    assert.equal(failed.json.code, 'PERSIST_FAILED');
    const health = await request(port, 'GET', '/health', null, {});
    assert.equal(health.status, 200);
    const disk = readStore(dir);
    assert.equal(disk.users['user-a'].verificationStatus, 'approved');
    assert.equal(Boolean(disk.verificationOps && disk.verificationOps.keys['admin-verify:admin-rc7:user-a:key-b']), false);
    fs.writeFileSync(failFile, '');
    const retry = await request(port, 'POST', '/admin/v2/users/user-a/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'key-b' }));
    assert.equal(retry.status, 200);
    assert.equal(retry.json.stateUnchanged, true);
  });
  await usingServer({ ...env, RC11_KEEP_USER: '1' }, async (port) => {
    const replay = await request(port, 'POST', '/admin/v2/users/user-a/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'key-b' }));
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replayed, true);
    const mismatch = await request(port, 'POST', '/admin/v2/users/user-a/verify', { action: 'reject', note: 'رفض' }, authHeaders({ 'idempotency-key': 'key-b' }));
    assert.equal(mismatch.status, 409);
    const health = await request(port, 'GET', '/health', null, {});
    assert.equal(health.status, 200);
  });
  const kept = readStore(dir);
  assert.equal(kept.users['user-a'].verificationStatus, 'approved');
  assert.ok(kept.verificationOps.keys['admin-verify:admin-rc7:user-a:key-a']);
  assert.ok(kept.verificationOps.keys['admin-verify:admin-rc7:user-a:key-b']);
});

test('mixed storage does not replay an approval when the JSON decision never committed', async () => {
  const domain = await openDomainStore(URL);
  await domain.rollbackMigrations();
  await domain.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc13-mix-'));
  const failFile = path.join(dir, 'persist.txt');
  fs.writeFileSync(failFile, 'fail');
  emptyStore(dir);
  const env = {
    RC13_MIXED: '1',
    RC11_DATA_DIR: dir,
    RC4_USER: 'user-mix',
    RC13_USER_STATUS: 'pending',
    RC13_PERSIST_FILE: failFile,
  };
  await usingServer(env, async (port) => {
    const failed = await request(port, 'POST', '/admin/v2/users/user-mix/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'mix-a' }));
    assert.equal(failed.status, 503);
    const health = await request(port, 'GET', '/health', null, {});
    assert.equal(health.status, 200);
  });
  const disk = readStore(dir);
  const storedUser = disk.users && disk.users['user-mix'];
  assert.ok(!storedUser || storedUser.verificationStatus === 'pending');
  assert.equal(Boolean(disk.verificationOps && disk.verificationOps.keys['admin-verify:admin-rc7:user-mix:mix-a']), false);
  const domainAfter = await openDomainStore(URL);
  const messages = await domainAfter.withUnit(['messages', 'auditEvents'], async (local) => ({
    messages: local.messages || [],
    audits: local.auditEvents || [],
  }));
  await domainAfter.close();
  assert.equal(messages.messages.filter((row) => String(row.id).includes('user-mix')).length, 0);
  assert.equal(messages.audits.filter((row) => String(row.id).includes('user-mix')).length, 0);
  fs.writeFileSync(failFile, '');
  await usingServer({ ...env, RC11_KEEP_USER: '1' }, async (port) => {
    const ok = await request(port, 'POST', '/admin/v2/users/user-mix/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'mix-a' }));
    assert.equal(ok.status, 200);
    assert.equal(ok.json.verificationStatus, 'approved');
    assert.equal(ok.json.replayed, false);
    assert.equal(ok.json.noticeDelivery, 'delivered');
  });
  const committed = readStore(dir);
  assert.equal(committed.users['user-mix'].verificationStatus, 'approved');
  await usingServer({ ...env, RC11_KEEP_USER: '1' }, async (port) => {
    const replay = await request(port, 'POST', '/admin/v2/users/user-mix/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'mix-a' }));
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replayed, true);
    assert.equal(replay.json.verificationStatus, 'approved');
  });
  const domainFinal = await openDomainStore(URL);
  const finalRows = await domainFinal.withUnit(['messages', 'auditEvents'], async (local) => ({
    messages: (local.messages || []).filter((row) => String(row.id).includes('user-mix')),
    audits: (local.auditEvents || []).filter((row) => String(row.id).includes('user-mix')),
  }));
  await domainFinal.close();
  assert.equal(finalRows.messages.length, 1);
  assert.equal(finalRows.audits.length, 1);
});

test('mixed storage keeps the approval when domain delivery fails and completes it once', async () => {
  const domain = await openDomainStore(URL);
  await domain.rollbackMigrations();
  await domain.close();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc13-deliver-'));
  const control = path.join(dir, 'control.txt');
  fs.writeFileSync(control, '');
  emptyStore(dir);
  const env = {
    RC13_MIXED: '1',
    RC11_DATA_DIR: dir,
    RC4_USER: 'user-deliver',
    RC13_USER_STATUS: 'pending',
    RC12_CONTROL: control,
  };
  let eventId = '';
  await usingServer(env, async (port) => {
    const health = await request(port, 'GET', '/health', null, {});
    assert.equal(health.status, 200);
    fs.writeFileSync(control, 'commit');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const blocked = await request(port, 'POST', '/admin/v2/users/user-deliver/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'deliver-a' }));
    assert.equal(blocked.status, 200);
    assert.equal(blocked.json.verificationStatus, 'approved');
    assert.equal(blocked.json.noticeDelivery, 'pending');
    eventId = blocked.json.eventId;
    fs.writeFileSync(control, '');
    await new Promise((resolve) => setTimeout(resolve, 80));
    const again = await request(port, 'POST', '/admin/v2/users/user-deliver/verify', { action: 'approve', note: 'قبول' }, authHeaders({ 'idempotency-key': 'deliver-a' }));
    assert.equal(again.status, 200);
    assert.equal(again.json.replayed, true);
    assert.equal(again.json.noticeDelivery, 'delivered');
  });
  const disk = readStore(dir);
  assert.equal(disk.users['user-deliver'].verificationStatus, 'approved');
  const domainFinal = await openDomainStore(URL);
  const rows = await domainFinal.withUnit(['messages'], async (local) => (local.messages || []).filter((row) => row.id === `notice:${eventId}`));
  await domainFinal.close();
  assert.equal(rows.length, 1);
});
