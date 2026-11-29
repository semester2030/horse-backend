'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('./index.js');
const { validateListingMedia } = require('./operator_celebrities');

const OP_PHONE = '+966500000099';

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-op-celeb-'));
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

function seedOperator(runtime, { privileged }) {
  const userId = privileged ? 'op_dev' : 'regular_user';
  runtime.store.users.set(userId, {
    id: userId,
    name: privileged ? 'فايز' : 'عادي',
    phone: privileged ? OP_PHONE : '+966500000088',
    accountRole: 'heritage_advertiser',
    verificationStatus: 'approved',
  });
  const now = new Date().toISOString();
  runtime.store.accessTokens.set(`tok_${userId}`, {
    userId,
    issuedAt: now,
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    createdAt: now,
  });
  runtime.store.videos.set(`own_${userId}`, {
    id: `own_${userId}`,
    userId,
    title: 'عرض المالك',
    status: 'active',
    hidden: false,
    createdAt: now,
  });
  return userId;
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

test('validateListingMedia enforces 3 videos and 15 images', () => {
  const images = [];
  for (let i = 0; i < 16; i++) {
    images.push({
      type: 'image',
      url: `https://cdn.example/${i}.jpg`,
      role: 'DETAIL_IMAGE',
    });
  }
  assert.equal(validateListingMedia({ detailMedia: images }).ok, false);
  const videos = [1, 2, 3, 4].map((i) => ({
    type: 'video',
    url: `https://cdn.example/v${i}.m3u8`,
    role: 'DETAIL_VIDEO',
    id: `v${i}`,
  }));
  assert.equal(validateListingMedia({ detailMedia: videos }).ok, false);
  assert.equal(
    validateListingMedia({
      detailMedia: [
        { type: 'video', url: 'https://cdn.example/v.m3u8', role: 'DETAIL_VIDEO' },
        { type: 'image', url: 'https://cdn.example/i.jpg', role: 'DETAIL_IMAGE' },
      ],
    }).ok,
    true,
  );
});

test('operator creates two celebrities, publishes listings, marketing inbox is isolated', async () => {
  const prev = process.env.PRIVILEGED_PHONES;
  process.env.PRIVILEGED_PHONES = OP_PHONE;
  const dataDir = tmpDir();
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    persistGeo: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  seedOperator(runtime, { privileged: true });
  seedOperator(runtime, { privileged: false });
  const { server, port } = await listen(runtime.app);
  try {
    const forbidden = await request(port, 'POST', '/operator/celebrities', {
      token: 'tok_regular_user',
      body: { displayName: 'سعد', pageImageUrl: 'https://cdn.example/s.jpg', specialties: ['camel'] },
    });
    assert.equal(forbidden.status, 403);

    const a = await request(port, 'POST', '/operator/celebrities', {
      token: 'tok_op_dev',
      body: {
        displayName: 'مشهور أول',
        pageImageUrl: 'https://cdn.example/a.jpg',
        specialties: ['horse'],
      },
    });
    assert.equal(a.status, 201, JSON.stringify(a.json));
    assert.equal(a.json.published, true);
    const idA = a.json.celebrity.userId;
    assert.ok(idA);

    const b = await request(port, 'POST', '/operator/celebrities', {
      token: 'tok_op_dev',
      body: {
        displayName: 'مشهور ثان',
        pageImageUrl: 'https://cdn.example/b.jpg',
        specialties: ['camel'],
      },
    });
    assert.equal(b.status, 201);
    const idB = b.json.celebrity.userId;

    const dir = await request(port, 'GET', '/celebrities?limit=50');
    assert.equal(dir.status, 200);
    const names = (dir.json.items || []).map((x) => x.displayName);
    assert.ok(names.includes('مشهور أول'));
    assert.ok(names.includes('مشهور ثان'));

    const listA = await request(port, 'POST', `/operator/celebrities/${idA}/listings`, {
      token: 'tok_op_dev',
      body: {
        title: 'إعلان الأول',
        type: 'horse',
        pricingMode: 'auction',
        location: loc(),
        hlsUrl: 'https://cdn.example/a.m3u8',
        cloudflareVideoId: 'cf_a',
        thumbnailUrl: 'https://cdn.example/a-th.jpg',
        detailMedia: [
          {
            id: 'cf_a',
            type: 'video',
            role: 'DETAIL_VIDEO',
            url: 'https://cdn.example/a.m3u8',
            order: 0,
          },
          {
            id: 'img1',
            type: 'image',
            role: 'DETAIL_IMAGE',
            url: 'https://cdn.example/a1.jpg',
            order: 1,
          },
        ],
      },
    });
    assert.equal(listA.status, 201, JSON.stringify(listA.json));
    assert.equal(listA.json.listing.userId, idA);
    assert.equal(listA.json.listing.publishedByUserId, 'op_dev');

    const listB = await request(port, 'POST', `/operator/celebrities/${idB}/listings`, {
      token: 'tok_op_dev',
      body: {
        title: 'إعلان الثاني',
        type: 'camel',
        pricingMode: 'fixed',
        price: 15000,
        location: loc(),
        hlsUrl: 'https://cdn.example/b.m3u8',
        cloudflareVideoId: 'cf_b',
        thumbnailUrl: 'https://cdn.example/b-th.jpg',
        detailMedia: [
          {
            id: 'cf_b',
            type: 'video',
            role: 'DETAIL_VIDEO',
            url: 'https://cdn.example/b.m3u8',
          },
        ],
      },
    });
    assert.equal(listB.status, 201, JSON.stringify(listB.json));

    const cardA = await request(port, 'GET', `/celebrities/${idA}`);
    const cardB = await request(port, 'GET', `/celebrities/${idB}`);
    assert.equal(cardA.status, 200);
    assert.equal(cardB.status, 200);
    const coversA = (cardA.json.offerCovers || []).map((c) => c.title);
    const coversB = (cardB.json.offerCovers || []).map((c) => c.title);
    assert.ok(coversA.includes('إعلان الأول'));
    assert.ok(!coversA.includes('إعلان الثاني'));
    assert.ok(coversB.includes('إعلان الثاني'));
    assert.ok(!coversB.includes('إعلان الأول'));

    const mkt = await request(port, 'POST', '/marketing-requests', {
      token: 'tok_op_dev',
      body: {
        celebrityUserId: idB,
        sourceListingId: 'own_op_dev',
        title: 'طلب للثاني',
      },
    });
    assert.equal(mkt.status, 201, JSON.stringify(mkt.json));

    const inboxA = await request(port, 'GET', `/operator/celebrities/${idA}/inbox`, {
      token: 'tok_op_dev',
    });
    const inboxB = await request(port, 'GET', `/operator/celebrities/${idB}/inbox`, {
      token: 'tok_op_dev',
    });
    assert.equal(inboxA.json.total, 0);
    assert.equal(inboxB.json.total, 1);
    assert.equal(inboxB.json.items[0].id, mkt.json.id);
  } finally {
    server.close();
    if (prev === undefined) delete process.env.PRIVILEGED_PHONES;
    else process.env.PRIVILEGED_PHONES = prev;
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
