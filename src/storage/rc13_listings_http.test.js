'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index');

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(port, method, reqPath, body, headers) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: reqPath, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc13-list-'));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  runtime.store.users.set('owner', {
    id: 'owner', name: 'المالك', accountRole: 'heritage_advertiser', verificationStatus: 'approved',
  });
  runtime.store.users.set('buyer', {
    id: 'buyer', name: 'المشتري', accountRole: 'buyer', verificationStatus: 'approved',
  });
  runtime.store.accessTokens.set('tok-owner', { userId: 'owner' });
  runtime.store.accessTokens.set('tok-buyer', { userId: 'buyer' });
  runtime.store.horses.set('horse-1', {
    id: 'horse-1', title: 'خيل ظاهر', price: 1500, species: 'horse', status: 'active',
    city: 'الرياض', userId: 'owner', sellerId: 'owner',
  });
  return runtime;
}

test('public horse list and detail return the stored listing and reject a missing id', async () => {
  const runtime = boot();
  const server = await listen(runtime.app);
  try {
    const port = server.address().port;
    const list = await request(port, 'GET', '/horses', null, {});
    assert.equal(list.status, 200);
    assert.ok(Array.isArray(list.json));
    assert.equal(list.json.length, 1);
    assert.equal(list.json[0].id, 'horse-1');
    assert.equal(list.json[0].title, 'خيل ظاهر');
    const filtered = await request(port, 'GET', '/horses?city=' + encodeURIComponent('جدة'), null, {});
    assert.equal(filtered.status, 200);
    assert.equal(filtered.json.length, 0);
    const one = await request(port, 'GET', '/horses/horse-1', null, {});
    assert.equal(one.status, 200);
    assert.equal(one.json.price, 1500);
    const missing = await request(port, 'GET', '/horses/missing', null, {});
    assert.equal(missing.status, 404);
  } finally {
    server.close();
    await runtime.closeCommerce();
  }
});

test('horse create and update enforce session, role, ownership, and validation', async () => {
  const runtime = boot();
  const server = await listen(runtime.app);
  try {
    const port = server.address().port;
    const anon = await request(port, 'POST', '/horses', { title: 'جديد', price: 10 }, {});
    assert.equal(anon.status, 401);
    const buyer = await request(port, 'POST', '/horses', { title: 'جديد', price: 10, species: 'horse' }, { authorization: 'Bearer tok-buyer' });
    assert.equal(buyer.status, 403);
    const created = await request(port, 'POST', '/horses', { title: 'إعلان جديد', price: 2200, species: 'horse', city: 'الرياض' }, { authorization: 'Bearer tok-owner' });
    assert.equal(created.status, 201);
    assert.equal(created.json.title, 'إعلان جديد');
    assert.equal(created.json.userId, 'owner');
    const other = await request(port, 'PATCH', `/horses/${created.json.id}`, { title: 'اختراق' }, { authorization: 'Bearer tok-buyer' });
    assert.equal(other.status, 403);
    const missing = await request(port, 'PATCH', '/horses/missing', { title: 'لا يوجد' }, { authorization: 'Bearer tok-owner' });
    assert.equal(missing.status, 404);
    const updated = await request(port, 'PATCH', `/horses/${created.json.id}`, { title: 'بعد التعديل', price: 2300 }, { authorization: 'Bearer tok-owner' });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.title, 'بعد التعديل');
    const listed = await request(port, 'GET', '/horses', null, {});
    assert.ok(listed.json.some((row) => row.id === created.json.id && row.title === 'بعد التعديل'));
  } finally {
    server.close();
    await runtime.closeCommerce();
  }
});

test('favorites stay with their owner and reject another user or a bad body', async () => {
  const runtime = boot();
  const server = await listen(runtime.app);
  try {
    const port = server.address().port;
    const anon = await request(port, 'GET', '/favorites/owner', null, {});
    assert.equal(anon.status, 401);
    const foreign = await request(port, 'GET', '/favorites/owner', null, { authorization: 'Bearer tok-buyer' });
    assert.equal(foreign.status, 403);
    const empty = await request(port, 'GET', '/favorites/owner', null, { authorization: 'Bearer tok-owner' });
    assert.equal(empty.status, 200);
    assert.deepEqual(empty.json.horseIds, []);
    const bad = await request(port, 'POST', '/favorites/owner/items', {}, { authorization: 'Bearer tok-owner' });
    assert.equal(bad.status, 400);
    const added = await request(port, 'POST', '/favorites/owner/items', { horseId: 'horse-1' }, { authorization: 'Bearer tok-owner' });
    assert.equal(added.status, 201);
    assert.deepEqual(added.json.horseIds, ['horse-1']);
    const replaced = await request(port, 'PATCH', '/favorites/owner', { horseIds: [] }, { authorization: 'Bearer tok-owner' });
    assert.equal(replaced.status, 200);
    assert.deepEqual(replaced.json.horseIds, []);
    const removed = await request(port, 'DELETE', '/favorites/owner/items/horse-1', null, { authorization: 'Bearer tok-owner' });
    assert.equal(removed.status, 200);
    const buyerOwn = await request(port, 'GET', '/favorites/buyer', null, { authorization: 'Bearer tok-buyer' });
    assert.equal(buyerOwn.status, 200);
    assert.deepEqual(buyerOwn.json.horseIds, []);
  } finally {
    server.close();
    await runtime.closeCommerce();
  }
});
