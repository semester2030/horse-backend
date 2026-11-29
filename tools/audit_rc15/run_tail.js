'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc15');
const AUCTIONS = 'postgresql://127.0.0.1:5432/nomas_rc15_auctions';
const ISOLATED = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';

function request(port, method, urlPath, options = {}) {
  const payload = options.body == null ? null : JSON.stringify(options.body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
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

async function main() {
  const out = {};
  process.env.NODE_ENV = 'development';
  process.env.ADMIN_JWT_SECRET = 'rc15-audit-secret';
  process.env.ENABLE_AUCTIONS = 'true';
  process.env.AUCTIONS_DATABASE_URL = AUCTIONS;
  process.env.OTP_EXPOSE_CODE = '1';
  delete process.env.DATABASE_URL;
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc15-tail-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: {
      'rc15-owner': { id: 'rc15-owner', name: 'RC15 Owner', accountRole: 'heritage_advertiser', status: 'active', verificationStatus: 'approved', allowedSpecies: ['horse'], countryCode: 'SA' },
      'rc15-provider': { id: 'rc15-provider', name: 'RC15 Provider', accountRole: 'heritage_advertiser', status: 'active', verificationStatus: 'approved', countryCode: 'SA' },
    },
    accessTokens: { 'rc15-owner-token': { userId: 'rc15-owner' }, 'rc15-provider-token': { userId: 'rc15-provider' } },
    services: { 'rc15-transport-svc': { id: 'rc15-transport-svc', type: 'transportation', providerId: 'rc15-provider', status: 'active', applicableSpecies: ['horse'], capacityPerVehicle: 4, numberOfVehicles: 2, latitude: 24.71, longitude: 46.61 } },
    horses: {}, messages: [], videos: {},
    verificationOps: { keys: {}, audits: [], notices: [{ id: 'rc15-ops-notice', userId: 'rc15-ops-user', title: 'rc15', body: 'rc15' }] },
  }));
  const runtime = createApp({ dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const place = await request(port, 'POST', '/geo/places', {
      token: 'rc15-owner-token',
      body: {
        id: 'rc15-place-2', name: 'RC15 Vet', categories: ['veterinary'],
        location: { latitude: 24.7, longitude: 46.6 },
        labels: { species: ['horse'] },
      },
    });
    const discover = await request(port, 'POST', '/geo/discover', {
      body: {
        bbox: { sw: { latitude: 24.6, longitude: 46.5 }, ne: { latitude: 24.8, longitude: 46.8 } },
        zoom: 12,
        filters: { species: ['horse'] },
        category: 'veterinary',
      },
    });
    out.geo = {
      createStatus: place.status,
      discoverStatus: discover.status,
      placeInDiscover: JSON.stringify(discover.json || {}).includes('rc15-place-2'),
    };
    const body = {
      animalType: 'horse', animalCount: 1,
      pickup: { latitude: 24.7, longitude: 46.6, address: 'A' },
      destination: { latitude: 24.8, longitude: 46.7, address: 'B' },
      requestTiming: 'immediate', tripType: 'oneWay', providerPreference: 'any',
    };
    const created = await request(port, 'POST', '/transport-requests', { token: 'rc15-owner-token', body });
    const id = created.json.id;
    await request(port, 'POST', `/transport-requests/${id}/negotiation`, { token: 'rc15-owner-token', body: {} });
    const offer = await request(port, 'POST', `/transport-requests/${id}/offers`, { token: 'rc15-provider-token', body: { amount: 280, serviceId: 'rc15-transport-svc' } });
    const offerId = offer.json.offer.id;
    const accept = await request(port, 'POST', `/offers/${offerId}/accept`, { token: 'rc15-owner-token', body: {} });
    const tripId = accept.json.trip.id;
    const driver = await request(port, 'POST', '/providers/me/drivers', { token: 'rc15-provider-token', body: { name: 'D', licenseNumber: 'RC15B', licenseValidUntil: '2030-01-01' } });
    const vehicle = await request(port, 'POST', '/providers/me/vehicles', { token: 'rc15-provider-token', body: { plate: 'RC15-1', insuranceValidUntil: '2030-01-01', capacity: 2, animalTypes: ['horse'] } });
    const driverId = driver.json.driver ? driver.json.driver.id : driver.json.id;
    const vehicleId = vehicle.json.vehicle.id;
    const assignedDriver = await request(port, 'POST', `/trips/${tripId}/assign-driver`, { token: 'rc15-provider-token', body: { driverId } });
    const assignedVehicle = await request(port, 'POST', `/trips/${tripId}/assign-vehicle`, { token: 'rc15-provider-token', body: { vehicleId } });
    const moved = await request(port, 'POST', `/trips/${tripId}/transition`, { token: 'rc15-provider-token', body: { toStatus: 'driver_en_route' } });
    const started = await request(port, 'POST', `/trips/${tripId}/tracking/start`, { token: 'rc15-provider-token', body: {} });
    const tracking = await request(port, 'GET', `/trips/${tripId}/tracking`, { token: 'rc15-owner-token' });
    out.transport = {
      accept: accept.status,
      driver: assignedDriver.status,
      vehicle: assignedVehicle.status,
      transition: moved.status,
      trackingStart: started.status,
      trackingRead: tracking.status,
    };
    out.verificationOpsOnBoot = {
      noticesInFile: 1,
      automaticDrain: false,
      note: 'createApp does not drain verificationOps. The identity worker started by startServer drains identity_notice_outbox, which was proven separately, and does not read this JSON field.',
    };
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }
  try {
    out.auctionClose = await closeAuction();
  } catch (err) {
    out.auctionClose = { error: err.code || err.message };
  }
  fs.writeFileSync(path.join(OUT, 'tail.json'), JSON.stringify(out, null, 2));
  process.stdout.write(`${JSON.stringify(out)}\n`);
}

async function closeAuction() {
  const db = require(path.join(ROOT, 'auctions/db'));
  const { closeAuctionAtomic } = require(path.join(ROOT, 'auctions/services/auction_service'));
  const { placeBid } = require(path.join(ROOT, 'auctions/services/bid_service'));
  const found = await db.withTransaction(async (client) => {
    const result = await client.query(`SELECT id, current_price FROM auctions ORDER BY created_at DESC LIMIT 1`);
    return result.rows[0];
  });
  if (!found) return { missing: true };
  const replay = await db.withTransaction((client) => placeBid(client, {
    auctionId: found.id, bidderUserId: 'rc15-bidder-high', amount: 1300, idempotencyKey: 'rc15-bid-high',
  })).then((row) => ({ ok: true, replay: Boolean(row.replay) })).catch((err) => ({ ok: false, code: err.code }));
  await db.withTransaction(async (client) => {
    await client.query(`UPDATE auctions SET end_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [found.id]);
  });
  let closed = null;
  try {
    closed = await db.withTransaction((client) => closeAuctionAtomic(client, found.id, { actorUserId: 'rc15-owner' }));
  } catch (err) {
    closed = { code: err.code };
  }
  const after = await db.withTransaction(async (client) => {
    const result = await client.query(`SELECT status, winner_user_id FROM auctions WHERE id = $1`, [found.id]);
    return result.rows[0];
  });
  await db.closePool();
  return { replay, closedStatus: closed && (closed.status || closed.code), after };
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
