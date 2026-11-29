'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

function tmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('importing index does not call listen or mutate isolated data dir', async () => {
  const dataDir = tmpDir('nomas-import-');
  const listenCalls = [];
  const origListen = http.Server.prototype.listen;
  http.Server.prototype.listen = function patchedListen(...args) {
    listenCalls.push({ port: args[0], host: args[1] });
    return origListen.apply(this, args);
  };
  try {
    // Fresh require path: clear cache for index only (deps may stay)
    const indexPath = require.resolve('../../index.js');
    delete require.cache[indexPath];
    const mod = require('../../index.js');
    assert.equal(typeof mod.createApp, 'function');
    assert.equal(listenCalls.length, 0, `import must not listen; got ${JSON.stringify(listenCalls)}`);
    assert.equal(fs.existsSync(path.join(dataDir, 'store.json')), false);
    assert.deepEqual(fs.readdirSync(dataDir), []);
  } finally {
    http.Server.prototype.listen = origListen;
  }
});

test('createApp does not start workers or write store.json by default', async () => {
  const dataDir = tmpDir('nomas-create-');
  const { createApp } = require('../../index.js');
  const runtime = createApp({ dataDir, loadFromDisk: false, rebuildGeo: false, persistGeo: false });
  assert.ok(runtime.app);
  assert.equal(typeof runtime.app.handle, 'function');
  assert.equal(fs.existsSync(path.join(dataDir, 'store.json')), false);
  assert.ok(!runtime.getState, 'createApp must not start server handle');
});

test('two createApp instances do not share store state', async () => {
  const { createApp } = require('../../index.js');
  const a = createApp({ dataDir: tmpDir('nomas-a-') });
  const b = createApp({ dataDir: tmpDir('nomas-b-') });
  assert.notEqual(a.app, b.app);
  assert.notEqual(a.store, b.store);
  a.store.carts.set('u1', { userId: 'u1', items: [{ catalogItemId: 'x', quantity: 1 }] });
  assert.equal(b.store.carts.has('u1'), false);
});

test('createApp does not double-register /cart on a single app instance', async () => {
  const { createApp } = require('../../index.js');
  const { app } = createApp({ dataDir: tmpDir('nomas-routes-') });
  const layer = (app._router && app._router.stack) || [];
  const cartGets = layer.filter(
    (l) => l.route && l.route.path === '/cart' && l.route.methods.get,
  );
  assert.equal(cartGets.length, 1, `expected one GET /cart, got ${cartGets.length}`);
});

test('startServer + shutdown on real code: shutdown during init prevents late worker start', async () => {
  const { startServer } = require('./startServer');
  let cleanupStarted = 0;
  let initReleased;
  const initGate = new Promise((r) => {
    initReleased = r;
  });

  const fakeApp = (req, res) => {
    res.statusCode = 200;
    res.end('ok');
  };
  const runtime = {
    app: fakeApp,
    PORT: 0,
    HOST: '127.0.0.1',
    wsHub: { handleUpgrade() {} },
    store: {},
    saveStore() {},
    async initAuctionsModule() {
      await initGate;
      return { enabled: true, ready: true };
    },
    startAuctionsLifecycle() {
      cleanupStarted += 10;
    },
    stopAuctionsLifecycle() {},
    async closePool() {},
    async startAuctionWsCrossInstance() {
      return { async stopListening() {} };
    },
    auctionRealtime: null,
    smsOtp: { status: () => ({ configured: false }) },
    videoMediaCleanup: {
      createCloudflareStreamDeleter: () => async () => {},
      createVideoMediaCleanupWorker: () => ({
        start() {
          cleanupStarted += 1;
        },
        stop() {
          cleanupStarted -= 1;
        },
      }),
    },
    cfAccountId: () => '',
    cfApiToken: () => '',
  };

  const handle = startServer(runtime);
  // Request shutdown while init is still waiting
  const shutting = handle.shutdown();
  initReleased();
  await shutting;
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(handle.getState().closed, true);
  assert.ok(cleanupStarted <= 0, `cleanup must not remain started after shutdown; score=${cleanupStarted}`);

  // Repeat shutdown is safe / awaitable
  await handle.shutdown();
  await handle.shutdown();
});
