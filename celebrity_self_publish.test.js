'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('./index.js');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-celeb-self-'));
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function request(port, method, urlPath, { token, body } = {}) {
  return new Promise((resolve, reject) => {
    let payload = null;
    const headers = {};
    if (body != null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request(
      { hostname: '127.0.0.1', port, path: urlPath, method, headers },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (_) {
            json = { raw: text };
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function seedUser(runtime, { id, phone, approved }) {
  runtime.store.users.set(id, {
    id,
    name: id,
    phone,
    accountRole: 'buyer',
    verificationStatus: 'approved',
    celebrityStatus: approved ? 'approved' : 'none',
    celebrityApplication: approved
      ? {
          displayName: 'خالد',
          pageImageUrl: 'https://example.com/k.jpg',
          specialties: ['horse'],
          socialPlatform: 'snapchat',
          socialHandle: 'khaled',
          socialSelfVerified: true,
          proofSnapshotRef: 'celebrity-private:x',
        }
      : null,
  });
  const now = new Date().toISOString();
  runtime.store.accessTokens.set(`tok_${id}`, {
    userId: id,
    issuedAt: now,
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    createdAt: now,
  });
  return `tok_${id}`;
}

function loc() {
  return {
    lat: 24.7136,
    lng: 46.6753,
    accuracyM: 12,
    capturedAt: new Date().toISOString(),
    city: 'الرياض',
  };
}

test('approved celebrity self-publishes; visitor cannot write as Khaled', async () => {
  const dataDir = tmpDir();
  const runtime = createApp({
    dataDir,
    seedAdmin: false,
    listen: false,
  });
  const { server, port } = await listen(runtime.app);
  try {
    const khaledTok = seedUser(runtime, {
      id: 'khaled_1',
      phone: '+966500111001',
      approved: true,
    });
    const tariqTok = seedUser(runtime, {
      id: 'tariq_1',
      phone: '+966500111002',
      approved: false,
    });

    const body = {
      title: 'فرس تجريبية',
      type: 'horse',
      species: 'horse',
      pricingMode: 'auction',
      location: loc(),
      detailMedia: [{ type: 'image', url: 'https://example.com/a.jpg' }],
      images: ['https://example.com/a.jpg'],
    };

    const denied = await request(port, 'POST', '/celebrities/me/listings', {
      token: tariqTok,
      body,
    });
    assert.equal(denied.status, 403);

    const ok = await request(port, 'POST', '/celebrities/me/listings', {
      token: khaledTok,
      body,
    });
    assert.equal(ok.status, 201, JSON.stringify(ok.json));
    assert.equal(ok.json.published, true);
    assert.equal(ok.json.listing.celebrityUserId, 'khaled_1');

    const spoof = await request(port, 'POST', '/celebrities/me/listings', {
      token: tariqTok,
      body: { ...body, userId: 'khaled_1', celebrityUserId: 'khaled_1' },
    });
    assert.equal(spoof.status, 403);

    const card = await request(port, 'GET', '/celebrities/khaled_1');
    assert.equal(card.status, 200);
    const titles = (card.json.offerCovers || []).map((c) => c.title);
    assert.ok(titles.includes('فرس تجريبية'));
    assert.ok(!String(card.json.pathWithoutActivePage || '').includes('/s/{slug}'));
  } finally {
    await new Promise((r) => server.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
