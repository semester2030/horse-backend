'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated?application_name=p4rc2&sslmode=disable&connect_timeout=3';

test('domain booking commits on isolated PostgreSQL and the row is removable', async () => {
  const { openDomainStore } = require('../../src/storage/domain_repository');
  const { createBooking, patchBooking } = require('../../src/storage/domain_booking');
  const { dropDoc } = require('../../src/storage/domain_http');
  const primary = openDomainStore(URL);
  const second = openDomainStore(URL);
  const bookingId = `p4rc2-${Date.now()}`;
  const evidenceDir = path.join(__dirname, '../../evidence/p4');
  try {
    await primary.ready();
    const created = await createBooking(primary, {
      userId: 'p4rc2-user',
      newId: bookingId,
      body: { type: 'visit', note: 'p4-rc2-isolated' },
    });
    assert.equal(created.status, 201);
    assert.equal(created.body.id, bookingId);
    assert.equal(created.body.userId, 'p4rc2-user');
    assert.equal(created.body.status, 'pending');

    const stored = await second.getDoc('bookings', bookingId);
    assert.ok(stored, 'a second connection must see the committed booking');
    assert.equal(stored.payload.id, bookingId);
    assert.equal(stored.payload.status, 'pending');
    assert.equal(stored.payload.note, 'p4-rc2-isolated');

    const patched = await patchBooking(primary, {
      id: bookingId,
      userId: 'p4rc2-user',
      body: { status: 'cancelled' },
    });
    assert.equal(patched.status, 200);
    assert.equal(patched.body.status, 'cancelled');
    const after = await second.getDoc('bookings', bookingId);
    assert.equal(after.payload.status, 'cancelled');

    const audits = await second.readMap('auditEvents');
    const ownAudits = [...audits.values()].filter((row) => row && row.targetId === bookingId);
    assert.ok(ownAudits.length >= 1);
    for (const row of ownAudits) {
      assert.equal(await dropDoc(primary, 'auditEvents', row.id), true);
    }
    const removed = await dropDoc(primary, 'bookings', bookingId);
    assert.equal(removed, true);
    assert.equal(await second.getDoc('bookings', bookingId), null);

    fs.mkdirSync(evidenceDir, { recursive: true });
    fs.writeFileSync(path.join(evidenceDir, 'rc2-postgres.json'), JSON.stringify({
      status: 'pass',
      database: 'nomas_p3_store_isolated',
      host: '127.0.0.1',
      operations: ['createBooking', 'patchBooking', 'dropDoc'],
      bookingId,
      cleaned: true,
      note: 'Committed on PostgreSQL, read from a second pool, then the test rows were deleted. The database was not dropped.',
    }, null, 2));
  } finally {
    await primary.close();
    await second.close();
  }
});
