'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');
const { spawn } = require('child_process');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc15');
const AUCTION_URL = 'postgresql://127.0.0.1:5432/nomas_rc15_auctions';

function isolateEnv() {
  const keep = new Set(['PATH', 'HOME', 'TMPDIR', 'LANG', 'USER', 'SHELL', 'NODE_PATH']);
  for (const key of Object.keys(process.env)) {
    if (!keep.has(key)) delete process.env[key];
  }
  process.env.NODE_ENV = 'development';
  process.env.ENABLE_AUCTIONS = 'true';
  process.env.AUCTIONS_DATABASE_URL = AUCTION_URL;
  process.env.ADMIN_JWT_SECRET = 'rc15-audit-secret';
  process.env.OTP_EXPOSE_CODE = '1';
  process.env.PORT = '0';
}

function fillPath(fullPath, missing) {
  return fullPath.replace(/:([A-Za-z0-9_]+)/g, (_, name) => {
    if (missing) return 'missing-rc15';
    const fixed = {
      userId: 'rc15-owner',
      ownerId: 'rc15-owner',
      sellerId: 'rc15-owner',
      providerId: 'rc15-provider',
      customerId: 'rc15-owner',
      horseId: 'rc15-horse',
      bookingId: 'rc15-booking',
      requestId: 'rc15-transport',
      serviceId: 'rc15-transport-svc',
      tripId: 'rc15-trip',
      offerId: 'rc15-offer',
      placeId: 'rc15-place',
      docId: 'rc15-doc',
      videoId: 'rc15-video',
      expertId: 'rc15-expert',
    };
    if (fixed[name]) return fixed[name];
    if (fullPath.includes('/horses/')) return 'rc15-horse';
    if (fullPath.includes('/services/')) return 'rc15-transport-svc';
    if (fullPath.includes('/bookings/')) return 'rc15-booking';
    if (fullPath.includes('/users/')) return 'rc15-pending';
    if (fullPath.includes('/videos/')) return 'rc15-video';
    if (fullPath.includes('/experts/')) return 'rc15-expert';
    if (fullPath.includes('/geo/places/')) return 'rc15-place';
    return 'missing-rc15';
  });
}

function request(port, method, urlPath, { token, body, headers } = {}) {
  return new Promise((resolve) => {
    const payload = body == null ? null : JSON.stringify(body);
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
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
        resolve({ status: res.statusCode, json, bytes: text.length });
      });
    });
    req.setTimeout(8000, () => {
      req.destroy();
      resolve({ status: 0, error: 'timeout' });
    });
    req.on('error', (err) => resolve({ status: 0, error: err.message }));
    if (payload) req.write(payload);
    req.end();
  });
}

