'use strict';

const { withTransaction } = require('../db');
const { sendAuctionError } = require('../http_errors');


function registerHarajLiveAdminRoutes(adminRouter, deps) {
  const {
    requireAdminAuth,
    requirePerm,
    runAdminLive,
  } = deps;
  const harajLiveAdmin = require('../services/haraj_live_room');
  adminRouter.get(
    '/haraj/room-sessions/:id/live',
    requireAdminAuth,
    requirePerm('auctions:read'),
    async (req, res) => {
      try {
        const snapshot = await withTransaction((client) => harajLiveAdmin.getSnapshot(client, req.params.id));
        res.json({ snapshot, reconnect: true });
      } catch (err) {
        sendAuctionError(res, err);
      }
    },
  );
  adminRouter.post('/haraj/room-sessions/:id/ready', requireAdminAuth, requirePerm('auctions:ops'), (req, res) =>
    runAdminLive(req, res, harajLiveAdmin.readyRoom, 'room.ready'),
  );
  adminRouter.post('/haraj/room-sessions/:id/start', requireAdminAuth, requirePerm('auctions:ops'), (req, res) =>
    runAdminLive(req, res, harajLiveAdmin.startRoom, 'room.live'),
  );
  adminRouter.post('/haraj/room-sessions/:id/pause', requireAdminAuth, requirePerm('auctions:ops'), (req, res) =>
    runAdminLive(req, res, harajLiveAdmin.pauseRoom, 'room.paused'),
  );
  adminRouter.post('/haraj/room-sessions/:id/resume', requireAdminAuth, requirePerm('auctions:ops'), (req, res) =>
    runAdminLive(req, res, harajLiveAdmin.resumeRoom, 'room.resumed'),
  );
  adminRouter.post('/haraj/room-sessions/:id/advance', requireAdminAuth, requirePerm('auctions:ops'), (req, res) =>
    runAdminLive(req, res, harajLiveAdmin.advanceLot, 'lot.completed'),
  );
  adminRouter.post('/haraj/room-sessions/:id/complete', requireAdminAuth, requirePerm('auctions:ops'), (req, res) =>
    runAdminLive(req, res, harajLiveAdmin.completeRoom, 'room.completed'),
  );
  adminRouter.post(
    '/haraj/room-sessions/:id/lots/:auctionId/activate',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    (req, res) => runAdminLive(req, res, harajLiveAdmin.activateLot, 'lot.activated'),
  );
  adminRouter.post(
    '/haraj/room-sessions/:id/lots/:auctionId/skip',
    requireAdminAuth,
    requirePerm('auctions:ops'),
    (req, res) => runAdminLive(req, res, harajLiveAdmin.skipLot, 'lot.skipped'),
  );
}

module.exports = { registerHarajLiveAdminRoutes };
