'use strict';

/**
 * Cart integration against the composed createApp + real auth middleware.
 * Uses an isolated dataDir; never touches developer data/store.json.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const access = require('../../../account_access');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-cart-int-'));
}

function seedUsersAndProduct(store) {
  store.users.set('buyer-1', {
    id: 'buyer-1',
    phone: '+966500000001',
    accountRole: 'buyer',
  });
  store.users.set('buyer-2', {
    id: 'buyer-2',
    phone: '+966500000002',
    accountRole: 'buyer',
  });
  const session = {
    issuedAt: new Date().toISOString(),
    expiresAt: access.expiresAt(access.ACCESS_TTL_MS),
  };
  store.accessTokens.set('tok-b1', { userId: 'buyer-1', ...session });
  store.accessTokens.set('tok-b2', { userId: 'buyer-2', ...session });
  store.catalogItems.set('item-1', {
    id: 'item-1',
    sellerId: 'seller-1',
    category: 'supplies',
    status: 'active',
    inStock: true,
    name: 'لجام',
    price: 80,
    stockQuantity: 5,
    images: [],
  });
}

async function withApp(fn) {
  const dataDir = tmpDir();
  const { createApp } = require('../../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
  });
  seedUsersAndProduct(runtime.store);
  const server = http.createServer(runtime.app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn({ port, runtime, dataDir });
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function request(port, { method, path: p, headers, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: p,
        method,
        headers: {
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
          try {
            parsed = JSON.parse(raw);
          } catch (_) {
            /* text */
          }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

const authB1 = { authorization: 'Bearer tok-b1' };
const authB2 = { authorization: 'Bearer tok-b2' };

test('integration GET /cart — empty cart', async () => {
  await withApp(async ({ port }) => {
    const r = await request(port, { method: 'GET', path: '/cart', headers: authB1 });
    assert.equal(r.status, 200);
    assert.equal(Array.isArray(r.body.items), true);
    assert.equal(r.body.items.length, 0);
  });
});

test('integration POST /cart/items — add', async () => {
  await withApp(async ({ port }) => {
    const r = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 2, clientMutationId: 'm-add' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].quantity, 2);
  });
});

test('integration PATCH /cart/items/:id — update qty', async () => {
  await withApp(async ({ port }) => {
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const r = await request(port, {
      method: 'PATCH',
      path: '/cart/items/item-1',
      headers: authB1,
      body: { quantity: 3 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].quantity, 3);
  });
});

test('integration DELETE /cart/items/:id — remove line', async () => {
  await withApp(async ({ port }) => {
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const r = await request(port, {
      method: 'DELETE',
      path: '/cart/items/item-1',
      headers: authB1,
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 0);
  });
});

test('integration DELETE /cart — clear', async () => {
  await withApp(async ({ port }) => {
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const r = await request(port, { method: 'DELETE', path: '/cart', headers: authB1 });
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 0);
  });
});

test('integration missing token → 401', async () => {
  await withApp(async ({ port }) => {
    const r = await request(port, { method: 'GET', path: '/cart' });
    assert.equal(r.status, 401);
  });
});

test('integration invalid token → 401', async () => {
  await withApp(async ({ port }) => {
    const r = await request(port, {
      method: 'GET',
      path: '/cart',
      headers: { authorization: 'Bearer nope' },
    });
    assert.equal(r.status, 401);
  });
});

test('integration cart isolation between users', async () => {
  await withApp(async ({ port }) => {
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 2 },
    });
    const other = await request(port, { method: 'GET', path: '/cart', headers: authB2 });
    assert.equal(other.status, 200);
    assert.equal(other.body.items.length, 0);
    const mine = await request(port, { method: 'GET', path: '/cart', headers: authB1 });
    assert.equal(mine.body.items[0].quantity, 2);
  });
});

test('integration OUT_OF_STOCK on add', async () => {
  await withApp(async ({ port, runtime }) => {
    runtime.store.catalogItems.get('item-1').stockQuantity = 1;
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const r = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 5 },
    });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'OUT_OF_STOCK');
  });
});

test('integration clientMutationId replay + payload mismatch', async () => {
  await withApp(async ({ port }) => {
    const first = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 1, clientMutationId: 'mut-1' },
    });
    assert.equal(first.status, 200);
    const replay = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 1, clientMutationId: 'mut-1' },
    });
    assert.equal(replay.status, 200);
    const mismatch = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: authB1,
      body: { catalogItemId: 'item-1', quantity: 2, clientMutationId: 'mut-1' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.code, 'MUTATION_PAYLOAD_MISMATCH');
  });
});

test('integration does not write developer store.json', async () => {
  await withApp(async ({ dataDir }) => {
    const devStore = path.join(__dirname, '../../../data/store.json');
    const before = fs.existsSync(devStore) ? fs.statSync(devStore).mtimeMs : null;
    assert.equal(fs.existsSync(path.join(dataDir, 'store.json')), false);
    if (before != null) {
      assert.equal(fs.statSync(devStore).mtimeMs, before);
    }
  });
});
