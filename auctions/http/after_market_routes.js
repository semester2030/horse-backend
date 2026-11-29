'use strict';

const { withTransaction } = require('../db');
const harajAfterMarket = require('../services/haraj_after_market');
const { sendAuctionError } = require('../http_errors');


function registerAuctionAfterMarketRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    dispatchAfterHarajNotifications,
    afterHarajActorRole,
    harajObs,
  } = deps;
  router.get('/haraj/after-market', async (req, res) => {
    try {
      const listings = await withTransaction((client) =>
        harajAfterMarket.listDiscovery(client, {
          species: req.query.species,
          limit: req.query.limit,
        }),
      );
      res.json({
        listings,
        settlementImplemented: false,
        ai: harajAfterMarket.AI_STATUS,
        livekit: { implemented: false, classification: 'NOT IMPLEMENTED / NOT TESTED' },
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/:id/after-haraj', auth, requireSessionUser, async (req, res) => {
    try {
      const afterHaraj = await withTransaction((client) =>
        harajAfterMarket.getAfterHaraj(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          actorRole: afterHarajActorRole(req),
        }),
      );
      res.json({
        afterHaraj,
        settlementImplemented: false,
        ai: harajAfterMarket.AI_STATUS,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/after-haraj', auth, requireSessionUser, async (req, res) => {
    try {
      if (req.body?.buyerUserId || req.body?.sellerUserId) {
        return res.status(403).json({
          message: 'Client cannot spoof buyer or seller identity',
          code: 'AFTER_HARAJ_IDENTITY_SPOOF',
        });
      }
      const result = await withTransaction((client) =>
        harajAfterMarket.activateDisposition(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          actorRole: afterHarajActorRole(req),
          mode: req.body?.mode,
          approvedPrice: req.body?.approvedPrice,
          startingPrice: req.body?.startingPrice,
          reservePrice: req.body?.reservePrice,
          minimumIncrement: req.body?.minimumIncrement,
          startAt: req.body?.startAt,
          endAt: req.body?.endAt,
          antiSnipingSeconds: req.body?.antiSnipingSeconds,
          currentPresentation: req.body?.currentPresentation,
          copyLastBid: req.body?.copyLastBid,
          useHighestBid: req.body?.useHighestBid,
          expectedUpdatedAt: req.body?.expectedUpdatedAt,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchAfterHarajNotifications(result.notifications);
      res.status(result.replay ? 200 : 201).json({
        afterHaraj: result.view,
        replay: result.replay,
        settlementImplemented: false,
        ai: harajAfterMarket.AI_STATUS,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/after-haraj/offers', auth, requireSessionUser, async (req, res) => {
    try {
      if (req.body?.buyerUserId || req.body?.sellerUserId) {
        return res.status(403).json({
          message: 'Client cannot spoof buyer or seller identity',
          code: 'AFTER_HARAJ_IDENTITY_SPOOF',
        });
      }
      const result = await withTransaction((client) =>
        harajAfterMarket.submitOffer(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          amount: req.body?.amount,
          stagingExpiresInSeconds: req.body?.stagingExpiresInSeconds,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchAfterHarajNotifications(result.notifications);
      res.status(result.replay ? 200 : 201).json({
        afterHaraj: result.view,
        offerId: result.offerId,
        replay: result.replay,
        settlementImplemented: false,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/after-haraj/offers/:offerId/withdraw', auth, requireSessionUser, async (req, res) => {
    try {
      const result = await withTransaction((client) =>
        harajAfterMarket.withdrawOffer(client, {
          auctionId: req.params.id,
          offerId: req.params.offerId,
          actorUserId: req.authUserId,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchAfterHarajNotifications(result.notifications);
      res.json({ afterHaraj: result.view, replay: result.replay, settlementImplemented: false });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/after-haraj/offers/:offerId/accept', auth, requireSessionUser, async (req, res) => {
    try {
      const result = await withTransaction((client) =>
        harajAfterMarket.decideOffer(client, {
          auctionId: req.params.id,
          offerId: req.params.offerId,
          decision: 'accept',
          actorUserId: req.authUserId,
          actorRole: afterHarajActorRole(req),
          expectedUpdatedAt: req.body?.expectedUpdatedAt,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchAfterHarajNotifications(result.notifications);
      res.json({ afterHaraj: result.view, replay: result.replay, settlementImplemented: false, requestId: req.correlationId });
    } catch (err) {
      if (err.code === 'AFTER_HARAJ_STALE_STATE' || err.status === 409) {
        try { harajObs.recordAfterHarajConflict(); } catch { /* obs */ }
      }
      res.status(err.status || 500).json(harajObs.safeErrorBody(err, req));
    }
  });

  router.post('/:id/after-haraj/offers/:offerId/reject', auth, requireSessionUser, async (req, res) => {
    try {
      const result = await withTransaction((client) =>
        harajAfterMarket.decideOffer(client, {
          auctionId: req.params.id,
          offerId: req.params.offerId,
          decision: 'reject',
          actorUserId: req.authUserId,
          actorRole: afterHarajActorRole(req),
          expectedUpdatedAt: req.body?.expectedUpdatedAt,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchAfterHarajNotifications(result.notifications);
      res.json({ afterHaraj: result.view, replay: result.replay, settlementImplemented: false });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/after-haraj/purchase-intent', auth, requireSessionUser, async (req, res) => {
    try {
      const result = await withTransaction((client) =>
        harajAfterMarket.createPurchaseIntent(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchAfterHarajNotifications(result.notifications);
      res.status(result.replay ? 200 : 201).json({
        afterHaraj: result.view,
        replay: result.replay,
        settlementImplemented: false,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
}

module.exports = { registerAuctionAfterMarketRoutes };
