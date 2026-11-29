'use strict';

function registerAdminOrdersRoutes1(router, deps) {
  const { ctx, filterByDate, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/orders', requireAdminAuth, requirePerm('orders:read'), async (req, res, next) => {
    try {
    let list = ctx.commerceStore
      ? await ctx.commerceStore.listAllOrders()
      : [...ctx.store.orders.values()];
    if (req.query.status) list = list.filter((o) => o.status === req.query.status);
    list = filterByDate(list, 'createdAt', req.query.from, req.query.to);
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

router.patch('/orders/:id', requireAdminAuth, requirePerm('orders:write'), async (req, res, next) => {
    try {
    if (ctx.commerceStore && (req.body.status || req.body.adminNote != null)) {
      const result = await ctx.commerceStore.transitionOrder({
        id: req.params.id,
        asAdmin: true,
        actorId: req.adminUserId,
        nextStatus: req.body.status != null ? String(req.body.status) : null,
        adminNote: req.body.adminNote != null ? String(req.body.adminNote).slice(0, 500) : undefined,
      });
      if (!result.ok) return res.status(result.status || 400).json({ message: result.message, code: result.code });
      return res.json(result.order);
    }
    const o = ctx.store.orders.get(req.params.id);
    if (!o) return res.status(404).json({ message: 'الطلب غير موجود' });
    const commerce = ctx.marketplaceCommerce;
    if (req.body.status && commerce) {
      const result = commerce.applyOrderStatusChange({
        order: o,
        nextStatus: String(req.body.status),
        catalogItems: ctx.store.catalogItems,
        role: 'admin',
      });
      if (!result.ok) {
        return res.status(400).json({ message: result.message });
      }
      Object.assign(o, result.order);
    } else if (req.body.status) {
      o.status = req.body.status;
    }
    if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'adminNote')) {
      o.adminNote = String(req.body.adminNote).slice(0, 500);
    }
    o.updatedAt = new Date().toISOString();
    ctx.store.orders.set(o.id, o);
    ctx.saveStore();
    res.json(o);
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminOrdersRoutes1 };
