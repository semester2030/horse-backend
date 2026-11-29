'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('http');
const { createSessionGuards } = require('./session_guard');

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, path, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method: 'GET',
        headers: token ? { authorization: `Bearer ${token}` } : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString();
          let body = raw;
          try { body = JSON.parse(raw); } catch (_) { /* */ }
          resolve({ status: res.statusCode, body });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

test('session guard: missing token, unknown token, and other-user ownership', async () => {
  const store = {
    accessTokens: new Map([['tok-1', { userId: 'u1' }]]),
    users: new Map([['u1', { id: 'u1' }]]),
  };
  const guards = createSessionGuards({
    getStore: () => store,
    migrateUser: (raw) => ({ ...raw, migrated: true }),
  });
  const app = express();
  app.get(
    '/mine/:userId',
    guards.auth,
    guards.requireSessionUser,
    guards.requireResourceOwner('userId', {
      code: 'FAVORITES_IDOR',
      message: 'غير مسموح بالوصول لمفضلات مستخدم آخر',
    }),
    (req, res) => res.json({ userId: req.authUserId, migrated: req.authUser.migrated }),
  );
  const server = await listen(app);
  const port = server.address().port;
  const missing = await request(port, '/mine/u1');
  assert.equal(missing.status, 401);
  const bad = await request(port, '/mine/u1', 'nope');
  assert.equal(bad.status, 401);
  const other = await request(port, '/mine/u2', 'tok-1');
  assert.equal(other.status, 403);
  assert.equal(other.body.code, 'FAVORITES_IDOR');
  const ok = await request(port, '/mine/u1', 'tok-1');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.migrated, true);
  await new Promise((r) => server.close(r));
});
