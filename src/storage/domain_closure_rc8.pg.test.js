'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore } = require('./domain_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function spawnNode(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '../../tools/phase3/domain_rc4_http_child.js')], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, COMMERCE_TEST_DATABASE_URL: url, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

function parseChild(result) {
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  const line = result.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  const parsed = JSON.parse(line);
  assert.notEqual(parsed.pid, process.pid);
  return parsed;
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

async function withDomain(fn) {
  const domain = openDomainStore(url);
  await domain.ready();
  try { return await fn(domain); } finally { await domain.close(); }
}

function waitFor(file, text) {
  const start = Date.now();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() - start < 8000) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text)) return;
    Atomics.wait(gate, 0, 0, 20);
  }
  throw new Error(`barrier timeout ${file}`);
}

test('tracking and delivery evidence survive in another process', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('trips', 'trip-rc8', {
      id: 'trip-rc8', customerId: 'cust-rc8', providerId: 'prov-rc8',
      driverId: 'drv-rc8', vehicleId: 'veh-rc8', status: 'vehicle_assigned',
    }, null);
    await domain.saveDoc('drivers', 'drv-rc8', { id: 'drv-rc8', userId: 'prov-rc8', status: 'active' }, null);
    await domain.saveDoc('vehicles', 'veh-rc8', { id: 'veh-rc8', status: 'active' }, null);
  });
  const started = parseChild(await spawnNode({
    RC4_USER: 'prov-rc8',
    RC4_METHOD: 'POST',
    RC4_PATH: '/trips/trip-rc8/tracking/start',
  }));
  assert.equal(started.first.status, 201, JSON.stringify(started.first.json));
  const otp = parseChild(await spawnNode({
    RC4_USER: 'prov-rc8',
    RC4_METHOD: 'POST',
    RC4_PATH: '/trips/trip-rc8/evidence/otp/generate',
    RC4_BODY: JSON.stringify({ kind: 'pickup' }),
  }));
  assert.equal(otp.first.status, 201, JSON.stringify(otp.first.json));
  const reader = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/trips/trip-rc8',
  }));
  assert.equal(reader.first.status, 200, JSON.stringify(reader.first.json));
  assert.ok(reader.first.json.tracking);
  const evidence = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/trips/trip-rc8/evidence',
  }));
  assert.equal(evidence.first.status, 200, JSON.stringify(evidence.first.json));
  const inbox = parseChild(await spawnNode({
    RC4_USER: 'cust-rc8',
    RC4_METHOD: 'GET',
    RC4_PATH: '/messages',
  }));
  assert.equal(inbox.first.json.filter((row) => row.meta && row.meta.type === 'evidence_otp').length, 1);
  assert.notEqual(started.pid, reader.pid);
  await withDomain(async (domain) => {
    const sessions = [...(await domain.readMap('trackingSessions')).values()];
    assert.equal(sessions.filter((row) => row.tripId === 'trip-rc8').length, 1);
    const records = [...(await domain.readMap('evidenceRecords')).values()];
    assert.equal(records.filter((row) => row.tripId === 'trip-rc8').length, 1);
  });
});

test('audit failure does not kill the process or leave a video deleted', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('videos', 'vid-rc8', {
      id: 'vid-rc8', userId: 'owner-rc8', title: 'للحذف', status: 'published',
    }, null);
    await domain.saveDoc('videoComments', 'c-rc8', {
      id: 'c-rc8', videoId: 'vid-rc8', userId: 'owner-rc8', text: 'تعليق',
    }, null);
  });
  const comments = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/videos/vid-rc8/comments',
  }));
  assert.equal(comments.first.status, 200, JSON.stringify(comments.first.json));
  assert.equal(comments.first.json.items.some((row) => row.id === 'c-rc8'), true);
  const failed = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'DELETE',
    RC4_PATH: '/admin/v2/videos/vid-rc8',
    RC4_SECOND_METHOD: 'GET',
    RC4_SECOND_PATH: '/health',
  }));
  assert.ok(failed.first.status >= 500, JSON.stringify(failed.first.json));
  assert.equal(failed.second.status, 200);
  await withDomain(async (domain) => {
    const row = await domain.getDoc('videos', 'vid-rc8');
    assert.ok(row && row.payload);
    assert.equal([...(await domain.readMap('auditEvents')).values()].length, 0);
  });
  const removed = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'DELETE',
    RC4_PATH: '/admin/v2/videos/vid-rc8',
  }));
  assert.equal(removed.first.status, 200, JSON.stringify(removed.first.json));
  const catalog = parseChild(await spawnNode({
    RC5_COMMERCE: '1',
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'DELETE',
    RC4_PATH: '/admin/v2/catalog/missing-rc8',
    RC4_SECOND_METHOD: 'GET',
    RC4_SECOND_PATH: '/health',
  }));
  assert.ok(catalog.first.status >= 500, JSON.stringify(catalog.first.json));
  assert.equal(catalog.second.status, 200);
  const audit = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/audit',
  }));
  assert.equal(audit.first.json.items.some((row) => row.action === 'video.delete' && row.entityId === 'vid-rc8'), true);
  assert.notEqual(failed.pid, removed.pid);
});

test('a stale weekly collection cannot be created after ownership transfer', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('professionalEntities', 'ent-rc8', {
      id: 'ent-rc8', ownerUserId: 'owner-a', publicSlug: 'ent-rc8',
      displayName: 'جهة', entityType: 'mixed', version: 1, publicationStatus: 'draft',
    }, null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc8-week-${process.pid}`);
  try { fs.unlinkSync(barrier); } catch (_) { /* fresh */ }
  const stale = spawnNode({
    RC4_USER: 'owner-a',
    DOMAIN_FLUSH_WAIT: '1',
    DOMAIN_FLUSH_BARRIER: barrier,
    RC4_METHOD: 'POST',
    RC4_PATH: '/professional-entities/me/weekly-collections',
    RC4_BODY: JSON.stringify({ title: 'أسبوع قديم' }),
  });
  waitFor(barrier, 'waiting');
  const transfer = parseChild(await spawnNode({
    RC4_USER: 'owner-b',
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'POST',
    RC4_PATH: '/admin/v2/professional-entities/ent-rc8/transfer-owner',
    RC4_BODY: JSON.stringify({ newOwnerUserId: 'owner-b', version: 1, reason: 'نقل' }),
  }));
  assert.equal(transfer.first.status, 200, JSON.stringify(transfer.first.json));
  fs.writeFileSync(barrier, 'go');
  const staleResult = parseChild(await stale);
  assert.equal(staleResult.first.status, 403, JSON.stringify(staleResult.first.json));
  const fresh = parseChild(await spawnNode({
    RC4_USER: 'owner-b',
    RC4_METHOD: 'POST',
    RC4_PATH: '/professional-entities/me/weekly-collections',
    RC4_BODY: JSON.stringify({ title: 'أسبوع جديد' }),
  }));
  assert.equal(fresh.first.status, 201, JSON.stringify(fresh.first.json));
  await withDomain(async (domain) => {
    const rows = [...(await domain.readMap('entityWeeklyCollections')).values()];
    assert.equal(rows.length, 1);
    assert.equal(rows[0].title, 'أسبوع جديد');
  });
  assert.notEqual(staleResult.pid, transfer.pid);
});
