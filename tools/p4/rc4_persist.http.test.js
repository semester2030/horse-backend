'use strict';

/**
 * Each write is re-read from a second createApp before the next request.
 * The test never calls saveStore after the HTTP operation.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

for (const key of [
  'DATABASE_URL',
  'COMMERCE_DATABASE_URL',
  'COMMERCE_TEST_DATABASE_URL',
  'IDENTITY_DATABASE_URL',
  'DOMAIN_DATABASE_URL',
  'AUCTIONS_DATABASE_URL',
]) delete process.env[key];
process.env.ENABLE_AUCTIONS = 'false';
process.env.NOMAS_STORAGE = 'json';

function request(port, { method = 'GET', path: p, token, body, headers }) {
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
          try { parsed = JSON.parse(raw); } catch (_) { /* text */ }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function readDisk(dataDir) {
  const { createApp } = require('../../index.js');
  const again = createApp({
    dataDir,
    loadFromDisk: true,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  try {
    return {
      services: new Map(again.store.services),
      bookings: new Map(again.store.bookings),
      transportRequests: new Map(again.store.transportRequests || []),
      orders: new Map(again.store.orders),
      catalogItems: new Map(again.store.catalogItems),
    };
  } finally {
    await again.closeCommerce();
  }
}

async function boot() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc4-'));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  const now = new Date().toISOString();
  runtime.store.users.set('seller-rc4', {
    id: 'seller-rc4',
    name: 'بائع',
    phone: '+966500000181',
    accountRole: 'heritage_advertiser',
    allowedSpecies: ['horse'],
    active: true,
  });
  runtime.store.users.set('buyer-rc4', {
    id: 'buyer-rc4',
    name: 'مشتري',
    phone: '+966500000182',
    accountRole: 'buyer',
    active: true,
  });
  runtime.store.accessTokens.set('tok-seller', { userId: 'seller-rc4', issuedAt: now });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer-rc4', issuedAt: now });
  runtime.store.catalogItems.set('item-rc4', {
    id: 'item-rc4',
    name: 'حبل',
    category: 'supplies',
    sellerId: 'seller-rc4',
    price: 25,
    currency: 'SAR',
    stockQuantity: 4,
    status: 'active',
    inStock: true,
  });
  runtime.store.carts.set('buyer-rc4', {
    userId: 'buyer-rc4',
    items: [{ catalogItemId: 'item-rc4', quantity: 1 }],
    updatedAt: now,
  });
  runtime.saveStore();
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: server.address().port, runtime, dataDir };
}

