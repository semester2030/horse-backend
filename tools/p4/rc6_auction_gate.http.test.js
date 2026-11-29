'use strict';

/**
 * Auction permission proof through createApp's real session guards.
 * The isolated auction database is set explicitly. Rows created here are deleted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Client } = require('pg');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_auctions_isolated?application_name=p4rc6a&sslmode=disable&connect_timeout=3';

function request(port, { method = 'GET', path: p, token, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: p,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch (_) { /* text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('real session guards enforce auction review access', async (t) => {
  const created = [];
  let server;
  let runtime;
  const reader = new Client({ connectionString: URL, connectionTimeoutMillis: 3000 });
  const previous = { ...process.env };
  t.after(async () => {
    if (server) {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
      await new Promise((resolve) => server.close(() => resolve()));
    }
    if (created.length) {
      await reader.query('DELETE FROM auction_events WHERE auction_id = ANY($1::uuid[])', [created]).catch(() => {});
      const lots = await reader.query('SELECT lot_id FROM auctions WHERE id = ANY($1::uuid[])', [created]).catch(() => ({ rows: [] }));
      await reader.query('DELETE FROM auctions WHERE id = ANY($1::uuid[])', [created]).catch(() => {});
      const lotIds = (lots.rows || []).map((row) => row.lot_id).filter(Boolean);
      if (lotIds.length) await reader.query('DELETE FROM auction_lots WHERE id = ANY($1::uuid[])', [lotIds]).catch(() => {});
    }
    await reader.end().catch(() => {});
    if (runtime) {
      await runtime.closeCommerce();
      await runtime.closePool().catch(() => {});
    }
    for (const key of ['DATABASE_URL', 'COMMERCE_DATABASE_URL', 'COMMERCE_TEST_DATABASE_URL', 'IDENTITY_DATABASE_URL', 'DOMAIN_DATABASE_URL', 'AUCTIONS_DATABASE_URL', 'AUCTIONS_TEST_DATABASE_URL', 'ENABLE_AUCTIONS']) {
      if (previous[key] == null) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });

  delete process.env.DATABASE_URL;
  delete process.env.COMMERCE_DATABASE_URL;
  delete process.env.COMMERCE_TEST_DATABASE_URL;
  delete process.env.IDENTITY_DATABASE_URL;
  delete process.env.DOMAIN_DATABASE_URL;
  process.env.AUCTIONS_DATABASE_URL = URL;
  process.env.AUCTIONS_TEST_DATABASE_URL = URL;
  process.env.ENABLE_AUCTIONS = 'true';
  delete process.env.AUCTION_DEVELOPER_USER_ID;

  const db = require('../../auctions/db');
  await db.runMigrations();
  await reader.connect();
  const { createApp } = require('../../index.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc6-'));
  runtime = createApp({ dataDir, loadFromDisk: false, rebuildGeo: false, seedAdmin: false, enableMdns: false });
  const now = new Date().toISOString();
  runtime.store.users.set('rc6-seller', {
    id: 'rc6-seller', phone: '+966500009001', active: true, accountRole: 'buyer', capabilities: [],
  });
  runtime.store.users.set('rc6-op', {
    id: 'rc6-op', phone: '+966500009002', active: true, accountRole: 'buyer', capabilities: ['haraj:auctioneer'],
  });
  runtime.store.accessTokens.set('tok-seller', { userId: 'rc6-seller', issuedAt: now });
  runtime.store.accessTokens.set('tok-op', { userId: 'rc6-op', issuedAt: now });
  server = runtime.app.listen(0);
  await new Promise((resolve) => server.on('listening', resolve));
  const port = server.address().port;

  const anon = await request(port, { method: 'POST', path: '/auctions', body: { channel: 'haraj' } });
  assert.equal(anon.status, 401);
  assert.equal(anon.body.message, 'المصادقة مطلوبة');

  const seller = await request(port, { path: '/auctions/haraj/review/queue', token: 'tok-seller' });
  assert.equal(seller.status, 403);

  const op = await request(port, { path: '/auctions/haraj/review/queue', token: 'tok-op' });
  assert.equal(op.status, 200);
  assert.ok(Array.isArray(op.body.auctions));

  const start = new Date(Date.now() + 9 * 86400000);
  const made = await request(port, {
    method: 'POST',
    path: '/auctions',
    token: 'tok-seller',
    body: {
      channel: 'haraj',
      independent: true,
      species: 'horse',
      title: 'RC6 gate lot',
      startingPrice: 1500,
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 3600000).toISOString(),
      location: { city: 'الرياض', lat: 24.7136, lng: 46.6753 },
      mediaVideoHlsUrl: 'https://videodelivery.net/rc6/manifest/video.m3u8',
      mediaVideoCloudflareId: 'rc6-ph',
      inspection: { available: true },
    },
  });
  assert.equal(made.status, 201);
  created.push(made.body.auction.id);
  const row = await reader.query('SELECT owner_user_id, status FROM auctions WHERE id = $1', [made.body.auction.id]);
  assert.equal(row.rows[0].owner_user_id, 'rc6-seller');
  assert.equal(row.rows[0].status, 'draft');
});
