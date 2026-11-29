'use strict';

const { withTransaction } = require('../db');
  const { requireHarajAuctioneer } = require('../services/haraj_auctioneer_auth');
const { sendAuctionError } = require('../http_errors');


function registerAuctionLiveRoomRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
    runHarajLive,
  } = deps;
  const harajLive = require('../services/haraj_live_room');
  router.get('/haraj/rooms/:roomSessionId', auth, requireSessionUser, async (req, res) => {
    try {
      const snapshot = await withTransaction((client) => harajLive.getSnapshot(client, req.params.roomSessionId));
      res.json({ snapshot, reconnect: true, subscribe: `haraj-room:${req.params.roomSessionId}` });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
  router.post('/haraj/rooms/:roomSessionId/ready', auth, requireSessionUser, requireHarajAuctioneer, (req, res) =>
    runHarajLive(req, res, harajLive.readyRoom, 'room.ready'),
  );
  router.post('/haraj/rooms/:roomSessionId/start', auth, requireSessionUser, requireHarajAuctioneer, (req, res) =>
    runHarajLive(req, res, harajLive.startRoom, 'room.live'),
  );
  router.post('/haraj/rooms/:roomSessionId/pause', auth, requireSessionUser, requireHarajAuctioneer, (req, res) =>
    runHarajLive(req, res, harajLive.pauseRoom, 'room.paused'),
  );
  router.post('/haraj/rooms/:roomSessionId/resume', auth, requireSessionUser, requireHarajAuctioneer, (req, res) =>
    runHarajLive(req, res, harajLive.resumeRoom, 'room.resumed'),
  );
  router.post('/haraj/rooms/:roomSessionId/advance', auth, requireSessionUser, requireHarajAuctioneer, (req, res) =>
    runHarajLive(req, res, harajLive.advanceLot, 'lot.completed'),
  );
  router.post('/haraj/rooms/:roomSessionId/complete', auth, requireSessionUser, requireHarajAuctioneer, (req, res) =>
    runHarajLive(req, res, harajLive.completeRoom, 'room.completed'),
  );
  router.post(
    '/haraj/rooms/:roomSessionId/lots/:auctionId/activate',
    auth,
    requireSessionUser,
    requireHarajAuctioneer,
    (req, res) => runHarajLive(req, res, harajLive.activateLot, 'lot.activated'),
  );
  router.post(
    '/haraj/rooms/:roomSessionId/lots/:auctionId/skip',
    auth,
    requireSessionUser,
    requireHarajAuctioneer,
    (req, res) => runHarajLive(req, res, harajLive.skipLot, 'lot.skipped'),
  );
}

module.exports = { registerAuctionLiveRoomRoutes };
