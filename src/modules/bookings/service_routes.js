'use strict';

const { createServiceRecord, patchServiceRecord, deleteServiceRecord } = require('./service_commands');

function registerServiceRoutes(app, deps) {
  const {
    auth,
    bookingOccupancy,
    detailMedia,
    domainStore,
    geoDiscoveryApi,
    id,
    matchingEngine,
    requireSessionUser,
    roles,
    saveStore,
    store,
  } = deps;

  app.get('/services', async (req, res, next) => {
    try {
      const { type, providerId, species } = req.query;
      const source = domainStore ? await domainStore.readMap('services') : store.services;
      let list = [...source.values()];
      if (type) list = list.filter((s) => s.type === type);
      if (providerId) list = list.filter((s) => s.providerId === providerId);
      const sp = species != null ? String(species).trim().toLowerCase() : '';
      if (sp && sp !== 'all') list = list.filter((s) => matchingEngine.speciesCompatible(s, sp));
      res.json(list);
    } catch (err) {
      next(err);
    }
  });

  app.get('/services/:id/availability', async (req, res, next) => {
    try {
      const serviceRow = domainStore ? await domainStore.getDoc('services', req.params.id) : null;
      const service = domainStore ? (serviceRow && serviceRow.payload) : store.services.get(req.params.id);
      if (!service) return res.status(404).json({ message: 'الخدمة غير موجودة' });
      if (!bookingOccupancy.isStableService(service)) {
        return res.status(400).json({ message: 'التوفر اليومي متاح لخدمات الإيواء فقط' });
      }
      const from = String(req.query.from || '').trim();
      const to = String(req.query.to || '').trim();
      if (!from || !to) return res.status(400).json({ message: 'from و to مطلوبان (YYYY-MM-DD أو ISO)' });
      if (!bookingOccupancy.toDayKey(from) || !bookingOccupancy.toDayKey(to)) {
        return res.status(400).json({ message: 'تواريخ غير صالحة' });
      }
      const bookingRows = domainStore ? await domainStore.readMap('bookings') : store.bookings;
      res.json(bookingOccupancy.buildAvailabilityPayload({
        service,
        bookings: [...bookingRows.values()],
        from,
        to,
      }));
    } catch (err) {
      next(err);
    }
  });

  app.post('/services', auth, requireSessionUser, async (req, res, next) => {
    try {
      const outcome = await createServiceRecord({
        store,
        domainStore,
        user: req.authUser,
        userId: req.authUserId,
        body: req.body,
        newId: id,
        saveStore,
        roles,
        detailMedia,
        matchingEngine,
        geoDiscoveryApi,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/services/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      const outcome = await patchServiceRecord({
        store,
        domainStore,
        userId: req.authUserId,
        serviceId: req.params.id,
        body: req.body,
        saveStore,
        detailMedia,
        matchingEngine,
        geoDiscoveryApi,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/services/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      const outcome = await deleteServiceRecord({
        store,
        domainStore,
        userId: req.authUserId,
        serviceId: req.params.id,
        saveStore,
        geoDiscoveryApi,
      });
      if (outcome.empty) return res.status(200).send();
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerServiceRoutes };
