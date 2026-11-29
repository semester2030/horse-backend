'use strict';

const { withTransaction } = require('../db');
const { sendAuctionError } = require('../http_errors');
const { ENABLE_AUCTIONS } = require('../config');
const {
  isDbConfigured,
  areMigrationsReady,
  getSchemaVersion,
  REQUIRED_MIGRATION_ID,
} = require('../db');
const opsNotify = require('../../ops_notify');
const harajInspection = require('../services/haraj_inspection');
const harajAfterMarket = require('../services/haraj_after_market');
const harajReview = require('../services/haraj_auctioneer_review');
const { isHarajAuctioneer } = require('../services/haraj_auctioneer_auth');

function adminActor(req) {
  return req.adminUserId || req.adminUser?.id || 'admin';
}

function auctionsFeatureGate(req, res, next) {
  if (!ENABLE_AUCTIONS) {
    return res.status(404).json({
      message: 'Auctions feature disabled',
      code: 'AUCTIONS_DISABLED',
    });
  }
  if (!isDbConfigured()) {
    return res.status(503).json({
      message: 'Auctions PostgreSQL not configured (AUCTIONS_DATABASE_URL)',
      code: 'AUCTIONS_DB_MISSING',
    });
  }
  if (!areMigrationsReady()) {
    return res.status(503).json({
      message: 'Auctions schema migrations not ready',
      code: 'AUCTIONS_MIGRATIONS_NOT_READY',
      requiredMigrationId: REQUIRED_MIGRATION_ID,
      schemaVersion: getSchemaVersion(),
    });
  }
  next();
}

function notifyItems(ctx, items, forbidden) {
  if (!items || !items.length || !ctx.store) return;
  if (forbidden()) return;
  const idFn = ctx.id || (() => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  for (const item of items) {
    opsNotify.notifyUser(
      { store: ctx.store, id: idFn },
      {
        userId: item.userId,
        title: item.title,
        body: item.body,
        meta: item.meta,
      },
    );
  }
  if (typeof ctx.saveStore === 'function') ctx.saveStore();
}

function createPublicEffects(ctx, { auctionRealtime }) {
  const harajLive = require('../services/haraj_live_room');

  async function runHarajLive(req, res, fn, eventType) {
    try {
      const snapshot = await withTransaction((client) =>
        fn(client, {
          roomSessionId: req.params.roomSessionId,
          auctionId: req.params.auctionId || req.body?.auctionId || req.body?.lotId,
          reason: req.body?.reason,
          actorUserId: req.authUserId,
          admin: false,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      if (auctionRealtime) harajLive.publishIfPossible(auctionRealtime, snapshot, eventType);
      res.json({ snapshot, livekit: snapshot.livekit });
    } catch (err) {
      sendAuctionError(res, err);
    }
  }

  function dispatchInspectionNotifications(items) {
    notifyItems(ctx, items, () => harajInspection.isProductionNotifyForbidden());
  }

  function dispatchAfterHarajNotifications(items) {
    notifyItems(ctx, items, () => harajAfterMarket.isProductionNotifyForbidden());
  }

  function afterHarajActorRole(req) {
    if (isHarajAuctioneer(req.authUser, req.authUserId)) return 'auctioneer';
    return 'user';
  }

  function historyActorRole(req) {
    if (isHarajAuctioneer(req.authUser, req.authUserId)) return 'auctioneer';
    return 'user';
  }

  function reviewAction(handler) {
    return async (req, res) => {
      try {
        const cid = harajReview.correlationId(req);
        const auction = await withTransaction((client) =>
          handler(client, {
            auctionId: req.params.id,
            actorUserId: req.authUserId,
            reason: req.body?.reason,
            sellerMessage: req.body?.sellerMessage,
            internalNote: req.body?.internalNote || req.body?.note,
            expectedStatus: req.body?.expectedStatus,
            expectedVersion: req.body?.expectedVersion,
            correlationId: cid,
          }),
        );
        res.json({ auction });
      } catch (err) {
        sendAuctionError(res, err, 'AUCTIONEER_ACTION_ERROR');
      }
    };
  }

  function audioError(res, err) {
    return sendAuctionError(res, err, 'AUDIO_ERROR', { biddingContinues: true });
  }

  return {
    runHarajLive,
    dispatchInspectionNotifications,
    dispatchAfterHarajNotifications,
    afterHarajActorRole,
    historyActorRole,
    reviewAction,
    audioError,
  };
}

function createAdminEffects(ctx, { auctionRealtime }) {
  const { requireAdminAuth, requirePerm } = ctx;
  const harajLiveAdmin = require('../services/haraj_live_room');

  function harajActor(req) {
    return req.adminUserId || req.adminUser?.id || null;
  }

  function rejectClientActor(req) {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    if (body.createdBy || body.created_by || body.adminId || body.admin === true) {
      const err = new Error('Client-supplied actor identity is not authoritative');
      err.status = 403;
      err.code = 'HARAJ_ACTOR_FORBIDDEN';
      throw err;
    }
  }

  function requireSchedulerOrAdmin(req, res, next) {
    const expected = process.env.HARAJ_SCHEDULER_KEY;
    const provided = req.get('x-haraj-scheduler-key');
    if (expected && provided && provided === expected) {
      req.adminUserId = req.adminUserId || 'system-scheduler';
      req.adminUser = req.adminUser || { id: 'system-scheduler', role: 'scheduler' };
      return next();
    }
    return requireAdminAuth(req, res, () => requirePerm('auctions:ops')(req, res, next));
  }

  async function runAdminLive(req, res, fn, eventType) {
    try {
      rejectClientActor(req);
      const snapshot = await withTransaction((client) =>
        fn(client, {
          roomSessionId: req.params.id,
          auctionId: req.params.auctionId || req.body?.auctionId || req.body?.lotId,
          reason: req.body?.reason,
          actorUserId: harajActor(req),
          admin: true,
          idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
        }),
      );
      if (auctionRealtime) harajLiveAdmin.publishIfPossible(auctionRealtime, snapshot, eventType);
      res.json({ snapshot, livekit: snapshot.livekit });
    } catch (err) {
      sendAuctionError(res, err);
    }
  }

  return {
    harajActor,
    rejectClientActor,
    requireSchedulerOrAdmin,
    runAdminLive,
    adminActor,
  };
}

module.exports = {
  adminActor,
  auctionsFeatureGate,
  createPublicEffects,
  createAdminEffects,
};
