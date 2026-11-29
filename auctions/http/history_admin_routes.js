'use strict';

const { withTransaction } = require('../db');
const harajAfterMarket = require('../services/haraj_after_market');
const harajHistory = require('../services/haraj_history_analytics');
const { sendAuctionError } = require('../http_errors');


function registerHarajHistoryAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    harajActor,
    rejectClientActor,
  } = deps;
  adminRouter.get(
    '/haraj/history',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const result = await withTransaction((client) =>
          harajHistory.loadHistoryList(client, {
            species: req.query.species,
            status: req.query.status,
            from: req.query.from,
            to: req.query.to,
            afterHarajMode: req.query.afterHarajMode,
            inspectionOutcome: req.query.inspectionOutcome,
            ownerUserId: req.query.ownerUserId || req.query.seller,
            roomSessionId: req.query.roomSessionId,
            sessionId: req.query.sessionId,
            limit: req.query.limit,
          }, { role: 'admin', actorUserId: harajActor(req) }),
        );
        if (req.query.format === 'csv') {
          res.setHeader('Content-Type', 'text/csv; charset=utf-8');
          res.setHeader('Content-Disposition', 'attachment; filename="haraj-history.csv"');
          return res.send(harajHistory.toCsv(result.items));
        }
        res.json({ history: result, ai: harajHistory.AI_STATUS });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/analytics',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const analytics = await withTransaction((client) =>
          harajHistory.getAnalytics(client, {
            species: req.query.species,
            status: req.query.status,
            from: req.query.from,
            to: req.query.to,
            afterHarajMode: req.query.afterHarajMode,
            inspectionOutcome: req.query.inspectionOutcome,
            ownerUserId: req.query.ownerUserId || req.query.seller,
            roomSessionId: req.query.roomSessionId,
            sessionId: req.query.sessionId,
          }, { role: 'admin', actorUserId: harajActor(req) }),
        );
        res.json({ analytics, ai: harajHistory.AI_STATUS });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/history/:id',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const record = await withTransaction((client) =>
          harajHistory.getRecord(client, {
            auctionId: req.params.id,
            actorUserId: harajActor(req),
            actorRole: 'admin',
          }),
        );
        res.json({ history: record, ai: harajHistory.AI_STATUS });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/after-market',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const listings = await withTransaction((client) =>
          harajAfterMarket.listOperatorCases(client, { limit: req.query.limit }),
        );
        res.json({
          listings,
          settlementImplemented: false,
          ai: harajAfterMarket.AI_STATUS,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/after-market/:auctionId',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const afterHaraj = await withTransaction((client) =>
          harajAfterMarket.getAfterHaraj(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            actorRole: 'admin',
          }),
        );
        res.json({ afterHaraj, settlementImplemented: false, ai: harajAfterMarket.AI_STATUS });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/after-market/:auctionId/close',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const result = await withTransaction((client) =>
          harajAfterMarket.adminClose(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            reason: req.body?.reason,
            expectedUpdatedAt: req.body?.expectedUpdatedAt,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: 'haraj.after.close',
          entityType: 'haraj_after_listings',
          entityId: req.params.auctionId,
        });
        res.json({
          afterHaraj: result.view,
          replay: result.replay,
          settlementImplemented: false,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

}

module.exports = { registerHarajHistoryAdminRoutes };
