'use strict';

const fs = require('fs');
const { assertIsolatedTestDatabase } = require('../../src/storage/isolated_database');

async function main() {
  const target = assertIsolatedTestDatabase(process.env.AUCTIONS_DATABASE_URL);
  const allowed = new Set(['nomas_p3_auctions_isolated', 'nomas_p3_auctions_011_isolated']);
  if (!allowed.has(target.database) || target.host !== '127.0.0.1') throw new Error('Unexpected audit database');
  const dir = process.env.BATCH03_DATA_DIR;
  if (!dir || !fs.existsSync(`${dir}/store.json`)) throw new Error('Missing synthetic fixture');
  const { createApp } = require('../../index');
  const { startServer } = require('../../src/bootstrap/startServer');
  const auctions = require('../../auctions');
  const runtime = createApp({ dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false });
  runtime.PORT = 0;
  runtime.HOST = '127.0.0.1';
  const handle = startServer(runtime);
  const address = await handle.whenListening;
  const deadline = Date.now() + 15000;
  while (!auctions.areAuctionsReady()) {
    if (Date.now() >= deadline) {
      await handle.shutdown();
      throw new Error('Auction server did not become ready');
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  process.send({ type: 'ready', pid: process.pid, port: address.port });
  let stopping = false;
  async function stop() {
    if (stopping) return;
    stopping = true;
    await handle.shutdown();
    process.exit(0);
  }
  process.on('message', message => { if (message?.type === 'stop') stop().catch(() => process.exit(1)); });
  process.on('SIGTERM', () => stop().catch(() => process.exit(1)));
  process.on('disconnect', () => stop().catch(() => process.exit(1)));
}

main().catch(error => {
  if (process.send) process.send({ type: 'error', code: error.code || 'CHILD_START_FAILED', message: error.message });
  process.exit(1);
});
