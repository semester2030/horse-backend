'use strict';

const { withTransaction } = require('../db');
const harajRisk = require('../services/haraj_risk_disputes');
const { sendAuctionError } = require('../http_errors');


function registerHarajCaseAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    harajActor,
    rejectClientActor,
  } = deps;
  adminRouter.get(
    '/haraj/cases',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const cases = await withTransaction((client) =>
          harajRisk.listCases(client, {
            status: req.query.status,
            category: req.query.category,
            limit: req.query.limit,
          }),
        );
        res.json({ cases, ai: harajRisk.AI_STATUS, signalIsNotGuilt: true });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/cases/:id',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const detail = await withTransaction((client) => harajRisk.getCase(client, req.params.id));
        res.json({ ...detail, adminIsNotAuthority: true });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/cases/:id/resolve',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const result = await withTransaction((client) =>
          harajRisk.resolveCase(client, {
            caseId: req.params.id,
            adminId: harajActor(req),
            resolution: req.body?.resolution,
            note: req.body?.note || req.body?.reason,
            expectedUpdatedAt: req.body?.expectedUpdatedAt,
            subjectUserId: req.body?.subjectUserId,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: `haraj.case.resolve.${req.body?.resolution || 'unknown'}`,
          entityType: 'auction_dispute',
          entityId: req.params.id,
        });
        res.json(result);
      } catch (err) {
        if (err.code === 'CASE_STALE_STATE' || err.status === 409) {
          try { require('../services/haraj_observability').recordCaseConflict(); } catch { /* obs */ }
        }
        const harajObs = require('../services/haraj_observability');
        res.status(err.status || 500).json(harajObs.safeErrorBody(err, req));
      }
    },
  );

  adminRouter.post(
    '/haraj/risk/evaluate/:auctionId',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const result = await withTransaction((client) =>
          harajRisk.evaluateDeterministic(client, req.params.auctionId),
        );
        res.json(result);
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

}

module.exports = { registerHarajCaseAdminRoutes };
