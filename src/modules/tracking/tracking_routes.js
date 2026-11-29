/**
 * HTTP routes for T5B Tracking / ETA.
 */
'use strict';

const tracking = require('./tracking_engine');
const journey = require('../journeys/journey_engine');

function registerTrackingRoutes(app, ctx) {
  const { store, saveStore, id, auth, requireSessionUser, wsHub, domainStore } = ctx;
  const KEYS = ['trips', 'trackingSessions', 'trackingHistory', 'trackingEvents', 'drivers'];

  function emitLive(event) {
    if (!wsHub || typeof wsHub.publishNegotiation !== 'function') return;
    wsHub.publishNegotiation({
      ...event,
      requestId: event.requestId || `trip:${event.tripId}`,
    });
  }

  async function readModel() {
    if (!domainStore) return store;
    return domainStore.withUnit(KEYS, (local) => local);
  }

  async function changeModel(fn, lock) {
    if (!domainStore) {
      const result = await fn(store);
      if (!(result && result.ok === false)) saveStore();
      return result;
    }
    return domainStore.withUnit(KEYS, (local) => {
      local._trackingEventSeq = (local.trackingEvents || []).reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0);
      local._trackingHistorySeq = (local.trackingHistory || []).reduce((max, row) => Math.max(max, Number(row.seq) || 0), 0);
      return fn(local);
    }, lock ? { lock } : {});
  }

  function tripFrom(model, req, res) {
    journey.ensureStoreMaps(model);
    tracking.ensureStoreMaps(model);
    const trip = model.trips.get(String(req.params.tripId));
    if (!trip) {
      res.status(404).json({ message: 'الرحلة غير موجودة' });
      return null;
    }
    return trip;
  }

  function requireParty(trip, userId, res) {
    const role = tracking.assertCanRead({ customerId: trip.customerId, providerId: trip.providerId }, userId);
    if (!role) {
      res.status(403).json({ message: 'غير مصرح' });
      return null;
    }
    return role;
  }

  app.post('/trips/:tripId/tracking/start', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = tripFrom(model, req, res);
        if (!trip) return { ok: false, status: 404, sent: true };
        if (String(trip.providerId) !== String(req.authUserId)) {
          res.status(403).json({ message: 'المقدم فقط يبدأ التتبع' });
          return { ok: false, sent: true };
        }
        const started = tracking.startTracking({
          store: model, trip, actorUserId: req.authUserId, actorRole: 'provider', idFn: id,
        });
        return { ...started, trip, model };
      }, `trip:${req.params.tripId}`);
      if (!result.ok) {
        if (!result.sent) res.status(result.status || 400).json({ message: result.message });
        return;
      }
      emitLive({
        type: 'tracking.started', tripId: result.trip.id, sessionId: result.session.id,
        customerId: result.trip.customerId, providerId: result.trip.providerId,
        trackingStatus: result.session.status, at: new Date().toISOString(),
      });
      res.status(result.reused ? 200 : 201).json({
        session: result.session, reused: !!result.reused,
        view: tracking.getTrackingView(result.model, result.session.id),
      });
    } catch (err) { next(err); }
  });

  function lifecycle(path, toStatus) {
    app.post(path, auth, requireSessionUser, async (req, res, next) => {
      try {
        const result = await changeModel((model) => {
          const trip = tripFrom(model, req, res);
          if (!trip) return { ok: false, sent: true };
          if (String(trip.providerId) !== String(req.authUserId)) {
            res.status(403).json({ message: 'غير مصرح' });
            return { ok: false, sent: true };
          }
          const session = tracking.findSessionByTripId(model, trip.id) || model.trackingSessions.get(String(trip.trackingSessionId));
          if (!session) {
            res.status(404).json({ message: 'لا توجد جلسة تتبع' });
            return { ok: false, sent: true };
          }
          const changed = tracking.transitionTracking({
            store: model, sessionId: session.id, toStatus, actorUserId: req.authUserId, actorRole: 'provider', idFn: id,
          });
          return { ...changed, trip };
        }, `trip:${req.params.tripId}`);
        if (!result.ok) {
          if (!result.sent) {
            res.status(result.status).json({ message: result.message, from: result.from, to: result.to, allowed: result.allowed });
          }
          return;
        }
        emitLive({
          type: `tracking.${toStatus}`, tripId: result.trip.id, sessionId: result.session.id,
          customerId: result.trip.customerId, providerId: result.trip.providerId,
          trackingStatus: result.session.status, at: new Date().toISOString(),
        });
        res.json({ session: result.session });
      } catch (err) { next(err); }
    });
  }

  lifecycle('/trips/:tripId/tracking/pause', 'paused');
  lifecycle('/trips/:tripId/tracking/resume', 'resumed');
  lifecycle('/trips/:tripId/tracking/stop', 'stopped');
  lifecycle('/trips/:tripId/tracking/complete', 'completed');

  app.post('/trips/:tripId/tracking/location', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await changeModel((model) => {
        const trip = tripFrom(model, req, res);
        if (!trip) return { ok: false, sent: true };
        const session = tracking.findSessionByTripId(model, trip.id);
        if (!session) {
          res.status(404).json({ message: 'لا توجد جلسة تتبع' });
          return { ok: false, sent: true };
        }
        if (!tracking.assertCanPublish(session, req.authUserId, model)) {
          res.status(403).json({ message: 'غير مصرح بنشر الموقع' });
          return { ok: false, sent: true };
        }
        return tracking.pushLocation({
          store: model, sessionId: session.id, body: req.body || {}, actorUserId: req.authUserId, idFn: id,
        });
      }, `trip:${req.params.tripId}`);
      if (!result.ok) {
        if (!result.sent) res.status(result.status).json({ message: result.message, code: result.code });
        return;
      }
      if (result.liveEvent) emitLive(result.liveEvent);
      res.json({ session: result.session, sample: result.sample, metrics: result.metrics });
    } catch (err) { next(err); }
  });

  async function readTracking(req, res, next, send) {
    try {
      const model = await readModel();
      const trip = tripFrom(model, req, res);
      if (!trip || !requireParty(trip, req.authUserId, res)) return;
      const session = tracking.findSessionByTripId(model, trip.id);
      if (!session) return res.status(404).json({ message: 'لا توجد جلسة تتبع' });
      send(model, trip, session);
    } catch (err) { next(err); }
  }

  app.get('/trips/:tripId/tracking', auth, requireSessionUser, (req, res, next) => {
    readTracking(req, res, next, (model, _trip, session) => res.json(tracking.getTrackingView(model, session.id)));
  });
  app.get('/trips/:tripId/tracking/position', auth, requireSessionUser, (req, res, next) => {
    readTracking(req, res, next, (_model, _trip, session) => {
      res.json({ position: session.currentPosition, trackingStatus: session.status, metrics: tracking.computeRouteMetrics(session) });
    });
  });
  app.get('/trips/:tripId/tracking/history', auth, requireSessionUser, (req, res, next) => {
    readTracking(req, res, next, (model, trip, session) => {
      const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
      res.json({ sessionId: session.id, tripId: trip.id, history: tracking.listHistory(model, session.id, { limit }) });
    });
  });
  app.get('/trips/:tripId/tracking/eta', auth, requireSessionUser, (req, res, next) => {
    readTracking(req, res, next, (_model, trip, session) => {
      const metrics = tracking.computeRouteMetrics(session);
      res.json({
        tripId: trip.id, sessionId: session.id, etaSeconds: metrics.etaSeconds, etaAt: metrics.etaAt,
        method: metrics.etaMethod, distanceRemainingM: metrics.distanceRemainingM,
        distanceTravelledM: metrics.distanceTravelledM, plannedDistanceM: metrics.plannedDistanceM,
        progressPct: metrics.progressPct,
      });
    });
  });
}

module.exports = { registerTrackingRoutes };
