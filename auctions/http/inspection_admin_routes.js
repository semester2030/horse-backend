'use strict';

const { withTransaction } = require('../db');
const harajInspection = require('../services/haraj_inspection');
const harajRisk = require('../services/haraj_risk_disputes');
const { sendAuctionError } = require('../http_errors');


function registerHarajInspectionAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    harajActor,
    rejectClientActor,
  } = deps;
  adminRouter.get(
    '/haraj/inspections',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const cases = await withTransaction((client) =>
          harajInspection.listCases(client, {
            actorUserId: harajActor(req),
            actorRole: 'admin',
            limit: req.query.limit,
          }),
        );
        res.json({ cases, settlementImplemented: false });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/inspections/:auctionId',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const inspection = await withTransaction((client) =>
          harajInspection.getInspectionCase(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            actorRole: 'admin',
          }),
        );
        res.json({ inspection, settlementImplemented: false });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/inspections/:auctionId/ensure',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const result = await withTransaction((client) =>
          harajInspection.ensureInspectionCase(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            actorRole: 'admin',
            windowHours: req.body?.windowHours,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: 'haraj.inspection.ensure',
          entityType: 'haraj_inspection',
          entityId: req.params.auctionId,
        });
        res.status(result.replay ? 200 : 201).json({
          inspection: result.case,
          replay: result.replay,
          settlementImplemented: false,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/inspections/:auctionId/resolve',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const result = await withTransaction(async (client) => {
          const out = await harajInspection.resolveMismatch(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            actorRole: 'admin',
            resolution: req.body?.resolution,
            note: req.body?.note,
            expectedUpdatedAt: req.body?.expectedUpdatedAt,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
          });
          if (req.body?.resolution === 'confirm_mismatch') {
            out.g16 = await harajRisk.escalateMismatch(client, {
              auctionId: req.params.auctionId,
              actorUserId: harajActor(req),
              inspectionId: out.case?.inspectionId,
              awardId: out.case?.awardId,
            });
          }
          return out;
        });
        logAudit(ctx, {
          actorId: harajActor(req),
          action: `haraj.inspection.resolve.${req.body?.resolution || 'unknown'}`,
          entityType: 'haraj_inspection',
          entityId: req.params.auctionId,
        });
        res.json({
          inspection: result.case,
          replay: result.replay,
          settlementImplemented: false,
          g16: result.g16 || null,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/inspections/:auctionId/expire',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        const inspection = await withTransaction((client) =>
          harajInspection.expireCheck(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            actorRole: 'admin',
            stagingForce: req.body?.stagingForce === true,
          }),
        );
        res.json({ inspection, settlementImplemented: false });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/inspections/:auctionId/expert-finding',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const inspection = await withTransaction((client) =>
          harajInspection.addExpertFinding(client, {
            auctionId: req.params.auctionId,
            actorUserId: harajActor(req),
            actorRole: 'admin',
            performed: req.body?.performed,
            observations: req.body?.observations,
            documents: req.body?.documents,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: 'haraj.inspection.expert_finding',
          entityType: 'haraj_inspection',
          entityId: req.params.auctionId,
        });
        res.json({ inspection, settlementImplemented: false });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

}

module.exports = { registerHarajInspectionAdminRoutes };
