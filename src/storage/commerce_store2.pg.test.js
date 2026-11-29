'use strict';

/**
 * LIVE-POSTGRES. Not a double.
 * HTTP proof for P3_STORE_2 on nomas_p3_store_isolated only.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('child_process');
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
const backend = path.join(__dirname, '..', '..');

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s2-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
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

function seedPeople(runtime, ids) {
  for (const id of ids) {
    runtime.store.users.set(id, { id, name: id, phone: '+966500000001', accountRole: 'buyer' });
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

async function freshAdmin() {
  const admin = openCommerceStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.migrate();
  return admin;
}

async function catalog(admin, quantity) {
  await admin.upsertCatalog({
    id: 'item-1',
    sellerId: 'seller-1',
    category: 'supplies',
    status: 'active',
    name: 'لجام',
    description: 'قديم',
    price: 80,
    stockQuantity: quantity,
    images: [],
  });
  await admin.upsertCatalog({
    id: 'item-2',
    sellerId: 'seller-1',
    category: 'supplies',
    status: 'active',
    name: 'سرج',
    description: 'قديم',
    price: 90,
    stockQuantity: 5,
    images: [],
  });
}

test('fail before COMMIT stores nothing', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions({ commerceFault: 'checkout-before-commit' }));
  seedPeople(runtime, ['buyer-1']);
  const server = await listen(runtime.app);
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const response = await request(server.address().port, 'POST', '/orders/checkout', {
      idempotencyKey: 'pre-commit',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    }, 'tok-buyer-1');
    assert.equal(response.status, 503);
    assert.equal(await admin.stockOf('item-1'), 5);
    const orders = await admin.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    assert.equal(orders.rows[0].n, 0);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    await admin.close();
  }
});

test('auxiliary save failure after COMMIT still returns the committed order', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions({
    beforePersist() {
      const err = new Error('ENOSPC');
      err.code = 'ENOSPC';
      throw err;
    },
  }));
  seedPeople(runtime, ['buyer-1']);
  const server = await listen(runtime.app);
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const body = {
      idempotencyKey: 'after-commit',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    };
    const created = await request(server.address().port, 'POST', '/orders/checkout', body, 'tok-buyer-1');
    assert.equal(created.status, 201);
    assert.equal(created.json.orders.length, 1);
    assert.equal(await admin.stockOf('item-1'), 4);
    const outbox = await admin.query('SELECT COUNT(*)::int AS n FROM commerce_outbox');
    assert.equal(outbox.rows[0].n >= 1, true);
    const replay = await request(server.address().port, 'POST', '/orders/checkout', body, 'tok-buyer-1');
    assert.equal(replay.status, 200);
    assert.equal(replay.json.replay, true);
    assert.equal(replay.json.orders[0].id, created.json.orders[0].id);
    assert.equal(await admin.stockOf('item-1'), 4);
    const mismatch = await request(server.address().port, 'POST', '/orders/checkout', {
      ...body,
      shippingAddress: { city: 'جدة' },
    }, 'tok-buyer-1');
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.json.code, 'IDEMPOTENCY_PAYLOAD_MISMATCH');
    assert.equal(await admin.stockOf('item-1'), 4);
    const orders = await admin.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    assert.equal(orders.rows[0].n, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    await admin.close();
  }
});

test('second instance description edit keeps the sold stock', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const seller = createApp(appOptions());
  const buyer = createApp(appOptions());
  seedPeople(seller, ['buyer-1']);
  seedPeople(buyer, ['buyer-1']);
  const sellerHttp = await listen(seller.app);
  const buyerHttp = await listen(buyer.app);
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const seen = await request(sellerHttp.address().port, 'GET', '/catalog/items/item-1', null, 'tok-seller-1');
    assert.equal(seen.status, 200);
    assert.equal(seen.json.stockQuantity, 5);
    const bought = await request(buyerHttp.address().port, 'POST', '/orders/checkout', {
      idempotencyKey: 'sale-then-edit',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    }, 'tok-buyer-1');
    assert.equal(bought.status, 201);
    const patched = await request(sellerHttp.address().port, 'PATCH', '/catalog/items/item-1', {
      description: 'وصف بعد البيع',
    }, 'tok-seller-1');
    assert.equal(patched.status, 200);
    assert.equal(patched.json.description, 'وصف بعد البيع');
    assert.equal(Number(patched.json.stockQuantity), 4);
    assert.equal(await admin.stockOf('item-1'), 4);
    const again = await request(sellerHttp.address().port, 'GET', '/catalog/items/item-1', null, 'tok-seller-1');
    assert.equal(Number(again.json.stockQuantity), 4);
  } finally {
    await new Promise((resolve) => sellerHttp.close(resolve));
    await new Promise((resolve) => buyerHttp.close(resolve));
    await seller.closeCommerce();
    await buyer.closeCommerce();
    await admin.close();
  }
});

test('two concurrent cancels restore stock once', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const first = createApp(appOptions());
  const second = createApp(appOptions());
  seedPeople(first, ['buyer-1']);
  seedPeople(second, ['buyer-1']);
  const httpA = await listen(first.app);
  const httpB = await listen(second.app);
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const order = await request(httpA.address().port, 'POST', '/orders/checkout', {
      idempotencyKey: 'cancel-race',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    }, 'tok-buyer-1');
    assert.equal(order.status, 201);
    const orderId = order.json.orders[0].id;
    assert.equal(await admin.stockOf('item-1'), 4);
    const [a, b] = await Promise.all([
      request(httpA.address().port, 'PATCH', `/orders/${orderId}`, { status: 'cancelled' }, 'tok-buyer-1'),
      request(httpB.address().port, 'PATCH', `/orders/${orderId}`, { status: 'cancelled' }, 'tok-buyer-1'),
    ]);
    assert.equal(a.status, 200);
    assert.equal(b.status, 200);
    assert.equal(await admin.stockOf('item-1'), 5);
    const stored = await admin.getOrder(orderId);
    assert.equal(stored.status, 'cancelled');
    assert.equal(stored.stockDeducted, false);
  } finally {
    await new Promise((resolve) => httpA.close(resolve));
    await new Promise((resolve) => httpB.close(resolve));
    await first.closeCommerce();
    await second.closeCommerce();
    await admin.close();
  }
});

test('cancel does not overwrite a newer preparing update with a second stock restore', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const buyerApp = createApp(appOptions());
  const sellerApp = createApp(appOptions());
  seedPeople(buyerApp, ['buyer-1']);
  seedPeople(sellerApp, ['buyer-1']);
  const buyerHttp = await listen(buyerApp.app);
  const sellerHttp = await listen(sellerApp.app);
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const order = await request(buyerHttp.address().port, 'POST', '/orders/checkout', {
      idempotencyKey: 'cancel-vs-prepare',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    }, 'tok-buyer-1');
    const orderId = order.json.orders[0].id;
    await Promise.all([
      request(sellerHttp.address().port, 'PATCH', `/orders/${orderId}`, { status: 'preparing' }, 'tok-seller-1'),
      request(buyerHttp.address().port, 'PATCH', `/orders/${orderId}`, { status: 'cancelled' }, 'tok-buyer-1'),
    ]);
    const stock = await admin.stockOf('item-1');
    const stored = await admin.getOrder(orderId);
    assert.notEqual(stock, 6);
    if (stored.status === 'cancelled') assert.equal(stock, 5);
    if (stored.status === 'preparing') assert.equal(stock, 4);
    assert.ok(stored.status === 'cancelled' || stored.status === 'preparing');
  } finally {
    await new Promise((resolve) => buyerHttp.close(resolve));
    await new Promise((resolve) => sellerHttp.close(resolve));
    await buyerApp.closeCommerce();
    await sellerApp.closeCommerce();
    await admin.close();
  }
});

test('two buyers compete for the last unit', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const appA = createApp(appOptions());
  const appB = createApp(appOptions());
  seedPeople(appA, ['buyer-1', 'buyer-2']);
  seedPeople(appB, ['buyer-1', 'buyer-2']);
  const httpA = await listen(appA.app);
  const httpB = await listen(appB.app);
  try {
    await catalog(admin, 1);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    await admin.writeCart({ userId: 'buyer-2', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const [a, b] = await Promise.all([
      request(httpA.address().port, 'POST', '/orders/checkout', {
        idempotencyKey: 'last-a',
        paymentMethod: 'cash',
        shippingAddress: { city: 'الرياض' },
      }, 'tok-buyer-1'),
      request(httpB.address().port, 'POST', '/orders/checkout', {
        idempotencyKey: 'last-b',
        paymentMethod: 'cash',
        shippingAddress: { city: 'الرياض' },
      }, 'tok-buyer-2'),
    ]);
    const statuses = [a.status, b.status];
    assert.equal(statuses.filter((status) => status === 201).length, 1);
    const loser = statuses.find((status) => status !== 201);
    assert.ok(loser === 400 || loser === 409);
    assert.equal(await admin.stockOf('item-1'), 0);
    const orders = await admin.query('SELECT COUNT(*)::int AS n FROM commerce_orders');
    assert.equal(orders.rows[0].n, 1);
  } finally {
    await new Promise((resolve) => httpA.close(resolve));
    await new Promise((resolve) => httpB.close(resolve));
    await appA.closeCommerce();
    await appB.closeCommerce();
    await admin.close();
  }
});

test('concurrent cart writes do not drop the accepted update', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const appA = createApp(appOptions());
  const appB = createApp(appOptions());
  seedPeople(appA, ['buyer-1']);
  seedPeople(appB, ['buyer-1']);
  const httpA = await listen(appA.app);
  const httpB = await listen(appB.app);
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [] });
    await request(httpA.address().port, 'GET', '/cart', null, 'tok-buyer-1');
    await request(httpB.address().port, 'GET', '/cart', null, 'tok-buyer-1');
    const [a, b] = await Promise.all([
      request(httpA.address().port, 'POST', '/cart/items', { catalogItemId: 'item-1', quantity: 1 }, 'tok-buyer-1'),
      request(httpB.address().port, 'POST', '/cart/items', { catalogItemId: 'item-2', quantity: 1 }, 'tok-buyer-1'),
    ]);
    const statuses = [a.status, b.status].sort();
    assert.deepEqual(statuses, [200, 409]);
    const winner = a.status === 200 ? a : b;
    const loserPort = a.status === 200 ? httpB.address().port : httpA.address().port;
    const winnerItem = winner.json.items[0].catalogItemId;
    const fresh = await request(loserPort, 'GET', '/cart', null, 'tok-buyer-1');
    assert.equal(fresh.json.items.some((line) => line.catalogItemId === winnerItem), true);
    const other = winnerItem === 'item-1' ? 'item-2' : 'item-1';
    const retry = await request(loserPort, 'POST', '/cart/items', { catalogItemId: other, quantity: 1 }, 'tok-buyer-1');
    assert.equal(retry.status, 200);
    const ids = retry.json.items.map((line) => line.catalogItemId).sort();
    assert.deepEqual(ids, ['item-1', 'item-2']);
    const stored = await admin.readCart('buyer-1');
    assert.deepEqual(stored.items.map((line) => line.catalogItemId).sort(), ['item-1', 'item-2']);
  } finally {
    await new Promise((resolve) => httpA.close(resolve));
    await new Promise((resolve) => httpB.close(resolve));
    await appA.closeCommerce();
    await appB.closeCommerce();
    await admin.close();
  }
});

test('restart keeps orders and stock', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  seedPeople(runtime, ['buyer-1']);
  const server = await listen(runtime.app);
  let orderId;
  try {
    await catalog(admin, 5);
    await admin.writeCart({ userId: 'buyer-1', items: [{ catalogItemId: 'item-1', quantity: 1 }] });
    const created = await request(server.address().port, 'POST', '/orders/checkout', {
      idempotencyKey: 'restart-1',
      paymentMethod: 'cash',
      shippingAddress: { city: 'الرياض' },
    }, 'tok-buyer-1');
    assert.equal(created.status, 201);
    orderId = created.json.orders[0].id;
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
  }
  const restarted = createApp(appOptions());
  seedPeople(restarted, ['buyer-1']);
  const again = await listen(restarted.app);
  try {
    const listed = await request(again.address().port, 'GET', '/orders', null, 'tok-buyer-1');
    assert.equal(listed.status, 200);
    assert.equal(listed.json.some((order) => order.id === orderId), true);
    const item = await request(again.address().port, 'GET', '/catalog/items/item-1', null, 'tok-seller-1');
    assert.equal(Number(item.json.stockQuantity), 4);
    assert.equal(await admin.stockOf('item-1'), 4);
  } finally {
    await new Promise((resolve) => again.close(resolve));
    await restarted.closeCommerce();
    await admin.close();
  }
});

test('shutdown during init and after listen failure closes commerce', { skip: !live }, async () => {
  const { createApp } = require('../../index.js');
  const { startServer } = require('../../src/bootstrap/startServer');
  const early = createApp(appOptions());
  const earlyHandle = startServer(early);
  await earlyHandle.shutdown();
  assert.equal(earlyHandle.getState().commerceCloseCalled, 1);
  assert.equal(early.commerceStore.isClosed(), true);

  const held = createApp(appOptions({ port: 0 }));
  const heldHandle = startServer(held);
  const { port } = await heldHandle.whenListening;
  const blocked = createApp(appOptions({ port }));
  const blockedHandle = startServer(blocked);
  await blockedHandle.whenListening.then(
    () => { throw new Error('listen should fail'); },
    () => {},
  );
  await blockedHandle.shutdown();
  assert.equal(blockedHandle.getState().commerceCloseCalled, 1);
  assert.equal(blocked.commerceStore.isClosed(), true);
  await heldHandle.shutdown();
  assert.equal(held.commerceStore.isClosed(), true);
});

test('shutdown closes the commerce pool and the process exits', { skip: !live }, async () => {
  const child = spawn(process.execPath, ['-e', `
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { createApp } = require('./index.js');
    const { startServer } = require('./src/bootstrap/startServer');
    const runtime = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3-exit-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      port: 0,
      commerceDatabaseUrl: process.env.COMMERCE_DATABASE_URL,
    });
    const handle = startServer(runtime);
    handle.whenListening.then(async () => {
      await handle.shutdown();
      console.log('STATE ' + JSON.stringify(handle.getState()));
    }).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `], {
    cwd: backend,
    env: { ...process.env, COMMERCE_DATABASE_URL: url, ENABLE_AUCTIONS: 'false' },
  });
  const text = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('process did not exit after shutdown'));
    }, 8000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
  assert.equal(text.code, 0);
  assert.match(text.out, /"commerceCloseCalled":1/);
});

test('normal startup refuses a non-isolated commerce URL before listen', { skip: !live }, async () => {
  const child = spawn(process.execPath, ['index.js'], {
    cwd: backend,
    env: {
      ...process.env,
      PORT: '0',
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3-boot-')),
      COMMERCE_DATABASE_URL: 'postgresql://127.0.0.1:5432/customer_data?application_name=test',
      ENABLE_AUCTIONS: 'false',
    },
  });
  const text = await new Promise((resolve) => {
    let out = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, out });
    }, 5000);
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { out += chunk; });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
  assert.notEqual(text.code, 0);
  assert.equal(text.out.includes('يعمل على'), false);
});
