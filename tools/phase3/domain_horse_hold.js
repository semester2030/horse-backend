'use strict';

const { openDomainStore } = require('../../src/storage/domain_repository');

async function main() {
  const store = openDomainStore(process.env.COMMERCE_TEST_DATABASE_URL);
  await store.ready();
  try {
    const version = await store.saveDoc('horses', 'horse-1', {
      id: 'horse-1',
      name: 'بعد التحديث',
      userId: 'u1',
      status: 'active',
    }, 1);
    process.stdout.write(`${JSON.stringify({ ok: true, version })}\n`);
  } finally {
    await store.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
