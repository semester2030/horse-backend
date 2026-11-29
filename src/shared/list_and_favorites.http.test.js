'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-lim-'));
}

async function boot() {
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir: tmpDir(),
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  runtime.store.users.set('u1', { id: 'u1', phone: '+966500000001', accountRole: 'buyer' });
  runtime.store.accessTokens.set('tok-u1', { userId: 'u1', issuedAt: new Date().toISOString() });
  for (let i = 0; i < 250; i += 1) {
    runtime.store.horses.set(`h${i}`, {
      id: `h${i}`,
      species: 'horse',
      listingStatus: 'available',
      price: i,
      name: `horse-${i}`,
    });
  }
  const server = http.createServer(runtime.app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { server, port: server.address().port, runtime };
}

function request(port, { method = 'GET', path: p, token, body }) {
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
          try { parsed = JSON.parse(raw); } catch (_) { /* */ }
          resolve({ status: res.statusCode, body: parsed, headers: res.headers });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('GET /horses limit policy on the composed app', async () => {
  const ctx = await boot();
  try {
    const all = await request(ctx.port, { path: '/horses' });
    assert.equal(all.status, 200);
    assert.equal(all.body.length, 250);

    const capped = await request(ctx.port, { path: '/horses?limit=500' });
    assert.equal(capped.status, 200);
    assert.equal(capped.body.length, 100);
    assert.equal(capped.headers['x-limit-capped'], '1');
    assert.equal(capped.headers['x-has-more'], '1');

    const scientific = await request(ctx.port, { path: '/horses?limit=1e6' });
    assert.equal(scientific.status, 400);
    assert.equal(scientific.body.code, 'INVALID_LIST_WINDOW');

    const negative = await request(ctx.port, { path: '/horses?limit=-1' });
    assert.equal(negative.status, 400);

    const zero = await request(ctx.port, { path: '/horses?limit=0' });
    assert.equal(zero.status, 400);

    const fraction = await request(ctx.port, { path: '/horses?limit=1.5' });
    assert.equal(fraction.status, 400);

    const text = await request(ctx.port, { path: '/horses?limit=abc' });
    assert.equal(text.status, 400);

    const repeated = await request(ctx.port, { path: '/horses?limit=10&limit=20' });
    assert.equal(repeated.status, 400);

    const page2 = await request(ctx.port, { path: '/horses?limit=100&offset=100' });
    assert.equal(page2.status, 200);
    assert.equal(page2.body.length, 100);
    assert.equal(page2.body[0].id, 'h100');

    const rest = await request(ctx.port, { path: '/horses?limit=100&offset=200' });
    assert.equal(rest.status, 200);
    assert.equal(rest.body.length, 50);
    assert.equal(rest.headers['x-has-more'], '0');
  } finally {
    await new Promise((r) => ctx.server.close(r));
  }
});

test('PATCH favorites rejects a non-list and the next valid add succeeds', async () => {
  const ctx = await boot();
  try {
    const before = ctx.runtime.store.favorites.get('u1');
    const bad = await request(ctx.port, {
      method: 'PATCH',
      path: '/favorites/u1',
      token: 'tok-u1',
      body: { horseIds: { '0': 'h1' } },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.body.code, 'INVALID_FAVORITES');
    assert.equal(ctx.runtime.store.favorites.get('u1'), before);

    const snake = await request(ctx.port, {
      method: 'PATCH',
      path: '/favorites/u1',
      token: 'tok-u1',
      body: { horse_ids: ['h1'] },
    });
    assert.equal(snake.status, 200);
    assert.deepEqual(snake.body.horseIds, ['h1']);

    const add = await request(ctx.port, {
      method: 'POST',
      path: '/favorites/u1/items',
      token: 'tok-u1',
      body: { horseId: 'h2' },
    });
    assert.equal(add.status, 201);
    assert.deepEqual(add.body.horseIds, ['h1', 'h2']);
  } finally {
    await new Promise((r) => ctx.server.close(r));
  }
});
