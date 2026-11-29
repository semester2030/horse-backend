'use strict';

/**
 * Auction HTTP proof on nomas_p3_auctions_isolated after the route split.
 * A second connection reads the row. Only rows created here are deleted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { Client } = require('pg');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_auctions_isolated?application_name=p4rc5a&sslmode=disable&connect_timeout=3';

function request(port, { method = 'GET', path, token, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path,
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

test('haraj create and submit are visible from a second connection', async (t) => {
  const createdIds = [];
  let server;
  let db;
  const reader = new Client({ connectionString: URL });
  const previous = {
    AUCTIONS_DATABASE_URL: process.env.AUCTIONS_DATABASE_URL,
    AUCTIONS_TEST_DATABASE_URL: process.env.AUCTIONS_TEST_DATABASE_URL,
    ENABLE_AUCTIONS: process.env.ENABLE_AUCTIONS,
  };
  t.after(async () => {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (createdIds.length) {
      await reader.query('DELETE FROM auction_events WHERE auction_id = ANY($1::uuid[])', [createdIds]);
      await reader.query('DELETE FROM auction_lots WHERE auction_id = ANY($1::uuid[])', [createdIds]).catch(() => {});
      await reader.query('DELETE FROM auctions WHERE id = ANY($1::uuid[])', [createdIds]);
    }
    await reader.end().catch(() => {});
    if (db) await db.closePool();
    for (const [key, value] of Object.entries(previous)) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });

  delete process.env.DATABASE_URL;
  delete process.env.COMMERCE_DATABASE_URL;
  delete process.env.COMMERCE_TEST_DATABASE_URL;
  delete process.env.IDENTITY_DATABASE_URL;
  delete process.env.DOMAIN_DATABASE_URL;
  process.env.AUCTIONS_TEST_DATABASE_URL = URL;
  process.env.AUCTIONS_DATABASE_URL = URL;
  process.env.ENABLE_AUCTIONS = 'true';
  delete process.env.AUCTION_DEVELOPER_USER_ID;

  for (const mod of ['../../auctions/db', '../../auctions/config', '../../auctions/routes']) {
    delete require.cache[require.resolve(mod)];
  }
  db = require('../../auctions/db');
  await db.runMigrations();
  await reader.connect();
  const { registerAuctionRoutes } = require('../../auctions/routes');
  const express = require('express');
  const store = {
    accessTokens: new Map([['tok-rc5', { userId: 'rc5-seller' }]]),
    users: new Map([['rc5-seller', { id: 'rc5-seller', name: 'RC5' }]]),
    horses: new Map(),
    videos: new Map(),
  };
  const app = express();
  app.use(express.json());
  registerAuctionRoutes(app, {
    auth(req, res, next) {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : '';
      if (!token) return res.status(401).json({ code: 'AUTH_REQUIRED' });
      req.token = token;
      next();
    },
    requireSessionUser(req, res, next) {
      const entry = store.accessTokens.get(req.token);
      if (!entry?.userId) return res.status(401).json({ code: 'AUTH_INVALID' });
      req.authUserId = String(entry.userId);
      req.authUser = store.users.get(req.authUserId);
      next();
    },
    store,
    auctionRealtime: null,
  });
  server = app.listen(0);
  await new Promise((resolve) => server.on('listening', resolve));
  const port = server.address().port;

  const denied = await request(port, {
    method: 'POST',
    path: '/auctions',
    body: { channel: 'haraj', title: 'denied' },
  });
  assert.equal(denied.status, 401);

  const start = new Date(Date.now() + 9 * 86400000);
  const created = await request(port, {
    method: 'POST',
    path: '/auctions',
    token: 'tok-rc5',
    body: {
      channel: 'haraj',
      independent: true,
      species: 'horse',
      title: 'RC5 isolated lot',
      startingPrice: 1500,
      startAt: start.toISOString(),
      endAt: new Date(start.getTime() + 3600000).toISOString(),
      location: { city: 'الرياض', lat: 24.7136, lng: 46.6753 },
      mediaVideoHlsUrl: 'https://videodelivery.net/rc5/manifest/video.m3u8',
      mediaVideoCloudflareId: 'rc5-ph',
      inspection: { available: true },
    },
  });
  assert.equal(created.status, 201);
  const id = created.body.auction.id;
  createdIds.push(id);
  const saved = await reader.query('SELECT status, species, owner_user_id FROM auctions WHERE id = $1', [id]);
  assert.equal(saved.rows.length, 1);
  assert.equal(saved.rows[0].status, 'draft');
  assert.equal(saved.rows[0].species, 'horse');
  assert.equal(saved.rows[0].owner_user_id, 'rc5-seller');

  const submitted = await request(port, {
    method: 'POST',
    path: `/auctions/${id}/submit-review`,
    token: 'tok-rc5',
    body: { channel: 'haraj' },
  });
  assert.equal(submitted.status, 200);
  const replay = await request(port, {
    method: 'POST',
    path: `/auctions/${id}/submit-review`,
    token: 'tok-rc5',
    body: { channel: 'haraj' },
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.auction.id, id);
  const after = await reader.query(
    `SELECT status,
            (SELECT count(*)::int FROM auction_events e WHERE e.auction_id = a.id AND e.event_type = 'haraj.seller.submitted') AS submits
     FROM auctions a WHERE a.id = $1`,
    [id],
  );
  assert.equal(after.rows[0].status, 'review');
  assert.equal(after.rows.length, 1);
});
