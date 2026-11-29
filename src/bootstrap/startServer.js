'use strict';

const http = require('http');

/**
 * Opens the HTTP listener and starts operational workers.
 * Must not be called merely by importing createApp / index.
 *
 * Shutdown coordinates with async boot so late init cannot start workers
 * after close was requested. Pool/WS ownership is tracked from creation.
 *
 * @param {object} runtime — from createApp()
 * @returns {{
 *   server: import('http').Server,
 *   shutdown: () => Promise<void>,
 *   whenListening: Promise<{ port: number }>,
 *   getState: () => object
 * }}
 */
function destroyBonjour(instance) {
  if (!instance) return;
  try {
    if (typeof instance.destroy === 'function') instance.destroy();
  } catch (e) {
    console.error('[shutdown] bonjour', e && e.message ? e.message : e);
  }
}

function startServer(runtime) {
  if (!runtime || !runtime.app) {
    throw new Error('startServer requires runtime from createApp()');
  }

  const {
    app,
    PORT,
    HOST,
    wsHub,
    store,
    saveStore,
    initAuctionsModule,
    startAuctionsLifecycle,
    stopAuctionsLifecycle,
    closePool,
    closeCommerce,
    recoverCommerceOutbox,
    ensureIdentityReady,
    ensureDomainReady,
    startNoticeWorker,
    stopNoticeWorker,
    drainVerificationOps,
    startAuctionWsCrossInstance,
    auctionRealtime,
    smsOtp,
    videoMediaCleanup,
    cfAccountId,
    cfApiToken,
  } = runtime;

  const server = http.createServer(app);
  const resources = {
    cleanupWorker: null,
    bonjour: null,
    auctionWsBridge: null,
    lifecycleStarted: false,
    /** This instance invoked initAuctionsModule — responsible for closePool if pool may exist */
    auctionsInitStarted: false,
    /** closePool should run (db configured / ready / init started with possible pool) */
    poolCloseOwned: false,
    closePoolCalled: 0,
    commerceCloseCalled: 0,
    closed: false,
    shuttingDown: false,
    listenFailed: false,
    listenError: null,
    bootGeneration: 0,
    noticeWorkerStarted: false,
  };

  let shutdownPromise = null;
  let bootDone = null;
  const bootGate = new Promise((resolve) => {
    bootDone = resolve;
  });

  let listenResolve;
  let listenReject;
  let listenSettled = false;
  const whenListening = new Promise((resolve, reject) => {
    listenResolve = resolve;
    listenReject = reject;
  });

  function settleListenOk() {
    if (listenSettled) return;
    listenSettled = true;
    const addr = server.address();
    listenResolve({
      port: addr && typeof addr === 'object' ? addr.port : PORT,
    });
  }

  function settleListenErr(err) {
    if (listenSettled) return;
    listenSettled = true;
    resources.listenFailed = true;
    resources.listenError = err;
    listenReject(err);
  }

  // Same runtime may be restarted after closeAll flipped acceptingUpgrades off.
  if (wsHub && typeof wsHub.resumeAccepting === 'function') {
    wsHub.resumeAccepting();
  }

  server.on('upgrade', (req, socket, head) => {
    if (resources.shuttingDown || resources.closed) {
      socket.destroy();
      return;
    }
    try {
      wsHub.handleUpgrade(req, socket, head);
    } catch (e) {
      console.error('[ws] upgrade error', e.message);
      socket.destroy();
    }
  });

  const generation = ++resources.bootGeneration;

  function mayContinueBoot() {
    return (
      !resources.shuttingDown &&
      !resources.closed &&
      generation === resources.bootGeneration
    );
  }

  function markPoolCloseOwned(auctionsBoot) {
    if (!auctionsBoot) return;
    // Pool may exist whenever DB was configured, even if ready=false after failed migrations.
    if (auctionsBoot.dbConfigured || auctionsBoot.ready) {
      resources.poolCloseOwned = true;
    }
  }

  server.listen(PORT, HOST, async () => {
    settleListenOk();
    if (!mayContinueBoot()) {
      bootDone();
      return;
    }
    if (typeof ensureIdentityReady === 'function') {
      try { await ensureIdentityReady(); } catch (err) {
        console.error('[identity] ready', err && err.message ? err.message : err);
      }
    }
    if (typeof ensureDomainReady === 'function') {
      try { await ensureDomainReady(); } catch (err) {
        console.error('[domain] ready', err && err.message ? err.message : err);
      }
    }
    if (!mayContinueBoot()) {
      bootDone();
      return;
    }
    if (typeof drainVerificationOps === 'function') {
      try {
        await drainVerificationOps();
      } catch (err) {
        console.error('[verification] drain', err && err.message ? err.message : err);
      }
    }
    if (typeof startNoticeWorker === 'function') {
      if (startNoticeWorker()) resources.noticeWorkerStarted = true;
    }
    if (typeof recoverCommerceOutbox === 'function') {
      try {
        await recoverCommerceOutbox();
      } catch (err) {
        console.error('[commerce] outbox recover', err && err.message ? err.message : err);
      }
    }
    if (!mayContinueBoot()) {
      bootDone();
      return;
    }
    console.log(`باك اند العاديات يعمل على http://localhost:${PORT}`);
    console.log(`WebSocket: ws://localhost:${PORT}/ws?token=…`);
    console.log(`للجهاز الفعلي على نفس الواي فاي: http://horse-backend.local:${PORT} (mDNS)`);
    console.log(`توثيق API (Swagger): http://localhost:${PORT}/api-docs`);

    try {
      if (!mayContinueBoot()) {
        bootDone();
        return;
      }
      resources.auctionsInitStarted = true;
      // Ownership begins when this instance starts init (pool may be created before return).
      resources.poolCloseOwned = true;
      const auctionsBoot = await initAuctionsModule();
      markPoolCloseOwned(auctionsBoot);
      if (!mayContinueBoot()) {
        bootDone();
        return;
      }
      if (auctionsBoot && auctionsBoot.enabled) {
        console.log(`[auctions] enabled=${auctionsBoot.enabled} ready=${auctionsBoot.ready}`);
        if (auctionsBoot.ready) {
          const bridge = await startAuctionWsCrossInstance();
          if (!mayContinueBoot()) {
            if (bridge && typeof bridge.stopListening === 'function') {
              await bridge.stopListening().catch(() => {});
            }
            bootDone();
            return;
          }
          resources.auctionWsBridge = bridge || null;
          if (typeof startAuctionsLifecycle === 'function') {
            startAuctionsLifecycle({ auctionRealtime, store });
            resources.lifecycleStarted = true;
          }
        }
      }
    } catch (e) {
      console.error('[auctions] init failed:', e.message);
      // Init threw after start — still own cleanup of any pool created.
      resources.poolCloseOwned = true;
    }

    if (!mayContinueBoot()) {
      bootDone();
      return;
    }

    try {
      const sms = smsOtp.status();
      if (sms.configured) {
        console.log(`[SMS] مفعّل عبر ${sms.provider}${sms.sender ? ` sender=${sms.sender}` : ''}`);
      } else {
        console.warn('[SMS] غير مفعّل —', sms.hint || 'أضف Taqnyat على Render');
      }
    } catch (_) {
      /* optional */
    }

    if (!mayContinueBoot()) {
      bootDone();
      return;
    }

    try {
      const deleteStreamUid = videoMediaCleanup.createCloudflareStreamDeleter({
        accountId: cfAccountId(),
        apiToken: cfApiToken(),
      });
      const cleanupInterval = Number(
        process.env.VIDEO_MEDIA_CLEANUP_INTERVAL_MS || 60_000,
      );
      if (!mayContinueBoot()) {
        bootDone();
        return;
      }
      resources.cleanupWorker = videoMediaCleanup.createVideoMediaCleanupWorker({
        store,
        saveStore,
        domainStore: runtime.domainStore,
        deleteStreamUid,
        intervalMs:
          Number.isFinite(cleanupInterval) && cleanupInterval >= 15_000
            ? cleanupInterval
            : 60_000,
      });
      if (!mayContinueBoot()) {
        if (resources.cleanupWorker && typeof resources.cleanupWorker.stop === 'function') {
          resources.cleanupWorker.stop();
        }
        resources.cleanupWorker = null;
        bootDone();
        return;
      }
      resources.cleanupWorker.start();
      console.log(
        `[video-media-cleanup] worker started intervalMs=${cleanupInterval || 60000}`,
      );
    } catch (e) {
      console.error('[video-media-cleanup] failed to start:', e.message);
    }

    if (!mayContinueBoot()) {
      if (resources.cleanupWorker) {
        resources.workersStartedAfterShutdown += 1;
      }
      bootDone();
      return;
    }

    const mdnsWanted =
      runtime.enableMdns === true || typeof runtime.createBonjour === 'function';
    if (mdnsWanted && mayContinueBoot()) {
      let bonjour = null;
      try {
        const factory =
          typeof runtime.createBonjour === 'function'
            ? runtime.createBonjour
            : () => require('bonjour')();
        bonjour = factory();
        // Own the instance before publish so a throw still has a destroy path.
        resources.bonjour = bonjour;
        if (!mayContinueBoot()) {
          destroyBonjour(bonjour);
          resources.bonjour = null;
        } else {
          const addr = server.address();
          const publishPort =
            addr && typeof addr === 'object' && addr.port ? addr.port : Number(PORT);
          bonjour.publish({
            name: 'horse-backend',
            type: 'http',
            port: publishPort,
          });
        }
      } catch (e) {
        destroyBonjour(bonjour || resources.bonjour);
        resources.bonjour = null;
        console.log('تحذير: mDNS غير متوفر:', e.message);
      }
    }

    bootDone();
  });

  server.on('error', (err) => {
    console.error('[http] listen failed:', err && err.message ? err.message : err);
    settleListenErr(err);
    bootDone();
  });

  async function shutdown() {
    if (shutdownPromise) return shutdownPromise;
    resources.shuttingDown = true;
    resources.bootGeneration += 1;

    // Close WS immediately — do not wait for bootGate first (that left sockets open ~2s).
    try {
      if (wsHub && typeof wsHub.closeAll === 'function') {
        wsHub.closeAll({ code: 1001, reason: 'server shutting down' });
      }
    } catch (e) {
      console.error('[shutdown] wsHub.closeAll', e.message);
    }

    shutdownPromise = (async () => {
      // Wait for in-flight boot to observe the flag (or finish).
      await Promise.race([
        bootGate,
        new Promise((r) => setTimeout(r, 2000)),
      ]);

      if (resources.closed) return;
      resources.closed = true;

      try {
        if (resources.cleanupWorker && typeof resources.cleanupWorker.stop === 'function') {
          resources.cleanupWorker.stop();
        }
      } catch (e) {
        console.error('[shutdown] cleanupWorker', e.message);
      }
      resources.cleanupWorker = null;

      destroyBonjour(resources.bonjour);
      resources.bonjour = null;

      try {
        if (
          resources.auctionWsBridge &&
          typeof resources.auctionWsBridge.stopListening === 'function'
        ) {
          await resources.auctionWsBridge.stopListening();
        }
      } catch (e) {
        console.error('[shutdown] auctionWsBridge', e.message);
      }
      resources.auctionWsBridge = null;

      try {
        if (resources.lifecycleStarted && typeof stopAuctionsLifecycle === 'function') {
          stopAuctionsLifecycle();
        }
      } catch (e) {
        console.error('[shutdown] auctions lifecycle', e.message);
      }
      resources.lifecycleStarted = false;

      // Close pool if this instance started auctions init (covers mid-init + ready:false).
      try {
        if (
          (resources.poolCloseOwned || resources.auctionsInitStarted) &&
          typeof closePool === 'function'
        ) {
          resources.closePoolCalled += 1;
          await closePool();
        }
      } catch (e) {
        console.error('[shutdown] closePool', e.message);
      }

      try {
        if (typeof stopNoticeWorker === 'function') await stopNoticeWorker();
      } catch (e) {
        console.error('[shutdown] notice worker', e.message);
      }
      resources.noticeWorkerStarted = false;

      try {
        if (typeof closeCommerce === 'function') {
          resources.commerceCloseCalled += 1;
          await closeCommerce();
        }
      } catch (e) {
        console.error('[shutdown] closeCommerce', e.message);
      }

      // Drop lingering HTTP connections, then close the listener.
      if (typeof server.closeAllConnections === 'function') {
        try {
          server.closeAllConnections();
        } catch (_) {
          /* Node version / race */
        }
      }

      await new Promise((resolve, reject) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close((err) => {
          if (err) reject(err);
          else resolve();
        });
      });
    })();

    return shutdownPromise;
  }

  return {
    server,
    shutdown,
    whenListening,
    getState: () => ({
      closed: resources.closed,
      shuttingDown: resources.shuttingDown,
      hasCleanupWorker: Boolean(resources.cleanupWorker),
      noticeWorkerStarted: resources.noticeWorkerStarted,
      listenFailed: resources.listenFailed,
      listenError: resources.listenError,
      auctionsInitStarted: resources.auctionsInitStarted,
      poolCloseOwned: resources.poolCloseOwned,
      closePoolCalled: resources.closePoolCalled,
      commerceCloseCalled: resources.commerceCloseCalled,
      clientCount: wsHub && typeof wsHub.clientCount === 'function' ? wsHub.clientCount() : null,
      wsAccepting:
        wsHub && typeof wsHub.isAcceptingUpgrades === 'function'
          ? wsHub.isAcceptingUpgrades()
          : null,
    }),
  };
}

module.exports = { startServer };
