'use strict';

const { withTransaction } = require('../db');
const { requestHostBooking, respondHostBooking } = require('../services/host_service');
const { sendAuctionError } = require('../http_errors');


function registerAuctionHostBookingRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
  } = deps;
  router.post('/:auctionId/host-bookings', auth, requireSessionUser, async (req, res) => {
    try {
      const booking = await withTransaction((client) =>
        requestHostBooking(client, {
          auctionId: req.params.auctionId,
          hostId: req.body?.hostId,
          requestedByUserId: req.authUserId,
          scheduledStartAt: req.body?.scheduledStartAt,
          scheduledEndAt: req.body?.scheduledEndAt,
          ownerConsentRef: req.body?.ownerConsentRef,
        }),
      );
      res.status(201).json({ booking });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/host-bookings/:id/respond', auth, requireSessionUser, async (req, res) => {
    try {
      const booking = await withTransaction((client) =>
        respondHostBooking(client, req.params.id, req.body?.accept === true, {
          actorUserId: req.authUserId,
          rejectReason: req.body?.reason,
        }),
      );
      res.json({ booking });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
}

module.exports = { registerAuctionHostBookingRoutes };
