/**
 * HTTP routes for T5A Journey / Trip / Driver / Vehicle.
 */
'use strict';

const journey = require('./journey_engine');

function registerJourneyRoutes(app, ctx) {
  const { store, saveStore, id, auth, requireSessionUser, wsHub, notifyEvent, domainStore } =
    ctx;
  const TRIP_KEYS = ['trips', 'tripEvents', 'drivers', 'vehicles', 'bookings'];

  async function readModel() {
    if (!domainStore) return store;
    return domainStore.withUnit(TRIP_KEYS, (local) => local);
  }

  async function changeModel(fn, lock) {
    if (!domainStore) {
      const result = await fn(store);
      if (!(result && result.ok === false)) saveStore();
      return result;
    }
    const locks = Array.isArray(lock) ? lock : (lock ? [lock] : []);
    return domainStore.withUnit(TRIP_KEYS, (local, client) => fn(local, client), {
      locks,
      barrier: process.env.DOMAIN_FLUSH_WAIT === '1',
    });
  }

  async function persistNotice(model, client, notice) {
    const msg = {
      id: notice.id,
      userId: notice.toUserId,
      fromUserId: 'system',
      toUserId: notice.toUserId,
      text: notice.text,
      kind: 'notification',
      meta: notice.meta || {},
      createdAt: new Date().toISOString(),
      read: false,
    };
    if (client) return domainStore.appendDoc(client, 'messages', msg.id, msg);
    if (!Array.isArray(model.messages)) model.messages = [];
    if (!model.messages.some((row) => row.id === msg.id)) model.messages.push(msg);
    return null;
  }

  function emitTrip(event) {
    if (wsHub && typeof wsHub.publishNegotiation === 'function') {
      wsHub.publishNegotiation(event);
    }
  }

  async function resourceLocks(tripId) {
    const locks = [`trip:${tripId}`];
    if (!domainStore) return locks;
    const row = await domainStore.getDoc('trips', tripId);
    const trip = row && row.payload;
    if (trip && trip.driverId) locks.push(`driver:${trip.driverId}`);
    if (trip && trip.vehicleId) locks.push(`vehicle:${trip.vehicleId}`);
    return locks;
  }

  function roleForTrip(trip, userId) {
    if (String(trip.customerId) === String(userId)) return 'customer';
    if (String(trip.providerId) === String(userId)) return 'provider';
    return null;
  }

  // ——— Fleet: drivers ———
  app.get('/providers/me/drivers', auth, requireSessionUser, async (req, res, next) => {
    try {
    const model = await readModel();
    journey.ensureStoreMaps(model);
    const list = [...model.drivers.values()].filter(
      (d) => String(d.providerId) === String(req.authUserId),
    );
    res.json({ drivers: list });
    } catch (err) {
      next(err);
    }
  });

  app.post('/providers/me/drivers', auth, requireSessionUser, async (req, res, next) => {
    try {
    const driverLock = req.body && req.body.id ? `driver:${req.body.id}` : `driver-provider:${req.authUserId}`;
    const result = await changeModel((model) => journey.upsertDriver({
      store: model,
      providerId: req.authUserId,
      body: req.body || {},
      idFn: id,
    }), [driverLock]);
    if (!result.ok) {
      return res.status(result.status).json({ message: result.message });
    }
    res.status(result.created ? 201 : 200).json({ driver: result.driver });
    } catch (err) {
      next(err);
    }
  });

  // ——— Fleet: vehicles ———
  app.get('/providers/me/vehicles', auth, requireSessionUser, async (req, res, next) => {
    try {
      const model = await readModel();
      const list = [...model.vehicles.values()].filter(
        (v) => String(v.providerId) === String(req.authUserId),
      );
      res.json({ vehicles: list });
    } catch (err) { next(err); }
  });

  app.post('/providers/me/vehicles', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => journey.upsertVehicle({
        store: model,
        providerId: req.authUserId,
        body: req.body || {},
        idFn: id,
      }), [req.body && req.body.id ? `vehicle:${req.body.id}` : `vehicle-provider:${req.authUserId}`]);
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      res.status(result.created ? 201 : 200).json({ vehicle: result.vehicle });
    } catch (err) { next(err); }
  });

  // ——— Trips ———
  app.get('/trips', auth, requireSessionUser, async (req, res, next) => {
    try {
      const model = await readModel();
      const role = req.query.role === 'provider' ? 'provider' : req.query.role === 'customer' ? 'customer' : null;
      res.json({ trips: journey.listTripsForUser(model, req.authUserId, role) });
    } catch (err) { next(err); }
  });

  app.get('/trips/:tripId', auth, requireSessionUser, async (req, res, next) => {
    try {
    const model = await readModel();
    const trip = model.trips.get(String(req.params.tripId));
    if (!trip) return res.status(404).json({ message: 'الرحلة غير موجودة' });
    if (!journey.assertTripViewer(trip, req.authUserId)) {
      return res.status(403).json({ message: 'غير مصرح' });
    }
    const view = journey.getTripView(model, trip.id);
    const role = roleForTrip(trip, req.authUserId);
    res.json({
      ...view,
      viewerRole: role,
      canMutate: role === 'provider',
    });
    } catch (err) { next(err); }
  });

  app.get('/bookings/:bookingId/trip', auth, requireSessionUser, async (req, res, next) => {
    try {
    const model = await readModel();
    const booking = model.bookings.get(String(req.params.bookingId));
    if (!booking) return res.status(404).json({ message: 'الحجز غير موجود' });
    const isParty =
      String(booking.userId) === String(req.authUserId) ||
      String(booking.providerId) === String(req.authUserId);
    if (!isParty) return res.status(403).json({ message: 'غير مصرح' });
    let trip = journey.findTripByBookingId(model, booking.id);
    if (!trip) {
      const created = await changeModel((writable) => journey.createTripFromBooking({
        store: writable,
        booking,
        idFn: id,
      }), `trip:${booking.id}`);
      if (!created.ok) return res.status(created.status).json({ message: created.message });
      trip = created.trip;
    }
    if (!journey.assertTripViewer(trip, req.authUserId)) {
      return res.status(403).json({ message: 'غير مصرح' });
    }
    const viewModel = await readModel();
    res.json(journey.getTripView(viewModel, trip.id));
    } catch (err) { next(err); }
  });

  app.get('/trips/:tripId/timeline', auth, requireSessionUser, async (req, res, next) => {
    try {
    const model = await readModel();
    const trip = model.trips.get(String(req.params.tripId));
    if (!trip) return res.status(404).json({ message: 'الرحلة غير موجودة' });
    if (!journey.assertTripViewer(trip, req.authUserId)) {
      return res.status(403).json({ message: 'غير مصرح' });
    }
    res.json({
      tripId: trip.id,
      timeline: journey.listTimeline(model, trip.id),
    });
    } catch (err) { next(err); }
  });

  app.post('/trips/:tripId/assign-driver', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await changeModel(async (model, client) => {
      const outcome = journey.assignDriver({
        store: model,
        tripId: req.params.tripId,
        driverId: req.body?.driverId,
        actorUserId: req.authUserId,
        idFn: id,
      });
      if (outcome.ok && outcome.trip && outcome.trip.customerId) {
        await persistNotice(model, client, {
          id: `notice:trip:${outcome.trip.id}:${outcome.trip.status}:${outcome.trip.customerId}`,
          toUserId: outcome.trip.customerId,
          text: 'تعيين سائق\nتم تعيين سائق لرحلتك',
          meta: { type: 'trip', tripId: outcome.trip.id, status: outcome.trip.status },
        });
      }
      return outcome;
    }, [`trip:${req.params.tripId}`, `driver:${req.body?.driverId || 'missing'}`]);
    if (!result.ok) {
      return res
        .status(result.status)
        .json({ message: result.message, conflictTripId: result.conflictTripId });
    }
    emitTrip({
      type: 'trip.driver_assigned',
      tripId: result.trip.id,
      bookingId: result.trip.bookingId,
      customerId: result.trip.customerId,
      providerId: result.trip.providerId,
      driverId: result.driver.id,
      status: result.trip.status,
      at: new Date().toISOString(),
    });
    res.json({ trip: result.trip, driver: result.driver });
    } catch (err) { next(err); }
  });

  app.post('/trips/:tripId/assign-vehicle', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await changeModel((model) => journey.assignVehicle({
      store: model,
      tripId: req.params.tripId,
      vehicleId: req.body?.vehicleId,
      actorUserId: req.authUserId,
      idFn: id,
    }), [`trip:${req.params.tripId}`, `vehicle:${req.body?.vehicleId || 'missing'}`]);
    if (!result.ok) {
      return res
        .status(result.status)
        .json({ message: result.message, conflictTripId: result.conflictTripId });
    }
    emitTrip({
      type: 'trip.vehicle_assigned',
      tripId: result.trip.id,
      bookingId: result.trip.bookingId,
      customerId: result.trip.customerId,
      providerId: result.trip.providerId,
      vehicleId: result.vehicle.id,
      status: result.trip.status,
      at: new Date().toISOString(),
    });
    res.json({ trip: result.trip, vehicle: result.vehicle });
    } catch (err) { next(err); }
  });

  app.post('/trips/:tripId/transition', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await changeModel(async (model, client) => {
      const trip = model.trips.get(String(req.params.tripId));
      if (!trip) return { ok: false, status: 404, message: 'الرحلة غير موجودة' };
      const role = roleForTrip(trip, req.authUserId);
      if (!role) return { ok: false, status: 403, message: 'غير مصرح' };
      if (role === 'customer') return { ok: false, status: 403, message: 'العميل لا يغيّر حالة الرحلة' };
      const outcome = journey.transitionTrip({
        store: model,
        tripId: trip.id,
        toStatus: req.body?.toStatus || req.body?.status,
        actorUserId: req.authUserId,
        actorRole: 'provider',
        note: req.body?.note,
        idFn: id,
        adminOverride: false,
      });
      if (outcome.ok && outcome.trip && outcome.trip.customerId) {
        await persistNotice(model, client, {
          id: `notice:trip:${outcome.trip.id}:${outcome.trip.status}:${outcome.trip.customerId}`,
          toUserId: outcome.trip.customerId,
          text: `تحديث الرحلة\nالحالة: ${outcome.trip.status}`,
          meta: { type: 'trip', tripId: outcome.trip.id, status: outcome.trip.status },
        });
      }
      return outcome;
    }, await resourceLocks(req.params.tripId));
    if (!result.ok) {
      return res.status(result.status).json({
        message: result.message,
        from: result.from,
        to: result.to,
        allowed: result.allowed,
      });
    }
    emitTrip({
      type: 'trip.status_changed',
      tripId: result.trip.id,
      bookingId: result.trip.bookingId,
      customerId: result.trip.customerId,
      providerId: result.trip.providerId,
      status: result.trip.status,
      at: new Date().toISOString(),
    });
    res.json({ trip: result.trip, reused: !!result.reused });
    } catch (err) { next(err); }
  });
}

module.exports = { registerJourneyRoutes };
