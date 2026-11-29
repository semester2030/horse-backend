'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Client } = require('pg');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore } = require('./domain_repository');
const { runVideoMediaCleanupTick } = require('../../video_media_cleanup');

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

function appOptions() {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc5-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: url,
  };
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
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
        try { json = JSON.parse(text); } catch (_) { json = text || null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

test('vehicle create and video views survive in another process', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('videos', 'video-rc5', { id: 'video-rc5', userId: 'owner-rc5', title: 'فيديو', views: 0, comments: 0 }, null);
  await seed.close();
  const vehicleBody = JSON.stringify({
    plate: 'أ ب 1234', capacity: 2, insuranceValidUntil: '2030-01-01', animalTypes: ['horse'],
  });
  const created = parseChild(await spawnNode({
    RC4_USER: 'provider-rc5', RC4_METHOD: 'POST', RC4_PATH: '/providers/me/vehicles', RC4_BODY: vehicleBody,
  }));
  assert.equal(created.first.status, 201, JSON.stringify(created.first.json));
  const listed = parseChild(await spawnNode({
    RC4_USER: 'provider-rc5', RC4_METHOD: 'GET', RC4_PATH: '/providers/me/vehicles',
  }));
  assert.equal(listed.first.status, 200);
  assert.equal(listed.first.json.vehicles.length, 1);
  const viewed = parseChild(await spawnNode({
    RC4_USER: 'viewer-rc5', RC4_METHOD: 'PATCH', RC4_PATH: '/videos/video-rc5/views',
  }));
  assert.equal(viewed.first.status, 200);
  assert.equal(viewed.first.json.views, 1);
  const again = openDomainStore(url);
  await again.ready();
  assert.equal((await again.readMap('vehicles')).size, 1);
  assert.equal((await again.getDoc('videos', 'video-rc5')).payload.views, 1);
  await again.close();
});

test('cleanup keeps comments and does not restore a deleted video', { skip: !live }, async () => {
  await resetDomain();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.users.set('viewer-rc5', { id: 'viewer-rc5', name: 'مشاهد' });
  runtime.store.accessTokens.set('tok-viewer', { userId: 'viewer-rc5' });
  const domain = runtime.domainStore;
  await domain.saveDoc('videos', 'video-clean', {
    id: 'video-clean', userId: 'owner-rc5', title: 'عنوان', comments: 0, views: 4,
    cloudflareVideoId: 'live-uid', pendingCleanupCloudflareVideoIds: ['old-uid'],
  }, null);
  const server = await listen(runtime.app);
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const tick = runVideoMediaCleanupTick({
    store: runtime.store,
    domainStore: domain,
    deleteStreamUid: async () => { await gate; return { ok: true }; },
    limitPerTick: 5,
  });
  const comment = await request(server.address().port, 'POST', '/videos/video-clean/comments', { text: 'تعليق' }, {
    authorization: 'Bearer tok-viewer',
  });
  assert.equal(comment.status, 201);
  release();
  await tick;
  const kept = await domain.getDoc('videos', 'video-clean');
  assert.equal(kept.payload.comments, 1);
  assert.equal(kept.payload.title, 'عنوان');
  assert.equal(kept.payload.views, 4);
  assert.deepEqual(kept.payload.pendingCleanupCloudflareVideoIds, []);
  await domain.deleteDoc('videos', 'video-clean', kept.version);
  await domain.saveDoc('videos', 'video-gone', {
    id: 'video-gone', userId: 'owner-rc5', title: 'محذوف', cloudflareVideoId: 'live-2',
    pendingCleanupCloudflareVideoIds: ['stale-uid'],
  }, null);
  const row = await domain.getDoc('videos', 'video-gone');
  let releaseGone;
  const gateGone = new Promise((resolve) => { releaseGone = resolve; });
  const tickGone = runVideoMediaCleanupTick({
    store: runtime.store,
    domainStore: domain,
    deleteStreamUid: async () => {
      await domain.deleteDoc('videos', 'video-gone', (await domain.getDoc('videos', 'video-gone')).version);
      await gateGone;
      return { ok: true };
    },
    limitPerTick: 5,
  });
  releaseGone();
  await tickGone;
  assert.equal(await domain.getDoc('videos', 'video-gone'), null);
  assert.equal(row.payload.title, 'محذوف');
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
});

test('notification restore failure does not kill the process', { skip: !live }, async () => {
  await resetDomain();
  const { openCommerceStore } = require('./commerce_repository');
  const commerce = openCommerceStore(url);
  await commerce.ready();
  const client = new Client({ connectionString: url });
  await client.connect();
  await client.query('DELETE FROM commerce_notifications WHERE event_id = $1', ['event-rc5']);
  await client.query(
    `INSERT INTO commerce_notifications (event_id, user_id, title, body, meta) VALUES ($1, $2, $3, $4, '{}'::jsonb)`,
    ['event-rc5', 'buyer-rc5', 'تنبيه', 'طلب'],
  );
  await client.end();
  await commerce.close();
  const failedRaw = await spawnNode({
    RC5_COMMERCE: '1', RC4_USER: 'buyer-rc5', RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'GET', RC4_PATH: '/messages', RC4_SECOND_PATH: '/messages',
  });
  const failed = parseChild(failedRaw);
  assert.equal(failed.first.status, 200, `${JSON.stringify(failed.first.json)}\n${failedRaw.stderr}`);
  assert.equal(failed.second.status, 200);
  const domain = openDomainStore(url);
  await domain.ready();
  const messages = [...(await domain.readMap('messages')).values()].filter((row) => row.id === 'event-rc5');
  assert.equal(messages.length, 1);
  const duplicate = parseChild(await spawnNode({
    RC5_COMMERCE: '1', RC4_USER: 'buyer-rc5', RC4_METHOD: 'GET', RC4_PATH: '/messages',
  }));
  assert.equal(duplicate.first.status, 200);
  assert.equal([...(await domain.readMap('messages')).values()].filter((row) => row.id === 'event-rc5').length, 1);
  await domain.close();
});

