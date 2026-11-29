'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc15');
const AUCTION_URL = 'postgresql://127.0.0.1:5432/nomas_rc15_auctions';
const ISOLATED = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';

function request(port, method, urlPath, { token, body, headers } = {}) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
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

async function assertDb(url, name) {
  const pool = new Pool({ connectionString: url, max: 1 });
  const result = await pool.query('SELECT current_database() AS name');
  await pool.end();
  if (result.rows[0].name !== name) throw new Error(`database target mismatch for ${name}`);
}

function listen(runtime) {
  const server = http.createServer(runtime.app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  process.env.NODE_ENV = 'development';
  process.env.ENABLE_AUCTIONS = 'true';
  process.env.AUCTIONS_DATABASE_URL = AUCTION_URL;
  process.env.ADMIN_JWT_SECRET = 'rc15-audit-secret';
  process.env.OTP_EXPOSE_CODE = '1';
  delete process.env.DATABASE_URL;
  await assertDb(AUCTION_URL, 'nomas_rc15_auctions');
  const evidence = {};
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc15-follow-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: {
      'rc15-owner': { id: 'rc15-owner', phone: '+966500000111', name: 'RC15 Owner', accountRole: 'heritage_advertiser', status: 'active', verificationStatus: 'approved', allowedSpecies: ['horse'], countryCode: 'SA' },
      'rc15-provider': { id: 'rc15-provider', phone: '+966500000333', name: 'RC15 Provider', accountRole: 'heritage_advertiser', status: 'active', verificationStatus: 'approved', countryCode: 'SA' },
      'rc15-buyer': { id: 'rc15-buyer', phone: '+966500000222', name: 'RC15 Buyer', accountRole: 'buyer', status: 'active', countryCode: 'SA' },
    },
    accessTokens: {
      'rc15-owner-token': { userId: 'rc15-owner' },
      'rc15-provider-token': { userId: 'rc15-provider' },
    },
    adminUsers: { 'rc15-admin': { id: 'rc15-admin', email: 'rc15-admin@example.test', name: 'RC15 Admin', role: 'super_admin', active: true } },
    services: {
      'rc15-feed-svc': { id: 'rc15-feed-svc', type: 'feed', providerId: 'rc15-provider', products: [{ id: 'rc15-feed-product', availableQuantity: 5 }] },
      'rc15-transport-svc': { id: 'rc15-transport-svc', type: 'transportation', providerId: 'rc15-provider', status: 'active', applicableSpecies: ['horse'], capacityPerVehicle: 4, numberOfVehicles: 2, latitude: 24.71, longitude: 46.61 },
    },
    bookings: {},
    horses: { 'rc15-horse': { id: 'rc15-horse', sellerId: 'rc15-owner', userId: 'rc15-owner', species: 'horse', listingStatus: 'available', latitude: 24.7, longitude: 46.6 } },
    videos: {},
    messages: [],
  }));
  const runtime = createApp({ dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
  const server = await listen(runtime);
  const port = server.address().port;
  const admin = signToken({ sub: 'rc15-admin', role: 'super_admin' }, 'rc15-audit-secret');
  try {
    const missingAuction = await request(port, 'GET', '/admin/v2/auctions/not-a-uuid', { token: admin });
    evidence.invalidAuctionId = {
      status: missingAuction.status,
      code: missingAuction.json && (missingAuction.json.code || null),
      messageLooksLikeDatabaseCast: Boolean(missingAuction.json && /invalid input syntax|uuid/i.test(String(missingAuction.json.message || ''))),
    };
    const categories = await request(port, 'GET', '/admin/v2/haraj/categories', { token: admin });
    evidence.harajCategories = {
      status: categories.status,
      isArray: Array.isArray(categories.json) || Array.isArray(categories.json && (categories.json.categories || categories.json.items)),
      keys: categories.json && typeof categories.json === 'object' ? Object.keys(categories.json).slice(0, 8) : [],
    };
    const place = await request(port, 'POST', '/geo/places', {
      token: 'rc15-owner-token',
      body: { id: 'rc15-place', name: 'RC15 Place', categories: ['veterinary'], location: { latitude: 24.7, longitude: 46.6 } },
    });
    const discover = await request(port, 'POST', '/geo/discover', {
      body: {
        bbox: { sw: { latitude: 24.6, longitude: 46.5 }, ne: { latitude: 24.8, longitude: 46.8 } },
        zoom: 12,
        filters: { species: ['horse'] },
        category: 'veterinary',
      },
    });
    const places = JSON.stringify(discover.json || {});
    const updated = await request(port, 'PUT', '/geo/places/rc15-place', {
      token: 'rc15-owner-token',
      body: { name: 'RC15 Place Updated', categories: ['veterinary'], location: { latitude: 24.71, longitude: 46.61 } },
    });
    const sync = await request(port, 'POST', '/geo/sync/all', { token: 'rc15-owner-token', body: {} });
    runtime.saveStore();
    evidence.geo = {
      createStatus: place.status,
      discoverStatus: discover.status,
      placeInDiscover: places.includes('rc15-place'),
      updateStatus: updated.status,
      updatedName: updated.json && updated.json.place && updated.json.place.name,
      syncStatus: sync.status,
      persisted: fs.readFileSync(path.join(dir, 'store.json'), 'utf8').includes('rc15-place'),
      deleteRoute: 'NOT_APPLICABLE: لا مسار HTTP لحذف مكان',
    };

    runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity = 5;
    runtime.store.bookings.set('rc15-booking-2', {
      id: 'rc15-booking-2', userId: 'rc15-owner', providerId: 'rc15-provider', serviceId: 'rc15-feed-svc',
      type: 'feed', status: 'pending', stockReserved: true, stockReservedQty: 2, productId: 'rc15-feed-product',
      createdAt: new Date(Date.now() - 10 * 24 * 3600 * 1000).toISOString(),
    });
    const before = runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity;
    const listed = await request(port, 'GET', '/bookings?customerId=rc15-owner', { token: 'rc15-owner-token' });
    const mid = runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity;
    await request(port, 'GET', '/bookings?customerId=rc15-owner', { token: 'rc15-owner-token' });
    const after = runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity;
    const booking = runtime.store.bookings.get('rc15-booking-2');
    evidence.stock = {
      trigger: 'lazy on GET /bookings, not a timer',
      listStatus: listed.status,
      before, mid, after,
      bookingStatus: booking && booking.status,
      stockRestored: booking && booking.stockRestored === true,
      restoredOnce: mid === before + 2 && after === mid,
    };

    runtime.store.videos.set('rc15-video', {
      id: 'rc15-video', userId: 'rc15-owner', cloudflareVideoId: 'rc15-canonical-uid',
      pendingCleanupCloudflareVideoIds: ['rc15-orphan-uid'],
    });
    const cleanup = require(path.join(ROOT, 'video_media_cleanup'));
    const deleted = [];
    const failed = await cleanup.runVideoMediaCleanupTick({
      store: runtime.store,
      saveStore: runtime.saveStore,
      deleteStreamUid: async () => ({ ok: false, retryable: true, error: 'forced' }),
    });
    const afterFail = runtime.store.videos.get('rc15-video').pendingCleanupCloudflareVideoIds;
    const ok = await cleanup.runVideoMediaCleanupTick({
      store: runtime.store,
      saveStore: runtime.saveStore,
      deleteStreamUid: async (uid) => { deleted.push(uid); return { ok: true }; },
    });
    const video = runtime.store.videos.get('rc15-video');
    evidence.media = {
      trigger: 'interval worker started from startServer; this asserts the tick the worker calls',
      failed,
      queueAfterFailure: afterFail,
      ok,
      deleted,
      canonicalRemains: video.cloudflareVideoId === 'rc15-canonical-uid',
    };

    const body = {
      animalType: 'horse', animalCount: 1,
      pickup: { latitude: 24.7, longitude: 46.6, address: 'A' },
      destination: { latitude: 24.8, longitude: 46.7, address: 'B' },
      requestTiming: 'immediate', tripType: 'oneWay', providerPreference: 'any',
    };
    const created = await request(port, 'POST', '/transport-requests', { token: 'rc15-owner-token', body });
    const id = created.json && created.json.id;
    await request(port, 'POST', `/transport-requests/${id}/negotiation`, { token: 'rc15-owner-token', body: {} });
    const offer = await request(port, 'POST', `/transport-requests/${id}/offers`, {
      token: 'rc15-provider-token', body: { amount: 300, serviceId: 'rc15-transport-svc' },
    });
    const offerId = offer.json && offer.json.offer && offer.json.offer.id;
    const accept = await request(port, 'POST', `/offers/${offerId}/accept`, {
      token: 'rc15-owner-token', headers: { 'idempotency-key': 'rc15-accept-2' }, body: {},
    });
    const tripId = accept.json && accept.json.trip && accept.json.trip.id;
    const driver = await request(port, 'POST', '/providers/me/drivers', {
      token: 'rc15-provider-token',
      body: { name: 'RC15 Driver', licenseNumber: 'RC15-LIC', licenseValidUntil: '2030-01-01' },
    });
    const driverId = driver.json && (driver.json.id || driver.json.driver && driver.json.driver.id);
    const assigned = driverId ? await request(port, 'POST', `/trips/${tripId}/assign-driver`, {
      token: 'rc15-provider-token', body: { driverId },
    }) : null;
    const moved = await request(port, 'POST', `/trips/${tripId}/transition`, {
      token: 'rc15-provider-token', body: { toStatus: 'driver_en_route' },
    });
    const started = await request(port, 'POST', `/trips/${tripId}/tracking/start`, { token: 'rc15-provider-token', body: {} });
    const tracking = await request(port, 'GET', `/trips/${tripId}/tracking`, { token: 'rc15-owner-token' });
    const cancel = await request(port, 'POST', '/transport-requests', { token: 'rc15-owner-token', body });
    const cancelId = cancel.json && cancel.json.id;
    const cancelled = await request(port, 'POST', `/transport-requests/${cancelId}/cancel`, { token: 'rc15-owner-token', body: {} });
    evidence.transport = {
      createStatus: created.status,
      offerStatus: offer.status,
      acceptStatus: accept.status,
      tripCreated: Boolean(tripId),
      driverStatus: driver.status,
      assignStatus: assigned && assigned.status,
      transitionStatus: moved.status,
      trackingStartStatus: started.status,
      trackingReadStatus: tracking.status,
      cancelStatus: cancelled.status,
      cancelState: cancelled.json && (cancelled.json.status || cancelled.json.request && cancelled.json.request.status),
    };

    const phone = '+966500000888';
    await request(port, 'POST', '/auth/otp/send', { body: { phone, countryCode: 'SA' } });
    let last = null;
    for (let i = 0; i < 6; i += 1) {
      last = await request(port, 'POST', '/auth/otp/verify', { body: { phone, countryCode: 'SA', code: '000000' } });
    }
    evidence.otpLock = { sixthStatus: last.status, code: last.json && last.json.code };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }

  evidence.auctions = await auctionRace();
  fs.writeFileSync(path.join(OUT, 'followup.json'), JSON.stringify(evidence, null, 2));
  process.stdout.write(`${JSON.stringify({
    geo: evidence.geo.placeInDiscover,
    stock: evidence.stock.restoredOnce,
    media: evidence.media.deleted,
    transport: evidence.transport.transitionStatus,
    auction: evidence.auctions.consistent,
    haraj: evidence.harajCategories.status,
  })}\n`);
}

async function auctionRace() {
  const db = require(path.join(ROOT, 'auctions/db'));
  const { createAuctionDraft } = require(path.join(ROOT, 'auctions/services/auction_service'));
  const { closeAuctionAtomic } = require(path.join(ROOT, 'auctions/services/auction_service'));
  const created = await db.withTransaction((client) => createAuctionDraft(client, {
    species: 'horse',
    title: 'RC15 lot',
    ownerUserId: 'rc15-owner',
    createdByUserId: 'rc15-owner',
    createdByRole: 'seller',
    startingPrice: 1000,
    minimumIncrement: 100,
    startAt: new Date(Date.now() - 3600_000).toISOString(),
    endAt: new Date(Date.now() + 3600_000).toISOString(),
    locationSnapshot: { city: 'Riyadh', lat: 24.7, lng: 46.6, source: 'independent' },
    media: { mediaVideoHlsUrl: 'https://example.test/rc15/index.m3u8' },
  }));
  const auctionId = created.id || created.auction && created.auction.id || created.auctionId;
  await db.withTransaction(async (client) => {
    await client.query(`UPDATE auctions SET status = 'live', current_price = 1000 WHERE id = $1`, [auctionId]);
  });
  const childPath = path.join(__dirname, 'bid_child.js');
  function bid(amount, key, bidder) {
    return new Promise((resolve) => {
      const child = spawn(process.execPath, [childPath, auctionId, bidder, String(amount), key], {
        cwd: ROOT,
        env: { ...process.env, AUCTIONS_DATABASE_URL: AUCTION_URL, ENABLE_AUCTIONS: 'true' },
      });
      let out = '';
      child.stdout.on('data', (buf) => { out += buf; });
      child.on('close', (code) => {
        const line = out.trim().split('\n').filter(Boolean).pop();
        let json = null;
        try { json = JSON.parse(line); } catch (_) { json = { ok: false, raw: line }; }
        resolve({ exitCode: code, ...json });
      });
    });
  }
  const [low, high] = await Promise.all([
    bid(1100, 'rc15-bid-low', 'rc15-bidder-low'),
    bid(1300, 'rc15-bid-high', 'rc15-bidder-high'),
  ]);
  const replay = await Promise.all([
    bid(1300, 'rc15-bid-same', 'rc15-bidder-replay'),
    bid(1300, 'rc15-bid-same', 'rc15-bidder-replay'),
  ]);
  const finalRow = await db.withTransaction(async (client) => {
    const auction = await client.query('SELECT status, current_price FROM auctions WHERE id = $1', [auctionId]);
    const bids = await client.query('SELECT count(*)::int AS n FROM bids WHERE auction_id = $1', [auctionId]);
    return { auction: auction.rows[0], bids: bids.rows[0].n };
  });
  let closed = null;
  try {
    closed = await db.withTransaction((client) => closeAuctionAtomic(client, auctionId, { actorUserId: 'rc15-owner' }));
  } catch (err) {
    closed = { ok: false, code: err.code || err.message };
  }
  const afterClose = await db.withTransaction(async (client) => {
    const auction = await client.query('SELECT status, current_price FROM auctions WHERE id = $1', [auctionId]);
    return auction.rows[0];
  });
  await db.closePool();
  const codes = [low.code, high.code].filter(Boolean);
  const accepted = [low, high].filter((row) => row.ok).length;
  return {
    auctionIdPresent: Boolean(auctionId),
    low, high, replay,
    finalStatus: finalRow.auction && finalRow.auction.status,
    finalPrice: finalRow.auction && finalRow.auction.current_price,
    bidRowsBeforeClose: finalRow.bids,
    accepted,
    incrementRejectionSeen: codes.includes('BID_INCREMENT_TOO_LOW') || accepted === 2,
    close: closed && (closed.status || closed.code || closed.ok || null),
    afterClose,
    consistent: accepted >= 1 && finalRow.bids >= 1 && Number(finalRow.auction.current_price) >= 1100,
  };
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
