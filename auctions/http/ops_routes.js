'use strict';

const { ENABLE_AUCTIONS } = require('../config');
const { withTransaction, isDbConfigured, areMigrationsReady, getSchemaVersion } = require('../db');
const harajCommandCenter = require('../services/haraj_admin_command_center');
const { sendAuctionError } = require('../http_errors');


function registerHarajOpsAdminRoutes(adminRouter, deps) {
  const {
    requireAdminAuth,
    requirePerm,
    rejectClientActor,
  } = deps;
  const auctionRowReads = require('../services/auction_row_reads');
  adminRouter.get(
    '/haraj/command-center',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const overview = await withTransaction((client) => harajCommandCenter.getOverview(client));
        const harajObs = require('../services/haraj_observability');
        res.json({
          overview: {
            ...overview,
            opsHealth: {
              ...harajObs.getReadiness({
                auctionsReady: ENABLE_AUCTIONS && isDbConfigured() && areMigrationsReady(),
                dbConfigured: isDbConfigured(),
                schemaVersion: getSchemaVersion(),
                migrationsReady: areMigrationsReady(),
              }),
              metrics: harajObs.snapshot().metrics,
              status: harajObs.getReadiness({
                auctionsReady: ENABLE_AUCTIONS && isDbConfigured() && areMigrationsReady(),
                dbConfigured: isDbConfigured(),
                schemaVersion: getSchemaVersion(),
                migrationsReady: areMigrationsReady(),
              }).ready ? 'HEALTHY' : 'UNAVAILABLE',
            },
          },
          ai: harajCommandCenter.AI_STATUS,
          adminIsNotAuthority: true,
        });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/ops-health',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      const harajObs = require('../services/haraj_observability');
      const readiness = harajObs.getReadiness({
        auctionsReady: ENABLE_AUCTIONS && isDbConfigured() && areMigrationsReady(),
        dbConfigured: isDbConfigured(),
        schemaVersion: getSchemaVersion(),
        migrationsReady: areMigrationsReady(),
      });
      let invariants = null;
      try {
        invariants = await withTransaction((client) => harajObs.runInvariants(client));
      } catch (err) {
        harajObs.logStructured('error', 'ops.invariants_failed', {
          requestId: req.correlationId,
          code: err.code || null,
        });
      }
      res.json({
        readiness,
        snapshot: harajObs.snapshot(),
        invariants,
        requestId: req.correlationId,
        adminIsNotAuthority: true,
        secretsOmitted: true,
      });
    },
  );

  adminRouter.get(
    '/haraj/ops-logs',
    requireAdminAuth,
    requirePerm('auctions:read'),
    (req, res) => {
      const harajObs = require('../services/haraj_observability');
      res.json({ logs: harajObs.recentLogs(), requestId: req.correlationId });
    },
  );

  adminRouter.post(
    '/haraj/ops/inject',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    (req, res) => {
      try {
        rejectClientActor(req);
        const harajObs = require('../services/haraj_observability');
        const result = harajObs.setRuntimeInject(req.body?.mode || null, {
          roomId: req.body?.roomId,
          actor: 'admin',
        });
        res.json({ inject: result, requestId: req.correlationId });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/ops/probe',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const harajObs = require('../services/haraj_observability');
        const auctionId = req.body?.auctionId;
        const readOnly = Boolean(req.body?.readOnly);
        let beforeUpdatedAt = null;
        const count = await withTransaction(async (client) => {
          const probed = await auctionRowReads.probeAuctionCount(client, auctionId, readOnly);
          beforeUpdatedAt = probed.beforeUpdatedAt;
          return probed.count;
        });
        harajObs.logStructured('info', 'g17.probe', {
          requestId: req.correlationId,
          auctionId: auctionId || null,
          phase: req.body?.phase || 'handler',
          note: req.body?.note || null,
        });
        try {
          harajObs.applyInject(req, req.body?.phase || 'handler');
        } catch (err) {
          return res.status(err.status || 500).json({
            ...harajObs.safeErrorBody(err, req),
            auctionsCount: count,
            beforeUpdatedAt,
            businessTruthUnchanged: true,
            businessCommitted: (req.body?.phase || 'handler') === 'notify',
            phase: req.body?.phase || 'handler',
          });
        }
        res.json({
          ok: true,
          auctionsCount: count,
          beforeUpdatedAt,
          requestId: req.correlationId,
        });
      } catch (err) {
        const harajObs = require('../services/haraj_observability');
        res.status(err.status || 500).json({
          ...harajObs.safeErrorBody(err, req),
          businessTruthUnchanged: err.code === 'G17_INJECTED_ROLLBACK',
        });
      }
    },
  );

}

module.exports = { registerHarajOpsAdminRoutes };
