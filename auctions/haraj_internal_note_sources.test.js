'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const { CAPABILITY } = require('./services/haraj_auctioneer_auth');

const url =
  process.env.AUCTIONS_TEST_DATABASE_URL || process.env.AUCTIONS_DATABASE_URL;
const NOTE_TYPES = [
  'haraj.auctioneer.internal_note',
  'haraj.auctioneer.accepted',
  'haraj.auctioneer.changes_requested',
  'haraj.auctioneer.rejected',
];

function buildApp(registerAuctionRoutes) {
  const accessTokens = new Map([
    ['tok-seller', { userId: 'g4n-seller' }],
    ['tok-op', { userId: 'g4n-auctioneer' }],
  ]);
  const store = {
    accessTokens,
    users: new Map([
      ['g4n-seller', { id: 'g4n-seller', name: 'Seller', capabilities: [] }],
      ['g4n-auctioneer', { id: 'g4n-auctioneer', name: 'Op', capabilities: [CAPABILITY] }],
    ]),
    horses: new Map(),
    videos: new Map(),
  };
  function auth(req, res, next) {
    const h = req.headers.authorization;
    const t = h && h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!t) return res.status(401).json({ message: 'Unauthorized', code: 'AUTH_REQUIRED' });
    req.token = t;
    next();
  }
  function requireSessionUser(req, res, next) {
    const entry = store.accessTokens.get(req.token);
    if (!entry?.userId) return res.status(401).json({ message: 'Invalid session', code: 'AUTH_INVALID' });
    req.authUserId = String(entry.userId);
    req.authUser = store.users.get(req.authUserId);
    next();
  }
  const express = require('express');
  const app = express();
  app.use(express.json());
  registerAuctionRoutes(app, { auth, requireSessionUser, store, auctionRealtime: null });
  return app;
}

async function httpJson(baseUrl, path, { method = 'GET', token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body != null) headers['Content-Type'] = 'application/json';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers,
    body: body != null ? JSON.stringify(body) : undefined,
  });
  let json = null;
  const text = await res.text();
  if (text) {
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
  }
  return { status: res.status, json };
}

function payload(title) {
  const start = new Date(Date.now() + 7 * 86400000);
  return {
    channel: 'haraj',
    independent: true,
    species: 'horse',
    title,
    startingPrice: 1500,
    startAt: start.toISOString(),
    endAt: new Date(start.getTime() + 3600000).toISOString(),
    location: { city: 'الرياض', lat: 24.7136, lng: 46.6753 },
    inspection: { available: true, windows: 'بعد العصر' },
    mediaVideoHlsUrl: 'https://videodelivery.net/g4n/manifest/video.m3u8',
    mediaVideoCloudflareId: 'g4n-ph',
  };
}