function seedStore(dir) {
  const old = Date.now() - 10 * 24 * 3600 * 1000;
  const store = {
    users: {
      'rc15-owner': {
        id: 'rc15-owner', phone: '+966500000111', name: 'RC15 Owner',
        accountRole: 'heritage_advertiser', status: 'active', verificationStatus: 'approved',
        capabilities: ['listing.create'], allowedSpecies: ['horse'], countryCode: 'SA',
      },
      'rc15-buyer': {
        id: 'rc15-buyer', phone: '+966500000222', name: 'RC15 Buyer',
        accountRole: 'buyer', status: 'active', verificationStatus: 'none', countryCode: 'SA',
      },
      'rc15-provider': {
        id: 'rc15-provider', phone: '+966500000333', name: 'RC15 Provider',
        accountRole: 'heritage_advertiser', status: 'active', verificationStatus: 'approved', countryCode: 'SA',
      },
      'rc15-pending': {
        id: 'rc15-pending', phone: '+966500000444', name: 'RC15 Pending',
        accountRole: 'heritage_advertiser', status: 'pending', verificationStatus: 'pending', countryCode: 'SA',
      },
      'rc15-otp': {
        id: 'rc15-otp', phone: '+966500000555', name: 'RC15 OTP',
        accountRole: 'buyer', status: 'active', countryCode: 'SA',
      },
    },
    accessTokens: {
      'rc15-owner-token': { userId: 'rc15-owner' },
      'rc15-buyer-token': { userId: 'rc15-buyer' },
      'rc15-provider-token': { userId: 'rc15-provider' },
    },
    adminUsers: {
      'rc15-admin': { id: 'rc15-admin', email: 'rc15-admin@example.test', name: 'RC15 Admin', role: 'super_admin', active: true },
    },
    horses: {
      'rc15-horse': {
        id: 'rc15-horse', sellerId: 'rc15-owner', userId: 'rc15-owner', name: 'RC15 Horse',
        species: 'horse', listingStatus: 'available', status: 'available', price: 1000,
        latitude: 24.7, longitude: 46.6,
      },
    },
    services: {
      'rc15-transport-svc': {
        id: 'rc15-transport-svc', type: 'transportation', providerId: 'rc15-provider',
        status: 'active', applicableSpecies: ['horse'], capacityPerVehicle: 4, numberOfVehicles: 2,
        latitude: 24.71, longitude: 46.61, providerType: 'individual',
      },
      'rc15-feed-svc': {
        id: 'rc15-feed-svc', type: 'feed', providerId: 'rc15-provider', status: 'active',
        products: [{ id: 'rc15-feed-product', availableQuantity: 5 }],
      },
    },
    bookings: {
      'rc15-booking': {
        id: 'rc15-booking', userId: 'rc15-owner', providerId: 'rc15-provider', serviceId: 'rc15-feed-svc',
        type: 'feed', status: 'pending', stockReserved: true, stockReservedQty: 2, productId: 'rc15-feed-product',
        createdAt: new Date(old).toISOString(),
      },
    },
    favorites: { 'rc15-owner': { userId: 'rc15-owner', horseIds: ['rc15-horse'] } },
    videos: {
      'rc15-video': {
        id: 'rc15-video', userId: 'rc15-owner', cloudflareVideoId: 'rc15-canonical-uid',
        pendingCleanupCloudflareVideoIds: ['rc15-orphan-uid'],
      },
    },
    messages: [],
    auditEvents: [],
    idempotencyKeys: {},
    verificationOps: { keys: {}, audits: [], notices: [] },
    transportRequests: {},
    negotiations: {},
    offers: {},
    trips: {},
    servicePlaces: {},
    catalogItems: {},
    carts: {},
    orders: {},
    experts: {},
    expertRequests: {},
    expertRatings: {},
  };
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'store.json');
  fs.writeFileSync(file, JSON.stringify(store));
  return file;
}

