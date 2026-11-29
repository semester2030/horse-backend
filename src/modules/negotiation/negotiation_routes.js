/**
 * HTTP routes for T4 negotiation / offers / atomic accept.
 */
'use strict';

const negotiation = require('./negotiation_engine');

function registerNegotiationRoutes(app, ctx) {
  const { store, saveStore, id, auth, requireSessionUser, wsHub, notifyEvent, domainStore } =
    ctx;
  const KEYS = ['negotiations', 'offers', 'negotiationEvents', 'transportRequests', 'bookings', 'services', 'trips', 'tripEvents', 'idempotencyKeys'];

  async function commit(fn, lock) {
    if (!domainStore) {
      const result = await fn(store);
      if (!(result && result.persist === false)) saveStore();
      return result;
    }
    return domainStore.withUnit(KEYS, (local, client) => fn(local, client), lock ? { lock } : {});
  }

  async function read() {
    if (!domainStore) return store;
    return domainStore.withUnit(KEYS, (local) => local);
  }

  function emitLive(event) {
    if (wsHub && typeof wsHub.publishNegotiation === 'function') {
      wsHub.publishNegotiation(event);
    }
  }

  function loadOwnedRequest(model, req, res) {
    negotiation.ensureStoreMaps(model);
    const request = model.transportRequests.get(String(req.params.requestId));
    if (!request) {
      res.status(404).json({ message: 'طلب النقل غير موجود' });
      return null;
    }
    return request;
  }

  // Open / get negotiation for a transport request
  app.post(
    '/transport-requests/:requestId/negotiation',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const result = await commit((model) => {
        const request = loadOwnedRequest(model, req, res);
        if (!request) return { persist: false, sent: true };
        const opened = negotiation.openNegotiation({ store: model, request, userId: req.authUserId, idFn: id });
        if (!opened.ok) return { ...opened, persist: false };
        return { ...opened, request, view: negotiation.getNegotiationView(model, opened.negotiation.id) };
      }, `negotiation:${req.params.requestId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      const request = result.request;
      const view = result.view;
      emitLive({
        type: 'negotiation.opened',
        requestId: request.id,
        customerId: request.customerId,
        negotiationId: result.negotiation.id,
        at: new Date().toISOString(),
      });
      res.status(result.created ? 201 : 200).json(view);
      } catch (err) { next(err); }
    },
  );

  app.get(
    '/transport-requests/:requestId/negotiation',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await read();
      const request = loadOwnedRequest(model, req, res);
      if (!request) return;
      if (String(request.customerId) !== String(req.authUserId)) {
        const role = negotiation.assertParticipant(
          model,
          negotiation.findNegotiationByRequest(model, request.id) || { customerId: request.customerId, id: 'x' },
          req.authUserId,
        );
        if (!role) return res.status(403).json({ message: 'غير مصرح' });
      }
      const neg = negotiation.findNegotiationByRequest(model, request.id);
      if (!neg) return res.status(404).json({ message: 'لا يوجد تفاوض لهذا الطلب' });
      res.json(negotiation.getNegotiationView(model, neg.id));
      } catch (err) { next(err); }
    },
  );

  app.get(
    '/transport-requests/:requestId/offers',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await read();
      const request = loadOwnedRequest(model, req, res);
      if (!request) return;
      const neg = negotiation.findNegotiationByRequest(model, request.id);
      if (!neg) return res.json({ requestId: request.id, offers: [] });
      const role = negotiation.assertParticipant(model, neg, req.authUserId);
      if (!role && String(request.customerId) !== String(req.authUserId)) {
        return res.status(403).json({ message: 'غير مصرح' });
      }
      let offers = negotiation.listOffersForNegotiation(model, neg.id);
      offers = offers.map((o) => negotiation.expireOfferIfNeeded(model, o));
      // Provider only sees own offers + customer counters directed at them
      if (role?.role === 'provider') {
        offers = offers.filter(
          (o) => String(o.providerId) === String(req.authUserId),
        );
      }
      res.json({
        requestId: request.id,
        negotiationId: neg.id,
        offers,
      });
      } catch (err) { next(err); }
    },
  );

  // Create offer / counter
  app.post(
    '/transport-requests/:requestId/offers',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const result = await commit(async (model, client) => {
        const request = loadOwnedRequest(model, req, res);
        if (!request) return { persist: false, sent: true };
        let neg = negotiation.findNegotiationByRequest(model, request.id);
        if (!neg) {
          const opened = negotiation.openNegotiation({ store: model, request, userId: request.customerId, idFn: id });
          if (!opened.ok) return { ...opened, persist: false };
          neg = opened.negotiation;
        }
        const roleInfo = negotiation.assertParticipant(model, neg, req.authUserId);
        if (!roleInfo) { res.status(403).json({ message: 'غير مصرح بالتفاوض' }); return { persist: false, sent: true }; }
        const created = negotiation.createOffer({
          store: model, request, negotiation: neg, actorUserId: req.authUserId, actorRole: roleInfo.role, body: req.body || {}, idFn: id,
        });
        if (!created.ok) return { ...created, persist: false };
        const target = roleInfo.role === 'provider' ? request.customerId : created.offer.providerId;
        if (target) {
          const notice = {
            id: `notice:negotiation_offer:${created.offer.id}:${target}`,
            userId: target,
            fromUserId: 'system',
            toUserId: target,
            text: `عرض تفاوض جديد\nمبلغ ${created.offer.amount}`,
            kind: 'notification',
            meta: { type: 'negotiation_offer', requestId: request.id, offerId: created.offer.id },
            createdAt: new Date().toISOString(),
            read: false,
          };
          if (client) await domainStore.appendDoc(client, 'messages', notice.id, notice);
          else if (!Array.isArray(model.messages)) model.messages = [notice];
          else if (!model.messages.some((row) => row.id === notice.id)) model.messages.push(notice);
        }
        return { ...created, request, neg, roleInfo };
      }, `negotiation:${req.params.requestId}`);
      if (result.sent) return;
      if (!result.ok) return res.status(result.status).json({ message: result.message });
      const request = result.request;
      const neg = result.neg;
      const roleInfo = result.roleInfo;
      const live = {
        type: 'offer.created',
        requestId: request.id,
        customerId: request.customerId,
        providerId: result.offer.providerId,
        negotiationId: neg.id,
        offerId: result.offer.id,
        offer: result.offer,
        at: new Date().toISOString(),
      };
      emitLive(live);
      res.status(201).json({
        offer: result.offer,
        negotiation: result.negotiation,
      });
      } catch (err) { next(err); }
    },
  );

  app.post('/offers/:offerId/counter', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await commit((model) => {
      negotiation.ensureStoreMaps(model);
      const parent = model.offers.get(String(req.params.offerId));
      if (!parent) { res.status(404).json({ message: 'العرض غير موجود' }); return { persist: false, sent: true }; }
      const request = model.transportRequests.get(String(parent.requestId));
      if (!request) { res.status(404).json({ message: 'الطلب غير موجود' }); return { persist: false, sent: true }; }
      const neg = model.negotiations.get(String(parent.negotiationId));
      if (!neg) { res.status(404).json({ message: 'التفاوض غير موجود' }); return { persist: false, sent: true }; }
      const roleInfo = negotiation.assertParticipant(model, neg, req.authUserId);
      if (!roleInfo) { res.status(403).json({ message: 'غير مصرح' }); return { persist: false, sent: true }; }
      const created = negotiation.createOffer({
        store: model, request, negotiation: neg, actorUserId: req.authUserId, actorRole: roleInfo.role, idFn: id,
        body: { ...(req.body || {}), parentOfferId: parent.id, serviceId: req.body?.serviceId || parent.serviceId },
      });
      if (!created.ok) return { ...created, persist: false };
      return { ...created, request, neg, parent };
    }, `offer:${req.params.offerId}`);
    if (result.sent) return;
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    const request = result.request;
    const neg = result.neg;
    const parent = result.parent;
    emitLive({
      type: 'offer.counter',
      requestId: request.id,
      customerId: request.customerId,
      providerId: result.offer.providerId,
      negotiationId: neg.id,
      offerId: result.offer.id,
      offer: result.offer,
      parentOfferId: parent.id,
      at: new Date().toISOString(),
    });
    res.status(201).json({
      offer: result.offer,
      negotiation: result.negotiation,
    });
    } catch (err) { next(err); }
  });

  app.post('/offers/:offerId/accept', auth, requireSessionUser, async (req, res, next) => {
    const idem =
      req.headers['idempotency-key'] ||
      req.body?.idempotencyKey ||
      null;
    const exec = () => negotiation.acceptOffer({
      store,
      offerId: req.params.offerId,
      userId: req.authUserId,
      idFn: id,
      idempotencyKey: idem ? String(idem) : null,
    });
    let result;
    try {
      result = ctx.domainStore
        ? await ctx.domainStore.acceptOfferDurable({
          offerId: req.params.offerId,
          userId: req.authUserId,
          idFn: id,
          idempotencyKey: idem ? String(idem) : null,
        })
        : exec();
    } catch (err) {
      return next(err);
    }
    if (!result.ok) {
      return res
        .status(result.status)
        .json({ message: result.message, code: result.code });
    }
    if (!result.reused && !ctx.domainStore) saveStore();
    emitLive({
      type: 'offer.accepted',
      requestId: result.request?.id,
      customerId: result.request?.customerId,
      providerId: result.offer?.providerId,
      negotiationId: result.negotiation?.id,
      offerId: result.offer?.id,
      bookingId: result.booking?.id,
      booking: result.booking,
      at: new Date().toISOString(),
    });
    emitLive({
      type: 'booking.created',
      requestId: result.request?.id,
      customerId: result.request?.customerId,
      providerId: result.offer?.providerId,
      bookingId: result.booking?.id,
      booking: result.booking,
      at: new Date().toISOString(),
    });
    if (result.trip) {
      emitLive({
        type: 'trip.created',
        requestId: result.request?.id,
        customerId: result.request?.customerId,
        providerId: result.offer?.providerId,
        bookingId: result.booking?.id,
        tripId: result.trip.id,
        trip: result.trip,
        at: new Date().toISOString(),
      });
    }
    if (result.booking && result.booking.providerId) {
      await notifyEvent(
        result.booking.providerId,
        'تم قبول العرض',
        'تم إنشاء حجز نقل من التفاوض',
        {
          type: 'booking',
          bookingId: result.booking.id,
          status: 'pending',
        },
      );
    }
    res.status(result.reused ? 200 : 201).json({
      booking: result.booking,
      offer: result.offer,
      negotiation: result.negotiation,
      request: result.request,
      trip: result.trip || null,
      reused: result.reused,
    });
  });

  app.post('/offers/:offerId/reject', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await commit((model) => {
      const rejected = negotiation.rejectOffer({ store: model, offerId: req.params.offerId, userId: req.authUserId, idFn: id });
      if (!rejected.ok) return { ...rejected, persist: false };
      return rejected;
    }, `offer:${req.params.offerId}`);
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    emitLive({
      type: 'offer.rejected',
      requestId: result.offer.requestId,
      customerId: result.offer.customerId,
      providerId: result.offer.providerId,
      negotiationId: result.offer.negotiationId,
      offerId: result.offer.id,
      offer: result.offer,
      at: new Date().toISOString(),
    });
    res.json({ offer: result.offer });
    } catch (err) { next(err); }
  });

  app.post('/offers/:offerId/withdraw', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await commit((model) => {
      const withdrawn = negotiation.withdrawOffer({ store: model, offerId: req.params.offerId, userId: req.authUserId, idFn: id });
      if (!withdrawn.ok) return { ...withdrawn, persist: false };
      return withdrawn;
    }, `offer:${req.params.offerId}`);
    if (!result.ok) return res.status(result.status).json({ message: result.message });
    emitLive({
      type: 'offer.withdrawn',
      requestId: result.offer.requestId,
      customerId: result.offer.customerId,
      providerId: result.offer.providerId,
      negotiationId: result.offer.negotiationId,
      offerId: result.offer.id,
      offer: result.offer,
      at: new Date().toISOString(),
    });
    res.json({ offer: result.offer });
    } catch (err) { next(err); }
  });

  app.post('/transport-requests/:requestId/cancel', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await commit((model) => {
      const request = loadOwnedRequest(model, req, res);
      if (!request) return { persist: false, sent: true };
      const cancelled = negotiation.cancelRequestDuringNegotiation({ store: model, request, userId: req.authUserId, idFn: id });
      if (!cancelled.ok) return { ...cancelled, persist: false };
      return cancelled;
    }, `negotiation:${req.params.requestId}`);
    if (result.sent) return;
    if (!result.ok) return res.status(result.status).json({ message: result.message });
      emitLive({
        type: 'request.cancelled',
        requestId: result.request.id,
        customerId: result.request.customerId,
        at: new Date().toISOString(),
      });
      res.json({ request: result.request });
    } catch (err) { next(err); }
  });
}

module.exports = { registerNegotiationRoutes };
