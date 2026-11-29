'use strict';

const { ENABLE_AUCTIONS } = require('../config');
const { withTransaction, isDbConfigured } = require('../db');
const { listHosts } = require('../services/host_service');
const { getPool } = require('../db');
const { freezeAuction, resumeAuction, adminCancelAuction } = require('../services/ops_service');
const { listDisputes } = require('../services/dispute_service');
const { evaluateRiskSignals, listRiskSignals, acknowledgeRiskSignal } = require('../services/risk_service');
const { listAdminAuctions, getAdminAuctionDetail } = require('../services/admin_auction_service');
const { sendAuctionError } = require('../http_errors');


function registerAuctionOpsAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    auctionRealtime,
    adminActor,
  } = deps;
  adminRouter.get(
    '/auctions',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      if (!ENABLE_AUCTIONS || !isDbConfigured()) {
        return res.status(503).json({ message: 'Auctions not enabled/configured' });
      }
      try {
        const auctions = await listAdminAuctions(getPool(), {
          status: req.query.status,
          species: req.query.species,
          ownerUserId: req.query.ownerUserId || req.query.owner,
          hostId: req.query.hostId || req.query.host,
          liveNow: req.query.liveNow,
          fromDate: req.query.from,
          toDate: req.query.to,
          minPrice: req.query.minPrice,
          maxPrice: req.query.maxPrice,
          q: req.query.q,
          limit: req.query.limit,
        });
        res.json({ auctions });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/auctions/disputes',
    requireAdminAuth,
    requirePerm('auctions:disputes'),
    async (req, res) => {
      try {
        const disputes = await listDisputes(getPool(), {
          status: req.query.status,
          auctionId: req.query.auctionId,
          limit: req.query.limit,
        });
        res.json({ disputes });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/auctions/hosts',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const hosts = await withTransaction((client) =>
          listHosts(client, { status: req.query.status, limit: req.query.limit }),
        );
        res.json({ hosts });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/auctions/:id',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const auction = await getAdminAuctionDetail(getPool(), req.params.id, {
          wsHub: ctx.wsHub,
        });
        if (!auction) return res.status(404).json({ message: 'Not found' });
        res.json({ auction });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/auctions/:id/timeline',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const auction = await getAdminAuctionDetail(getPool(), req.params.id, {
          wsHub: ctx.wsHub,
        });
        if (!auction) return res.status(404).json({ message: 'Not found' });
        res.json({ timeline: auction.timeline });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/:id/freeze',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        const auction = await withTransaction((client) =>
          freezeAuction(client, req.params.id, {
            adminId: adminActor(req),
            reason: req.body?.reason,
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.freeze',
          entityType: 'auction',
          entityId: auction.id,
        });
        if (auctionRealtime) auctionRealtime.publishTransition(null, auction, { frozen: true });
        res.json({ auction });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/:id/resume',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        const auction = await withTransaction((client) =>
          resumeAuction(client, req.params.id, {
            adminId: adminActor(req),
            reason: req.body?.reason,
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.resume',
          entityType: 'auction',
          entityId: auction.id,
        });
        if (auctionRealtime) auctionRealtime.publishTransition('frozen', auction);
        res.json({ auction });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/:id/cancel',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        const auction = await withTransaction((client) =>
          adminCancelAuction(client, req.params.id, {
            adminId: adminActor(req),
            reason: req.body?.reason,
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.cancel',
          entityType: 'auction',
          entityId: auction.id,
        });
        if (auctionRealtime) {
          auctionRealtime.publishTransition(null, auction, { reason: req.body?.reason });
        }
        res.json({ auction });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/auctions/:id/risk-signals',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const signals = await listRiskSignals(getPool(), {
          auctionId: req.params.id,
          acknowledged: req.query.acknowledged,
        });
        res.json({ signals });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/:id/risk-signals/evaluate',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      try {
        const signals = await withTransaction((client) =>
          evaluateRiskSignals(client, req.params.id),
        );
        res.json({ signals });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/auctions/risk-signals/:signalId/acknowledge',
    requireAdminAuth,
    requirePerm('auctions:moderate'),
    async (req, res) => {
      try {
        const signal = await withTransaction((client) =>
          acknowledgeRiskSignal(client, req.params.signalId, {
            adminId: adminActor(req),
          }),
        );
        logAudit(ctx, {
          actorId: adminActor(req),
          action: 'auctions.risk.acknowledge',
          entityType: 'auction_risk_signal',
          entityId: signal.id,
        });
        res.json({ signal });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

}

module.exports = { registerAuctionOpsAdminRoutes };
