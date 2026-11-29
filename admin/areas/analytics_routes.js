'use strict';

function registerAdminAnalyticsRoutes(router, deps) {
  const { cityFromItem, ctx, filterAudit, neighborhoodFromItem, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/analytics/neighborhoods', requireAdminAuth, requirePerm('analytics:read'), (req, res) => {
    const counts = {};
    const add = (item) => {
      const city = cityFromItem(item) || 'غير محدد';
      const hood = neighborhoodFromItem(item) || 'غير محدد';
      const key = `${city}::${hood}`;
      counts[key] = counts[key] || { city, neighborhood: hood, listings: 0, videos: 0, orders: 0 };
    };
    for (const h of ctx.store.horses.values()) {
      add(h);
      const city = cityFromItem(h) || 'غير محدد';
      const hood = neighborhoodFromItem(h) || 'غير محدد';
      counts[`${city}::${hood}`].listings++;
    }
    for (const v of ctx.store.videos.values()) {
      const city = cityFromItem(v) || 'غير محدد';
      const hood = neighborhoodFromItem(v) || 'غير محدد';
      const key = `${city}::${hood}`;
      if (!counts[key]) counts[key] = { city, neighborhood: hood, listings: 0, videos: 0, orders: 0 };
      counts[key].videos++;
    }
    const sorted = Object.values(counts).sort(
      (a, b) => b.listings + b.videos - (a.listings + a.videos),
    );
    res.json({
      top: sorted.slice(0, 15),
      bottom: sorted.filter((x) => x.listings + x.videos > 0).slice(-15).reverse(),
      all: sorted,
    });
  });

router.get('/analytics/overview', requireAdminAuth, requirePerm('analytics:read'), (req, res) => {
    const catalog = [...ctx.store.catalogItems.values()];
    const byCategory = { feed: 0, supplies: 0, equipment: 0 };
    let totalViews = 0;
    for (const v of ctx.store.videos.values()) {
      totalViews += v.views || 0;
    }
    for (const c of catalog) {
      if (byCategory[c.category] != null) byCategory[c.category]++;
    }
    res.json({
      catalogByCategory: byCategory,
      totalVideoViews: totalViews,
      avgOrderValue:
        [...ctx.store.orders.values()].reduce((s, o) => s + (Number(o.total) || 0), 0) /
          Math.max(1, ctx.store.orders.size) || 0,
    });
  });

router.get('/audit', requireAdminAuth, requirePerm('audit:read'), async (req, res, next) => {
    try {
      const events = ctx.domainStore
        ? [...(await ctx.domainStore.readMap('auditEvents')).values()]
        : ctx.store.auditEvents;
      res.json(paginate(filterAudit(events, req.query), req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

router.get('/metrics/api', requireAdminAuth, requirePerm('metrics:read'), (req, res) => {
    res.json(ctx.store.apiMetrics || { routes: {}, recent: [] });
  });
}

module.exports = { registerAdminAnalyticsRoutes };
