'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const express = require('express');
const { registerCartRoutes } = require('./registerCartRoutes');

function makeCtx() {
  const product = {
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
  const store = {
    carts: new Map(),
    cartMutations: new Map(),
    catalogItems: new Map([[product.id, product]]),
    accessTokens: new Map([['tok-buyer', { userId: 'buyer-1' }]]),
    users: new Map([['buyer-1', { id: 'buyer-1' }]]),
  };
  const saves = [];
  const auth = (req, res, next) => {
    const h = req.headers.authorization;
    req.token = h && h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!req.token) return res.status(401).json({ message: 'المصادقة مطلوبة' });
    next();
  };
  const requireSessionUser = (req, res, next) => {
    const entry = store.accessTokens.get(req.token);
    if (!entry) return res.status(401).json({ message: 'توكن الجلسة غير معروف' });
    req.authUserId = entry.userId;
    next();
  };
  return {
    store,
    saveStore: () => saves.push(1),
    auth,
    requireSessionUser,
    saves,
  };
}

async function withServer(app, fn) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  try {
    return await fn(port);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function request(port, { method, path, headers, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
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

test('GET /cart without auth → 401', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    const r = await request(port, { method: 'GET', path: '/cart' });
    assert.equal(r.status, 401);
  });
});

test('POST /cart/items success uses cart_intent and saveStore', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    const r = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: { authorization: 'Bearer tok-buyer' },
      body: { catalogItemId: 'item-1', quantity: 1, clientMutationId: 'm1' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].quantity, 1);
    assert.ok(ctx.saves.length >= 1);
  });
});

test('POST /cart/items unknown product → 400', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    const r = await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: { authorization: 'Bearer tok-buyer' },
      body: { catalogItemId: 'nope', quantity: 1 },
    });
    assert.equal(r.status, 400);
  });
});

test('GET /cart with auth returns cart', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    const r = await request(port, {
      method: 'GET',
      path: '/cart',
      headers: { authorization: 'Bearer tok-buyer' },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.items.length, 0);
  });
});

test('PATCH /cart/items/:id updates quantity', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: { authorization: 'Bearer tok-buyer' },
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const r = await request(port, {
      method: 'PATCH',
      path: '/cart/items/item-1',
      headers: { authorization: 'Bearer tok-buyer' },
      body: { quantity: 4 },
    });
    assert.equal(r.status, 200);
    assert.equal(r.body.items[0].quantity, 4);
  });
});

test('DELETE /cart/items/:id and DELETE /cart', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: { authorization: 'Bearer tok-buyer' },
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const del = await request(port, {
      method: 'DELETE',
      path: '/cart/items/item-1',
      headers: { authorization: 'Bearer tok-buyer' },
    });
    assert.equal(del.status, 200);
    assert.equal(del.body.items.length, 0);
    await request(port, {
      method: 'POST',
      path: '/cart/items',
      headers: { authorization: 'Bearer tok-buyer' },
      body: { catalogItemId: 'item-1', quantity: 1 },
    });
    const clear = await request(port, {
      method: 'DELETE',
      path: '/cart',
      headers: { authorization: 'Bearer tok-buyer' },
    });
    assert.equal(clear.status, 200);
    assert.equal(clear.body.items.length, 0);
  });
});

test('invalid token → 401', async () => {
  const ctx = makeCtx();
  const app = express();
  app.use(express.json());
  registerCartRoutes(app, ctx);
  await withServer(app, async (port) => {
    const r = await request(port, {
      method: 'GET',
      path: '/cart',
      headers: { authorization: 'Bearer bad' },
    });
    assert.equal(r.status, 401);
  });
});
