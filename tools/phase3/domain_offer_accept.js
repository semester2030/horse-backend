'use strict';

const { openDomainStore } = require('../../src/storage/domain_repository');

async function main() {
  const store = openDomainStore(process.env.COMMERCE_TEST_DATABASE_URL);
  await store.ready();
  try {
    const result = await store.acceptOfferDurable({
      offerId: process.argv[2],
      userId: 'customer-1',
      idFn: () => `id-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
      idempotencyKey: null,
    });
    process.stdout.write(`${JSON.stringify({ ok: true, bookingId: result.booking && result.booking.id, offerId: result.offer && result.offer.id })}\n`);
  } catch (err) {
    process.stdout.write(`${JSON.stringify({ ok: false, status: err.status || 500, code: err.code || '', message: err.message })}\n`);
  } finally {
    await store.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
