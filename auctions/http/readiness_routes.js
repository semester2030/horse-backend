'use strict';

const { ENABLE_AUCTIONS, SETTLEMENT_NOTE } = require('../config');
const { isDbConfigured, areMigrationsReady, getSchemaVersion, REQUIRED_MIGRATION_ID } = require('../db');


function registerAuctionReadinessRoutes(router, deps) {
  const {
    audio,
    realtimeMode,
    harajObs,
  } = deps;
  router.get('/ready', (req, res) => {
    const readiness = harajObs.getReadiness({
      auctionsReady: ENABLE_AUCTIONS && isDbConfigured() && areMigrationsReady(),
      dbConfigured: isDbConfigured(),
      schemaVersion: getSchemaVersion(),
      migrationsReady: areMigrationsReady(),
    });
    res.status(readiness.ready ? 200 : 503).json({ ...readiness, requestId: req.correlationId });
  });

  router.get('/status', (req, res) => {
    res.json({
      enabled: ENABLE_AUCTIONS,
      dbConfigured: isDbConfigured(),
      migrationsReady: areMigrationsReady(),
      schemaVersion: getSchemaVersion(),
      requiredMigrationId: REQUIRED_MIGRATION_ID,
      ready: ENABLE_AUCTIONS && isDbConfigured() && areMigrationsReady(),
      audioProvider: audio.name,
      audioConfigured: audio.isConfigured,
      audioWired: audio.name !== 'noop' && audio.isConfigured,
      settlementNote: SETTLEMENT_NOTE,
      v1Species: ['horse', 'camel', 'falcon'],
      realtimeMode: realtimeMode,
      requestId: req.correlationId,
      version: harajObs.deployedVersion(),
    });
  });
}

module.exports = { registerAuctionReadinessRoutes };
