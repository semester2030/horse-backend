'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-store-'));
}

function seedBuyer(store) {
  store.users.set('buyer-1', { id: 'buyer-1', phone: '+966500000001', name: 'مشتري' });
  store.accessTokens.set('tok-b1', { userId: 'buyer-1' });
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
  store.carts.set('buyer-1', {
    userId: 'buyer-1',
    items: [{ catalogItemId: 'item-1', quantity: 1 }],
    updatedAt: new Date().toISOString(),
  });
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, body) {
  const payload = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/orders/checkout',
        method: 'POST',
        headers: {
          authorization: 'Bearer tok-b1',
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {
            json = null;
          }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

test('corrupt store.json is not replaced and memory stays unchanged', async () => {
  const dataDir = tmpDir();
  const file = path.join(dataDir, 'store.json');
  fs.writeFileSync(file, '{"users":', 'utf8');
  const before = fs.readFileSync(file);
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: true,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
  });
  seedBuyer(runtime.store);
  const server = await listen(runtime.app);
  try {
    const port = server.address().port;
    const response = await request(port, {
      idempotencyKey: 'corrupt-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    });
    assert.equal(response.status, 503);
    assert.equal(response.json.code, 'PERSIST_FAILED');
    assert.deepEqual(fs.readFileSync(file), before);
    assert.equal(runtime.store.orders.size, 0);
    assert.equal(runtime.store.catalogItems.get('item-1').stockQuantity, 5);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('failed checkout persist rolls memory back and a later retry creates one order', async () => {
  const dataDir = tmpDir();
  let fail = true;
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    beforePersist() {
      if (fail) {
        fail = false;
        const err = new Error('ENOSPC');
        err.code = 'ENOSPC';
        throw err;
      }
    },
  });
  seedBuyer(runtime.store);
  const server = await listen(runtime.app);
  try {
    const port = server.address().port;
    const body = {
      idempotencyKey: 'once-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    };
    const failed = await request(port, body);
    assert.equal(failed.status, 503);
    assert.equal(runtime.store.orders.size, 0);
    assert.equal(runtime.store.catalogItems.get('item-1').stockQuantity, 5);
    const saved = await request(port, body);
    assert.equal(saved.status, 201);
    assert.equal(saved.json.orders.length, 1);
    assert.equal(runtime.store.orders.size, 1);
    assert.equal(runtime.store.catalogItems.get('item-1').stockQuantity, 4);
    const raw = fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8');
    assert.equal(raw.includes(saved.json.orders[0].id), true);
    const mismatch = await request(port, {
      idempotencyKey: 'once-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'جدة' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
    assert.equal(runtime.store.orders.size, 1);
    assert.equal(runtime.store.catalogItems.get('item-1').stockQuantity, 4);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
