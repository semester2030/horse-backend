'use strict';

/**
 * Commerce HTTP proof on nomas_p3_store_isolated after the checkout command moved.
 * A second commerce connection reads the order and stock. Test rows are deleted.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Client } = require('pg');
const { openCommerceStore } = require('../../src/storage/commerce_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated?application_name=p4rc4c&sslmode=disable&connect_timeout=3';

function request(port, { method = 'GET', path: p, token, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: p,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed = raw;
        try { parsed = JSON.parse(raw); } catch (_) { /* text */ }
        resolve({ status: res.statusCode, body: parsed });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('checkout and order status commit through HTTP on the isolated commerce database', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc4-commerce-'));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
    commerceDatabaseUrl: URL,
  });
  const now = new Date().toISOString();
  const stamp = Date.now();
  const seller = `p4rc4-shop-${stamp}`;
  const buyer = `p4rc4-cust-${stamp}`;
  const stranger = `p4rc4-other-${stamp}`;
  runtime.store.users.set(seller, {
    id: seller, name: 'بائع أدوات', phone: '+966500000185',
    accountRole: 'supplies_merchant', verificationStatus: 'approved', active: true,
  });
  runtime.store.users.set(buyer, {
    id: buyer, name: 'مشتري', phone: '+966500000186', accountRole: 'buyer', active: true,
  });
  runtime.store.users.set(stranger, {
    id: stranger, name: 'غريب', phone: '+966500000187', accountRole: 'buyer', active: true,
  });
  for (const id of [seller, buyer, stranger]) {
    runtime.store.accessTokens.set(`tok-${id}`, { userId: id, issuedAt: now });
  }
  const server = http.createServer(runtime.app);
  const reader = openCommerceStore(URL);
  const created = { itemId: null, orderId: null, key: `rc4-checkout-${stamp}` };
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const item = await request(port, {
      method: 'POST', path: '/catalog/items', token: `tok-${seller}`,
      body: { category: 'supplies', name: 'حبل RC4', price: 25, currency: 'SAR', stockQuantity: 5 },
    });
    assert.equal(item.status, 201, JSON.stringify(item.body));
    created.itemId = item.body.id;
    let product = await reader.getCatalogItem(created.itemId);
    assert.equal(Number(product.stockQuantity), 5);

    const empty = await request(port, {
      method: 'POST', path: '/orders/checkout', token: `tok-${buyer}`,
      body: { paymentMethod: 'cash', shippingAddress: { city: 'الرياض' }, idempotencyKey: created.key },
    });
    assert.equal(empty.status, 400);
    product = await reader.getCatalogItem(created.itemId);
    assert.equal(Number(product.stockQuantity), 5);

    const cart = await request(port, {
      method: 'POST', path: '/cart/items', token: `tok-${buyer}`,
      body: { catalogItemId: created.itemId, quantity: 1 },
    });
    assert.equal(cart.status, 200, JSON.stringify(cart.body));

    const checkout = await request(port, {
      method: 'POST', path: '/orders/checkout', token: `tok-${buyer}`,
      body: { paymentMethod: 'cash', shippingAddress: { city: 'الرياض' }, idempotencyKey: created.key },
    });
    assert.equal(checkout.status, 201, JSON.stringify(checkout.body));
    assert.equal(checkout.body.orders.length, 1);
    created.orderId = checkout.body.orders[0].id;
    let order = await reader.getOrder(created.orderId);
    product = await reader.getCatalogItem(created.itemId);
    assert.equal(order.status, 'placed');
    assert.equal(order.userId, buyer);
    assert.equal(order.sellerId, seller);
    assert.equal(Number(product.stockQuantity), 4);

    const replay = await request(port, {
      method: 'POST', path: '/orders/checkout', token: `tok-${buyer}`,
      body: { paymentMethod: 'cash', shippingAddress: { city: 'الرياض' }, idempotencyKey: created.key },
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.replay, true);
    assert.equal(replay.body.orders.length, 1);
    assert.equal(replay.body.orders[0].id, created.orderId);
    product = await reader.getCatalogItem(created.itemId);
    assert.equal(Number(product.stockQuantity), 4);

    const clash = await request(port, {
      method: 'POST', path: '/orders/checkout', token: `tok-${buyer}`,
      body: { paymentMethod: 'cash', shippingAddress: { city: 'جدة' }, idempotencyKey: created.key },
    });
    assert.equal(clash.status, 409);
    product = await reader.getCatalogItem(created.itemId);
    assert.equal(Number(product.stockQuantity), 4);

    const hidden = await request(port, {
      method: 'PATCH', path: `/orders/${created.orderId}`, token: `tok-${stranger}`,
      body: { status: 'preparing' },
    });
    assert.equal(hidden.status, 403);
    order = await reader.getOrder(created.orderId);
    assert.equal(order.status, 'placed');

    const buyerStatus = await request(port, {
      method: 'PATCH', path: `/orders/${created.orderId}`, token: `tok-${buyer}`,
      body: { status: 'preparing' },
    });
    assert.equal(buyerStatus.status, 400);
    order = await reader.getOrder(created.orderId);
    assert.equal(order.status, 'placed');

    const sellerStatus = await request(port, {
      method: 'PATCH', path: `/orders/${created.orderId}`, token: `tok-${seller}`,
      body: { status: 'preparing' },
    });
    assert.equal(sellerStatus.status, 200, JSON.stringify(sellerStatus.body));
    order = await reader.getOrder(created.orderId);
    assert.equal(order.status, 'preparing');
    product = await reader.getCatalogItem(created.itemId);
    assert.equal(Number(product.stockQuantity), 4);
  } finally {
    const client = new Client({ connectionString: URL });
    await client.connect();
    try {
      if (created.orderId) await client.query('DELETE FROM commerce_orders WHERE id = $1', [created.orderId]);
      await client.query('DELETE FROM commerce_checkout_attempts WHERE user_id = $1 AND idempotency_key = $2', [buyer, created.key]);
      await client.query('DELETE FROM commerce_carts WHERE user_id = $1', [buyer]);
      if (created.itemId) await client.query('DELETE FROM commerce_catalog_items WHERE id = $1', [created.itemId]);
      if (created.orderId) {
        await client.query('DELETE FROM commerce_outbox WHERE payload::text LIKE $1', [`%${created.orderId}%`]);
      }
    } finally {
      await client.end();
    }
    await reader.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
