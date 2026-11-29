'use strict';

/**
 * RC2: routes that returned 500 on RC1 because require() still used the
 * pre-move path. These requests use an isolated JSON directory.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { hashPassword } = require('../../admin/auth');

const ADMIN_EMAIL = 'rc2-admin@example.test';
const ADMIN_PASSWORD = 'Rc2-Admin-Test-Only-1';
const ANALYST_EMAIL = 'rc2-analyst@example.test';
const ANALYST_PASSWORD = 'Rc2-Analyst-Test-Only-1';
const JWT = 'rc2-admin-jwt-test-only';
const ADMIN_KEY = 'rc2-legacy-admin-key-test-only';

for (const key of [
  'DATABASE_URL',
  'COMMERCE_DATABASE_URL',
  'COMMERCE_TEST_DATABASE_URL',
  'IDENTITY_DATABASE_URL',
  'DOMAIN_DATABASE_URL',
  'AUCTIONS_DATABASE_URL',
]) {
  delete process.env[key];
}
process.env.ENABLE_AUCTIONS = 'false';
process.env.NOMAS_STORAGE = 'json';
process.env.ADMIN_JWT_SECRET = JWT;
process.env.ADMIN_SECRET = ADMIN_KEY;
process.env.ADMIN_EMAIL = ADMIN_EMAIL;
process.env.ADMIN_PASSWORD = ADMIN_PASSWORD;

function request(port, { method = 'GET', path: p, token, headers, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: p,
        method,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(headers || {}),
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try { parsed = JSON.parse(raw); } catch (_) { /* text */ }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc2-'));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: true,
    enableMdns: false,
  });
  const now = new Date().toISOString();
  const analyst = hashPassword(ANALYST_PASSWORD);
  runtime.store.adminUsers.set('admin-analyst', {
    id: 'admin-analyst',
    email: ANALYST_EMAIL,
    name: 'محلل',
    role: 'analyst',
    permissions: [],
    passwordSalt: analyst.salt,
    passwordHash: analyst.hash,
    active: true,
    createdAt: now,
    updatedAt: now,
  });
  runtime.store.users.set('seller-rc2', {
    id: 'seller-rc2',
    phone: '+966500000091',
    accountRole: 'heritage_advertiser',
    allowedSpecies: ['horse'],
    active: true,
  });
  runtime.store.users.set('buyer-rc2', {
    id: 'buyer-rc2',
    phone: '+966500000092',
    accountRole: 'buyer',
    active: true,
  });
  runtime.store.users.set('gone-rc2', { id: 'gone-rc2', phone: '+966500000093', active: true });
  runtime.store.users.set('gone-legacy', { id: 'gone-legacy', phone: '+966500000094', active: true });
  runtime.store.accessTokens.set('tok-seller', { userId: 'seller-rc2', issuedAt: now });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer-rc2', issuedAt: now });
  runtime.store.professionalEntities.set('pe-rc2', {
    id: 'pe-rc2',
    ownerUserId: 'seller-rc2',
    publicSlug: 'rc2-stable',
    publicationStatus: 'active',
    name: 'إسطبل الاختبار',
  });
  runtime.store.horses.set('horse-rc2', {
    id: 'horse-rc2',
    species: 'horse',
    listingStatus: 'available',
    name: 'حصان الاختبار',
    userId: 'seller-rc2',
    badges: [],
    price: 1000,
  });
  runtime.store.videos.set('vid-rc2', {
    id: 'vid-rc2',
    userId: 'seller-rc2',
    status: 'active',
    title: 'فيديو الاختبار',
    badges: [],
    createdAt: now,
  });
  runtime.store.trips.set('trip-rc2', { id: 'trip-rc2', status: 'created' });
  runtime.store.trackingSessions.set('trk-rc2', {
    id: 'trk-rc2',
    tripId: 'trip-rc2',
    currentPosition: { latitude: 24.7, longitude: 46.7, speed: 0 },
    destination: { latitude: 24.8, longitude: 46.8 },
    startPosition: { latitude: 24.6, longitude: 46.6 },
    distanceTravelledM: 0,
  });
  runtime.store.evidenceRecords.set('ev-rc2', {
    id: 'ev-rc2',
    tripId: 'trip-rc2',
    status: 'open',
  });
  runtime.store.services.set('svc-feed', {
    id: 'svc-feed',
    type: 'feed',
    name: 'أعلاف الاختبار',
    providerId: 'seller-rc2',
    location: { lat: 24.71, lng: 46.67 },
    products: [{ id: 'p1', name: 'شعير', availableQuantity: 10, active: true }],
  });
  runtime.saveStore();
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, runtime, dataDir };
}

