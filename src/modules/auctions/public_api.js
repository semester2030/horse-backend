'use strict';

/**
 * Application boundary for auctions.
 * Boot, route registration, and worker start/stop stay in auctions/index.js
 * because they share one boot-state object. The pieces below are the real
 * owners; this file names them so a caller does not treat the package as one blob.
 *
 * HTTP registration is composed by auctions/routes.js from auctions/http/*.
 * Business rules stay in auctions/services and auctions/domain. Row reads stay in
 * auctions/services/auction_row_reads.js. Workers start only from
 * startAuctionsLifecycle, not from importing this module.
 */

const config = require('../../../auctions/config');
const db = require('../../../auctions/db');
const { DECISION: audioDecision } = require('../../../auctions/audio/compare');
const lifecycleWorker = require('../../../auctions/services/lifecycle_worker');
const auctions = require('../../../auctions');

module.exports = {
  ENABLE_AUCTIONS: config.ENABLE_AUCTIONS,
  AUCTIONS_DATABASE_URL: config.AUCTIONS_DATABASE_URL,
  isDbConfigured: db.isDbConfigured,
  closePool: db.closePool,
  audioDecision,
  runLifecycleTick: lifecycleWorker.runLifecycleTick,
  initAuctionsModule: auctions.initAuctionsModule,
  registerAuctions: auctions.registerAuctions,
  extendAdminForAuctions: auctions.extendAdminForAuctions,
  startAuctionsLifecycle: auctions.startAuctionsLifecycle,
  stopAuctionsLifecycle: auctions.stopAuctionsLifecycle,
  areAuctionsReady: auctions.areAuctionsReady,
  getAuctionsPublicStatus: auctions.getAuctionsPublicStatus,
  REQUIRED_MIGRATION_ID: db.REQUIRED_MIGRATION_ID,
};
