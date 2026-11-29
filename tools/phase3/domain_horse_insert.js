'use strict';

const fs = require('fs');
const { openDomainStore } = require('../../src/storage/domain_repository');

async function main() {
  const file = process.env.DOMAIN_FLUSH_BARRIER;
  const store = openDomainStore(process.env.COMMERCE_TEST_DATABASE_URL);
  await store.ready();
  try {
    const started = Date.now();
    while (Date.now() - started < 8000) {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('waiting')) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await store.saveDoc('horses', 'horse-2', {
      id: 'horse-2',
      name: 'الثاني',
      userId: 'u2',
      status: 'active',
    }, null);
    fs.writeFileSync(file, 'go');
    process.stdout.write(`${JSON.stringify({ ok: true })}\n`);
  } finally {
    await store.close();
  }
}

main().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exitCode = 1;
});
