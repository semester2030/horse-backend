'use strict';

const { createApp } = require('./create_app');
const { startServer } = require('./startServer');

// ========== Bootstrap: createApp vs listen ==========
let _defaultRuntime = null;
let _activeHandle = null;
let _shutdownPromise = null;
let _startPromise = null;
let _signalBound = false;

function getDefaultRuntime() {
  if (!_defaultRuntime) {
    _defaultRuntime = createApp({
      loadFromDisk: false,
      persistGeo: false,
      rebuildGeo: false,
      seedAdmin: false,
    });
  }
  return _defaultRuntime;
}

/**
 * Start HTTP server. Awaits previous shutdown fully before binding again
 * (avoids EADDRINUSE). Rejects when listen fails.
 *
 * @returns {Promise<{ server, shutdown, whenListening, getState }>}
 */
async function startHttpServer(runtime) {
  if (_startPromise) {
    return _startPromise;
  }
  _startPromise = (async () => {
    const rt = runtime || getDefaultRuntime();
    if (_activeHandle && typeof _activeHandle.shutdown === 'function') {
      const prev = _activeHandle;
      await prev.shutdown();
      if (_activeHandle === prev) {
        _activeHandle = null;
      }
    }
    // Also drain any in-flight module-level shutdown
    if (_shutdownPromise) {
      await _shutdownPromise.catch(() => {});
    }
    const handle = startServer(rt);
    _activeHandle = handle;
    try {
      await handle.whenListening;
    } catch (err) {
      _activeHandle = null;
      try {
        await handle.shutdown();
      } catch (_) {
        /* listen failed — still clean */
      }
      throw err;
    }
    return handle;
  })();
  try {
    return await _startPromise;
  } finally {
    _startPromise = null;
  }
}

/**
 * Concurrent shutdown callers await the same in-flight close.
 */
async function shutdown() {
  if (_shutdownPromise) return _shutdownPromise;
  _shutdownPromise = (async () => {
    const handle = _activeHandle;
    if (handle && typeof handle.shutdown === 'function') {
      await handle.shutdown();
      if (_activeHandle === handle) {
        _activeHandle = null;
      }
    }
  })();
  try {
    await _shutdownPromise;
  } finally {
    _shutdownPromise = null;
  }
}

function bindProcessSignalsOnce() {
  if (_signalBound) return;
  _signalBound = true;
  const onStop = () => {
    shutdown().finally(() => process.exit(0));
  };
  process.once('SIGINT', onStop);
  process.once('SIGTERM', onStop);
}


function getDefaultApp() {
  return getDefaultRuntime().app;
}

module.exports = {
  startHttpServer,
  shutdown,
  bindProcessSignalsOnce,
  getDefaultRuntime,
  getDefaultApp,
};
