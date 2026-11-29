'use strict';

/**
 * PostgreSQL proof through HTTP for the routes whose commands moved in RC3.
 * Uses nomas_p3_store_isolated only. Does not drop the database.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { openDomainStore } = require('../../src/storage/domain_repository');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated?application_name=p4rc3&sslmode=disable&connect_timeout=3';

function request(port, { method = 'GET', path: p, token, body }) {
  const payload = body != null ? JSON.stringify(body) : null;
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: p,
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
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let parsed = raw;
          try { parsed = JSON.parse(raw); } catch (_) { /* text */ }
          resolve({ status: res.statusCode, body: parsed });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test('booking and transport routes commit on the isolated domain database', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc3-pg-'));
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
  const userId = `p4rc3-${Date.now()}`;
  runtime.store.users.set(userId, {
    id: userId,
    name: 'مختبر',
    phone: '+966500000083',
    accountRole: 'heritage_advertiser',
    allowedSpecies: ['horse'],
    active: true,
  });
  runtime.store.accessTokens.set('tok-rc3', { userId, issuedAt: now });
  const server = http.createServer(runtime.app);
  const reader = openDomainStore(URL);
  const created = { serviceId: null, bookingId: null, requestId: null };
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const service = await request(port, {
      method: 'POST',
      path: '/services',
      token: 'tok-rc3',
      body: { type: 'training', name: 'تدريب معزول' },
    });
    assert.equal(service.status, 201, JSON.stringify(service.body));
    created.serviceId = service.body.id;
    const booking = await request(port, {
      method: 'POST',
      path: '/bookings',
      token: 'tok-rc3',
      body: { type: 'training', serviceId: service.body.id },
    });
    assert.equal(booking.status, 201, JSON.stringify(booking.body));
    created.bookingId = booking.body.id;
    const transport = await request(port, {
      method: 'POST',
      path: '/transport-requests',
      token: 'tok-rc3',
      body: {
        animalType: 'horse',
        animalCount: 1,
        idempotencyKey: `rc3-${created.bookingId}`,
        pickup: { latitude: 24.7, longitude: 46.7 },
        destination: { latitude: 24.8, longitude: 46.8 },
      },
    });
    assert.equal(transport.status, 201, JSON.stringify(transport.body));
    created.requestId = transport.body.id;
    const replay = await request(port, {
      method: 'POST',
      path: '/transport-requests',
      token: 'tok-rc3',
      body: {
        animalType: 'horse',
        animalCount: 2,
        idempotencyKey: `rc3-${created.bookingId}`,
        pickup: { latitude: 24.7, longitude: 46.7 },
        destination: { latitude: 24.8, longitude: 46.8 },
      },
    });
    assert.equal(replay.status, 409);

    const seenService = await reader.getDoc('services', created.serviceId);
    const seenBooking = await reader.getDoc('bookings', created.bookingId);
    const seenRequest = await reader.getDoc('transportRequests', created.requestId);
    assert.equal(seenService && seenService.payload.name, 'تدريب معزول');
    assert.equal(seenBooking && seenBooking.payload.status, 'pending');
    assert.equal(seenRequest && seenRequest.payload.customerId, userId);
  } finally {
    const noticeId = created.bookingId ? `notice:booking:${created.bookingId}:pending:${userId}` : null;
    for (const [key, id] of [
      ['services', created.serviceId],
      ['bookings', created.bookingId],
      ['transportRequests', created.requestId],
      ['messages', noticeId],
    ]) {
      if (!id) continue;
      try { await reader.deleteDoc(key, id); } catch (_) { /* row may be absent */ }
    }
    await reader.close();
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
