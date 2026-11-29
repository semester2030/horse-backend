'use strict';

/**
 * Lifecycle tests against real HTTP listen + real ws_hub.
 *
 * Labels:
 *   [MOCK-AUCTIONS] — initAuctionsModule/closePool are test doubles (no live PostgreSQL).
 *   [REAL-HTTP-WS]  — Node http.Server + native WebSocket upgrade on createApp runtime.
 *   No test in this file claims live PostgreSQL was exercised.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { startServer } = require('./startServer');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-life-'));
}

function mockVideo() {
  return {
    createCloudflareStreamDeleter: () => async () => {},
    createVideoMediaCleanupWorker: () => ({
      start() {},
      stop() {},
    }),
  };
}

function baseMockRuntime(overrides = {}) {
  return {
    app: (req, res) => {
      res.statusCode = 200;
      res.end('ok');
    },
    PORT: 0,
    HOST: '127.0.0.1',
    wsHub: {
      handleUpgrade(req, socket) {
        socket.destroy();
      },
      closeAll() {},
      clientCount: () => 0,
      isAcceptingUpgrades: () => true,
    },
    store: {},
    saveStore() {},
    async initAuctionsModule() {
      return { enabled: false, ready: false, dbConfigured: false };
    },
    startAuctionsLifecycle() {},
    stopAuctionsLifecycle() {},
    async closePool() {},
    async startAuctionWsCrossInstance() {
      return { async stopListening() {} };
    },
    auctionRealtime: null,
    smsOtp: { status: () => ({ configured: false }) },
    videoMediaCleanup: mockVideo(),
    cfAccountId: () => '',
    cfApiToken: () => '',
    ...overrides,
  };
}

test('[MOCK-AUCTIONS] closePool on shutdown during init (after init entered)', async () => {
  let initEntered;
  const entered = new Promise((r) => {
    initEntered = r;
  });
  let releaseInit;
  const initGate = new Promise((r) => {
    releaseInit = r;
  });
  let closePoolCalls = 0;
  let cleanupStarts = 0;

  const runtime = baseMockRuntime({
    async initAuctionsModule() {
      initEntered();
      await initGate;
      return { enabled: true, ready: true, dbConfigured: true };
    },
    async closePool() {
      closePoolCalls += 1;
    },
    videoMediaCleanup: {
      createCloudflareStreamDeleter: () => async () => {},
      createVideoMediaCleanupWorker: () => ({
        start() {
          cleanupStarts += 1;
        },
        stop() {},
      }),
    },
  });

  const handle = startServer(runtime);
  await handle.whenListening;
  await entered;
  const shutting = handle.shutdown();
  releaseInit();
  await shutting;
  assert.equal(closePoolCalls, 1, 'closePool must run once after mid-init shutdown');
  assert.equal(cleanupStarts, 0, 'cleanup worker must not start after shutdown');
  assert.equal(handle.getState().closePoolCalled, 1);
});

test('[MOCK-AUCTIONS] closePool when init returns ready:false but dbConfigured', async () => {
  let closePoolCalls = 0;
  const runtime = baseMockRuntime({
    async initAuctionsModule() {
      return { enabled: true, ready: false, dbConfigured: true, reason: 'migrations failed' };
    },
    async closePool() {
      closePoolCalls += 1;
    },
  });
  const handle = startServer(runtime);
  await handle.whenListening;
  await new Promise((r) => setTimeout(r, 30));
  await handle.shutdown();
  assert.equal(closePoolCalls, 1);
});

test('[MOCK-AUCTIONS] closePool when init throws after start', async () => {
  let closePoolCalls = 0;
  const runtime = baseMockRuntime({
    async initAuctionsModule() {
      throw new Error('boom');
    },
    async closePool() {
      closePoolCalls += 1;
    },
  });
  const handle = startServer(runtime);
  await handle.whenListening;
  await new Promise((r) => setTimeout(r, 30));
  await handle.shutdown();
  assert.equal(closePoolCalls, 1);
});

test('[MOCK-AUCTIONS] concurrent shutdown awaits same close; closePool once', async () => {
  let closePoolCalls = 0;
  const runtime = baseMockRuntime({
    async initAuctionsModule() {
      return { enabled: true, ready: false, dbConfigured: true };
    },
    async closePool() {
      closePoolCalls += 1;
      await new Promise((r) => setTimeout(r, 40));
    },
  });
  const handle = startServer(runtime);
  await handle.whenListening;
  await new Promise((r) => setTimeout(r, 20));
  await Promise.all([handle.shutdown(), handle.shutdown(), handle.shutdown()]);
  assert.equal(closePoolCalls, 1);
});

function wsUpgrade(port, token) {
  const key = crypto.randomBytes(16).toString('base64');
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: `/ws?token=${encodeURIComponent(token)}`,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Key': key,
        'Sec-WebSocket-Version': '13',
      },
    });
    req.on('upgrade', (_res, socket) => {
      resolve(socket);
    });
    req.on('response', (res) => {
      reject(new Error(`expected upgrade, got HTTP ${res.statusCode}`));
    });
    req.on('error', reject);
    req.end();
  });
}

test('[REAL-HTTP-WS] shutdown closes authenticated WebSocket; clientCount=0', async () => {
  const dataDir = tmpDir();
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir,
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    port: 0,
    host: '127.0.0.1',
  });
  runtime.store.users.set('u1', { id: 'u1', phone: '+966500000099', accountRole: 'buyer' });
  runtime.store.accessTokens.set('tok-ws', { userId: 'u1' });

  // Avoid live PG side effects in this suite
  runtime.initAuctionsModule = async () => ({
    enabled: false,
    ready: false,
    dbConfigured: false,
  });
  runtime.startAuctionsLifecycle = () => {};
  runtime.stopAuctionsLifecycle = () => {};
  runtime.closePool = async () => {};
  runtime.startAuctionWsCrossInstance = async () => null;

  const handle = startServer(runtime);
  const { port } = await handle.whenListening;
  const sock = await wsUpgrade(port, 'tok-ws');
  assert.equal(runtime.wsHub.clientCount(), 1);
  sock.resume(); // drain close frame so peer 'end'/'close' fire

  // req.on('upgrade') socket is the client-side handle; hub stores server-side.
  const peerClosed = new Promise((resolve) => {
    sock.on('close', resolve);
    sock.on('end', resolve);
    sock.on('error', resolve);
  });

  const shutting = handle.shutdown();
  try {
    assert.equal(runtime.wsHub.clientCount(), 0, 'hub clientCount must be 0 immediately after closeAll');
    assert.equal(runtime.wsHub.isAcceptingUpgrades(), false);
    await Promise.race([
      peerClosed,
      new Promise((_, rej) =>
        setTimeout(() => rej(new Error('client-side WS peer did not close')), 2000),
      ),
    ]);
  } finally {
    await shutting;
  }
  assert.equal(handle.getState().closed, true);
  assert.equal(runtime.wsHub.clientCount(), 0);
});

test('[REAL-HTTP-WS] restart on same port after awaited shutdown (no EADDRINUSE)', async () => {
  const { startServer: startHttpServer, createApp, shutdown } = require('../../index.js');
  const dataDir = tmpDir();
  const mk = () => {
    const rt = createApp({
      dataDir,
      loadFromDisk: false,
      rebuildGeo: false,
      seedAdmin: false,
      port: 0,
      host: '127.0.0.1',
    });
    rt.initAuctionsModule = async () => ({ enabled: false, ready: false, dbConfigured: false });
    rt.startAuctionsLifecycle = () => {};
    rt.stopAuctionsLifecycle = () => {};
    rt.closePool = async () => {};
    rt.startAuctionWsCrossInstance = async () => null;
    return rt;
  };

  await shutdown();
  const first = await startHttpServer(mk());
  const port = first.server.address().port;
  assert.ok(port > 0);

  // Force fixed port for second bind
  const rt2 = mk();
  rt2.PORT = port;
  rt2.HOST = '127.0.0.1';
  const second = await startHttpServer(rt2);
  assert.equal(second.server.address().port, port);
  await second.shutdown();
  await shutdown();
});

function quietAuctions(rt) {
  rt.enableMdns = false;
  rt.initAuctionsModule = async () => ({ enabled: false, ready: false, dbConfigured: false });
  rt.startAuctionsLifecycle = () => {};
  rt.stopAuctionsLifecycle = () => {};
  rt.closePool = async () => {};
  rt.startAuctionWsCrossInstance = async () => null;
  rt.store.users.set('u1', { id: 'u1', phone: '+966500000099', accountRole: 'buyer' });
  rt.store.accessTokens.set('tok-ws', { userId: 'u1' });
  return rt;
}

test('[REAL-HTTP-WS] same runtime restart accepts a new WebSocket', async () => {
  const { startServer: startHttpServer, createApp, shutdown } = require('../../index.js');
  await shutdown();
  const rt = quietAuctions(createApp({
    dataDir: tmpDir(),
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: false,
    port: 0,
    host: '127.0.0.1',
    enableMdns: false,
  }));
  const first = await startHttpServer(rt);
  const port = first.server.address().port;
  const before = await wsUpgrade(port, 'tok-ws');
  before.destroy();
  assert.equal(rt.wsHub.clientCount() >= 0, true);

  rt.PORT = port;
  const second = await startHttpServer(rt);
  assert.equal(second.server.address().port, port);
  assert.equal(rt.wsHub.isAcceptingUpgrades(), true);
  assert.equal(rt.wsHub.clientCount(), 0, 'old sockets must not be revived');
  const after = await wsUpgrade(port, 'tok-ws');
  assert.equal(rt.wsHub.clientCount(), 1);
  after.destroy();
  await second.shutdown();
  await shutdown();
});

test('[REAL-HTTP-WS] new runtime restart accepts WebSocket on same port', async () => {
  const { startServer: startHttpServer, createApp, shutdown } = require('../../index.js');
  await shutdown();
  const mk = () => quietAuctions(createApp({
    dataDir: tmpDir(),
    loadFromDisk: false,
    rebuildGeo: false,
    seedAdmin: false,
    port: 0,
    host: '127.0.0.1',
    enableMdns: false,
  }));
  const firstRt = mk();
  const first = await startHttpServer(firstRt);
  const port = first.server.address().port;
  const secondRt = mk();
  secondRt.PORT = port;
  const second = await startHttpServer(secondRt);
  const sock = await wsUpgrade(port, 'tok-ws');
  assert.equal(secondRt.wsHub.clientCount(), 1);
  assert.equal(firstRt.wsHub.clientCount(), 0);
  sock.destroy();
  await second.shutdown();
  await shutdown();
});

test('[REAL-HTTP-WS] default startHttpServer() without runtime still accepts upgrades after restart', async () => {
  const prevPort = process.env.PORT;
  process.env.PORT = '0';
  const index = require('../../index.js');
  try {
    await index.shutdown();
    const first = await index.startServer();
    const port = first.server.address().port;
    assert.ok(port > 0);
    await index.shutdown();
    const second = await index.startServer();
    const key = crypto.randomBytes(16).toString('base64');
    const status = await new Promise((resolve, reject) => {
      const req = http.request({
        hostname: '127.0.0.1',
        port: second.server.address().port,
        path: '/ws',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': key,
          'Sec-WebSocket-Version': '13',
        },
      });
      req.on('response', (res) => {
        res.resume();
        resolve(res.statusCode);
      });
      req.on('upgrade', () => resolve('upgraded'));
      req.on('error', reject);
      req.end();
    });
    assert.equal(status, 401);
    await index.shutdown();
  } finally {
    if (prevPort == null) delete process.env.PORT;
    else process.env.PORT = prevPort;
  }
});

test('[MOCK-MDNS] publish failure destroys the Bonjour instance that was created', async () => {
  let destroyed = 0;
  let publishedPort = null;
  const runtime = baseMockRuntime({
    enableMdns: true,
    createBonjour() {
      return {
        publish({ port }) {
          publishedPort = port;
          throw new Error('publish failed');
        },
        destroy() {
          destroyed += 1;
        },
      };
    },
  });
  const handle = startServer(runtime);
  await handle.whenListening;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(destroyed, 1);
  assert.ok(publishedPort > 0, 'publish must use the bound port, not 0');
  await handle.shutdown();
  assert.ok(destroyed >= 1);
});

test('[MOCK-AUCTIONS] listen failure rejects whenListening', async () => {
  // Occupy a port then try to bind the same one
  const blocker = http.createServer(() => {});
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const { port } = blocker.address();
  const runtime = baseMockRuntime({ PORT: port, HOST: '127.0.0.1' });
  const handle = startServer(runtime);
  await assert.rejects(() => handle.whenListening, /EADDRINUSE/);
  await handle.shutdown().catch(() => {});
  await new Promise((r) => blocker.close(r));
});
