'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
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

function appOptions() {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc4-')),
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
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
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

async function closeAll(server, runtime) {
  if (server && server.listening) await new Promise((resolve) => server.close(resolve));
  if (runtime) await runtime.closeCommerce();
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

function parseChild(result) {
  assert.equal(result.code, 0, result.stderr);
  const line = result.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  return JSON.parse(line);
}

function feedService() {
  return {
    id: 'feed-rc4',
    providerId: 'provider-rc4',
    type: 'feed',
    name: 'قبل',
    products: [{ id: 'p1', availableQuantity: 5, active: true }],
  };
}

test('service name edit keeps deducted stock and another process can patch it', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('services', 'feed-rc4', feedService(), null);
  await seed.close();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.users.set('buyer-rc4', { id: 'buyer-rc4', name: 'مشتري' });
  runtime.store.users.set('provider-rc4', { id: 'provider-rc4', name: 'مقدم', accountRole: 'feed_merchant', verificationStatus: 'approved' });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer-rc4' });
  runtime.store.accessTokens.set('tok-provider', { userId: 'provider-rc4' });
  const server = await listen(runtime.app);
  try {
    const booked = await request(server.address().port, 'POST', '/bookings', {
      type: 'feed', serviceId: 'feed-rc4', productId: 'p1', quantity: 2, details: { productId: 'p1', quantity: 2 },
    }, { authorization: 'Bearer tok-buyer' });
    assert.equal(booked.status, 201, JSON.stringify(booked.json));
    const renamed = await request(server.address().port, 'PATCH', '/services/feed-rc4', { name: 'بعد' }, { authorization: 'Bearer tok-provider' });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.json));
    assert.equal(renamed.json.products[0].availableQuantity, 3);
    const other = await spawnNode({
      RC4_USER: 'provider-rc4',
      RC4_ROLE: 'feed_merchant',
      RC4_METHOD: 'PATCH',
      RC4_PATH: '/services/feed-rc4',
      RC4_BODY: JSON.stringify({ name: 'من العملية الأخرى' }),
    });
    const parsed = parseChild(other);
    assert.notEqual(parsed.pid, process.pid);
    assert.equal(parsed.first.status, 200, JSON.stringify(parsed.first.json));
    const probe = openDomainStore(url);
    await probe.ready();
    const row = await probe.getDoc('services', 'feed-rc4');
    assert.equal(row.payload.products[0].availableQuantity, 3);
    assert.equal(row.payload.name, 'من العملية الأخرى');
    await probe.close();
  } finally {
    await closeAll(server, runtime);
  }
});

test('service delete is durable and a failed delete does not report success', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('services', 'feed-rc4', feedService(), null);
  await seed.close();
  const failed = await spawnNode({
    RC4_USER: 'provider-rc4',
    DOMAIN_FAULT: 'commit',
    RC4_METHOD: 'DELETE',
    RC4_PATH: '/services/feed-rc4',
    RC4_SECOND_METHOD: 'GET',
    RC4_SECOND_PATH: '/services/feed-rc4',
  });
  const failedParsed = parseChild(failed);
  assert.equal(failedParsed.first.status >= 500, true);
  const probe = openDomainStore(url);
  await probe.ready();
  assert.equal((await probe.getDoc('services', 'feed-rc4')).payload.name, 'قبل');
  await probe.close();
  const removed = await spawnNode({
    RC4_USER: 'provider-rc4',
    RC4_METHOD: 'DELETE',
    RC4_PATH: '/services/feed-rc4',
  });
  assert.equal(parseChild(removed).first.status, 200);
  const reader = await spawnNode({ RC4_METHOD: 'GET', RC4_PATH: '/services' });
  const list = parseChild(reader).first.json;
  assert.equal(Array.isArray(list) && list.some((row) => row.id === 'feed-rc4'), false);
});

