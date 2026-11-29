'use strict';

function registerAdminTripOpsRoutes(router, deps) {
  const { adminOpsModel, ctx, logAudit, requireAdminAuth, requirePerm } = deps;
router.get('/trips/:id', requireAdminAuth, requirePerm('bookings:read'), async (req, res, next) => {
    try {
    const model = await adminOpsModel();
    const journey = require('../../src/modules/journeys/journey_engine');
    journey.ensureStoreMaps(model);
    const view = journey.getTripView(model, req.params.id);
    if (!view) return res.status(404).json({ message: 'الرحلة غير موجودة' });
    const tracking = require('../../src/modules/tracking/tracking_engine');
    tracking.ensureStoreMaps(model);
    const session = tracking.findSessionByTripId(model, req.params.id);
    res.json({
      ...view,
      tracking: session
        ? tracking.getTrackingView(model, session.id)
        : null,
    });
    } catch (err) { next(err); }
  });

router.get(
    '/trips/:id/tracking',
    requireAdminAuth,
    requirePerm('bookings:read'),
    async (req, res, next) => {
      try {
      const model = await adminOpsModel();
      const tracking = require('../../src/modules/tracking/tracking_engine');
      tracking.ensureStoreMaps(model);
      const session = tracking.findSessionByTripId(model, req.params.id);
      if (!session) {
        return res.status(404).json({ message: 'لا توجد جلسة تتبع' });
      }
      res.json(tracking.getTrackingView(model, session.id));
      } catch (err) { next(err); }
    },
  );

router.get(
    '/trips/:id/evidence',
    requireAdminAuth,
    requirePerm('bookings:read'),
    async (req, res, next) => {
      try {
      const model = await adminOpsModel();
      const ev = require('../../src/modules/evidence/evidence_engine');
      ev.ensureStoreMaps(model);
      const rec = ev.findEvidenceByTripId(model, req.params.id);
      if (!rec) {
        return res.status(404).json({ message: 'لا توجد أدلة' });
      }
      res.json(ev.getEvidenceView(model, rec.id));
      } catch (err) { next(err); }
    },
  );

router.post(
    '/trips/:id/evidence/complete',
    requireAdminAuth,
    requirePerm('bookings:write'),
    async (req, res, next) => {
      try {
      const ev = require('../../src/modules/evidence/evidence_engine');
      const { logAudit } = require('../audit');
      const run = (model) => {
        ev.ensureStoreMaps(model);
        const rec = ev.findEvidenceByTripId(model, req.params.id);
        if (!rec) return { missing: true };
        const audits = [];
        const result = ev.completeEvidence({
          store: model,
          evidenceId: rec.id,
          actorUserId: req.adminUser?.id || 'admin',
          actorRole: 'admin',
          idFn: ctx.id,
          note: req.body?.note,
          adminOverride: req.body?.override === true,
          auditFn: (entry) => { audits.push(entry); },
        });
        return { ...result, audits };
      };
      let result;
      if (ctx.domainStore) {
        result = await ctx.domainStore.withUnit(
          ['trips', 'evidenceRecords', 'evidenceEvents'],
          async (local, client) => {
            const outcome = run(local);
            if (outcome.ok) {
              for (const entry of outcome.audits) {
                const auditId = ctx.id();
                await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
                  id: auditId,
                  at: new Date().toISOString(),
                  ...entry,
                  actorType: 'admin',
                  actorId: req.adminUser?.id || '',
                  actorName: req.adminUser?.name || req.adminUser?.email || '',
                });
              }
            }
            return outcome;
          },
          { lock: `trip:${req.params.id}` },
        );
      } else {
        result = run(ctx.store);
        if (result.ok) {
          ctx.saveStore();
          for (const entry of result.audits) {
            await logAudit(ctx, {
              ...entry,
              actorType: 'admin',
              actorId: req.adminUser?.id,
              actorName: req.adminUser?.name || req.adminUser?.email || '',
            });
          }
        }
      }
      if (result.missing) return res.status(404).json({ message: 'لا توجد أدلة' });
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      res.json({
        evidence: ev.sanitizeEvidenceForViewer(result.evidence),
        reused: !!result.reused,
      });
      } catch (err) { next(err); }
    },
  );

