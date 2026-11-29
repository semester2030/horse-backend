'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { openDomainStore } = require('./domain_repository');
const { openCommerceStore } = require('./commerce_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const CHILD = path.join(__dirname, '..', '..', 'tools', 'phase3', 'domain_rc4_http_child.js');

function spawnNode(env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CHILD], {
      env: { ...process.env, ...env, COMMERCE_TEST_DATABASE_URL: URL, NOMAS_STORAGE: 'postgres' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', () => {});
    child.on('error', reject);
    child.on('exit', (code) => resolve({ code, out, pid: child.pid }));
  });
}

function parseChild(out) {
  const line = String(out || '').trim().split('\n').filter((row) => row.startsWith('{')).pop();
  return JSON.parse(line);
}

async function resetDomain() {
  const store = await openDomainStore(URL);
  await store.rollbackMigrations();
  await store.close();
}

async function resetCommerce() {
  const store = await openCommerceStore(URL);
  await store.rollbackMigrations();
  await store.close();
}

async function withDomain(fn) {
  const store = await openDomainStore(URL);
  try { return await fn(store); } finally { await store.close(); }
}

async function seed(docs) {
  await withDomain(async (store) => {
    for (const [key, rows] of Object.entries(docs)) {
      for (const row of rows) await store.saveDoc(key, row.id, row, null);
    }
  });
}

test('account approval failure does not kill the process and the notice is saved once', async () => {
  await resetDomain();
  const barrier = path.join(os.tmpdir(), `nomas-rc9-verify-${process.pid}.txt`);
  const first = await spawnNode({
    PORT: '0',
    RC4_USER: 'user-rc9',
    RC4_PATH: '/admin/v2/users/user-rc9/verify',
    RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ action: 'approve' }),
    RC4_SECOND_PATH: '/admin/v2/users/user-rc9/verify',
    RC4_SECOND_METHOD: 'POST',
    RC4_SECOND_BODY: JSON.stringify({ action: 'approve' }),
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC5_FAULT_AFTER_READY: '1',
    DOMAIN_FLUSH_BARRIER: barrier,
  });
  const body = parseChild(first.out);
  assert.equal(first.code, 0);
  assert.notEqual(body.pid, process.pid);
  assert.equal(body.first.status, 200);
  assert.equal(body.first.json.noticeDelivery, 'pending');
  assert.equal(body.second.status, 200);
  const messages = await withDomain((store) => store.readMap('messages'));
  const notes = [...messages.values()].filter((row) => String(row.id || '').includes('user-rc9'));
  assert.equal(notes.length, 1);
  fs.rmSync(barrier, { force: true });
});

test('audit outbox stays pending until the destination row exists', async () => {
  await resetDomain();
  await resetCommerce();
  const commerce = await openCommerceStore(URL);
  await commerce.upsertCatalog({ id: 'item-rc9', sellerId: 'seller-rc9', title: 'علف', price: 10, stockQuantity: 3, category: 'feed' });
  await commerce.close();
  const failed = await spawnNode({
    PORT: '0',
    RC4_PATH: '/admin/v2/catalog/item-rc9',
    RC4_METHOD: 'DELETE',
    RC4_BODY: JSON.stringify({ reason: 'إزالة' }),
    RC4_SECOND_PATH: '/health',
    RC4_SECOND_METHOD: 'GET',
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC5_COMMERCE: '1',
    RC5_FAULT_AFTER_READY: '1',
  });
  const fail = parseChild(failed.out);
  assert.equal(failed.code, 0);
  assert.ok(fail.first.status >= 500);
  assert.equal(fail.second.status, 200);
  const pending = await openCommerceStore(URL);
  const rows = await pending.pendingOutbox('audit');
  await pending.close();
  assert.equal(rows.length, 1);
  const recovered = await spawnNode({
    PORT: '0',
    RC4_USER: 'cust-rc9',
    RC4_PATH: '/messages',
    RC4_SECOND_PATH: '/messages',
    RC5_COMMERCE: '1',
  });
  assert.equal(recovered.code, 0);
  const audits = await withDomain((store) => store.readMap('auditEvents'));
  const hits = [...audits.values()].filter((row) => row.entityId === 'item-rc9');
  assert.equal(hits.length, 1);
  const after = await openCommerceStore(URL);
  const left = await after.pendingOutbox('audit');
  await after.close();
  assert.equal(left.length, 0);
});

test('a renewed pickup code is the code the customer can verify', async () => {
  await resetDomain();
  await seed({
    trips: [{ id: 'trip-rc9', customerId: 'cust-rc9', providerId: 'prov-rc9', driverId: 'drv-rc9', vehicleId: 'veh-rc9', status: 'vehicle_assigned' }],
    evidenceRecords: [{ id: 'ev-rc9', tripId: 'trip-rc9', status: 'pending', pickup: {}, delivery: {} }],
  });
  const first = await spawnNode({
    PORT: '0', RC4_USER: 'prov-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/generate', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'pickup' }),
  });
  const second = await spawnNode({
    PORT: '0', RC4_USER: 'prov-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/generate', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'pickup' }),
  });
  const a = parseChild(first.out).first;
  const b = parseChild(second.out).first;
  assert.equal(first.code, 0);
  assert.equal(a.status, 201);
  assert.equal(b.status, 201);
  assert.notEqual(a.json.otp.id, b.json.otp.id);
  const messages = await withDomain((store) => store.readMap('messages'));
  const notes = [...messages.values()].filter((row) => String(row.id || '').startsWith('notice:evidence_otp:trip-rc9:pickup:'));
  assert.equal(notes.length, 2);
  assert.equal(notes.some((row) => row.id.endsWith(b.json.otp.id)), true);
  const oldTry = await spawnNode({
    PORT: '0', RC4_USER: 'cust-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/verify', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'pickup', code: a.json.otp.code }),
  });
  const newTry = await spawnNode({
    PORT: '0', RC4_USER: 'cust-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/verify', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'pickup', code: b.json.otp.code }),
  });
  assert.equal(parseChild(oldTry.out).first.status, 401);
  assert.equal(parseChild(newTry.out).first.status, 200);
  const deliveryA = parseChild((await spawnNode({
    PORT: '0', RC4_USER: 'prov-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/generate', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'delivery' }),
  })).out).first;
  const deliveryB = parseChild((await spawnNode({
    PORT: '0', RC4_USER: 'prov-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/generate', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'delivery' }),
  })).out).first;
  assert.equal(deliveryA.status, 201);
  assert.equal(deliveryB.status, 201);
  assert.notEqual(deliveryA.json.otp.id, deliveryB.json.otp.id);
  const staleDelivery = await spawnNode({
    PORT: '0', RC4_USER: 'cust-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/verify', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'delivery', code: deliveryA.json.otp.code }),
  });
  const currentDelivery = await spawnNode({
    PORT: '0', RC4_USER: 'cust-rc9', RC4_PATH: '/trips/trip-rc9/evidence/otp/verify', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ kind: 'delivery', code: deliveryB.json.otp.code }),
  });
  assert.equal(parseChild(staleDelivery.out).first.status, 401);
  assert.equal(parseChild(currentDelivery.out).first.status, 200);
});

