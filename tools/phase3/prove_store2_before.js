'use strict';

/**
 * LIVE-POSTGRES before-fix reproduction. Not part of the pass suite.
 * Prints one JSON object. Does not drop databases.
 */
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { assertIsolatedTestDatabase } = require('../../src/storage/isolated_database');
const { openCommerceStore } = require('../../src/storage/commerce_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL;
if (!url || assertIsolatedTestDatabase(url).database !== 'nomas_p3_store_isolated') {
  console.log(JSON.stringify({ label: 'LIVE-POSTGRES', skipped: true, reason: 'COMMERCE_TEST_DATABASE_URL' }));
  process.exit(0);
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
          authorization: `Bearer ${token}`,
          ...(payload
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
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

function seedUsers(runtime, ids) {
  for (const id of ids) {
    runtime.store.users.set(id, { id, name: id, phone: '+966500000099', accountRole: 'buyer' });
    runtime.store.accessTokens.set(`tok-${id}`, { userId: id });
  }
  runtime.store.users.set('seller-1', {
    id: 'seller-1',
    name: 'بائع',
    phone: '+966500000088',
    accountRole: 'seller',
  });
  runtime.store.accessTokens.set('tok-seller-1', { userId: 'seller-1' });
}

async function main() {
  const { createApp } = require('../../index.js');
  const admin = openCommerceStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.migrate();
  const out = { label: 'LIVE-POSTGRES', phase: 'BEFORE_FIX' };

  await admin.upsertCatalog({
    id: 'item-1',
    sellerId: 'seller-1',
    category: 'supplies',
    status: 'active',
    name: 'لجام',
    description: 'قديم',
    price: 80,
    stockQuantity: 5,
    images: [],
  });
  await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });

  const appA = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'p3b-a-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    commerceDatabaseUrl: url,
    beforePersist() {
      const err = new Error('ENOSPC');
      err.code = 'ENOSPC';
      throw err;
    },
  });
  seedUsers(appA, ['buyer-1']);
  const serverA = await listen(appA.app);
  const failed = await request(serverA.address().port, 'POST', '/orders/checkout', {
    idempotencyKey: 'before-aux',
    paymentMethod: 'cash',
    shippingAddress: { city: 'الرياض' },
  }, 'tok-buyer-1');
  out.auxiliaryAfterCommit = {
    httpStatus: failed.status,
    stock: await admin.stockOf('item-1'),
    orders: (await admin.query('SELECT COUNT(*)::int AS n FROM commerce_orders')).rows[0].n,
  };
  await new Promise((r) => serverA.close(r));
  await appA.closeCommerce();

  await admin.query('DELETE FROM commerce_orders');
  await admin.query('DELETE FROM commerce_checkout_attempts');
  await admin.query('UPDATE commerce_catalog_items SET stock_quantity = 5 WHERE id = $1', ['item-1']);
  await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });

  const stale = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'p3b-stale-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    commerceDatabaseUrl: url,
  });
  const seller = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'p3b-seller-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    commerceDatabaseUrl: url,
  });
  seedUsers(stale, ['buyer-1']);
  seedUsers(seller, ['buyer-1']);
  const staleHttp = await listen(stale.app);
  const sellerHttp = await listen(seller.app);
  await request(stale.address ? staleHttp.address().port : staleHttp.address().port, 'GET', '/catalog/items/item-1', null, 'tok-seller-1');
  const bought = await request(sellerHttp.address().port, 'POST', '/orders/checkout', {
    idempotencyKey: 'before-sale',
    paymentMethod: 'cash',
    shippingAddress: { city: 'الرياض' },
  }, 'tok-buyer-1');
  const patched = await request(staleHttp.address().port, 'PATCH', '/catalog/items/item-1', {
    description: 'وصف جديد',
  }, 'tok-seller-1');
  out.staleCatalog = {
    checkout: bought.status,
    patch: patched.status,
    patchStock: patched.json && patched.json.stockQuantity,
    dbStock: await admin.stockOf('item-1'),
  };
  await new Promise((r) => staleHttp.close(r));
  await new Promise((r) => sellerHttp.close(r));
  await stale.closeCommerce();
  await seller.closeCommerce();

  await admin.query('DELETE FROM commerce_orders');
  await admin.query('DELETE FROM commerce_checkout_attempts');
  await admin.query('UPDATE commerce_catalog_items SET stock_quantity = 5 WHERE id = $1', ['item-1']);
  await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
  const c1 = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'p3b-c1-')),
    loadFromDisk: false, rebuildGeo: false, persistGeo: false, seedAdmin: false,
    commerceDatabaseUrl: url,
  });
  const c2 = createApp({
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'p3b-c2-')),
    loadFromDisk: false, rebuildGeo: false, persistGeo: false, seedAdmin: false,
    commerceDatabaseUrl: url,
  });
  seedUsers(c1, ['buyer-1']);
  seedUsers(c2, ['buyer-1']);
  const h1 = await listen(c1.app);
  const h2 = await listen(c2.app);
  const order = await request(h1.address().port, 'POST', '/orders/checkout', {
    idempotencyKey: 'before-cancel',
    paymentMethod: 'cash',
    shippingAddress: { city: 'الرياض' },
  }, 'tok-buyer-1');
  const orderId = order.json && order.json.orders && order.json.orders[0] && order.json.orders[0].id;
  const [a, b] = await Promise.all([
    request(h1.address().port, 'PATCH', `/orders/${orderId}`, { status: 'cancelled' }, 'tok-buyer-1'),
    request(h2.address().port, 'PATCH', `/orders/${orderId}`, { status: 'cancelled' }, 'tok-buyer-1'),
  ]);
  out.doubleCancel = {
    checkout: order.status,
    statuses: [a.status, b.status],
    dbStock: await admin.stockOf('item-1'),
  };
  await new Promise((r) => h1.close(r));
  await new Promise((r) => h2.close(r));
  await c1.closeCommerce();
  await c2.closeCommerce();
  await admin.close();
  console.log(JSON.stringify(out));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
