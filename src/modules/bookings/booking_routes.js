'use strict';

const { createJsonBooking, patchJsonBooking } = require('./json_booking');

function registerBookingRoutes(app, deps) {
  const {
    auth,
    bookingOccupancy,
    domainStore,
    id,
    notifyEvent,
    requireSessionUser,
    runLazyExpiry,
    saveStore,
    store,
    verticalEquipmentRental,
    verticalFeedStock,
    verticalTrainingCapacity,
    verticalTxnPrimitives,
    verticalTxnRelease,
  } = deps;

  app.get('/bookings', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (!domainStore && runLazyExpiry()) saveStore();
      const { providerId, customerId, status } = req.query;
      const sid = req.authUserId;
      if (!providerId && !customerId) {
        return res.status(400).json({ message: 'providerId أو customerId مطلوب' });
      }
      if (providerId && String(providerId) !== String(sid)) {
        return res.status(403).json({ message: 'غير مصرح بعرض حجوزات مزود آخر' });
      }
      if (customerId && String(customerId) !== String(sid)) {
        return res.status(403).json({ message: 'غير مصرح بعرض حجوزات عميل آخر' });
      }
      const bookingMap = domainStore ? await domainStore.readMap('bookings') : store.bookings;
      let list = [...bookingMap.values()];
      if (providerId) list = list.filter((b) => String(b.providerId || '') === String(providerId));
      if (customerId) list = list.filter((b) => String(b.userId || '') === String(customerId));
      if (status) list = list.filter((b) => b.status === status);
      res.json(list);
    } catch (err) {
      next(err);
    }
  });

  app.post('/bookings', auth, requireSessionUser, async (req, res, next) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    try {
      if (domainStore) {
        const outcome = await require('../../storage/domain_booking').createBooking(domainStore, {
          userId: req.authUserId,
          body,
          idemKey: verticalTxnPrimitives.readIdempotencyKey(req, body),
          newId: id(),
        });
        return res.status(outcome.status).json(outcome.body);
      }
      const outcome = await createJsonBooking({
        store,
        body,
        userId: req.authUserId,
        idemKey: verticalTxnPrimitives.readIdempotencyKey(req, body),
        newId: id,
        saveStore,
        notifyEvent,
        bookingOccupancy,
        verticalTxnPrimitives,
        verticalFeedStock,
        verticalEquipmentRental,
        verticalTrainingCapacity,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      return next(err);
    }
  });

  app.patch('/bookings/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (domainStore) {
        const outcome = await require('../../storage/domain_booking').patchBooking(domainStore, {
          id: req.params.id,
          userId: req.authUserId,
          body: req.body,
        });
        return res.status(outcome.status).json(outcome.body);
      }
      const outcome = await patchJsonBooking({
        store,
        bookingId: req.params.id,
        userId: req.authUserId,
        body: req.body && typeof req.body === 'object' ? req.body : {},
        saveStore,
        notifyEvent,
        bookingOccupancy,
        verticalTxnPrimitives,
        verticalTxnRelease,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      return next(err);
    }
  });
}

module.exports = { registerBookingRoutes };
