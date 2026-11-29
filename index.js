'use strict';

/**
 * Process entry. Importing this module does not listen, start workers, or open pools.
 * createApp lives in src/bootstrap/create_app.js.
 */
const { createApp } = require('./src/bootstrap/create_app');
const {
  startHttpServer,
  shutdown,
  bindProcessSignalsOnce,
  getDefaultApp,
} = require('./src/bootstrap/process_lifecycle');

if (require.main === module) {
  const { assertIsolatedTestDatabase } = require('./src/storage/isolated_database');
  const commerceFromEnv = String(process.env.COMMERCE_DATABASE_URL || '').trim();
  const storageMode = String(process.env.NOMAS_STORAGE || '').trim().toLowerCase();
  if (!commerceFromEnv && storageMode !== 'json') {
    console.error('التشغيل يحتاج COMMERCE_DATABASE_URL للوضع المستهدف، أو NOMAS_STORAGE=json للوضع القديم');
    process.exit(1);
  }
  if (storageMode === 'postgres' && !commerceFromEnv) {
    console.error('NOMAS_STORAGE=postgres يحتاج COMMERCE_DATABASE_URL');
    process.exit(1);
  }
  if (commerceFromEnv) assertIsolatedTestDatabase(commerceFromEnv);
  const runtime = createApp({
    loadFromDisk: true,
    persistGeo: true,
    rebuildGeo: true,
    seedAdmin: true,
    enableMdns: true,
    ...(commerceFromEnv ? {
      commerceDatabaseUrl: commerceFromEnv,
      identityDatabaseUrl: commerceFromEnv,
      domainDatabaseUrl: commerceFromEnv,
    } : {}),
  });
  bindProcessSignalsOnce();
  startHttpServer(runtime).catch((err) => {
    console.error('[fatal] listen/start failed:', err && err.message ? err.message : err);
    process.exit(1);
  });
}

module.exports = {
  createApp,
  startServer: startHttpServer,
  shutdown,
  get app() {
    return getDefaultApp();
  },
};