test('RC1 require regressions return the bound resource and persist writes', async () => {
  const ctx = await boot();
  try {
    const videos = await request(ctx.port, { path: '/videos' });
    assert.equal(videos.status, 200);
    assert.ok(Array.isArray(videos.body));
    const video = videos.body.find((row) => row.id === 'vid-rc2');
    assert.ok(video, 'GET /videos must include the seeded video');
    assert.equal(video.userId, 'seller-rc2');
    assert.equal(video.publishingEntity && video.publishingEntity.entityId, 'pe-rc2');
    assert.equal(video.publishingEntity.publicSlug, 'rc2-stable');

    const anonTrip = await request(ctx.port, { path: '/admin/v2/trips/trip-rc2' });
    assert.equal(anonTrip.status, 401);

    const adminLogin = await request(ctx.port, {
      method: 'POST',
      path: '/admin/v2/auth/login',
      body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    assert.equal(adminLogin.status, 200);
    const adminToken = adminLogin.body.token;
    assert.equal(typeof adminToken, 'string');

    const analystLogin = await request(ctx.port, {
      method: 'POST',
      path: '/admin/v2/auth/login',
      body: { email: ANALYST_EMAIL, password: ANALYST_PASSWORD },
    });
    assert.equal(analystLogin.status, 200);
    const analystToken = analystLogin.body.token;

    const trip = await request(ctx.port, { path: '/admin/v2/trips/trip-rc2', token: adminToken });
    assert.equal(trip.status, 200);
    assert.equal(trip.body.trip.id, 'trip-rc2');
    assert.equal(trip.body.tracking.session.id, 'trk-rc2');
    assert.equal(trip.body.tracking.session.tripId, 'trip-rc2');

    const tracking = await request(ctx.port, {
      path: '/admin/v2/trips/trip-rc2/tracking',
      token: adminToken,
    });
    assert.equal(tracking.status, 200);
    assert.equal(tracking.body.session.id, 'trk-rc2');
    assert.equal(tracking.body.session.tripId, 'trip-rc2');
    assert.ok(tracking.body.eta);

    const evidence = await request(ctx.port, {
      path: '/admin/v2/trips/trip-rc2/evidence',
      token: adminToken,
    });
    assert.equal(evidence.status, 200);
    assert.equal(evidence.body.evidence.id, 'ev-rc2');
    assert.equal(evidence.body.evidence.tripId, 'trip-rc2');

    const deniedListing = await request(ctx.port, {
      method: 'PATCH',
      path: '/admin/v2/listings/horse-rc2/badges',
      token: analystToken,
      body: { badges: ['featured'] },
    });
    assert.equal(deniedListing.status, 403);
    assert.deepEqual(ctx.runtime.store.horses.get('horse-rc2').badges, []);

    const listing = await request(ctx.port, {
      method: 'PATCH',
      path: '/admin/v2/listings/horse-rc2/badges',
      token: adminToken,
      body: { badges: ['featured', 'not-a-badge'] },
    });
    assert.equal(listing.status, 200);
    assert.equal(listing.body.id, 'horse-rc2');
    assert.deepEqual(listing.body.badges, ['featured']);
    assert.deepEqual(ctx.runtime.store.horses.get('horse-rc2').badges, ['featured']);

    const deniedVideo = await request(ctx.port, {
      method: 'PATCH',
      path: '/admin/v2/videos/vid-rc2/badges',
      token: analystToken,
      body: { badges: ['verified'] },
    });
    assert.equal(deniedVideo.status, 403);
    assert.deepEqual(ctx.runtime.store.videos.get('vid-rc2').badges, []);

    const videoBadge = await request(ctx.port, {
      method: 'PATCH',
      path: '/admin/v2/videos/vid-rc2/badges',
      token: adminToken,
      body: { badges: ['verified'] },
    });
    assert.equal(videoBadge.status, 200);
    assert.equal(videoBadge.body.id, 'vid-rc2');
    assert.deepEqual(videoBadge.body.badges, ['verified']);

    const missing = await request(ctx.port, {
      method: 'PATCH',
      path: '/admin/v2/listings/missing-horse/badges',
      token: adminToken,
      body: { badges: ['featured'] },
    });
    assert.equal(missing.status, 404);

    const transition = await request(ctx.port, {
      method: 'POST',
      path: '/admin/v2/trips/trip-rc2/transition',
      token: adminToken,
      body: { toStatus: 'not-a-status' },
    });
    assert.equal(transition.status, 400);
    assert.equal(transition.body.message, 'حالة غير معروفة');
    assert.equal(ctx.runtime.store.trips.get('trip-rc2').status, 'created');

    const doc = await request(ctx.port, { path: '/admin/v2/users/seller-rc2/documents/doc-1' });
    assert.equal(doc.status, 401);
    assert.equal(doc.body.message, 'توكن غير صالح');

    const created = await request(ctx.port, {
      method: 'POST',
      path: '/horses',
      token: 'tok-seller',
      body: { name: 'مهر الاختبار', species: 'horse', price: 1500 },
    });
    assert.equal(created.status, 201);
    const horseId = created.body.id;
    const linked = [...ctx.runtime.store.entityListingRelations.values()].some(
      (row) => row.listingId === horseId && row.listingKind === 'horse' && !row.detached,
    );
    assert.equal(linked, true);

    const booked = await request(ctx.port, {
      method: 'POST',
      path: '/bookings',
      token: 'tok-buyer',
      body: { type: 'feed', serviceId: 'svc-feed', productId: 'p1', quantity: 1 },
    });
    assert.equal(booked.status, 201);
    assert.equal(booked.body.serviceId, 'svc-feed');
    assert.equal(booked.body.userId, 'buyer-rc2');
    assert.ok(ctx.runtime.store.servicePlaces.get('place_feed_svc-feed'));
    assert.equal(ctx.runtime.store.services.get('svc-feed').products[0].availableQuantity, 9);

    const cancelled = await request(ctx.port, {
      method: 'PATCH',
      path: `/bookings/${booked.body.id}`,
      token: 'tok-buyer',
      body: { status: 'cancelled' },
    });
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'cancelled');
    assert.equal(cancelled.body.id, booked.body.id);
    assert.ok(ctx.runtime.store.servicePlaces.get('place_feed_svc-feed'));

    const patched = await request(ctx.port, {
      method: 'PATCH',
      path: '/services/svc-feed',
      token: 'tok-seller',
      body: { products: [{ id: 'p1', name: 'شعير محدّث', availableQuantity: 8 }] },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.id, 'svc-feed');
    assert.equal(patched.body.products[0].name, 'شعير محدّث');
    assert.equal(patched.body.products[0].availableQuantity, 8);
    assert.equal(ctx.runtime.store.services.get('svc-feed').products[0].availableQuantity, 8);

    const removed = await request(ctx.port, {
      method: 'DELETE',
      path: '/admin/v2/users/gone-rc2',
      token: adminToken,
    });
    assert.equal(removed.status, 200);
    assert.equal(removed.body.ok, true);
    assert.equal(ctx.runtime.store.users.has('gone-rc2'), false);

    const legacy = await request(ctx.port, {
      method: 'DELETE',
      path: '/admin/users/gone-legacy',
      headers: { 'x-admin-key': ADMIN_KEY },
    });
    assert.equal(legacy.status, 200);
    assert.equal(ctx.runtime.store.users.has('gone-legacy'), false);

    ctx.runtime.saveStore();
    const { createApp } = require('../../index.js');
    const reloaded = createApp({
      dataDir: ctx.dataDir,
      loadFromDisk: true,
      rebuildGeo: false,
      seedAdmin: false,
      enableMdns: false,
    });
    try {
      assert.deepEqual(reloaded.store.horses.get('horse-rc2').badges, ['featured']);
      assert.deepEqual(reloaded.store.videos.get('vid-rc2').badges, ['verified']);
      assert.equal(reloaded.store.services.get('svc-feed').products[0].availableQuantity, 8);
      assert.equal(reloaded.store.users.has('gone-rc2'), false);
      assert.equal(reloaded.store.bookings.get(booked.body.id).status, 'cancelled');
    } finally {
      if (typeof reloaded.closeCommerce === 'function') await reloaded.closeCommerce();
    }
  } finally {
    await new Promise((resolve) => ctx.server.close(resolve));
    if (typeof ctx.runtime.closeCommerce === 'function') await ctx.runtime.closeCommerce();
    fs.rmSync(ctx.dataDir, { recursive: true, force: true });
  }
});