test('transport fingerprint rejects a changed pickup time and preference', { skip: !live }, async () => {
  await resetDomain();
  const body = {
    animalType: 'horse', animalCount: 1, requestTiming: 'scheduled', requestedPickupAt: '2030-01-02T08:00:00.000Z',
    providerPreference: 'any', pickup: { latitude: 24.7, longitude: 46.6, address: 'الرياض' },
    destination: { latitude: 24.8, longitude: 46.7, address: 'الخرج' }, idempotencyKey: 'tr-rc5',
  };
  const created = parseChild(await spawnNode({
    RC4_USER: 'customer-rc5', RC4_METHOD: 'POST', RC4_PATH: '/transport-requests', RC4_BODY: JSON.stringify(body),
  }));
  assert.equal(created.first.status, 201, JSON.stringify(created.first.json));
  const same = parseChild(await spawnNode({
    RC4_USER: 'customer-rc5', RC4_METHOD: 'POST', RC4_PATH: '/transport-requests', RC4_BODY: JSON.stringify(body),
  }));
  assert.equal(same.first.status, 200);
  assert.equal(same.first.json.id, created.first.json.id);
  const changed = parseChild(await spawnNode({
    RC4_USER: 'customer-rc5', RC4_METHOD: 'POST', RC4_PATH: '/transport-requests',
    RC4_BODY: JSON.stringify({ ...body, requestedPickupAt: '2030-02-02T08:00:00.000Z', providerPreference: 'company' }),
  }));
  assert.equal(changed.first.status, 409);
});

test('owner stock quantity update is stored', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('services', 'feed-rc5', {
    id: 'feed-rc5', providerId: 'provider-rc5', type: 'feed', name: 'علف',
    products: [{ id: 'p1', name: 'شعير', availableQuantity: 3, active: true }],
  }, null);
  await seed.close();
  const renamed = parseChild(await spawnNode({
    RC4_USER: 'provider-rc5', RC4_ROLE: 'feed_merchant', RC4_METHOD: 'PATCH', RC4_PATH: '/services/feed-rc5',
    RC4_BODY: JSON.stringify({ name: 'علف بلدي' }),
  }));
  assert.equal(renamed.first.status, 200, JSON.stringify(renamed.first.json));
  assert.equal(renamed.first.json.products[0].availableQuantity, 3);
  const stock = parseChild(await spawnNode({
    RC4_USER: 'provider-rc5', RC4_ROLE: 'feed_merchant', RC4_METHOD: 'PATCH', RC4_PATH: '/services/feed-rc5',
    RC4_BODY: JSON.stringify({ products: [{ id: 'p1', name: 'شعير', availableQuantity: 9, active: true }] }),
  }));
  assert.equal(stock.first.status, 200, JSON.stringify(stock.first.json));
  assert.equal(stock.first.json.products[0].availableQuantity, 9);
  const invalid = await spawnNode({
    RC4_USER: 'provider-rc5', RC4_ROLE: 'feed_merchant', RC4_METHOD: 'PATCH', RC4_PATH: '/services/feed-rc5',
    RC4_BODY: JSON.stringify({ products: [{ id: 'p1', availableQuantity: -1 }] }),
  });
  assert.equal(parseChild(invalid).first.status, 400);
  const domain = openDomainStore(url);
  await domain.ready();
  assert.equal((await domain.getDoc('services', 'feed-rc5')).payload.products[0].availableQuantity, 9);
  await domain.close();
});

test('service delete and booking create cannot both succeed', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('services', 'train-rc5', {
    id: 'train-rc5', providerId: 'provider-rc5', type: 'training', programs: [{ id: 'prog-1', capacity: 4 }],
  }, null);
  await seed.close();
  const barrier = path.join(os.tmpdir(), `nomas-rc5-barrier-${process.pid}`);
  fs.writeFileSync(barrier, '');
  const deleting = spawnNode({
    RC4_USER: 'provider-rc5', RC4_METHOD: 'DELETE', RC4_PATH: '/services/train-rc5',
    DOMAIN_FLUSH_WAIT: '1', DOMAIN_FLUSH_BARRIER: barrier,
  });
  const started = Date.now();
  while (!fs.existsSync(barrier) || !fs.readFileSync(barrier, 'utf8').includes('waiting')) {
    if (Date.now() - started > 8000) throw new Error('barrier');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.users.set('buyer-rc5', { id: 'buyer-rc5', name: 'مشتري' });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer-rc5' });
  const server = await listen(runtime.app);
  const bookingPromise = request(server.address().port, 'POST', '/bookings', {
    type: 'training', serviceId: 'train-rc5', programId: 'prog-1', details: { programId: 'prog-1' },
  }, { authorization: 'Bearer tok-buyer' });
  await new Promise((resolve) => setTimeout(resolve, 200));
  fs.writeFileSync(barrier, 'go');
  const [deleted, booked] = await Promise.all([deleting.then(parseChild), bookingPromise]);
  assert.equal(deleted.first.status, 200);
  assert.equal(booked.status, 404);
  const domain = openDomainStore(url);
  await domain.ready();
  assert.equal(await domain.getDoc('services', 'train-rc5'), null);
  const dangling = [...(await domain.readMap('bookings')).values()].filter((row) => row.serviceId === 'train-rc5');
  assert.equal(dangling.length, 0);
  await domain.close();
  if (server.listening) await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
  fs.rmSync(barrier, { force: true });
});