test('stale original-owner edit is rejected after transfer', async () => {
  await resetDomain();
  await seed({
    professionalEntities: [{ id: 'ent-rc9', ownerUserId: 'owner-a', status: 'active', displayName: 'جهة' }],
    horses: [{ id: 'horse-rc9', userId: 'owner-a', status: 'active' }],
    entityListingRelations: [{ id: 'ent-rc9::horse::horse-rc9', entityId: 'ent-rc9', listingKind: 'horse', listingId: 'horse-rc9', detached: false, originalOwnerRef: { displayLabel: 'قديم' } }],
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc9-owner-${process.pid}.txt`);
  fs.writeFileSync(barrier, 'wait');
  const stale = spawnNode({
    PORT: '0', RC4_USER: 'owner-a', RC4_PATH: '/professional-entities/me/listings/original-owner', RC4_METHOD: 'PATCH',
    RC4_BODY: JSON.stringify({ listingKind: 'horse', listingId: 'horse-rc9', originalOwnerRef: { displayLabel: 'قديم معدّل' } }),
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  const gate = Date.now();
  while (!fs.existsSync(barrier) || fs.readFileSync(barrier, 'utf8') !== 'waiting') {
    if (Date.now() - gate > 5000) break;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  const moved = await spawnNode({
    PORT: '0', RC4_PATH: '/admin/v2/professional-entities/ent-rc9/transfer-owner', RC4_METHOD: 'POST',
    RC4_BODY: JSON.stringify({ newOwnerUserId: 'owner-b', version: 1, reason: 'نقل' }),
    RC4_USER: 'owner-b', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1',
  });
  fs.writeFileSync(barrier, 'go');
  const done = await stale;
  assert.equal(parseChild(moved.out).first.status, 200);
  assert.equal(parseChild(done.out).first.status, 403);
  const rel = await withDomain((store) => store.getDoc('entityListingRelations', 'ent-rc9::horse::horse-rc9'));
  assert.equal(rel.payload.originalOwnerRef.displayLabel, 'قديم');
  const next = await spawnNode({
    PORT: '0', RC4_USER: 'owner-b', RC4_PATH: '/professional-entities/me/listings/original-owner', RC4_METHOD: 'PATCH',
    RC4_BODY: JSON.stringify({ listingKind: 'horse', listingId: 'horse-rc9', originalOwnerRef: { displayLabel: 'المالك الجديد' } }),
  });
  assert.equal(parseChild(next.out).first.status, 200);
  fs.rmSync(barrier, { force: true });
});

test('listing moderation and its audit commit together', async () => {
  await resetDomain();
  await seed({ horses: [{ id: 'horse-mod', userId: 'seller-rc9', status: 'active', hidden: false }] });
  const failed = await spawnNode({
    PORT: '0', RC4_PATH: '/admin/v2/listings/horse-mod/moderate', RC4_METHOD: 'PATCH',
    RC4_BODY: JSON.stringify({ hidden: true }), RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1', RC5_FAULT_AFTER_READY: '1',
  });
  const fail = parseChild(failed.out);
  assert.equal(failed.code, 0);
  assert.ok(fail.first.status >= 500);
  const row = await withDomain((store) => store.getDoc('horses', 'horse-mod'));
  assert.equal(row.payload.hidden, false);
  const retried = await spawnNode({
    PORT: '0', RC4_PATH: '/admin/v2/listings/horse-mod/moderate', RC4_METHOD: 'PATCH',
    RC4_BODY: JSON.stringify({ hidden: true }), RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1',
  });
  assert.equal(parseChild(retried.out).first.status, 200);
  const after = await withDomain((store) => store.getDoc('horses', 'horse-mod'));
  assert.equal(after.payload.hidden, true);
  const audits = await withDomain((store) => store.readMap('auditEvents'));
  assert.equal([...audits.values()].filter((item) => item.entityId === 'horse-mod').length, 1);
});

test('user detail counts come from the owning repositories', async () => {
  await resetDomain();
  await seed({
    horses: [
      { id: 'horse-own', userId: 'user-own', status: 'active' },
      { id: 'horse-other', userId: 'user-other', status: 'active' },
    ],
    videos: [{ id: 'vid-own', userId: 'user-own', status: 'published' }],
  });
  const detail = await spawnNode({
    PORT: '0', RC4_PATH: '/admin/v2/users/user-own', RC7_ADMIN: '1', RC7_ADMIN_AUTH: '1', RC4_USER: 'user-own',
  });
  const body = parseChild(detail.out).first.json;
  assert.equal(detail.code, 0);
  assert.equal(body.stats.listings, 1);
  assert.equal(body.stats.videos, 1);
});
