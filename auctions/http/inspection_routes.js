'use strict';

const { withTransaction } = require('../db');
const harajInspection = require('../services/haraj_inspection');
const harajRisk = require('../services/haraj_risk_disputes');
  const { requireHarajAuctioneer, isHarajAuctioneer } = require('../services/haraj_auctioneer_auth');
const { sendAuctionError } = require('../http_errors');


function registerAuctionInspectionRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    dispatchInspectionNotifications,
    harajObs,
  } = deps;
  router.get('/haraj/inspections/mine', auth, requireSessionUser, async (req, res) => {
    try {
      const cases = await withTransaction((client) =>
        harajInspection.listCases(client, {
          actorUserId: req.authUserId,
          actorRole: 'buyer',
          limit: req.query.limit,
        }),
      );
      res.json({
        cases,
        serverTime: new Date().toISOString(),
        settlementImplemented: false,
        livekit: { implemented: false, classification: 'NOT IMPLEMENTED / NOT TESTED' },
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/haraj/inspections', auth, requireSessionUser, requireHarajAuctioneer, async (req, res) => {
    try {
      const cases = await withTransaction((client) =>
        harajInspection.listCases(client, {
          actorUserId: req.authUserId,
          actorRole: 'auctioneer',
          limit: req.query.limit,
        }),
      );
      res.json({ cases, serverTime: new Date().toISOString() });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/:id/inspection', auth, requireSessionUser, async (req, res) => {
    try {
      const inspection = await withTransaction((client) =>
        harajInspection.getInspectionCase(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          actorRole: isHarajAuctioneer(req.authUser, req.authUserId) ? 'auctioneer' : undefined,
        }),
      );
      res.json({
        inspection,
        serverTime: new Date().toISOString(),
        settlementImplemented: false,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/inspection/ensure', auth, requireSessionUser, async (req, res) => {
    try {
      const result = await withTransaction((client) =>
        harajInspection.ensureInspectionCase(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          actorRole: 'buyer',
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      dispatchInspectionNotifications(result.notifications);
      res.status(result.replay ? 200 : 201).json({
        inspection: result.case,
        replay: result.replay,
        settlementImplemented: false,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/inspection/decision', auth, requireSessionUser, async (req, res) => {
    try {
      if (req.body?.winnerUserId || req.body?.winner_user_id || req.body?.userId || req.body?.auctionId) {
        return res.status(403).json({
          message: 'Client-supplied winner/user/auction identity is not authoritative',
          code: 'INSPECTION_CLIENT_AUTHORITY_FORBIDDEN',
        });
      }
      const result = await withTransaction(async (client) => {
        const out = await harajInspection.submitBuyerDecision(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          outcome: req.body?.outcome,
          reasonCategory: req.body?.reasonCategory,
          statement: req.body?.statement,
          evidence: req.body?.evidence,
          expectedUpdatedAt: req.body?.expectedUpdatedAt,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        });
        if (out.case?.awardStatus === 'withdrawn') {
          out.g16 = await harajRisk.escalateWithdrawal(client, {
            auctionId: req.params.id,
            actorUserId: req.authUserId,
            buyerUserId: out.case.winnerUserId,
            awardId: out.case.awardId,
          });
        }
        return out;
      });
      try {
        harajObs.applyInject(req, 'notify');
        dispatchInspectionNotifications(result.notifications);
      } catch (notifyErr) {
        harajObs.logStructured('error', 'notify.failed_after_commit', {
          requestId: req.correlationId,
          auctionId: req.params.id,
          taxonomy: 'DEPENDENCY_FAILURE',
          code: notifyErr.code || null,
          businessCommitted: true,
        });
      }
      res.json({
        inspection: result.case,
        replay: result.replay,
        settlementImplemented: false,
        g16: result.g16 || null,
      });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/inspection/seller-response', auth, requireSessionUser, async (req, res) => {
    try {
      const result = await withTransaction((client) =>
        harajInspection.sellerRespond(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          statement: req.body?.statement,
          expectedUpdatedAt: req.body?.expectedUpdatedAt,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      res.json({ inspection: result.case, replay: result.replay });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/:id/inspection/schedule', auth, requireSessionUser, requireHarajAuctioneer, async (req, res) => {
    try {
      if (req.body?.winnerUserId || req.body?.currentPrice || req.body?.bidAmount) {
        return res.status(403).json({
          message: 'Auctioneer cannot change winner, bids, or money',
          code: 'INSPECTION_AUCTIONEER_FORBIDDEN',
        });
      }
      const inspection = await withTransaction((client) =>
        harajInspection.scheduleInspection(client, {
          auctionId: req.params.id,
          actorUserId: req.authUserId,
          actorRole: 'auctioneer',
          scheduledAt: req.body?.scheduledAt,
          notes: req.body?.notes,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      res.json({ inspection });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
}

module.exports = { registerAuctionInspectionRoutes };
