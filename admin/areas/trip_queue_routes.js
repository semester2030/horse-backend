'use strict';

function registerAdminTripQueueRoutes(router, deps) {
  const { ctx, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/trips', requireAdminAuth, requirePerm('bookings:read'), async (req, res, next) => {
    try {
    const trips = ctx.domainStore ? await ctx.domainStore.readMap('trips') : (ctx.store.trips || new Map());
    let list = [...trips.values()];
    if (req.query.status) list = list.filter((t) => t.status === req.query.status);
    if (req.query.providerId) {
      list = list.filter((t) => String(t.providerId) === String(req.query.providerId));
    }
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminTripQueueRoutes };
