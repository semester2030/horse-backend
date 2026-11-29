'use strict';

const { ENABLE_AUCTIONS } = require('../config');
const { withTransaction, isDbConfigured } = require('../db');
const { verifyHost, activateHost, rejectHost, suspendHost, reactivateHost } = require('../services/host_service');
const { sendAuctionError } = require('../http_errors');


function registerAuctionHostAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    adminActor,
  } = deps;
  adminRouter.post(
    '/auctions/hosts/:hostId/verify',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      if (!ENABLE_AUCTIONS || !isDbConfigured()) {
        return res.status(503).json({ message: 'Auctions not enabled/configured' });
      }
      try {
        const host = await withTransaction(async (client) => {
          const verified = await verifyHost(client, req.params.hostId, adminActor(req));
          return activateHost(client, verified.id, adminActor(req));
        });
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.host.verify',
          entityType: 'auction_host',
          entityId: host.id,
        });
        res.json({ host });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/hosts/:hostId/reject',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      try {
        const host = await withTransaction((client) =>
          rejectHost(client, req.params.hostId, adminActor(req), req.body?.reason),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.host.reject',
          entityType: 'auction_host',
          entityId: host.id,
        });
        res.json({ host });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/hosts/:hostId/suspend',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      try {
        const host = await withTransaction((client) =>
          suspendHost(client, req.params.hostId, adminActor(req), req.body?.reason),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.host.suspend',
          entityType: 'auction_host',
          entityId: host.id,
        });
        res.json({ host });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/hosts/:hostId/reactivate',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      try {
        const host = await withTransaction((client) =>
          reactivateHost(client, req.params.hostId, adminActor(req)),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.host.reactivate',
          entityType: 'auction_host',
          entityId: host.id,
        });
        res.json({ host });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );
}

module.exports = { registerAuctionHostAdminRoutes };
