'use strict';

const { withTransaction } = require('../db');
const harajG10 = require('../services/haraj_bidder_security');
const { sendAuctionError } = require('../http_errors');


function registerHarajBidderAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    harajActor,
    rejectClientActor,
  } = deps;
  adminRouter.get(
    '/haraj/bidders/:userId',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const dossier = await withTransaction((client) => harajG10.getBidderDossier(client, req.params.userId));
        res.json({
          dossier,
          lockOrder: harajG10.LOCK_ORDER,
          invariant: harajG10.EXPOSURE_INVARIANT,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.put(
    '/haraj/bidders/:userId',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const profile = await withTransaction((client) =>
          harajG10.upsertBidderProfile(client, {
            userId: req.params.userId,
            eligibilityStatus: req.body?.eligibilityStatus,
            bidLimit: req.body?.bidLimit,
            adminId: harajActor(req),
            suspendedReason: req.body?.suspendedReason,
            revokedReason: req.body?.revokedReason,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: 'haraj.bidder.upsert',
          entityType: 'haraj_bidder_profile',
          entityId: req.params.userId,
        });
        res.json({ profile });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/bidders/:userId/security',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const security = await withTransaction((client) =>
          harajG10.issueStagingTestSecurity(client, {
            userId: req.params.userId,
            authorizedLimit: req.body?.authorizedLimit,
            adminId: harajActor(req),
            expiresAt: req.body?.expiresAt,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: 'haraj.bidder.security.issue',
          entityType: 'haraj_bid_security',
          entityId: security.id,
        });
        res.status(201).json({
          security,
          provider: harajG10.STAGING_TEST_PROVIDER,
          realMoney: false,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/bidders/:userId/suspend',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const profile = await withTransaction((client) =>
          harajG10.upsertBidderProfile(client, {
            userId: req.params.userId,
            eligibilityStatus: 'suspended',
            adminId: harajActor(req),
            suspendedReason: req.body?.reason || 'admin_suspend',
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          action: 'haraj.bidder.suspend',
          entityType: 'haraj_bidder_profile',
          entityId: req.params.userId,
        });
        res.json({ profile });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

}

module.exports = { registerHarajBidderAdminRoutes };
