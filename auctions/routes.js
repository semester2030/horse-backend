'use strict';

const express = require('express');
const { createAuctionAudioProvider } = require('./audio');
const harajObs = require('./services/haraj_observability');
const queryService = require('./services/auction_query_service');
const {
  requireListingLocationSnapshot,
  requireAuctionOwnerLocation,
} = require('./services/location_snapshot');
const {
  recordQualifiedView,
  getBidAggregates,
  getExtensionsCount,
} = require('./services/metrics_service');
const {
  auctionsFeatureGate,
  createPublicEffects,
  createAdminEffects,
} = require('./http/effects');
const { registerAuctionReadinessRoutes } = require('./http/readiness_routes.js');
const { registerAuctionSellerRoutes } = require('./http/seller_routes.js');
const { registerAuctionReviewQueueRoutes } = require('./http/review_queue_routes.js');
const { registerAuctionInspectionRoutes } = require('./http/inspection_routes.js');
const { registerAuctionHistoryRoutes } = require('./http/history_routes.js');
const { registerAuctionAfterMarketRoutes } = require('./http/after_market_routes.js');
const { registerAuctionEligibilityRoutes } = require('./http/eligibility_routes.js');
const { registerAuctionLiveRoomRoutes } = require('./http/live_room_routes.js');
const { registerAuctionReviewDecisionRoutes } = require('./http/review_decision_routes.js');
const { registerAuctionCatalogRoutes } = require('./http/catalog_routes.js');
const { registerAuctionHostRoutes } = require('./http/host_routes.js');
const { registerAuctionAudioRoutes } = require('./http/audio_routes.js');
const { registerAuctionHostBookingRoutes } = require('./http/host_booking_routes.js');
const { registerHarajCatalogAdminRoutes } = require('./http/haraj_catalog_routes.js');
const { registerHarajScheduleAdminRoutes } = require('./http/schedule_routes.js');
const { registerHarajSessionAdminRoutes } = require('./http/session_room_routes.js');
const { registerHarajQueueAdminRoutes } = require('./http/queue_routes.js');
const { registerHarajLiveAdminRoutes } = require('./http/live_admin_routes.js');
const { registerHarajBidderAdminRoutes } = require('./http/bidder_routes.js');
const { registerHarajInspectionAdminRoutes } = require('./http/inspection_admin_routes.js');
const { registerHarajCaseAdminRoutes } = require('./http/case_routes.js');
const { registerHarajOpsAdminRoutes } = require('./http/ops_routes.js');
const { registerHarajHistoryAdminRoutes } = require('./http/history_admin_routes.js');
const { registerAuctionOpsAdminRoutes } = require('./http/auction_admin_routes.js');
const { registerAuctionDisputeAdminRoutes } = require('./http/dispute_command_routes.js');
const { registerAuctionHostAdminRoutes } = require('./http/host_admin_routes.js');
const { registerAuctionReviewAdminRoutes } = require('./http/review_admin_routes.js');

function registerAuctionRoutes(app, ctx) {
  const router = express.Router();
  const { auth, requireSessionUser, auctionRealtime } = ctx;
  const audio = createAuctionAudioProvider();
  const realtimeMode = 'WS_PHASE3_REST_AUTHORITY';
  const effects = createPublicEffects(ctx, { auctionRealtime });
  const deps = {
    ctx, auth, requireSessionUser, auctionRealtime, audio, realtimeMode,
    harajObs, queryService, requireListingLocationSnapshot, requireAuctionOwnerLocation,
    recordQualifiedView, getBidAggregates, getExtensionsCount,
    ...effects,
  };
  router.use(auctionsFeatureGate);
  registerAuctionReadinessRoutes(router, deps);
  registerAuctionSellerRoutes(router, deps);
  registerAuctionReviewQueueRoutes(router, deps);
  registerAuctionInspectionRoutes(router, deps);
  registerAuctionHistoryRoutes(router, deps);
  registerAuctionAfterMarketRoutes(router, deps);
  registerAuctionEligibilityRoutes(router, deps);
  registerAuctionLiveRoomRoutes(router, deps);
  registerAuctionReviewDecisionRoutes(router, deps);
  registerAuctionCatalogRoutes(router, deps);
  registerAuctionHostRoutes(router, deps);
  registerAuctionAudioRoutes(router, deps);
  registerAuctionHostBookingRoutes(router, deps);
  app.use('/auctions', router);
}

function registerAuctionAdminRoutes(adminRouter, ctx) {
  const { requireAdminAuth, requirePerm, logAudit, auctionRealtime } = ctx;
  const effects = createAdminEffects(ctx, { auctionRealtime });
  const deps = {
    ctx, requireAdminAuth, requirePerm, logAudit, auctionRealtime, ...effects,
  };
  registerHarajCatalogAdminRoutes(adminRouter, deps);
  registerHarajScheduleAdminRoutes(adminRouter, deps);
  registerHarajSessionAdminRoutes(adminRouter, deps);
  registerHarajQueueAdminRoutes(adminRouter, deps);
  registerHarajLiveAdminRoutes(adminRouter, deps);
  registerHarajBidderAdminRoutes(adminRouter, deps);
  registerHarajInspectionAdminRoutes(adminRouter, deps);
  registerHarajCaseAdminRoutes(adminRouter, deps);
  registerHarajOpsAdminRoutes(adminRouter, deps);
  registerHarajHistoryAdminRoutes(adminRouter, deps);
  registerAuctionOpsAdminRoutes(adminRouter, deps);
  registerAuctionDisputeAdminRoutes(adminRouter, deps);
  registerAuctionHostAdminRoutes(adminRouter, deps);
  registerAuctionReviewAdminRoutes(adminRouter, deps);
}

module.exports = {
  registerAuctionRoutes,
  registerAuctionAdminRoutes,
  auctionsFeatureGate,
};