async function main() {
  isolateEnv();
  fs.mkdirSync(OUT, { recursive: true });
  const captured = JSON.parse(fs.readFileSync(path.join(OUT, 'routes-captured.json'), 'utf8'));
  const { Pool } = require('pg');
  const check = new Pool({ connectionString: AUCTION_URL, max: 1 });
  const who = await check.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_rc15_auctions') throw new Error('auction database target mismatch');
  await check.end();
  const auctionsDb = require(path.join(ROOT, 'auctions/db'));
  const migrated = await auctionsDb.runMigrations();
  fs.writeFileSync(path.join(OUT, 'auction-migrations.json'), JSON.stringify({
    database: 'nomas_rc15_auctions',
    applied: migrated.appliedIds || migrated.applied || migrated,
    ready: auctionsDb.areMigrationsReady(),
    version: auctionsDb.getSchemaVersion(),
  }, null, 2));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc15-json-'));
  const legacy = path.join(ROOT, 'data/store.json');
  const legacyBefore = fs.existsSync(legacy) ? fs.statSync(legacy).size : 0;
  const dataFile = seedStore(dir);
  const beforeUsers = Object.keys(JSON.parse(fs.readFileSync(dataFile, 'utf8')).users).length;
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth'));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  const loadedUsers = runtime.store.users.size;
  const copied = loadedUsers !== beforeUsers;
  const adminToken = signToken({ sub: 'rc15-admin', role: 'super_admin' }, 'rc15-audit-secret');
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const results = [];
  const deep = {};
  try {
    fs.writeFileSync(path.join(OUT, 'json-isolation.json'), JSON.stringify({
      dataDirCreatedForThisRun: true,
      seedFileExistedBeforeListen: true,
      seededUsers: beforeUsers,
      loadedUsers,
      legacyImported: copied,
      legacyBytesNotCopied: legacyBefore,
      note: 'The seed file existed before createApp, so ensureDataMigrated must not copy the workspace store. User contents are not included.',
    }, null, 2));

    for (const route of captured.routes) {
      const id = `${route.method} ${route.fullPath}`;
      const needsAdmin = route.middleware.some((name) => /admin/i.test(name));
      const needsSession = route.middleware.some((name) => /^(auth|requireSessionUser|resourceOwner)$/i.test(name) || /session|owner/i.test(name));
      const scenarios = [];
      const target = fillPath(route.fullPath, false);
      const missing = fillPath(route.fullPath, true);
      const actor = needsAdmin ? adminToken : 'rc15-owner-token';
      if (needsAdmin || needsSession) {
        const anon = await request(port, route.method, target, { body: route.method === 'GET' ? null : {} });
        scenarios.push({
          name: 'missing-session',
          status: 'run',
          http: anon.status,
          pass: anon.status === 401 || anon.status === 403,
          note: anon.status === 401 || anon.status === 403 ? 'الوصول بلا جلسة مرفوض' : `بلا جلسة أعاد ${anon.status}`,
        });
        const bad = await request(port, route.method, target, { token: 'not-a-session', body: route.method === 'GET' ? null : {} });
        scenarios.push({
          name: 'invalid-session',
          status: 'run',
          http: bad.status,
          pass: bad.status === 401 || bad.status === 403,
        });
      } else {
        scenarios.push({
          name: 'missing-session',
          status: 'not_applicable',
          note: 'سلسلة التسجيل لا تحتوي وسيط جلسة',
        });
      }
      if (route.fullPath.includes(':')) {
        const gone = await request(port, route.method, missing, { token: actor, body: route.method === 'GET' ? null : {} });
        scenarios.push({
          name: 'missing-record',
          status: 'run',
          http: gone.status,
          pass: gone.status === 404 || gone.status === 400 || gone.status === 403 || gone.status === 401,
        });
      } else {
        scenarios.push({ name: 'missing-record', status: 'not_applicable', note: 'لا معامل سجل في المسار' });
      }
      if (route.method !== 'GET' && route.method !== 'HEAD') {
        const empty = await request(port, route.method, target, { token: actor, body: {} });
        scenarios.push({
          name: 'empty-body',
          status: 'run',
          http: empty.status,
          pass: empty.status !== 500 && empty.status !== 0,
          note: empty.status >= 500 ? 'جسم فارغ تسبب في خطأ خادم' : 'جسم فارغ لم يسقط العملية',
        });
      } else {
        scenarios.push({ name: 'empty-body', status: 'not_applicable', note: 'طلب قراءة بلا جسم' });
      }
      const authed = await request(port, route.method, route.fullPath === '/bookings' ? '/bookings?customerId=rc15-owner' : target, {
        token: actor,
        body: route.method === 'GET' ? null : {},
      });
      const contentChecked = authed.json != null || (authed.status >= 200 && authed.status < 300);
      scenarios.push({
        name: 'authorized-call',
        status: contentChecked && authed.status > 0 && authed.status < 500 ? 'run' : 'run',
        http: authed.status,
        pass: authed.status > 0 && authed.status < 500,
        content: authed.json != null,
        note: 'استدعاء بدور مناسب. نجاح HTTP دون إثبات سجل محفوظ لا يكفي لاكتمال الإنشاء أو التعديل.',
      });
      results.push({ id, scenarios });
    }

    deep.horses = await horseFlow(port);
    deep.transport = await transportFlow(port);
    deep.geo = await geoFlow(port, runtime);
    deep.otp = await otpFlow(port);
    deep.account = await accountFlow(port, runtime);
    deep.stock = await stockFlow(port, runtime);
    deep.media = await mediaFlow(runtime);
    deep.listings = {
      horseVisible: JSON.stringify(await request(port, 'GET', '/horses')).includes('rc15-horse'),
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    try { await auctionsDb.closePool(); } catch (_) { /* pool may already be closed */ }
  }
  fs.writeFileSync(path.join(OUT, 'functional-scenarios.json'), JSON.stringify({ results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'deep-flows.json'), JSON.stringify(deep, null, 2));
  process.stdout.write(`${JSON.stringify({ routes: results.length, deep: Object.keys(deep) })}\n`);
}

async function horseFlow(port) {
  const created = await request(port, 'POST', '/horses', {
    token: 'rc15-owner-token',
    body: { name: 'RC15 Created', species: 'horse', price: 1500, listingStatus: 'available' },
  });
  const buyer = await request(port, 'POST', '/horses', {
    token: 'rc15-buyer-token',
    body: { name: 'nope', species: 'horse', price: 1 },
  });
  const id = created.json && (created.json.id || created.json.horse?.id);
  const read = id ? await request(port, 'GET', `/horses/${id}`) : null;
  const other = id ? await request(port, 'PATCH', `/horses/${id}`, { token: 'rc15-buyer-token', body: { price: 1 } }) : null;
  return {
    createStatus: created.status,
    createdIdPresent: Boolean(id),
    readContainsId: Boolean(read && JSON.stringify(read.json || '').includes(id)),
    buyerCreateStatus: buyer.status,
    otherUserPatchStatus: other && other.status,
  };
}

async function transportFlow(port) {
  const body = {
    animalType: 'horse', animalCount: 1,
    pickup: { latitude: 24.7, longitude: 46.6, address: 'A' },
    destination: { latitude: 24.8, longitude: 46.7, address: 'B' },
    requestTiming: 'immediate', tripType: 'oneWay', providerPreference: 'any',
    idempotencyKey: 'rc15-transport-key',
  };
  const created = await request(port, 'POST', '/transport-requests', { token: 'rc15-owner-token', body });
  const same = await request(port, 'POST', '/transport-requests', { token: 'rc15-owner-token', body });
  const clash = await request(port, 'POST', '/transport-requests', {
    token: 'rc15-owner-token',
    body: { ...body, animalCount: 3 },
  });
  const id = created.json && created.json.id;
  const otherRead = id ? await request(port, 'GET', `/transport-requests/${id}`, { token: 'rc15-buyer-token' }) : null;
  const opened = id ? await request(port, 'POST', `/transport-requests/${id}/negotiation`, { token: 'rc15-owner-token', body: {} }) : null;
  const offer = id ? await request(port, 'POST', `/transport-requests/${id}/offers`, {
    token: 'rc15-provider-token',
    body: { amount: 300, serviceId: 'rc15-transport-svc' },
  }) : null;
  const offerId = offer && offer.json && offer.json.offer && offer.json.offer.id;
  const accept = offerId ? await request(port, 'POST', `/offers/${offerId}/accept`, {
    token: 'rc15-owner-token',
    headers: { 'idempotency-key': 'rc15-accept' },
    body: {},
  }) : null;
  const acceptAgain = offerId ? await request(port, 'POST', `/offers/${offerId}/accept`, {
    token: 'rc15-owner-token',
    headers: { 'idempotency-key': 'rc15-accept' },
    body: {},
  }) : null;
  const tripId = accept && accept.json && accept.json.trip && accept.json.trip.id;
  const transition = tripId ? await request(port, 'POST', `/trips/${tripId}/transition`, {
    token: 'rc15-provider-token',
    body: { toStatus: 'driver_assigned' },
  }) : null;
  const customerTransition = tripId ? await request(port, 'POST', `/trips/${tripId}/transition`, {
    token: 'rc15-owner-token',
    body: { toStatus: 'in_transit' },
  }) : null;
  const track = tripId ? await request(port, 'GET', `/trips/${tripId}/tracking`, { token: 'rc15-owner-token' }) : null;
  return {
    createStatus: created.status,
    createRequestStatus: created.json && created.json.status,
    sameStatus: same.status,
    sameReused: Boolean(same.json && (same.json.reused || same.json.id === id)),
    clashStatus: clash.status,
    otherReadStatus: otherRead && otherRead.status,
    negotiationStatus: opened && opened.status,
    offerStatus: offer && offer.status,
    acceptStatus: accept && accept.status,
    acceptHasTrip: Boolean(tripId),
    acceptReplayStatus: acceptAgain && acceptAgain.status,
    acceptReplayReused: Boolean(acceptAgain && acceptAgain.json && acceptAgain.json.reused),
    providerTransitionStatus: transition && transition.status,
    customerTransitionStatus: customerTransition && customerTransition.status,
    trackingStatus: track && track.status,
  };
}

async function geoFlow(port, runtime) {
  const created = await request(port, 'POST', '/geo/places', {
    token: 'rc15-owner-token',
    body: {
      id: 'rc15-place',
      name: 'RC15 Place',
      categories: ['veterinary'],
      location: { latitude: 24.7, longitude: 46.6 },
      species: ['horse'],
    },
  });
  const discover = await request(port, 'POST', '/geo/discover', {
    body: { species: 'horse', latitude: 24.7, longitude: 46.6 },
  });
  const text = JSON.stringify(discover.json || {});
  const updated = await request(port, 'PUT', '/geo/places/rc15-place', {
    token: 'rc15-owner-token',
    body: { name: 'RC15 Place Updated', categories: ['veterinary'], location: { latitude: 24.71, longitude: 46.61 } },
  });
  const filtered = await request(port, 'POST', '/geo/discover', {
    body: { species: 'horse', categories: ['boarding'], latitude: 24.7, longitude: 46.6 },
  });
  const anon = await request(port, 'POST', '/geo/places', { body: { name: 'x' } });
  const restartFile = path.join(os.tmpdir(), `nomas-rc15-geo-${Date.now()}.json`);
  runtime.saveStore();
  const persisted = fs.readFileSync(path.join(runtime.options.dataDir, 'store.json'), 'utf8').includes('rc15-place');
  fs.writeFileSync(restartFile, JSON.stringify({ persisted }));
  return {
    createStatus: created.status,
    discoverStatus: discover.status,
    placeInDiscover: text.includes('rc15-place'),
    updateStatus: updated.status,
    updateName: updated.json && updated.json.place && updated.json.place.name,
    boardingExcludesVet: !JSON.stringify(filtered.json || {}).includes('rc15-place'),
    anonStatus: anon.status,
    persistedAcrossSave: persisted,
    deleteRoute: 'NOT_APPLICABLE: لا يوجد DELETE /geo/places في تسجيل المسارات',
  };
}

async function otpFlow(port) {
  const phone = '+966500000555';
  const send = await request(port, 'POST', '/auth/otp/send', { body: { phone, countryCode: 'SA' } });
  const code = send.json && send.json.devCode ? String(send.json.devCode) : '';
  const wrong = await request(port, 'POST', '/auth/otp/verify', { body: { phone, countryCode: 'SA', code: '000000' } });
  const ok = code ? await request(port, 'POST', '/auth/otp/verify', { body: { phone, countryCode: 'SA', code } }) : null;
  const reuse = code ? await request(port, 'POST', '/auth/otp/verify', { body: { phone, countryCode: 'SA', code } }) : null;
  let locked = null;
  const other = '+966500000666';
  await request(port, 'POST', '/auth/otp/send', { body: { phone: other, countryCode: 'SA' } });
  for (let i = 0; i < 5; i += 1) {
    locked = await request(port, 'POST', '/auth/otp/verify', { body: { phone: other, countryCode: 'SA', code: '111111' } });
  }
  const sixth = locked;
  let resend = null;
  const limited = '+966500000777';
  for (let i = 0; i < 6; i += 1) {
    resend = await request(port, 'POST', '/auth/otp/send', { body: { phone: limited, countryCode: 'SA' } });
  }
  return {
    sendStatus: send.status,
    smsSent: send.json && send.json.smsSent,
    codeExposedInThisProcess: Boolean(code),
    codeWrittenToEvidence: false,
    wrongStatus: wrong.status,
    verifyStatus: ok && ok.status,
    sessionUserMatches: Boolean(ok && ok.json && ok.json.user && ok.json.user.id === 'rc15-otp'),
    reuseStatus: reuse && reuse.status,
    fifthWrongOrLockStatus: sixth && sixth.status,
    sixthSendStatus: resend && resend.status,
    productionExposure: 'NOT_RUN_IN_THIS_PROCESS: NODE_ENV=development and OTP_EXPOSE_CODE=1. Production branch is reviewed in sms/index.js: exposeDevCodeOnScreen is false when NODE_ENV is production.',
  };
}

async function accountFlow(port, runtime) {
  const missing = await request(port, 'DELETE', '/users/me', { token: 'rc15-buyer-token', body: {} });
  const confirmed = await request(port, 'DELETE', '/users/me', { token: 'rc15-buyer-token', body: { confirm: 'DELETE' } });
  const again = await request(port, 'GET', '/users/me', { token: 'rc15-buyer-token' });
  return {
    missingConfirmStatus: missing.status,
    confirmedStatus: confirmed.status,
    tokenAfterStatus: again.status,
    userRemoved: !runtime.store.users.has('rc15-buyer'),
  };
}

async function stockFlow(port, runtime) {
  const before = runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity;
  const first = await request(port, 'GET', '/bookings?customerId=rc15-owner', { token: 'rc15-owner-token' });
  const mid = runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity;
  const booking = runtime.store.bookings.get('rc15-booking');
  const second = await request(port, 'GET', '/bookings?customerId=rc15-owner', { token: 'rc15-owner-token' });
  const after = runtime.store.services.get('rc15-feed-svc').products[0].availableQuantity;
  return {
    listStatus: first.status,
    secondStatus: second.status,
    before, mid, after,
    bookingStatus: booking && booking.status,
    stockRestored: booking && booking.stockRestored === true,
    restoredOnce: mid === before + 2 && after === mid,
  };
}

async function mediaFlow(runtime) {
  const cleanup = require(path.join(ROOT, 'video_media_cleanup'));
  const deleted = [];
  const first = await cleanup.runVideoMediaCleanupTick({
    store: runtime.store,
    saveStore: runtime.saveStore,
    deleteStreamUid: async (uid) => {
      deleted.push(uid);
      return { ok: true };
    },
  });
  const video = runtime.store.videos.get('rc15-video');
  const second = await cleanup.runVideoMediaCleanupTick({
    store: runtime.store,
    saveStore: runtime.saveStore,
    deleteStreamUid: async (uid) => {
      deleted.push(`again:${uid}`);
      return { ok: true };
    },
  });
  return {
    trigger: 'startServer creates the interval worker. This run calls the same tick function with a mocked stream deleter.',
    first,
    secondDeleted: second.deleted,
    deletedUids: deleted,
    canonicalRemains: video && video.cloudflareVideoId === 'rc15-canonical-uid',
    queue: video && video.pendingCleanupCloudflareVideoIds,
  };
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
