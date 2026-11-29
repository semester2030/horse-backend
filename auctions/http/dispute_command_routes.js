'use strict';

const { withTransaction } = require('../db');
const { createDispute, assignDispute, resolveDispute, rejectDispute } = require('../services/dispute_service');
const { sendAuctionError } = require('../http_errors');


function registerAuctionDisputeAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    adminActor,
  } = deps;
  adminRouter.post(
    '/auctions/disputes',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const dispute = await withTransaction((client) =>
          createDispute(client, {
            auctionId: req.body?.auctionId,
            bidId: req.body?.bidId,
            reporterUserId: req.body?.reporterUserId || adminActor(req),
            category: req.body?.category,
            description: req.body?.description,
            evidenceRefs: req.body?.evidenceRefs,
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.dispute.create',
          entityType: 'auction_dispute',
          entityId: dispute.id,
        });
        res.status(201).json({ dispute });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/disputes/:id/assign',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const dispute = await withTransaction((client) =>
          assignDispute(client, req.params.id, { adminId: adminActor(req) }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.dispute.assign',
          entityType: 'auction_dispute',
          entityId: dispute.id,
        });
        res.json({ dispute });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/disputes/:id/resolve',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const dispute = await withTransaction((client) =>
          resolveDispute(client, req.params.id, {
            adminId: adminActor(req),
            resolution: req.body?.resolution,
            note: req.body?.note,
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.dispute.resolve',
          entityType: 'auction_dispute',
          entityId: dispute.id,
        });
        res.json({ dispute });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/disputes/:id/reject',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const dispute = await withTransaction((client) =>
          rejectDispute(client, req.params.id, {
            adminId: adminActor(req),
            note: req.body?.note,
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.dispute.reject',
          entityType: 'auction_dispute',
          entityId: dispute.id,
        });
        res.json({ dispute });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

}

module.exports = { registerAuctionDisputeAdminRoutes };
