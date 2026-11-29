'use strict';

const { withTransaction } = require('../db');
const {
  registerHost,
  updateHostProfile,
  getHostById,
  getHostByUserId,
  addAvailability,
  listAvailability,
  getHostCalendar,
  listBookingsForHost,
  listBookingsForUser,
} = require('../services/host_service');
const { discoverHosts } = require('../services/host_query_service');
const { getPool } = require('../db');
const { sendAuctionError } = require('../http_errors');


function registerAuctionHostRoutes(router, deps) {
  const {
    auth,
    requireSessionUser,
  } = deps;
  router.get('/hosts/discover', auth, requireSessionUser, async (req, res) => {
    try {
      const { getPool } = require('../db');
      const hosts = await discoverHosts(getPool(), {
        species: req.query.species,
        city: req.query.city,
        windowStart: req.query.windowStart,
        windowEnd: req.query.windowEnd,
        limit: req.query.limit,
      });
      res.json({ hosts });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/hosts/me', auth, requireSessionUser, async (req, res) => {
    try {
      const host = await withTransaction((client) =>
        getHostByUserId(client, req.authUserId),
      );
      res.json({ host });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/hosts/register', auth, requireSessionUser, async (req, res) => {
    try {
      const body = req.body || {};
      const host = await withTransaction((client) =>
        registerHost(client, {
          userId: req.authUserId,
          displayName: body.displayName,
          profileImageUrl: body.profileImageUrl,
          city: body.city,
          bio: body.bio,
          experience: body.experience,
          specialties: body.specialties,
        }),
      );
      res.status(201).json({ host });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.patch('/hosts/:hostId/profile', auth, requireSessionUser, async (req, res) => {
    try {
      const host = await withTransaction((client) =>
        updateHostProfile(client, req.params.hostId, req.authUserId, req.body || {}),
      );
      res.json({ host });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/hosts/:hostId', auth, requireSessionUser, async (req, res) => {
    try {
      const host = await withTransaction((client) => getHostById(client, req.params.hostId));
      if (!host) return res.status(404).json({ message: 'Host not found' });
      res.json({ host });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/hosts/:hostId/availability', auth, requireSessionUser, async (req, res) => {
    try {
      const slots = await withTransaction((client) =>
        listAvailability(client, req.params.hostId),
      );
      res.json({ availability: slots });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.post('/hosts/:hostId/availability', auth, requireSessionUser, async (req, res) => {
    try {
      const host = await withTransaction((client) => getHostById(client, req.params.hostId));
      if (!host || String(host.userId) !== String(req.authUserId)) {
        return res.status(403).json({ message: 'Forbidden', code: 'HOST_FORBIDDEN' });
      }
      const slot = await withTransaction((client) =>
        addAvailability(client, {
          hostId: req.params.hostId,
          startAt: req.body?.startAt,
          endAt: req.body?.endAt,
          slotType: req.body?.slotType,
        }),
      );
      res.status(201).json({ slot });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/hosts/:hostId/calendar', auth, requireSessionUser, async (req, res) => {
    try {
      const calendar = await withTransaction((client) =>
        getHostCalendar(client, req.params.hostId),
      );
      res.json({ calendar });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/hosts/me/bookings', auth, requireSessionUser, async (req, res) => {
    try {
      const bookings = await withTransaction((client) =>
        listBookingsForHost(client, req.authUserId, { status: req.query.status }),
      );
      res.json({ bookings });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });

  router.get('/host-bookings/mine', auth, requireSessionUser, async (req, res) => {
    try {
      const bookings = await withTransaction((client) =>
        listBookingsForUser(client, req.authUserId),
      );
      res.json({ bookings });
    } catch (err) {
      sendAuctionError(res, err);
    }
  });
}

module.exports = { registerAuctionHostRoutes };
