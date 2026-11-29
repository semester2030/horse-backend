'use strict';

/**
 * LIVE-POSTGRES. Not a double.
 * Refuses any database other than nomas_p3_store_isolated before connecting.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openCommerceStore } = require('./commerce_repository');
const { findBinary, clientArgs } = require('./pg_tools');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function product() {
  return {
    id: 'item-1',
    sellerId: 'seller-1',
    category: 'supplies',
    status: 'active',
    inStock: true,
    name: 'لجام',
    price: 80,
    stockQuantity: 5,
    images: [],
  };
}

async function freshStore() {
  const store = openCommerceStore(url);
  await store.ready();
  await store.rollbackMigrations();
  const applied = await store.migrate();
  assert.deepEqual(applied, [
    '001_commerce_checkout',
    '002_commerce_consistency',
    '003_commerce_cart_notify',
  ]);
  const again = await store.migrate();
  assert.deepEqual(again, []);
  return store;
}

async function seed(store, quantity) {
  const item = product();
  item.stockQuantity = quantity;
  await store.upsertCatalog(item);
  await store.writeCart({
    userId: 'buyer-1',
    items: [{ catalogItemId: 'item-1', quantity: 1 }],
  });
}

test('fresh schema, upgrade, rollback, and restore', { skip: !live }, async () => {
  const store = await freshStore();
  try {
    await seed(store, 5);
    const first = await store.checkout({
      userId: 'buyer-1',
      idempotencyKey: 'schema-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
      customerName: 'مشتري',
    });
    assert.equal(first.status, 201);
    const dump = path.join(os.tmpdir(), `nomas-p3-${process.pid}.sql`);
    const conn = clientArgs(url);
    execFileSync(
      findBinary('pg_dump'),
      [
        ...conn.args,
        '--no-owner',
        '--no-privileges',
        '-t', 'commerce_catalog_items',
        '-t', 'commerce_carts',
        '-t', 'commerce_orders',
        '-t', 'commerce_checkout_attempts',
        '-t', 'commerce_outbox',
        '-t', 'commerce_cart_mutations',
        '-t', 'commerce_notifications',
        '-t', 'commerce_schema_migrations',
        '-f', dump,
      ],
      { stdio: 'pipe', env: conn.env },
    );
    await store.rollbackMigrations();
    const gone = await store.query("SELECT to_regclass('public.commerce_orders') AS name");
    assert.equal(gone.rows[0].name, null);
    execFileSync(
      findBinary('psql'),
      [...conn.args, '-v', 'ON_ERROR_STOP=1', '-f', dump],
      { stdio: 'pipe', env: conn.env },
    );
    fs.unlinkSync(dump);
    const orders = await store.query('SELECT id FROM commerce_orders');
    assert.equal(orders.rows.length, 1);
    assert.equal(await store.stockOf('item-1'), 4);
    const replay = await store.checkout({
      userId: 'buyer-1',
      idempotencyKey: 'schema-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.replay, true);
    assert.equal(replay.orders[0].id, first.orders[0].id);
    assert.equal(await store.stockOf('item-1'), 4);
  } finally {
    await store.close();
  }
});

test('same content replays, different content is rejected, fault rolls back', { skip: !live }, async () => {
  const store = await freshStore();
  try {
    await seed(store, 5);
    store.setFault('checkout-before-commit');
    const failed = await store.checkout({
      userId: 'buyer-1',
      idempotencyKey: 'fault-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    });
    assert.equal(failed.status, 503);
    assert.equal(await store.stockOf('item-1'), 5);
    const count = await store.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    assert.equal(count.rows[0].n, 0);
    store.setFault(null);
    const created = await store.checkout({
      userId: 'buyer-1',
      idempotencyKey: 'fault-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    });
    assert.equal(created.status, 201);
    const mismatch = await store.checkout({
      userId: 'buyer-1',
      idempotencyKey: 'fault-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'جدة' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
    assert.equal(await store.stockOf('item-1'), 4);
    const orders = await store.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    assert.equal(orders.rows[0].n, 1);
  } finally {
    await store.close();
  }
});

test('concurrent checkout debits stock once', { skip: !live }, async () => {
  const store = await freshStore();
  try {
    await seed(store, 1);
    const body = {
      userId: 'buyer-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    };
    const [a, b] = await Promise.all([
      store.checkout({ ...body, idempotencyKey: 'race-a' }),
      store.checkout({ ...body, idempotencyKey: 'race-b' }),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [201, 400]);
    assert.equal(await store.stockOf('item-1'), 0);
    const orders = await store.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    assert.equal(orders.rows[0].n, 1);
  } finally {
    await store.close();
  }
});

test('restart and a second app instance see the same order', { skip: !live }, async () => {
  const first = await freshStore();
  let second;
  let httpA;
  let httpB;
  let appA;
  let appB;
  let closedFirst = false;
  try {
    await seed(first, 5);
    const { createApp } = require('../../index.js');
    appA = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3-a-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      commerceDatabaseUrl: url,
    });
    appB = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3-b-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      commerceDatabaseUrl: url,
    });
    for (const runtime of [appA, appB]) {
      runtime.store.users.set('buyer-1', { id: 'buyer-1', name: 'مشتري', phone: '+966500000001' });
      runtime.store.accessTokens.set('tok-b1', { userId: 'buyer-1' });
    }
    httpA = http.createServer(appA.app);
    httpB = http.createServer(appB.app);
    await new Promise((resolve) => httpA.listen(0, '127.0.0.1', resolve));
    await new Promise((resolve) => httpB.listen(0, '127.0.0.1', resolve));
    const created = await postCheckout(httpA.address().port, 'shared-1', { city: 'الرياض' });
    assert.equal(created.status, 201);
    await first.close();
    closedFirst = true;
    second = openCommerceStore(url);
    await second.ready();
    assert.equal(await second.stockOf('item-1'), 4);
    const replay = await postCheckout(httpB.address().port, 'shared-1', { city: 'الرياض' });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replay, true);
    assert.equal(replay.json.orders[0].id, created.json.orders[0].id);
    assert.equal(await second.stockOf('item-1'), 4);
    const listed = await getOrders(httpB.address().port);
    assert.equal(listed.status, 200);
    assert.equal(listed.json.length, 1);
  } finally {
    if (httpA) await new Promise((resolve) => httpA.close(resolve));
    if (httpB) await new Promise((resolve) => httpB.close(resolve));
    if (appA) await appA.closeCommerce();
    if (appB) await appB.closeCommerce();
    if (second) await second.close();
    if (!closedFirst) await first.close();
  }
});

function postCheckout(port, key, shippingAddress) {
  const payload = JSON.stringify({
    idempotencyKey: key,
    paymentMethod: 'cash',
    shippingAddress,
  });
  return request(port, 'POST', '/orders/checkout', payload);
}

function getOrders(port) {
  return request(port, 'GET', '/orders', null);
}

function request(port, method, reqPath, payload) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: reqPath,
        method,
        headers: {
          authorization: 'Bearer tok-b1',
          ...(payload
            ? {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              }
            : {}),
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
    if (payload) req.end(payload);
    else req.end();
  });
}
