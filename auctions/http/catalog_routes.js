'use strict';

const { withTransaction } = require('../db');
const { closeAuctionAtomic } = require('../services/auction_service');
const harajG10 = require('../services/haraj_bidder_security');
const harajInspection = require('../services/haraj_inspection');
const harajAfterMarket = require('../services/haraj_after_market');
  const { assertOwnerForLifecycle } = require('../services/lifecycle_auth');
  const harajReview = require('../services/haraj_auctioneer_review');
const { getPool } = require('../db');
const { sendAuctionError } = require('../http_errors');
const catalogCommands = require('../services/auction_catalog_commands');


function registerAuctionCatalogRoutes(router, deps) {
  const {
    ctx,
    auth,
    requireSessionUser,
    auctionRealtime,
    realtimeMode,
    dispatchInspectionNotifications,
    harajObs,
    queryService,
    requireListingLocationSnapshot,
    requireAuctionOwnerLocation,
    recordQualifiedView,
    getBidAggregates,
    getExtensionsCount,
  } = deps;
  const auctionRowReads = require('../services/auction_row_reads');
  router.get('/', async (req, res) => {
    try {
      const { getPool } = require('../db');
      const pool = getPool();
      let list = await queryService.listAuctions(pool, {
        bucket: req.query.bucket,
        species: req.query.species,
        videoId: req.query.videoId,
        limit: req.query.limit,
      });
      const store = ctx.store;
      if (store) {
        list = list.map((a) => queryService.enrichVideoFromStore(a, store));
      }
      res.json({
        auctions: list,
        serverTime: new Date().toISOString(),
        realtimeMode,
      });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTION_LIST_ERROR');
    }
  });

  router.get('/:id', async (req, res) => {
    try {
      const { getPool } = require('../db');
      const pool = getPool();
      let auction = await queryService.getAuctionById(pool, req.params.id, {
        wsHub: ctx.wsHub,
      });
      if (!auction) {
        return res.status(404).json({ message: 'Auction not found', code: 'AUCTION_NOT_FOUND' });
      }
      if (ctx.store) {
        auction = queryService.enrichVideoFromStore(auction, ctx.store);
      }
      const page = await queryService.listBids(pool, req.params.id, { limit: 20 });
      const host = await queryService.getHostBookingForAuction(pool, req.params.id);
      auction.harajReview = await harajReview.sellerReviewSummary(pool, {
        id: auction.id,
        status: auction.status,
      });
      auction.harajInspection = await harajInspection.publicSummary(pool, auction.id);
      auction.harajAfterMarket = await harajAfterMarket.publicSummary(pool, auction.id);
      res.json({
        auction,
        bids: page.bids,
        bidsNextCursor: page.nextCursor,
        host,
        serverTime: new Date().toISOString(),
      });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTION_GET_ERROR');
    }
  });

  router.get('/:id/bids', async (req, res) => {
    try {
      const { getPool } = require('../db');
      const page = await queryService.listBids(getPool(), req.params.id, {
        limit: req.query.limit,
        cursor: req.query.cursor,
        includeBidderId: false,
      });
      res.json({
        bids: page.bids,
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/views', auth, requireSessionUser, async (req, res) => {
    try {
      const { getPool } = require('../db');
      const pool = getPool();
      const auction = await queryService.getAuctionById(pool, req.params.id, {
        wsHub: ctx.wsHub,
      });
      if (!auction) {
        return res.status(404).json({ message: 'Auction not found', code: 'AUCTION_NOT_FOUND' });
      }
      const result = await recordQualifiedView(pool, {
        auctionId: req.params.id,
        viewerKey: String(req.authUserId),
      });
      const { loadAuctionMetrics } = require('../services/metrics_service');
      const fresh = await loadAuctionMetrics(pool, req.params.id);
      res.json({
        view: result,
        metrics: {
          viewCount: fresh.viewCount,
          uniqueViewers: fresh.uniqueViewers,
          liveViewers: auction.liveViewers,
          uniqueBidders: fresh.uniqueBidders,
          bidCount: fresh.bidCount,
          inserted: result.inserted,
        },
      });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTION_VIEW_ERROR');
    }
  });

  router.post('/', auth, requireSessionUser, async (req, res) => {
    try {
      harajObs.applyInject(req, 'media');
      const plan = catalogCommands.planAuctionCreate({
        rawBody: req.body,
        actorUserId: req.authUserId,
        store: ctx.store,
        requireAuctionOwnerLocation,
        requireListingLocationSnapshot,
      });
      if (!plan.ok) {
        return res.status(plan.status).json({ message: plan.message, code: plan.code });
      }
      const auction = await withTransaction((client) =>
        catalogCommands.commitAuctionCreate(client, plan, req.authUserId),
      );
      res.status(201).json({ auction });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTION_ERROR');
    }
  });

  router.patch('/:id', auth, requireSessionUser, async (req, res) => {
    try {
      const plan = catalogCommands.planDraftPatch({
        body: req.body || {},
        actorUserId: req.authUserId,
        requireAuctionOwnerLocation,
      });
      if (!plan.ok) {
        return res.status(plan.status).json({ message: plan.message, code: plan.code });
      }
      const auction = await withTransaction((client) =>
        catalogCommands.updateOwnedDraft(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          patch: plan.patch,
        }),
      );
      res.json({ auction });
    } catch (err) {
      sendAuctionError(res, err, 'AUCTION_PATCH_ERROR');
    }
  });

  router.post('/:id/submit-review', auth, requireSessionUser, async (req, res) => {
    try {
      const submitted = await withTransaction((client) =>
        catalogCommands.submitOwnedAuction(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          submitBody: req.body || {},
        }),
      );
      if (auctionRealtime) {
        auctionRealtime.publishTransition(submitted.beforeStatus, submitted.auction);
      }
      res.json({ auction: submitted.auction });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/schedule', auth, requireSessionUser, async (req, res) => {
    try {
      const scheduled = await withTransaction((client) =>
        catalogCommands.scheduleOwnedAuction(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
        }),
      );
      if (auctionRealtime) {
        auctionRealtime.publishTransition(scheduled.beforeStatus, scheduled.auction);
      }
      res.json({ auction: scheduled.auction });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/go-live', auth, requireSessionUser, async (req, res) => {
    try {
      const live = await withTransaction((client) =>
        catalogCommands.goLiveOwnedAuction(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
        }),
      );
      if (auctionRealtime) {
        auctionRealtime.publishTransition(live.beforeStatus, live.auction);
      }
      res.json({ auction: live.auction });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/bids', auth, requireSessionUser, async (req, res) => {
    try {
      harajObs.applyInject(req, 'handler');
      const idempotencyKey =
        req.headers['idempotency-key'] || req.body?.idempotencyKey;
      const result = await withTransaction((client) =>
        harajG10.placeBidGuarded(client, {
          auctionId: req.params.id,
          bidderUserId: req.authUserId,
          amount: req.body?.amount,
          idempotencyKey,
          expectedVersion: req.body?.expectedVersion,
          clientBody: req.body,
          correlationId: req.correlationId || idempotencyKey,
        }),
      );
      harajObs.observeBidOutcome({
        replay: result.replay,
        accepted: !result.replay,
        businessRejected: false,
        code: result.replay ? 'BID_IDEMPOTENT_REPLAY' : 'BID_ACCEPTED',
      });
      if (auctionRealtime && result.auction && !result.replay) {
        let metrics = {};
        try {
          const pool = getPool();
          const bids = await getBidAggregates(pool, result.auction.id);
          const extensionsCount = await getExtensionsCount(pool, result.auction.id);
          metrics = { ...bids, extensionsCount };
        } catch (pubErr) {
          harajObs.logStructured('error', 'auction.bid.metrics_degraded', {
            requestId: req.correlationId,
            auctionId: result.auction.id,
            taxonomy: 'DEPENDENCY_FAILURE',
            code: pubErr.code || null,
          });
        }
        auctionRealtime.publishBidAccepted(result.auction, result.bid, {
          wasExtended: result.wasExtended,
          metrics,
        });
      }
      res.status(result.replay ? 200 : 201).json({ ...result, requestId: req.correlationId });
    } catch (err) {
      const status = err.status || 500;
      const taxonomy = harajObs.classify(err, status);
      harajObs.observeBidOutcome({
        replay: false,
        accepted: false,
        businessRejected: taxonomy === 'BUSINESS_REJECTION' || taxonomy === 'CONFLICT' || taxonomy === 'AUTHORIZATION',
        code: err.code,
      });
      res.locals.errorCode = err.code;
      res.status(status).json(harajObs.safeErrorBody(err, req));
    }
  });

  router.post('/:id/close', auth, requireSessionUser, async (req, res) => {
    try {
      let closedPayload;
      const auction = await withTransaction(async (client) => {
        await assertOwnerForLifecycle(client, req.params.id, req.authUserId);
        const closed = await closeAuctionAtomic(client, req.params.id, {
          actorUserId: req.authUserId,
        });
        const ensured = await harajInspection.ensureAfterClose(client, {
          auction: closed,
          actorUserId: req.authUserId,
        });
        closedPayload = await auctionRowReads.latestClosedEventPayload(client, req.params.id);
        return { closed, notifications: ensured?.notifications || [] };
      });
      dispatchInspectionNotifications(auction.notifications);
      if (auctionRealtime) {
        auctionRealtime.publishClosed(auction.closed, closedPayload);
      }
      res.json({ auction: auction.closed, inspectionCreated: Boolean(auction.notifications?.length) });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/:id/events', auth, requireSessionUser, async (req, res) => {
    try {
      const { getPool } = require('../db');
      const rows = await auctionRowReads.listAuctionEvents(getPool(), req.params.id);
      res.json({ events: rows });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

}

module.exports = { registerAuctionCatalogRoutes };
