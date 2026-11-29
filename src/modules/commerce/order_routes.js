'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
const { placeCheckout, patchOrder } = require('./json_order');

function registerOrderRoutes(app, deps) {
  const { auth, checkoutContentHash, commerceStore, deliverCommerceOutbox, getOrCreateCart, id, marketplaceCommerce, notifyEvent, persistOrder, requireSessionUser, saveStore, saveStoreAuxiliary, stockDeltas, stockSnapshot, store } = deps;
app.get('/orders', auth, requireSessionUser, async (req, res, next) => {
    try {
      const { providerId, customerId, status } = req.query;
      const sid = req.authUserId;
      let list;
      if (commerceStore) {
        if (providerId && String(providerId) !== sid) {
          return res.status(403).json({ message: 'غير مصرح' });
        }
        if (customerId && String(customerId) !== sid) {
          return res.status(403).json({ message: 'غير مصرح' });
        }
        list = await commerceStore.listOrders({
          userId: sid,
          providerId,
          customerId,
          status,
        });
      } else {
        list = [...store.orders.values()];
        if (providerId) {
          if (String(providerId) !== sid) return res.status(403).json({ message: 'غير مصرح' });
          list = list.filter((o) => String(o.sellerId || '') === sid);
        } else if (customerId) {
          if (String(customerId) !== sid) return res.status(403).json({ message: 'غير مصرح' });
          list = list.filter((o) => String(o.userId || '') === sid);
        } else {
          list = list.filter(
            (o) => String(o.userId || '') === sid || String(o.sellerId || '') === sid,
          );
        }
        if (status) list = list.filter((o) => o.status === status);
        list.sort((a, b) => {
          const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
          const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
          return tb - ta;
        });
      }
      res.json(list);
    } catch (err) {
      next(err);
    }
  });

app.get('/orders/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      const order = commerceStore
        ? await commerceStore.getOrder(req.params.id)
        : store.orders.get(req.params.id);
      if (!order) return res.status(404).json({ message: 'الطلب غير موجود' });
      const sid = req.authUserId;
      if (String(order.userId || '') !== sid && String(order.sellerId || '') !== sid) {
        return res.status(403).json({ message: 'غير مصرح' });
      }
      res.json(order);
    } catch (err) {
      next(err);
    }
  });

app.post('/orders/checkout', auth, requireSessionUser, async (req, res, next) => {
    const checkoutKey = String(req.body?.idempotencyKey || '').trim();
    const shippingAddress = req.body?.shippingAddress || {};
    const paymentMethod = String(req.body?.paymentMethod || 'cash');
    const contentHash = checkoutContentHash({ shippingAddress, paymentMethod });
    try {
      const outcome = await placeCheckout({
        commerceStore,
        store,
        userId: req.authUserId,
        authUser: req.authUser,
        checkoutKey,
        shippingAddress,
        paymentMethod,
        contentHash,
        deliverCommerceOutbox,
        saveStoreAuxiliary,
        getOrCreateCart,
        marketplaceCommerce,
        notifyEvent,
        newId: id,
        saveStore,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });

app.patch('/orders/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      const outcome = await patchOrder({
        commerceStore,
        store,
        orderId: req.params.id,
        userId: req.authUserId,
        body: req.body || {},
        deliverCommerceOutbox,
        saveStoreAuxiliary,
        marketplaceCommerce,
        notifyEvent,
        persistOrder,
        stockSnapshot,
        stockDeltas,
      });
      return res.status(outcome.status).json(outcome.body);
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerOrderRoutes };
