'use strict';

function registerAdminBookingQueueRoutes(router, deps) {
  const { ctx, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/bookings', requireAdminAuth, requirePerm('bookings:read'), async (req, res, next) => {
    try {
    const bookings = ctx.domainStore ? await ctx.domainStore.readMap('bookings') : ctx.store.bookings;
    let list = [...bookings.values()];
    if (req.query.status) list = list.filter((b) => b.status === req.query.status);
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

}

module.exports = { registerAdminBookingQueueRoutes };
