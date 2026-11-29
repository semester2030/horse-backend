'use strict';

/**
 * LIVE-POSTGRES. Not a double.
 * HTTP proof for P3_STORE_3 on nomas_p3_store_isolated only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openCommerceStore } = require('./commerce_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s3-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    commerceDatabaseUrl: url,
    ...extra,
  };
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function request(port, method, reqPath, body, token) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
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
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch (_) { json = null; }
          resolve({ status: res.statusCode, json });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function seedPeople(runtime) {
  runtime.store.users.set('buyer-1', {
    id: 'buyer-1',
    name: 'مشتري',
    phone: '+966500000001',
    accountRole: 'buyer',
  });
  runtime.store.accessTokens.set('tok-buyer-1', { userId: 'buyer-1' });
  runtime.store.users.set('seller-1', {
    id: 'seller-1',
    name: 'بائع',
    phone: '+966500000088',
    accountRole: 'supplies_merchant',
    verificationStatus: 'approved',
  });
  runtime.store.accessTokens.set('tok-seller-1', { userId: 'seller-1' });
}

async function freshAdmin() {
  const admin = openCommerceStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.migrate();
  return admin;
}

async function closeAll(admin, servers, runtimes) {
  for (const server of servers) {
    if (server.listening) await new Promise((resolve) => server.close(resolve));
  }
  for (const runtime of runtimes) {
    if (runtime.commerceStore) await runtime.commerceStore.close();
  }
  if (admin) await admin.close();
}

test('DELETE /cart keeps the version and empties the saved cart', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  seedPeople(runtime);
  await admin.upsertCatalog({
    id: 'item-1', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'لجام', price: 80, stockQuantity: 5, inStock: true, images: [],
  });
  const server = await listen(runtime.app);
  const port = server.address().port;
  try {
    const added = await request(port, 'POST', '/cart/items', {
      catalogItemId: 'item-1', quantity: 1, clientMutationId: 'add-1',
    }, 'tok-buyer-1');
    assert.equal(added.status, 200);
    assert.equal(added.json.items.length, 1);
    const cleared = await request(port, 'DELETE', '/cart', null, 'tok-buyer-1');
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.items, []);
    const row = await admin.query('SELECT items, version FROM commerce_carts WHERE user_id = $1', ['buyer-1']);
    assert.equal(row.rows.length, 1);
    assert.deepEqual(row.rows[0].items, []);
    assert.ok(Number(row.rows[0].version) >= 2);
  } finally {
    await closeAll(admin, [server], [runtime]);
  }
});

test('cart version conflict retry with the same key adds the product', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const left = createApp(appOptions());
  const right = createApp(appOptions());
  seedPeople(left);
  seedPeople(right);
  await admin.upsertCatalog({
    id: 'item-1', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'لجام', price: 80, stockQuantity: 5, inStock: true, images: [],
  });
  await admin.upsertCatalog({
    id: 'item-2', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'سرج', price: 90, stockQuantity: 5, inStock: true, images: [],
  });
  const serverLeft = await listen(left.app);
  const serverRight = await listen(right.app);
  const portLeft = serverLeft.address().port;
  const portRight = serverRight.address().port;
  try {
    const [a, b] = await Promise.all([
      request(portLeft, 'POST', '/cart/items', {
        catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-1',
      }, 'tok-buyer-1'),
      request(portRight, 'POST', '/cart/items', {
        catalogItemId: 'item-2', quantity: 1, clientMutationId: 'm-2',
      }, 'tok-buyer-1'),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const loser = a.status === 409 ? a : b;
    const retryBody = loser === a
      ? { catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-1' }
      : { catalogItemId: 'item-2', quantity: 1, clientMutationId: 'm-2' };
    const retryPort = loser === a ? portLeft : portRight;
    const retry = await request(retryPort, 'POST', '/cart/items', retryBody, 'tok-buyer-1');
    assert.equal(retry.status, 200);
    const ids = (retry.json.items || []).map((line) => line.catalogItemId).sort();
    assert.deepEqual(ids, ['item-1', 'item-2']);
    const row = await admin.query('SELECT items FROM commerce_carts WHERE user_id = $1', ['buyer-1']);
    const saved = row.rows[0].items.map((line) => line.catalogItemId).sort();
    assert.deepEqual(saved, ['item-1', 'item-2']);
    const again = await request(retryPort, 'POST', '/cart/items', retryBody, 'tok-buyer-1');
    assert.equal(again.status, 200);
    assert.equal(again.json.items.length, 2);
    const qty = await admin.query(
      'SELECT quantity FROM commerce_cart_mutations WHERE user_id = $1 AND mutation_id = $2',
      ['buyer-1', retryBody.clientMutationId],
    );
    assert.equal(qty.rows.length, 1);
  } finally {
    await closeAll(admin, [serverLeft, serverRight], [left, right]);
  }
});

test('second instance reads and adds a product created after it started', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const first = createApp(appOptions());
  const second = createApp(appOptions());
  seedPeople(first);
  seedPeople(second);
  const serverB = await listen(second.app);
  const serverA = await listen(first.app);
  const portB = serverB.address().port;
  const portA = serverA.address().port;
  try {
    const before = await request(portB, 'GET', '/catalog/items/missing-item');
    assert.equal(before.status, 404);
    const created = await request(portA, 'POST', '/catalog/items', {
      category: 'supplies',
      name: 'حبل',
      price: 40,
      stockQuantity: 3,
      currency: 'SAR',
    }, 'tok-seller-1');
    assert.equal(created.status, 201);
    const itemId = created.json.id;
    const seen = await request(portB, 'GET', `/catalog/items/${itemId}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.json.name, 'حبل');
    assert.equal(Number(seen.json.stockQuantity), 3);
    const added = await request(portB, 'POST', '/cart/items', {
      catalogItemId: itemId, quantity: 1, clientMutationId: 'from-b',
    }, 'tok-buyer-1');
    assert.equal(added.status, 200);
    assert.equal(added.json.items[0].catalogItemId, itemId);
    assert.equal(added.json.items[0].snapshot.price, 40);
    const row = await admin.query('SELECT items FROM commerce_carts WHERE user_id = $1', ['buyer-1']);
    assert.equal(row.rows[0].items[0].catalogItemId, itemId);
    await admin.query(
      'UPDATE commerce_catalog_items SET stock_quantity = 0, payload = jsonb_set(payload, \'{inStock}\', \'false\') WHERE id = $1',
      [itemId],
    );
    const blocked = await request(portB, 'POST', '/cart/items', {
      catalogItemId: itemId, quantity: 1, clientMutationId: 'from-b-2',
    }, 'tok-buyer-1');
    assert.ok(blocked.status === 400 || blocked.status === 409);
    const still = await admin.query('SELECT items FROM commerce_carts WHERE user_id = $1', ['buyer-1']);
    assert.equal(still.rows[0].items.length, 1);
  } finally {
    await closeAll(admin, [serverA, serverB], [first, second]);
  }
});

test('catalog PATCH persists the supported fields and restock makes the item purchasable', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  seedPeople(runtime);
  const server = await listen(runtime.app);
  const port = server.address().port;
  try {
    const created = await request(port, 'POST', '/catalog/items', {
      category: 'supplies',
      name: 'دلو',
      description: 'قديم',
      price: 25,
      stockQuantity: 0,
      inStock: false,
      currency: 'SAR',
    }, 'tok-seller-1');
    assert.equal(created.status, 201);
    const itemId = created.json.id;
    assert.equal(created.json.inStock, false);
    const patched = await request(port, 'PATCH', `/catalog/items/${itemId}`, {
      description: 'وصف جديد',
      images: ['https://cdn.example/dalu.jpg'],
      detailMedia: [{
        url: 'https://cdn.example/dalu.jpg',
        type: 'image',
        role: 'DETAIL_IMAGE',
      }],
      location: { lat: 24.71, lng: 46.67, city: 'الرياض' },
      contactPhone: '0501111111',
      contactWhatsapp: '0502222222',
      currency: 'SAR',
      unit: 'قطعة',
      condition: 'used',
      applicableSpecies: ['horse'],
      stockQuantity: 5,
    }, 'tok-seller-1');
    assert.equal(patched.status, 200);
    assert.equal(patched.json.description, 'وصف جديد');
    assert.equal(patched.json.images[0], 'https://cdn.example/dalu.jpg');
    assert.equal(patched.json.detailMedia[0].url, 'https://cdn.example/dalu.jpg');
    assert.equal(patched.json.location.city, 'الرياض');
    assert.equal(patched.json.contactPhone, '0501111111');
    assert.equal(patched.json.contactWhatsapp, '0502222222');
    assert.equal(patched.json.currency, 'SAR');
    assert.equal(patched.json.unit, 'قطعة');
    assert.equal(patched.json.condition, 'used');
    assert.equal(Number(patched.json.stockQuantity), 5);
    assert.equal(patched.json.inStock, true);
    const row = await admin.query(
      'SELECT stock_quantity, payload FROM commerce_catalog_items WHERE id = $1',
      [itemId],
    );
    assert.equal(Number(row.rows[0].stock_quantity), 5);
    assert.equal(row.rows[0].payload.contactPhone, '0501111111');
    assert.equal(row.rows[0].payload.inStock, true);
    const listed = await request(
      port,
      'GET',
      `/catalog/items?category=supplies&lat=24.72&lng=46.68`,
      null,
      'tok-buyer-1',
    );
    const found = (listed.json || []).find((item) => item.id === itemId);
    assert.ok(found, JSON.stringify(listed.json && listed.json[0]));
    assert.equal(found.location && found.location.city, 'الرياض', JSON.stringify(found.location));
    assert.ok(Number.isFinite(found.distanceKm));
    const place = await request(port, 'GET', `/geo/places/place_equipment_catalog_${itemId}`);
    assert.equal(place.status, 200);
    assert.equal(place.json.place.location.address, 'الرياض');
    assert.ok(Number.isFinite(place.json.place.location.lat));
    const buy = await request(port, 'POST', '/cart/items', {
      catalogItemId: itemId, quantity: 1, clientMutationId: 'restock',
    }, 'tok-buyer-1');
    assert.equal(buy.status, 200);
    assert.equal(buy.json.items[0].catalogItemId, itemId);
    const hidden = await request(port, 'PATCH', `/catalog/items/${itemId}`, {
      description: 'بدون لمس المخزون',
      status: 'inactive',
    }, 'tok-seller-1');
    assert.equal(hidden.status, 200);
    const after = await admin.query(
      'SELECT stock_quantity FROM commerce_catalog_items WHERE id = $1',
      [itemId],
    );
    assert.equal(Number(after.rows[0].stock_quantity), 5);
    const publicList = await request(port, 'GET', '/catalog/items?category=supplies', null, 'tok-buyer-1');
    assert.equal((publicList.json || []).some((item) => item.id === itemId), false);
    const gone = await request(port, 'GET', `/geo/places/place_equipment_catalog_${itemId}`);
    assert.equal(gone.status, 404);
    const blocked = await request(port, 'POST', '/cart/items', {
      catalogItemId: itemId, quantity: 1, clientMutationId: 'after-hide',
    }, 'tok-buyer-1');
    assert.equal(blocked.status, 400);
  } finally {
    await closeAll(admin, [server], [runtime]);
  }
});

test('one durable notification survives save failure, restart, and concurrent delivery', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const { startServer } = require('../bootstrap/startServer');
  await admin.upsertCatalog({
    id: 'item-1', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'لجام', price: 80, stockQuantity: 5, inStock: true, images: [],
  });
  await admin.writeCart({
    userId: 'buyer-1',
    items: [{ catalogItemId: 'item-1', quantity: 1, snapshot: { price: 80, sellerId: 'seller-1', name: 'لجام' } }],
  });
  const failing = createApp(appOptions());
  seedPeople(failing);
  failing.commerceStore.setFault('outbox-before-durable');
  const failingServer = await listen(failing.app);
  const port = failingServer.address().port;
  try {
    const checkout = await request(port, 'POST', '/orders/checkout', {
      idempotencyKey: 'note-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    }, 'tok-buyer-1');
    assert.equal(checkout.status, 201);
    assert.equal(checkout.json.orders.length, 1);
    const notes = await admin.query('SELECT COUNT(*)::int AS n FROM commerce_notifications');
    assert.equal(notes.rows[0].n, 0);
    const pending = await admin.query(
      'SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE delivered_at IS NULL',
    );
    assert.equal(pending.rows[0].n, 1);
    assert.equal(await admin.stockOf('item-1'), 4);
    const left = openCommerceStore(url);
    const right = openCommerceStore(url);
    await Promise.all([left.drainOutbox(), right.drainOutbox()]);
    await left.close();
    await right.close();
    const once = await admin.query('SELECT event_id, user_id FROM commerce_notifications');
    assert.equal(once.rows.length, 1);
    assert.equal(once.rows[0].user_id, 'seller-1');
    const recovered = createApp(appOptions());
    seedPeople(recovered);
    const handle = startServer(recovered);
    await handle.whenListening;
    await handle.shutdown();
    const still = await admin.query('SELECT COUNT(*)::int AS n FROM commerce_notifications');
    assert.equal(still.rows[0].n, 1);
    const reader = createApp(appOptions());
    seedPeople(reader);
    const readerServer = await listen(reader.app);
    const messages = await request(readerServer.address().port, 'GET', '/messages', null, 'tok-seller-1');
    assert.equal(messages.status, 200);
    const orderNotes = (messages.json || []).filter((msg) => msg.meta && msg.meta.orderId);
    assert.equal(orderNotes.length, 1);
    await new Promise((resolve) => readerServer.close(resolve));
    await reader.commerceStore.close();
  } finally {
    if (failingServer.listening) await new Promise((resolve) => failingServer.close(resolve));
    await failing.commerceStore.close();
    await admin.close();
  }
});
