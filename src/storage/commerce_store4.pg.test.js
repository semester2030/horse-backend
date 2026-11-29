'use strict';

/**
 * LIVE-POSTGRES. Not a double.
 * HTTP proof for P3_STORE_4 on nomas_p3_store_isolated only.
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
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3s4-')),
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
    id: 'buyer-1', name: 'مشتري', phone: '+966500000001', accountRole: 'buyer',
  });
  runtime.store.accessTokens.set('tok-buyer-1', { userId: 'buyer-1' });
  runtime.store.users.set('seller-1', {
    id: 'seller-1', name: 'بائع', phone: '+966500000088',
    accountRole: 'supplies_merchant', verificationStatus: 'approved',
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

function barrier(count) {
  let arrived = 0;
  const waiters = [];
  return function enter() {
    arrived += 1;
    if (arrived >= count) {
      const pending = waiters.splice(0);
      for (const resolve of pending) resolve();
      return Promise.resolve();
    }
    return new Promise((resolve) => waiters.push(resolve));
  };
}

function armWrite(store, enter, seen) {
  const original = store.writeCart.bind(store);
  store.writeCart = async (cart, options) => {
    seen.push(options && options.mutation ? options.mutation.id : null);
    await enter();
    return original(cart, options);
  };
}

async function quantities(admin) {
  const row = await admin.query('SELECT items FROM commerce_carts WHERE user_id = $1', ['buyer-1']);
  const items = row.rows[0] && Array.isArray(row.rows[0].items) ? row.rows[0].items : [];
  const qty = {};
  for (const line of items) qty[line.catalogItemId] = line.quantity;
  const keys = await admin.query(
    'SELECT mutation_id, catalog_item_id, quantity FROM commerce_cart_mutations WHERE user_id = $1 ORDER BY mutation_id',
    ['buyer-1'],
  );
  return { qty, keys: keys.rows };
}

test('a catalog read failure returns 503 and the next request succeeds', { skip: !live }, async () => {
  const child = spawn(process.execPath, ['-e', `
    const http = require('http');
    const { createApp } = require('./index.js');
    const url = process.env.COMMERCE_TEST_DATABASE_URL;
    const runtime = createApp({
      dataDir: require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'nomas-p3s4-child-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      enableMdns: false,
      commerceDatabaseUrl: url,
    });
    runtime.store.users.set('buyer-1', { id: 'buyer-1', accountRole: 'buyer' });
    runtime.store.accessTokens.set('tok-buyer-1', { userId: 'buyer-1' });
    runtime.commerceStore.rollbackMigrations()
      .then(() => runtime.commerceStore.migrate())
      .then(() => runtime.commerceStore.upsertCatalog({
        id: 'item-1', sellerId: 'seller-1', category: 'supplies', status: 'active',
        name: 'لجام', price: 80, stockQuantity: 5, inStock: true, images: [],
      }))
      .then(() => new Promise((resolve) => {
      const server = http.createServer(runtime.app);
      server.listen(0, '127.0.0.1', () => resolve(server));
    })).then(async (server) => {
      function call(fault) {
        runtime.commerceStore.setFault(fault);
        const body = JSON.stringify({ catalogItemId: 'item-1', quantity: 1, clientMutationId: fault ? 'm-fail' : 'm-ok' });
        return new Promise((resolve, reject) => {
          const req = http.request({
            hostname: '127.0.0.1',
            port: server.address().port,
            path: '/cart/items',
            method: 'POST',
            headers: {
              authorization: 'Bearer tok-buyer-1',
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
            },
          }, (res) => {
            res.resume();
            res.on('end', () => resolve(res.statusCode));
          });
          req.on('error', reject);
          req.end(body);
        });
      }
      const failed = await call('catalog-read-fail');
      const next = await call(null);
      const keys = await runtime.commerceStore.query(
        'SELECT mutation_id FROM commerce_cart_mutations WHERE user_id = $1 ORDER BY mutation_id',
        ['buyer-1'],
      );
      console.log('RESULT ' + JSON.stringify({
        failed, next, keys: keys.rows.map((row) => row.mutation_id), alive: true,
      }));
      server.close(() => runtime.commerceStore.close().then(() => process.exit(0)));
    }).catch((err) => {
      console.error(err);
      process.exit(1);
    });
  `], {
    cwd: backend,
    env: { ...process.env, COMMERCE_TEST_DATABASE_URL: url },
  });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0, out);
  assert.equal(out.includes('Unhandled'), false, out);
  const line = out.split('\n').find((row) => row.startsWith('RESULT '));
  const result = JSON.parse(line.slice('RESULT '.length));
  assert.equal(result.failed, 503);
  assert.equal(result.next, 200);
  assert.equal(result.alive, true);
  assert.deepEqual(result.keys, ['m-ok']);
});

async function racePair(admin, runtimes, ports) {
  const seen = [];
  const enter = barrier(2);
  for (const runtime of runtimes) armWrite(runtime.commerceStore, enter, seen);
  const [a, b] = await Promise.all([
    request(ports[0], 'POST', '/cart/items', {
      catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-1',
    }, 'tok-buyer-1'),
    request(ports[1], 'POST', '/cart/items', {
      catalogItemId: 'item-2', quantity: 1, clientMutationId: 'm-2',
    }, 'tok-buyer-1'),
  ]);
  assert.deepEqual(seen.slice().sort(), ['m-1', 'm-2']);
  const statuses = [a.status, b.status].sort();
  assert.deepEqual(statuses, [200, 409]);
  const loser = a.status === 409 ? { port: ports[0], body: { catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-1' } }
    : { port: ports[1], body: { catalogItemId: 'item-2', quantity: 1, clientMutationId: 'm-2' } };
  const retry = await request(loser.port, 'POST', '/cart/items', loser.body, 'tok-buyer-1');
  assert.equal(retry.status, 200);
  const again1 = await request(ports[0], 'POST', '/cart/items', {
    catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-1',
  }, 'tok-buyer-1');
  const again2 = await request(ports[1], 'POST', '/cart/items', {
    catalogItemId: 'item-2', quantity: 1, clientMutationId: 'm-2',
  }, 'tok-buyer-1');
  assert.equal(again1.status, 200);
  assert.equal(again2.status, 200);
  const saved = await quantities(admin);
  assert.equal(saved.qty['item-1'], 1);
  assert.equal(saved.qty['item-2'], 1);
  assert.deepEqual(saved.keys.map((row) => row.mutation_id), ['m-1', 'm-2']);
}

test('one process keeps each cart mutation with its own request', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  seedPeople(runtime);
  await admin.upsertCatalog({
    id: 'item-1', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'لجام', price: 80, stockQuantity: 5, inStock: true, images: [],
  });
  await admin.upsertCatalog({
    id: 'item-2', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'سرج', price: 90, stockQuantity: 5, inStock: true, images: [],
  });
  const server = await listen(runtime.app);
  try {
    await racePair(admin, [runtime], [server.address().port, server.address().port]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.commerceStore.close();
    await admin.close();
  }
});

test('two instances keep each cart mutation with its own request', { skip: !live }, async () => {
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
  try {
    await racePair(admin, [left, right], [serverLeft.address().port, serverRight.address().port]);
  } finally {
    await new Promise((resolve) => serverLeft.close(resolve));
    await new Promise((resolve) => serverRight.close(resolve));
    await left.commerceStore.close();
    await right.commerceStore.close();
    await admin.close();
  }
});

test('a deleted product cannot be added or increased from stale memory', { skip: !live }, async () => {
  const admin = await freshAdmin();
  const { createApp } = require('../../index.js');
  const reader = createApp(appOptions());
  const writer = createApp(appOptions());
  seedPeople(reader);
  seedPeople(writer);
  await admin.upsertCatalog({
    id: 'item-1', sellerId: 'seller-1', category: 'supplies', status: 'active',
    name: 'لجام', price: 80, stockQuantity: 5, inStock: true, images: [],
  });
  const serverB = await listen(reader.app);
  const serverA = await listen(writer.app);
  const portB = serverB.address().port;
  const portA = serverA.address().port;
  try {
    const seen = await request(portB, 'GET', '/catalog/items/item-1');
    assert.equal(seen.status, 200);
    const added = await request(portB, 'POST', '/cart/items', {
      catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-keep',
    }, 'tok-buyer-1');
    assert.equal(added.status, 200);
    const removed = await request(portA, 'DELETE', '/catalog/items/item-1', null, 'tok-seller-1');
    assert.equal(removed.status, 200);
    const missing = await request(portB, 'GET', '/catalog/items/item-1');
    assert.equal(missing.status, 404);
    const rejectedAdd = await request(portB, 'POST', '/cart/items', {
      catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm-deleted',
    }, 'tok-buyer-1');
    assert.equal(rejectedAdd.status, 400);
    const rejectedQty = await request(portB, 'PATCH', '/cart/items/item-1', { quantity: 2 }, 'tok-buyer-1');
    assert.equal(rejectedQty.status, 400);
    const saved = await quantities(admin);
    assert.equal(saved.qty['item-1'], 1);
    assert.deepEqual(saved.keys.map((row) => row.mutation_id), ['m-keep']);
    const cleared = await request(portB, 'DELETE', '/cart/items/item-1', null, 'tok-buyer-1');
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.json.items, []);
    const after = await admin.query('SELECT items FROM commerce_carts WHERE user_id = $1', ['buyer-1']);
    assert.deepEqual(after.rows[0].items, []);
  } finally {
    await new Promise((resolve) => serverA.close(resolve));
    await new Promise((resolve) => serverB.close(resolve));
    await reader.commerceStore.close();
    await writer.commerceStore.close();
    await admin.close();
  }
});
