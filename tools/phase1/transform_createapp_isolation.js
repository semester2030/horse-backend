#!/usr/bin/env node
/**
 * One-shot transform: wrap Express/store wiring into createApp(options)
 * so importing the module does not load/persist data or open ports.
 */
'use strict';

const fs = require('fs');
const path = require('path');

const INDEX = path.resolve(__dirname, '../../index.js');
const src = fs.readFileSync(INDEX, 'utf8');

const START = 'const app = express();\nconst PORT = process.env.PORT || 4000;';
const END = '// ========== Bootstrap: createApp vs listen ==========';

const startIdx = src.indexOf(START);
const endIdx = src.indexOf(END);
if (startIdx < 0 || endIdx < 0) {
  console.error('markers not found', { startIdx, endIdx });
  process.exit(1);
}

const header = src.slice(0, startIdx);
const body = src.slice(startIdx, endIdx);
const footer = src.slice(endIdx);

// Body transforms
let inner = body;

// Remove module-level app/PORT; createApp will define them from options
inner = inner.replace(
  START,
  `const PORT = options.port != null ? options.port : (process.env.PORT || 4000);
  const HOST = options.host || process.env.HOST || '0.0.0.0';
  const app = express();`,
);

// DATA_DIR respects options.dataDir
inner = inner.replace(
  `const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(__dirname, 'data');`,
  `const DATA_DIR = options.dataDir
    ? path.resolve(options.dataDir)
    : (process.env.DATA_DIR
      ? path.resolve(process.env.DATA_DIR)
      : path.join(__dirname, 'data'));`,
);

// Replace inline store object with factory / injection
const storeStart = inner.indexOf('// تخزين في الذاكرة + حفظ في ملف\nconst store = {');
const storeEnd = inner.indexOf('};\n\n/** رموز OTP');
if (storeStart < 0 || storeEnd < 0) {
  console.error('store block markers missing');
  process.exit(1);
}
inner =
  inner.slice(0, storeStart) +
  `// تخزين في الذاكرة + حفظ في ملف
const store = options.store || createEmptyStore();
` +
  inner.slice(storeEnd + 2); // keep from `\n\n/** رموز OTP`

// Gate storage init side effects
inner = inner.replace(
  `ensureDataMigrated();
ensureModerationStore(store);
if (!fs.existsSync(VERIFICATION_DIR)) {
  fs.mkdirSync(VERIFICATION_DIR, { recursive: true });
}
loadStore();
const persistence = storagePersistenceStatus();
if (persistence.warning) {
  console.error(\`[store] تحذير: \${persistence.warning}\`);
}`,
  `ensureModerationStore(store);
if (options.loadFromDisk) {
  ensureDataMigrated();
  if (!fs.existsSync(VERIFICATION_DIR)) {
    fs.mkdirSync(VERIFICATION_DIR, { recursive: true });
  }
  loadStore();
  const persistence = storagePersistenceStatus();
  if (persistence.warning) {
    console.error(\`[store] تحذير: \${persistence.warning}\`);
  }
}`,
);

// Gate seedSuperAdmin
inner = inner.replace(
  'seedSuperAdmin(adminCtx);',
  `if (options.seedAdmin) {
  seedSuperAdmin(adminCtx);
}`,
);

// Gate geo rebuild persist
inner = inner.replace(
  'rebuildGeoDiscoveryIndex({ persist: true });',
  `if (options.rebuildGeo) {
  rebuildGeoDiscoveryIndex({ persist: Boolean(options.persistGeo) });
}`,
);

// Indent body one level for readability inside createApp
const indented = inner
  .split('\n')
  .map((line) => (line.length ? `  ${line}` : line))
  .join('\n');

const createAppFn = `const { createEmptyStore } = require('./src/bootstrap/emptyStore');

/**
 * Build a fully wired Express app + runtime deps.
 * Importing this module does NOT call createApp, listen, workers, or persist data.
 *
 * @param {object} [userOptions]
 * @param {string} [userOptions.dataDir] isolated data directory
 * @param {object} [userOptions.store] inject store (tests)
 * @param {boolean} [userOptions.loadFromDisk=false]
 * @param {boolean} [userOptions.persistGeo=false]
 * @param {boolean} [userOptions.rebuildGeo=false]
 * @param {boolean} [userOptions.seedAdmin=false]
 * @param {number|string} [userOptions.port]
 * @param {string} [userOptions.host]
 */
function createApp(userOptions = {}) {
  const options = {
    loadFromDisk: false,
    persistGeo: false,
    rebuildGeo: false,
    seedAdmin: false,
    ...userOptions,
  };

${indented}

  return {
    app,
    store,
    saveStore,
    auth,
    requireSessionUser,
    PORT,
    HOST,
    wsHub,
    initAuctionsModule,
    startAuctionsLifecycle,
    stopAuctionsLifecycle,
    closePool: require('./auctions').closePool,
    startAuctionWsCrossInstance,
    getAuctionWsBridge: () => auctionWsBridge,
    get auctionRealtime() {
      return auctionRealtime;
    },
    smsOtp,
    videoMediaCleanup,
    cfAccountId,
    cfApiToken,
    options,
  };
}

`;

// Rebuild footer
const newFooter = `// ========== Bootstrap: createApp vs listen ==========
let _defaultRuntime = null;
let _activeShutdown = null;
let _activeHandle = null;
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

function startHttpServer(runtime) {
  const rt = runtime || getDefaultRuntime();
  if (_activeHandle && typeof _activeHandle.shutdown === 'function') {
    // Prevent orphaned servers / duplicate workers on repeated start
    const prev = _activeHandle;
    _activeHandle = null;
    _activeShutdown = null;
    Promise.resolve(prev.shutdown()).catch((e) => {
      console.error('[startServer] previous shutdown', e && e.message ? e.message : e);
    });
  }
  const handle = startServer(rt);
  _activeHandle = handle;
  _activeShutdown = handle.shutdown;
  return handle;
}

async function shutdown() {
  if (typeof _activeShutdown === 'function') {
    const fn = _activeShutdown;
    _activeShutdown = null;
    _activeHandle = null;
    await fn();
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

if (require.main === module) {
  _defaultRuntime = createApp({
    loadFromDisk: true,
    persistGeo: true,
    rebuildGeo: true,
    seedAdmin: true,
  });
  bindProcessSignalsOnce();
  startHttpServer(_defaultRuntime);
}

module.exports = {
  createApp,
  startServer: startHttpServer,
  shutdown,
  get app() {
    return getDefaultRuntime().app;
  },
};
`;

// Ensure stopAuctionsLifecycle is imported from auctions
let newHeader = header;
if (!newHeader.includes('stopAuctionsLifecycle')) {
  newHeader = newHeader.replace(
    'startAuctionsLifecycle,\n  ENABLE_AUCTIONS,',
    'startAuctionsLifecycle,\n  stopAuctionsLifecycle,\n  ENABLE_AUCTIONS,',
  );
}

// Insert createEmptyStore require is inside createAppFn; also need startServer require (already in header)

const out = newHeader + createAppFn + newFooter;
fs.writeFileSync(INDEX, out);
console.log('Wrote', INDEX, 'bytes', out.length);
console.log('createApp isolation transform OK');