describe('RC6 internal note sources', { concurrency: 1 }, () => {
  let db;
  let server;
  let baseUrl;
  const createdIds = [];

  before(async () => {
    if (!url) return;
    process.env.AUCTIONS_DATABASE_URL = url;
    process.env.ENABLE_AUCTIONS = 'true';
    delete process.env.AUCTION_DEVELOPER_USER_ID;
    for (const mod of ['./db', './config', './routes']) {
      delete require.cache[require.resolve(mod)];
    }
    db = require('./db');
    await db.runMigrations();
    const { registerAuctionRoutes } = require('./routes');
    server = buildApp(registerAuctionRoutes).listen(0);
    await new Promise((resolve) => server.on('listening', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    const errors = [];
    try {
      if (db && createdIds.length) {
        await db.withTransaction(async (client) => {
          await client.query('DELETE FROM auction_events WHERE auction_id = ANY($1::uuid[])', [createdIds]);
          await client.query('DELETE FROM bids WHERE auction_id = ANY($1::uuid[])', [createdIds]);
          const lots = await client.query('SELECT lot_id FROM auctions WHERE id = ANY($1::uuid[])', [createdIds]);
          await client.query('DELETE FROM auctions WHERE id = ANY($1::uuid[])', [createdIds]);
          const lotIds = lots.rows.map((row) => row.lot_id).filter(Boolean);
          if (lotIds.length) await client.query('DELETE FROM auction_lots WHERE id = ANY($1::uuid[])', [lotIds]);
        });
      }
    } catch (err) {
      errors.push(err);
    }
    try {
      if (server) {
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        await new Promise((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
    } catch (err) {
      errors.push(err);
    }
    try {
      if (db) await db.closePool();
    } catch (err) {
      errors.push(err);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      const wrapped = new Error(errors.map((err) => err.message).join(' | '));
      wrapped.errors = errors;
      throw wrapped;
    }
  });

  async function submittedLot(title) {
    const created = await httpJson(baseUrl, '/auctions', {
      method: 'POST',
      token: 'tok-seller',
      body: payload(title),
    });
    assert.equal(created.status, 201, created.json?.message || created.json?.code);
    const id = created.json.auction.id;
    createdIds.push(id);
    const submitted = await httpJson(baseUrl, `/auctions/${id}/submit-review`, {
      method: 'POST',
      token: 'tok-seller',
      body: { channel: 'haraj' },
    });
    assert.equal(submitted.status, 200, submitted.json?.message);
    return id;
  }

  async function reviewOf(id) {
    return httpJson(baseUrl, `/auctions/haraj/review/${id}`, { token: 'tok-op' });
  }

  async function storedLatestNote(id) {
    const reader = new Client({ connectionString: url, connectionTimeoutMillis: 3000 });
    await reader.connect();
    try {
      const { rows } = await reader.query(
        `SELECT payload->>'internalNote' AS note, event_type
         FROM auction_events
         WHERE auction_id = $1
           AND event_type = ANY($2::text[])
           AND NULLIF(BTRIM(COALESCE(payload->>'internalNote', '')), '') IS NOT NULL
         ORDER BY created_at DESC, NULLIF(payload->>'at', '') DESC NULLS LAST, id DESC
         LIMIT 1`,
        [id, NOTE_TYPES],
      );
      return rows[0] || null;
    } finally {
      await reader.end();
    }
  }

  async function assertHidden(id) {
    const publicGet = await httpJson(baseUrl, `/auctions/${id}`);
    assert.equal(publicGet.status, 200);
    assert.equal(publicGet.json.auction?.harajReview?.internalNote, undefined);
    const mine = await httpJson(baseUrl, '/auctions/mine', { token: 'tok-seller' });
    const row = (mine.json.auctions || []).find((auction) => auction.id === id);
    assert.ok(row);
    assert.equal(row.harajReview?.internalNote, undefined);
  }

  it('returns an independent note and keeps review status unchanged', async (t) => {
    if (!url) return t.skip('no DB');
    const id = await submittedLot('note-only');
    const before = await reviewOf(id);
    assert.equal(before.json.auction.harajReview.operationalStatus, 'under_review');
    assert.equal(before.json.auction.harajReview.internalNote, undefined);
    const note = await httpJson(baseUrl, `/auctions/haraj/review/${id}/notes`, {
      method: 'POST',
      token: 'tok-op',
      body: { note: 'ملاحظة مستقلة' },
    });
    assert.equal(note.status, 200);
    const afterNote = await reviewOf(id);
    assert.equal(afterNote.json.auction.harajReview.internalNote, 'ملاحظة مستقلة');
    assert.equal(afterNote.json.auction.harajReview.operationalStatus, 'under_review');
    assert.equal(afterNote.json.auction.harajReview.lastAction, null);
    const stored = await storedLatestNote(id);
    assert.equal(stored.note, 'ملاحظة مستقلة');
    assert.equal(stored.event_type, 'haraj.auctioneer.internal_note');
    await assertHidden(id);
  });

  it('returns a note attached to accept, request-changes, and reject', async (t) => {
    if (!url) return t.skip('no DB');
    const cases = [
      ['accept', { internalNote: 'ملاحظة القبول' }, 'approved_for_haraj', 'ملاحظة القبول'],
      ['request-changes', { reason: 'نقص', internalNote: 'ملاحظة التعديل' }, 'needs_changes', 'ملاحظة التعديل'],
      ['reject', { reason: 'رفض', internalNote: 'ملاحظة الرفض' }, 'rejected', 'ملاحظة الرفض'],
    ];
    for (const [action, body, status, text] of cases) {
      const id = await submittedLot(`note-${action}`);
      const decision = await httpJson(baseUrl, `/auctions/haraj/review/${id}/${action}`, {
        method: 'POST',
        token: 'tok-op',
        body,
      });
      assert.equal(decision.status, 200, decision.json?.message);
      const review = await reviewOf(id);
      assert.equal(review.json.auction.harajReview.internalNote, text);
      assert.equal(review.json.auction.harajReview.operationalStatus, status);
      const stored = await storedLatestNote(id);
      assert.equal(stored.note, text);
      assert.notEqual(stored.event_type, 'haraj.auctioneer.internal_note');
      await assertHidden(id);
    }
  });

  it('keeps the newer note when an independent note and a decision note are both present', async (t) => {
    if (!url) return t.skip('no DB');
    const olderFirst = await submittedLot('note-then-decision');
    await httpJson(baseUrl, `/auctions/haraj/review/${olderFirst}/notes`, {
      method: 'POST',
      token: 'tok-op',
      body: { note: 'ملاحظة قديمة' },
    });
    const accepted = await httpJson(baseUrl, `/auctions/haraj/review/${olderFirst}/accept`, {
      method: 'POST',
      token: 'tok-op',
      body: { internalNote: 'ملاحظة أحدث مع القبول' },
    });
    assert.equal(accepted.status, 200, accepted.json?.message);
    const afterDecision = await reviewOf(olderFirst);
    assert.equal(afterDecision.json.auction.harajReview.internalNote, 'ملاحظة أحدث مع القبول');
    assert.equal(afterDecision.json.auction.harajReview.operationalStatus, 'approved_for_haraj');

    const newerNote = await submittedLot('decision-then-note');
    const first = await httpJson(baseUrl, `/auctions/haraj/review/${newerNote}/accept`, {
      method: 'POST',
      token: 'tok-op',
      body: { internalNote: 'ملاحظة القرار الأقدم' },
    });
    assert.equal(first.status, 200, first.json?.message);
    const second = await httpJson(baseUrl, `/auctions/haraj/review/${newerNote}/notes`, {
      method: 'POST',
      token: 'tok-op',
      body: { note: 'ملاحظة مستقلة أحدث' },
    });
    assert.equal(second.status, 200, second.json?.message);
    const afterNote = await reviewOf(newerNote);
    assert.equal(afterNote.json.auction.harajReview.internalNote, 'ملاحظة مستقلة أحدث');
    assert.equal(afterNote.json.auction.harajReview.operationalStatus, 'approved_for_haraj');
    assert.equal(afterNote.json.auction.harajReview.lastAction.type, 'haraj.auctioneer.accepted');
    await assertHidden(newerNote);
  });

  it('breaks equal timestamps by payload time then event id', async (t) => {
    if (!url) return t.skip('no DB');
    const id = await submittedLot('note-tie');
    await httpJson(baseUrl, `/auctions/haraj/review/${id}/notes`, {
      method: 'POST',
      token: 'tok-op',
      body: { note: 'الأولى' },
    });
    await httpJson(baseUrl, `/auctions/haraj/review/${id}/notes`, {
      method: 'POST',
      token: 'tok-op',
      body: { note: 'الثانية' },
    });
    const reader = new Client({ connectionString: url, connectionTimeoutMillis: 3000 });
    await reader.connect();
    try {
      await reader.query(
        `UPDATE auction_events
         SET created_at = '2020-01-01T00:00:00Z',
             payload = jsonb_set(payload, '{at}', '"2020-01-01T00:00:00.000Z"', true)
         WHERE auction_id = $1 AND event_type = 'haraj.auctioneer.internal_note'`,
        [id],
      );
    } finally {
      await reader.end();
    }
    const stored = await storedLatestNote(id);
    const review = await reviewOf(id);
    assert.equal(review.json.auction.harajReview.internalNote, stored.note);
    assert.equal(review.json.auction.harajReview.operationalStatus, 'under_review');
  });

  it('rejects an unauthorized note and leaves a lot with no note unchanged', async (t) => {
    if (!url) return t.skip('no DB');
    const id = await submittedLot('note-none');
    const unauth = await httpJson(baseUrl, `/auctions/haraj/review/${id}/notes`, {
      method: 'POST',
      body: { note: 'تسريب' },
    });
    assert.equal(unauth.status, 401);
    const seller = await httpJson(baseUrl, `/auctions/haraj/review/${id}`, { token: 'tok-seller' });
    assert.equal(seller.status, 403);
    const review = await reviewOf(id);
    assert.equal(review.status, 200);
    assert.equal(review.json.auction.harajReview.internalNote, undefined);
    assert.equal(review.json.auction.harajReview.operationalStatus, 'under_review');
    assert.equal(await storedLatestNote(id), null);
  });
});