test('failed transport create is not replayed from memory', { skip: !live }, async () => {
  await resetDomain();
  const body = JSON.stringify({
    animalType: 'horse',
    animalCount: 1,
    pickup: { latitude: 24.7, longitude: 46.6 },
    destination: { latitude: 24.8, longitude: 46.7 },
    idempotencyKey: 'tr-rc4',
  });
  const failed = await spawnNode({
    RC4_USER: 'customer-rc4',
    DOMAIN_FAULT: 'commit',
    RC4_METHOD: 'POST',
    RC4_PATH: '/transport-requests',
    RC4_BODY: body,
  });
  assert.equal(parseChild(failed).first.status >= 500, true);
  const empty = openDomainStore(url);
  await empty.ready();
  assert.equal((await empty.readMap('transportRequests')).size, 0);
  await empty.close();
  const created = await spawnNode({
    RC4_USER: 'customer-rc4',
    RC4_METHOD: 'POST',
    RC4_PATH: '/transport-requests',
    RC4_BODY: body,
  });
  const saved = parseChild(created);
  assert.equal(saved.first.status, 201, JSON.stringify(saved.first.json));
  const again = await spawnNode({
    RC4_USER: 'customer-rc4',
    RC4_METHOD: 'POST',
    RC4_PATH: '/transport-requests',
    RC4_BODY: body,
  });
  const replay = parseChild(again);
  assert.equal(replay.first.status, 200);
  assert.equal(replay.first.json.id, saved.first.json.id);
  const other = await spawnNode({
    RC4_USER: 'customer-rc4',
    RC4_METHOD: 'GET',
    RC4_PATH: `/transport-requests/${saved.first.json.id}`,
  });
  const seen = parseChild(other);
  assert.notEqual(seen.pid, saved.pid);
  assert.equal(seen.first.status, 200);
  const mismatch = await spawnNode({
    RC4_USER: 'customer-rc4',
    RC4_METHOD: 'POST',
    RC4_PATH: '/transport-requests',
    RC4_BODY: JSON.stringify({
      animalType: 'camel',
      animalCount: 2,
      pickup: { latitude: 24.7, longitude: 46.6 },
      destination: { latitude: 21.5, longitude: 39.2 },
      idempotencyKey: 'tr-rc4',
    }),
  });
  assert.equal(parseChild(mismatch).first.status, 409);
});

test('comment and counter commit together', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('videos', 'video-rc4', { id: 'video-rc4', userId: 'owner-rc4', title: 'فيديو', comments: 0 }, null);
  await seed.close();
  const body = JSON.stringify({ text: 'تعليق' });
  const failed = await spawnNode({
    RC4_USER: 'viewer-rc4',
    DOMAIN_FAULT: 'commit',
    RC4_METHOD: 'POST',
    RC4_PATH: '/videos/video-rc4/comments',
    RC4_BODY: body,
  });
  assert.equal(parseChild(failed).first.status >= 500, true);
  const mid = openDomainStore(url);
  await mid.ready();
  assert.equal((await mid.readMap('videoComments')).size, 0);
  assert.equal((await mid.getDoc('videos', 'video-rc4')).payload.comments, 0);
  await mid.close();
  const [left, right] = await Promise.all([
    spawnNode({ RC4_USER: 'viewer-rc4', RC4_METHOD: 'POST', RC4_PATH: '/videos/video-rc4/comments', RC4_BODY: JSON.stringify({ text: 'أول' }) }),
    spawnNode({ RC4_USER: 'viewer-rc4', RC4_METHOD: 'POST', RC4_PATH: '/videos/video-rc4/comments', RC4_BODY: JSON.stringify({ text: 'ثان' }) }),
  ]);
  assert.equal(parseChild(left).first.status, 201);
  assert.equal(parseChild(right).first.status, 201);
  const done = openDomainStore(url);
  await done.ready();
  const comments = [...(await done.readMap('videoComments')).values()];
  const video = await done.getDoc('videos', 'video-rc4');
  assert.equal(comments.length, 2);
  assert.equal(video.payload.comments, 2);
  await done.close();
});

test('transport booking requires coordinates on the domain path', { skip: !live }, async () => {
  await resetDomain();
  const seed = openDomainStore(url);
  await seed.ready();
  await seed.saveDoc('services', 'transport-rc4', {
    id: 'transport-rc4',
    providerId: 'carrier-rc4',
    type: 'transportation',
    capacityPerVehicle: 4,
    numberOfVehicles: 1,
  }, null);
  await seed.close();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.users.set('shipper-rc4', { id: 'shipper-rc4', name: 'عميل' });
  runtime.store.accessTokens.set('tok-ship', { userId: 'shipper-rc4' });
  const server = await listen(runtime.app);
  try {
    const missing = await request(server.address().port, 'POST', '/bookings', {
      type: 'transportation',
      serviceId: 'transport-rc4',
    }, { authorization: 'Bearer tok-ship' });
    assert.equal(missing.status, 400, JSON.stringify(missing.json));
    const ok = await request(server.address().port, 'POST', '/bookings', {
      type: 'transportation',
      serviceId: 'transport-rc4',
      details: {
        origin: { latitude: 24.7, longitude: 46.6 },
        destination: { latitude: 21.5, longitude: 39.2 },
      },
    }, { authorization: 'Bearer tok-ship' });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
  } finally {
    await closeAll(server, runtime);
  }
});