test('rejected writes do not change disk, and each accepted write is readable before the next request', async () => {
  const ctx = await boot();
  try {
    const before = await readDisk(ctx.dataDir);
    assert.equal(before.services.size, 0);
    assert.equal(before.bookings.size, 0);
    assert.equal(before.catalogItems.get('item-rc4').stockQuantity, 4);

    const anon = await request(ctx.port, { method: 'POST', path: '/services', body: { type: 'training', name: 'مرفوض' } });
    assert.equal(anon.status, 401);
    assert.equal((await readDisk(ctx.dataDir)).services.size, 0);

    const forbidden = await request(ctx.port, {
      method: 'POST', path: '/services', token: 'tok-buyer', body: { type: 'training', name: 'مرفوض' },
    });
    assert.equal(forbidden.status, 403);
    assert.equal((await readDisk(ctx.dataDir)).services.size, 0);

    const created = await request(ctx.port, {
      method: 'POST', path: '/services', token: 'tok-seller', body: { type: 'training', name: 'تدريب الحفظ' },
    });
    assert.equal(created.status, 201);
    let disk = await readDisk(ctx.dataDir);
    assert.equal(disk.services.get(created.body.id).name, 'تدريب الحفظ');
    assert.equal(disk.services.get(created.body.id).providerId, 'seller-rc4');
    assert.equal(disk.services.get(created.body.id).type, 'training');

    const stranger = await request(ctx.port, {
      method: 'PATCH', path: `/services/${created.body.id}`, token: 'tok-buyer', body: { name: 'تعديل مرفوض' },
    });
    assert.equal(stranger.status, 403);
    assert.equal((await readDisk(ctx.dataDir)).services.get(created.body.id).name, 'تدريب الحفظ');

    const renamed = await request(ctx.port, {
      method: 'PATCH', path: `/services/${created.body.id}`, token: 'tok-seller', body: { name: 'تدريب محدّث' },
    });
    assert.equal(renamed.status, 200);
    assert.equal((await readDisk(ctx.dataDir)).services.get(created.body.id).name, 'تدريب محدّث');

    const badBooking = await request(ctx.port, {
      method: 'POST', path: '/bookings', token: 'tok-buyer', body: { type: 'training' },
    });
    assert.equal(badBooking.status, 400);
    assert.equal((await readDisk(ctx.dataDir)).bookings.size, 0);

    const booking = await request(ctx.port, {
      method: 'POST', path: '/bookings', token: 'tok-buyer',
      body: { type: 'training', serviceId: created.body.id },
    });
    assert.equal(booking.status, 201);
    disk = await readDisk(ctx.dataDir);
    assert.equal(disk.bookings.get(booking.body.id).status, 'pending');
    assert.equal(disk.bookings.get(booking.body.id).userId, 'buyer-rc4');
    assert.equal(disk.bookings.get(booking.body.id).serviceId, created.body.id);

    const blockedDelete = await request(ctx.port, {
      method: 'DELETE', path: `/services/${created.body.id}`, token: 'tok-seller',
    });
    assert.equal(blockedDelete.status, 409);
    assert.equal((await readDisk(ctx.dataDir)).services.has(created.body.id), true);

    const cancel = await request(ctx.port, {
      method: 'PATCH', path: `/bookings/${booking.body.id}`, token: 'tok-buyer', body: { status: 'cancelled' },
    });
    assert.equal(cancel.status, 200);
    assert.equal((await readDisk(ctx.dataDir)).bookings.get(booking.body.id).status, 'cancelled');

    const removed = await request(ctx.port, {
      method: 'DELETE', path: `/services/${created.body.id}`, token: 'tok-seller',
    });
    assert.equal(removed.status, 200);
    assert.equal((await readDisk(ctx.dataDir)).services.has(created.body.id), false);
    assert.equal((await readDisk(ctx.dataDir)).bookings.get(booking.body.id).status, 'cancelled');

    const transport = await request(ctx.port, {
      method: 'POST', path: '/transport-requests', token: 'tok-buyer',
      body: {
        animalType: 'horse', animalCount: 1, idempotencyKey: 'rc4-transport-1',
        pickup: { latitude: 24.7, longitude: 46.7 },
        destination: { latitude: 24.8, longitude: 46.8 },
      },
    });
    assert.equal(transport.status, 201);
    disk = await readDisk(ctx.dataDir);
    assert.equal(disk.transportRequests.get(transport.body.id).customerId, 'buyer-rc4');
    assert.equal(disk.transportRequests.get(transport.body.id).animalCount, 1);
    assert.equal(disk.transportRequests.size, 1);

    const replay = await request(ctx.port, {
      method: 'POST', path: '/transport-requests', token: 'tok-buyer',
      body: {
        animalType: 'horse', animalCount: 2, idempotencyKey: 'rc4-transport-1',
        pickup: { latitude: 24.7, longitude: 46.7 },
        destination: { latitude: 24.8, longitude: 46.8 },
      },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.id, transport.body.id);
    assert.equal(replay.body.animalCount, 1);
    disk = await readDisk(ctx.dataDir);
    assert.equal(disk.transportRequests.size, 1);
    assert.equal(disk.transportRequests.get(transport.body.id).animalCount, 1);

    const checkoutAnon = await request(ctx.port, { method: 'POST', path: '/orders/checkout', body: { paymentMethod: 'cash' } });
    assert.equal(checkoutAnon.status, 401);
    assert.equal((await readDisk(ctx.dataDir)).orders.size, 0);
    assert.equal((await readDisk(ctx.dataDir)).catalogItems.get('item-rc4').stockQuantity, 4);

    const checkout = await request(ctx.port, {
      method: 'POST', path: '/orders/checkout', token: 'tok-buyer',
      body: { paymentMethod: 'cash', shippingAddress: { city: 'الرياض' }, idempotencyKey: 'rc4-order-1' },
    });
    assert.equal(checkout.status, 201);
    const orderId = checkout.body.orders[0].id;
    disk = await readDisk(ctx.dataDir);
    assert.equal(disk.orders.get(orderId).status, 'placed');
    assert.equal(disk.orders.get(orderId).sellerId, 'seller-rc4');
    assert.equal(disk.orders.get(orderId).userId, 'buyer-rc4');
    assert.equal(disk.catalogItems.get('item-rc4').stockQuantity, 3);
    assert.equal(disk.orders.size, 1);

    const replayOrder = await request(ctx.port, {
      method: 'POST', path: '/orders/checkout', token: 'tok-buyer',
      body: { paymentMethod: 'cash', shippingAddress: { city: 'الرياض' }, idempotencyKey: 'rc4-order-1' },
    });
    assert.equal(replayOrder.status, 200);
    assert.equal(replayOrder.body.replay, true);
    assert.equal(replayOrder.body.orders[0].id, orderId);
    assert.equal((await readDisk(ctx.dataDir)).catalogItems.get('item-rc4').stockQuantity, 3);
    assert.equal((await readDisk(ctx.dataDir)).orders.size, 1);

    const mismatch = await request(ctx.port, {
      method: 'POST', path: '/orders/checkout', token: 'tok-buyer',
      body: { paymentMethod: 'cash', shippingAddress: { city: 'جدة' }, idempotencyKey: 'rc4-order-1' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal((await readDisk(ctx.dataDir)).catalogItems.get('item-rc4').stockQuantity, 3);

    const buyerStatus = await request(ctx.port, {
      method: 'PATCH', path: `/orders/${orderId}`, token: 'tok-buyer', body: { status: 'preparing' },
    });
    assert.equal(buyerStatus.status, 400);
    assert.equal((await readDisk(ctx.dataDir)).orders.get(orderId).status, 'placed');

    const sellerStatus = await request(ctx.port, {
      method: 'PATCH', path: `/orders/${orderId}`, token: 'tok-seller', body: { status: 'preparing' },
    });
    assert.equal(sellerStatus.status, 200);
    assert.equal((await readDisk(ctx.dataDir)).orders.get(orderId).status, 'preparing');
    assert.equal((await readDisk(ctx.dataDir)).catalogItems.get('item-rc4').stockQuantity, 3);

    const buyerCancel = await request(ctx.port, {
      method: 'PATCH', path: `/orders/${orderId}`, token: 'tok-buyer', body: { status: 'cancelled' },
    });
    assert.equal(buyerCancel.status, 200);
    disk = await readDisk(ctx.dataDir);
    assert.equal(disk.orders.get(orderId).status, 'cancelled');
    assert.equal(disk.catalogItems.get('item-rc4').stockQuantity, 4);
  } finally {
    if (ctx.server.listening) await new Promise((resolve) => ctx.server.close(resolve));
    await ctx.runtime.closeCommerce();
  }
});

test('disabling persistence makes the disk assertion fail, and removing the disable makes it pass', async () => {
  const ctx = await boot();
  try {
    ctx.runtime.options.beforePersist = () => {
      const err = new Error('persist-disabled');
      throw err;
    };
    const blocked = await request(ctx.port, {
      method: 'POST', path: '/services', token: 'tok-seller', body: { type: 'training', name: 'لا يُحفظ' },
    });
    assert.equal(blocked.status, 503);
    await assert.rejects(
      async () => {
        const disk = await readDisk(ctx.dataDir);
        const saved = [...disk.services.values()].find((row) => row.name === 'لا يُحفظ');
        assert.ok(saved, 'الحفظ معطّل ويجب ألا يصل السجل إلى الملف');
      },
      /الحفظ معطّل/,
    );
    assert.equal((await readDisk(ctx.dataDir)).services.size, 0);

    delete ctx.runtime.options.beforePersist;
    const created = await request(ctx.port, {
      method: 'POST', path: '/services', token: 'tok-seller', body: { type: 'training', name: 'يُحفظ' },
    });
    assert.equal(created.status, 201);
    const disk = await readDisk(ctx.dataDir);
    assert.equal(disk.services.get(created.body.id).name, 'يُحفظ');
    assert.equal(disk.services.get(created.body.id).providerId, 'seller-rc4');
  } finally {
    if (ctx.server.listening) await new Promise((resolve) => ctx.server.close(resolve));
    await ctx.runtime.closeCommerce();
  }
});
