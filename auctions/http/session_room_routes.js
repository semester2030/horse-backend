'use strict';

const { withTransaction } = require('../db');
const { sendAuctionError } = require('../http_errors');


function registerHarajSessionAdminRoutes(adminRouter, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    logAudit,
    harajActor,
    rejectClientActor,
  } = deps;
  const harajOps = require('../services/haraj_session_room');
  adminRouter.get(
    '/haraj/sessions',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const sessions = await withTransaction((client) =>
          harajOps.listSessions(client, {
            status: req.query.status,
            category: req.query.category || req.query.species,
            limit: req.query.limit,
          }),
        );
        res.json({ sessions });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/sessions',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const idempotencyKey = req.get('idempotency-key') || req.body?.idempotencyKey;
        const session = await withTransaction((client) =>
          harajOps.createSession(client, {
            category: req.body?.category || req.body?.species,
            scheduledStartAt: req.body?.scheduledStartAt,
            scheduledEndAt: req.body?.scheduledEndAt,
            timezone: req.body?.timezone,
            idempotencyKey,
            actorUserId: harajActor(req),
            clientCreatedBy: req.body?.createdBy || req.body?.created_by,
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          actorName: req.adminUser?.name,
          action: 'haraj.session.create',
          entityType: 'haraj_session',
          entityId: session.id,
        });
        res.status(201).json({ session });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/sessions/:id/rooms',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const session = await withTransaction((client) => harajOps.getSession(client, req.params.id));
        res.json({ session, rooms: session.rooms });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/sessions/:id/rooms',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const result = await withTransaction((client) =>
          harajOps.attachRoom(client, {
            sessionId: req.params.id,
            roomId: req.body?.roomId,
            category: req.body?.category,
            code: req.body?.code,
            nameAr: req.body?.nameAr,
            nameEn: req.body?.nameEn,
            auctioneerUserId: req.body?.auctioneerUserId,
            backupAuctioneerUserId: req.body?.backupAuctioneerUserId,
            store: ctx.store,
            claimedAuctioneerId: req.body?.auctioneerId,
            expectedSessionStatus: req.body?.expectedStatus,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
            actorUserId: harajActor(req),
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          actorName: req.adminUser?.name,
          action: 'haraj.room_session.create',
          entityType: 'haraj_room_session',
          entityId: result.roomSession?.id,
        });
        res.status(201).json(result);
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/sessions/:id',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const session = await withTransaction((client) => harajOps.getSession(client, req.params.id));
        res.json({ session });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.patch(
    '/haraj/sessions/:id',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const session = await withTransaction((client) =>
          harajOps.updateSession(client, {
            sessionId: req.params.id,
            scheduledStartAt: req.body?.scheduledStartAt,
            scheduledEndAt: req.body?.scheduledEndAt,
            timezone: req.body?.timezone,
            status: req.body?.status,
            expectedStatus: req.body?.expectedStatus,
            actorUserId: harajActor(req),
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          actorName: req.adminUser?.name,
          action: 'haraj.session.update',
          entityType: 'haraj_session',
          entityId: session.id,
        });
        res.json({ session });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/sessions/:id/cancel',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const session = await withTransaction((client) =>
          harajOps.cancelSession(client, {
            sessionId: req.params.id,
            reason: req.body?.reason,
            expectedStatus: req.body?.expectedStatus,
            actorUserId: harajActor(req),
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          actorName: req.adminUser?.name,
          action: 'haraj.session.cancel',
          entityType: 'haraj_session',
          entityId: session.id,
          note: req.body?.reason || '',
        });
        res.json({ session });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/rooms',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const rooms = await withTransaction((client) =>
          harajOps.listRooms(client, {
            category: req.query.category || req.query.species,
            limit: req.query.limit,
          }),
        );
        res.json({ rooms });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/rooms',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const room = await withTransaction((client) =>
          harajOps.createRoom(client, {
            category: req.body?.category,
            code: req.body?.code,
            nameAr: req.body?.nameAr,
            nameEn: req.body?.nameEn,
            idempotencyKey: req.get('idempotency-key') || req.body?.idempotencyKey,
            actorUserId: harajActor(req),
          }),
        );
        res.status(201).json({ room });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.post(
    '/haraj/rooms/:id/lot-eligibility',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const check = await withTransaction((client) =>
          harajOps.assertLotFitsRoom(client, {
            roomId: req.params.id,
            auctionId: req.body?.auctionId,
          }),
        );
        res.json(check);
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.get(
    '/haraj/rooms/:id',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const room = await withTransaction((client) => harajOps.getRoom(client, req.params.id));
        res.json({ room });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.patch(
    '/haraj/rooms/:id',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const room = await withTransaction((client) =>
          harajOps.updateRoom(client, {
            roomId: req.params.id,
            nameAr: req.body?.nameAr,
            nameEn: req.body?.nameEn,
            status: req.body?.status,
            actorUserId: harajActor(req),
          }),
        );
        res.json({ room });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );

  adminRouter.patch(
    '/haraj/room-sessions/:id',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    async (req, res) => {
      try {
        rejectClientActor(req);
        const session = await withTransaction((client) =>
          harajOps.assignAuctioneer(client, {
            roomSessionId: req.params.id,
            auctioneerUserId: req.body?.auctioneerUserId,
            backupAuctioneerUserId: req.body?.backupAuctioneerUserId,
            store: ctx.store,
            claimedAuctioneerId: req.body?.auctioneerId,
            actorUserId: harajActor(req),
          }),
        );
        logAudit(ctx, {
          actorId: harajActor(req),
          actorName: req.adminUser?.name,
          action: 'haraj.auctioneer.assign',
          entityType: 'haraj_room_session',
          entityId: req.params.id,
        });
        res.json({ session });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );
}

module.exports = { registerHarajSessionAdminRoutes };