router.post(
    '/trips/:id/transition',
    requireAdminAuth,
    requirePerm('bookings:write'),
    async (req, res, next) => {
      try {
      const journey = require('../../src/modules/journeys/journey_engine');
      const { logAudit } = require('../audit');
      const actor = {
        actorType: 'admin',
        actorId: req.adminUser?.id || '',
        actorName: req.adminUser?.name || req.adminUser?.email || '',
      };
      const run = (model) => {
        const audits = [];
        const result = journey.transitionTrip({
          store: model,
          tripId: req.params.id,
          toStatus: req.body?.toStatus || req.body?.status,
          actorUserId: req.adminUser?.id || 'admin',
          actorRole: 'admin',
          note: req.body?.note,
          idFn: ctx.id,
          adminOverride: req.body?.override === true,
          auditFn: (entry) => { audits.push(entry); },
        });
        result.audits = audits;
        return result;
      };
      let result;
      if (ctx.domainStore) {
        const locks = [`trip:${req.params.id}`];
        const row = await ctx.domainStore.getDoc('trips', req.params.id);
        const payload = row && row.payload;
        if (payload && payload.driverId) locks.push(`driver:${payload.driverId}`);
        if (payload && payload.vehicleId) locks.push(`vehicle:${payload.vehicleId}`);
        result = await ctx.domainStore.withUnit(
          ['trips', 'tripEvents', 'drivers', 'vehicles', 'bookings'],
          async (local, client) => {
            const outcome = run(local);
            if (outcome.ok) {
              for (const entry of outcome.audits) {
                const auditId = ctx.id();
                await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
                  id: auditId,
                  at: new Date().toISOString(),
                  ...entry,
                  ...actor,
                });
              }
            }
            return outcome;
          },
          { locks },
        );
      } else {
        result = run(ctx.store);
        if (result.ok) {
          ctx.saveStore();
          for (const entry of result.audits) await logAudit(ctx, { ...entry, ...actor });
        }
      }
      if (!result.ok) {
        return res.status(result.status).json({
          message: result.message,
          from: result.from,
          to: result.to,
        });
      }
      res.json({ trip: result.trip, reused: !!result.reused });
      } catch (err) { next(err); }
    },
  );

router.patch('/bookings/:id', requireAdminAuth, requirePerm('bookings:write'), async (req, res, next) => {
    try {
    const apply = (b) => {
      if (!b) return { missing: true };
      const nextBooking = { ...b };
      if (req.body.status) {
        const nextStatus = String(req.body.status);
        const prev = String(b.status || '');
        const occ = ctx.bookingOccupancy;
        const ok = !occ || nextStatus === prev || occ.canProviderBookingTransition(prev, nextStatus) || nextStatus === 'cancelled' || nextStatus === 'expired';
        if (!ok) return { invalid: true, prev, nextStatus };
        nextBooking.status = nextStatus;
      }
      nextBooking.updatedAt = new Date().toISOString();
      return { booking: nextBooking };
    };
    const outcome = ctx.domainStore
      ? await ctx.domainStore.withUnit(['bookings'], (local) => {
          const result = apply(local.bookings.get(req.params.id));
          if (result.booking) local.bookings.set(result.booking.id, result.booking);
          return result;
        }, { lock: `booking:${req.params.id}` })
      : apply(ctx.store.bookings.get(req.params.id));
    if (!ctx.domainStore && outcome.booking) {
      ctx.store.bookings.set(outcome.booking.id, outcome.booking);
      ctx.saveStore();
    }
    if (outcome.missing) return res.status(404).json({ message: 'الحجز غير موجود' });
    if (outcome.invalid) return res.status(400).json({ message: `انتقال غير مسموح من ${outcome.prev} إلى ${outcome.nextStatus}` });
    res.json(outcome.booking);
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminTripOpsRoutes };
