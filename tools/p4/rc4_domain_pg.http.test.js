'use strict';

/**
 * Domain HTTP proof on nomas_p3_store_isolated.
 * Reads use a second pool. Rows created here are deleted. The database is not dropped.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { openDomainStore } = require('../../src/storage/domain_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated?application_name=p4rc4d&sslmode=disable&connect_timeout=3';

function request(port, { method = 'GET', path: p, token, body, headers }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: p,
      method,
      headers: {
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(headers || {}),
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

test('service and booking changes commit through HTTP on the isolated domain database', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc4-domain-'));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: URL,
  });
  const now = new Date().toISOString();
  const stamp = Date.now();
  const seller = `p4rc4-seller-${stamp}`;
  const buyer = `p4rc4-buyer-${stamp}`;
  const stranger = `p4rc4-stranger-${stamp}`;
  for (const [id, role] of [[seller, 'heritage_advertiser'], [buyer, 'buyer'], [stranger, 'buyer']]) {
    runtime.store.users.set(id, {
      id, name: id, phone: '+966500000184', accountRole: role, allowedSpecies: ['horse'], active: true,
    });
    runtime.store.accessTokens.set(`tok-${id}`, { userId: id, issuedAt: now });
  }
  const server = http.createServer(runtime.app);
  const reader = openDomainStore(URL);
  const created = { serviceId: null, bookingId: null, requestId: null, idem: `rc4-book-${stamp}` };
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const service = await request(port, {
      method: 'POST', path: '/services', token: `tok-${seller}`,
      body: { type: 'training', name: 'تدريب RC4' },
    });
    assert.equal(service.status, 201, JSON.stringify(service.body));
    created.serviceId = service.body.id;
    let row = await reader.getDoc('services', created.serviceId);
    assert.equal(row.payload.name, 'تدريب RC4');
    assert.equal(row.payload.providerId, seller);

    const denied = await request(port, {
      method: 'PATCH', path: `/services/${created.serviceId}`, token: `tok-${stranger}`,
      body: { name: 'مرفوض' },
    });
    assert.equal(denied.status, 403);
    row = await reader.getDoc('services', created.serviceId);
    assert.equal(row.payload.name, 'تدريب RC4');

    const renamed = await request(port, {
      method: 'PATCH', path: `/services/${created.serviceId}`, token: `tok-${seller}`,
      body: { name: 'تدريب RC4 محدّث' },
    });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
    row = await reader.getDoc('services', created.serviceId);
    assert.equal(row.payload.name, 'تدريب RC4 محدّث');

    const booking = await request(port, {
      method: 'POST', path: '/bookings', token: `tok-${buyer}`,
      headers: { 'idempotency-key': created.idem },
      body: { type: 'training', serviceId: created.serviceId },
    });
    assert.equal(booking.status, 201, JSON.stringify(booking.body));
    created.bookingId = booking.body.id;
    row = await reader.getDoc('bookings', created.bookingId);
    assert.equal(row.payload.status, 'pending');
    assert.equal(row.payload.userId, buyer);

    const replay = await request(port, {
      method: 'POST', path: '/bookings', token: `tok-${buyer}`,
      headers: { 'idempotency-key': created.idem },
      body: { type: 'training', serviceId: created.serviceId },
    });
    assert.equal(replay.status, 200, JSON.stringify(replay.body));
    assert.equal(replay.body.id, created.bookingId);

    const clash = await request(port, {
      method: 'POST', path: '/bookings', token: `tok-${buyer}`,
      headers: { 'idempotency-key': created.idem },
      body: { type: 'training', serviceId: 'other-service' },
    });
    assert.equal(clash.status, 409);
    row = await reader.getDoc('bookings', created.bookingId);
    assert.equal(row.payload.serviceId, created.serviceId);

    const blocked = await request(port, {
      method: 'DELETE', path: `/services/${created.serviceId}`, token: `tok-${seller}`,
    });
    assert.equal(blocked.status, 409);
    assert.ok(await reader.getDoc('services', created.serviceId));

    const strangerCancel = await request(port, {
      method: 'PATCH', path: `/bookings/${created.bookingId}`, token: `tok-${stranger}`,
      body: { status: 'cancelled' },
    });
    assert.equal(strangerCancel.status, 403);
    row = await reader.getDoc('bookings', created.bookingId);
    assert.equal(row.payload.status, 'pending');

    const cancel = await request(port, {
      method: 'PATCH', path: `/bookings/${created.bookingId}`, token: `tok-${buyer}`,
      body: { status: 'cancelled' },
    });
    assert.equal(cancel.status, 200, JSON.stringify(cancel.body));
    row = await reader.getDoc('bookings', created.bookingId);
    assert.equal(row.payload.status, 'cancelled');

    const removed = await request(port, {
      method: 'DELETE', path: `/services/${created.serviceId}`, token: `tok-${seller}`,
    });
    assert.equal(removed.status, 200);
    assert.equal(await reader.getDoc('services', created.serviceId), null);

    const transport = await request(port, {
      method: 'POST', path: '/transport-requests', token: `tok-${buyer}`,
      body: {
        animalType: 'horse', animalCount: 1, idempotencyKey: `rc4-tr-${stamp}`,
        pickup: { latitude: 24.7, longitude: 46.7 },
        destination: { latitude: 24.8, longitude: 46.8 },
      },
    });
    assert.equal(transport.status, 201, JSON.stringify(transport.body));
    created.requestId = transport.body.id;
    row = await reader.getDoc('transportRequests', created.requestId);
    assert.equal(row.payload.customerId, buyer);
    const transportClash = await request(port, {
      method: 'POST', path: '/transport-requests', token: `tok-${buyer}`,
      body: {
        animalType: 'horse', animalCount: 2, idempotencyKey: `rc4-tr-${stamp}`,
        pickup: { latitude: 24.7, longitude: 46.7 },
        destination: { latitude: 24.8, longitude: 46.8 },
      },
    });
    assert.equal(transportClash.status, 409);
    row = await reader.getDoc('transportRequests', created.requestId);
    assert.equal(row.payload.animalCount, 1);
  } finally {
    for (const [key, id] of [
      ['services', created.serviceId],
      ['bookings', created.bookingId],
      ['transportRequests', created.requestId],
      ['idempotencyKeys', `${buyer}::${created.idem}`],
      ['messages', created.bookingId ? `notice:booking:${created.bookingId}:pending:${seller}` : null],
    ]) {
      if (!id) continue;
      try { await reader.deleteDoc(key, id); } catch (_) { /* already absent */ }
    }
    await reader.close();
    if (server.listening) await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
