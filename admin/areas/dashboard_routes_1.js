'use strict';

function registerAdminDashboardRoutes1(router, deps) {
  const { ctx, loadUsers, requireAdminAuth, requirePerm, roles } = deps;
router.get('/dashboard/summary', requireAdminAuth, requirePerm('dashboard:read'), async (req, res, next) => {
    try {
    const users = await loadUsers(ctx);
    const pendingVerification = users.filter(
      (u) => (u.verificationStatus || 'none') === 'pending',
    ).length;
    const videos = [...(ctx.domainStore ? await ctx.domainStore.readMap('videos') : ctx.store.videos).values()];
    const orders = ctx.commerceStore ? await ctx.commerceStore.listAllOrders() : [...ctx.store.orders.values()];
    const bookings = [...(ctx.domainStore ? await ctx.domainStore.readMap('bookings') : ctx.store.bookings).values()];
    const catalog = ctx.commerceStore ? await ctx.commerceStore.listCatalog() : [...ctx.store.catalogItems.values()];
    const horses = ctx.domainStore ? await ctx.domainStore.readMap('horses') : ctx.store.horses;

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const t0 = today.getTime();

    res.json({
      users: { total: users.length, pendingVerification },
      listings: { horses: horses.size },
      catalog: { total: catalog.length, feed: catalog.filter((c) => c.category === 'feed').length, supplies: catalog.filter((c) => c.category === 'supplies').length, equipment: catalog.filter((c) => c.category === 'equipment').length },
      videos: { total: videos.length, viewsToday: videos.reduce((s, v) => s + (v.views || 0), 0) },
      orders: { total: orders.length, pending: orders.filter((o) => o.status === 'pending').length },
      bookings: { total: bookings.length },
      messages: (ctx.store.messages || []).length,
      apiMetrics: ctx.store.apiMetrics || {},
    });
    } catch (err) {
      next(err);
    }
  });

router.get('/dashboard/charts', requireAdminAuth, requirePerm('dashboard:read'), async (req, res, next) => {
    try {
    const days = Math.min(90, Math.max(7, parseInt(req.query.days, 10) || 14));
    const byDay = {};
    const now = Date.now();
    for (let i = days - 1; i >= 0; i--) {
      const d = new Date(now - i * 86400000);
      const key = d.toISOString().slice(0, 10);
      byDay[key] = { date: key, users: 0, orders: 0, bookings: 0, videos: 0 };
    }

    const chartUsers = await loadUsers(ctx);
    for (const u of chartUsers) {
      const k = (u.createdAt || '').slice(0, 10);
      if (byDay[k]) byDay[k].users++;
    }
    for (const o of ctx.store.orders.values()) {
      const k = (o.createdAt || '').slice(0, 10);
      if (byDay[k]) byDay[k].orders++;
    }
    for (const b of ctx.store.bookings.values()) {
      const k = (b.createdAt || '').slice(0, 10);
      if (byDay[k]) byDay[k].bookings++;
    }
    for (const v of ctx.store.videos.values()) {
      const k = (v.createdAt || '').slice(0, 10);
      if (byDay[k]) byDay[k].videos++;
    }

    const roleDist = {};
    for (const u of chartUsers) {
      const r = u.accountRole || 'buyer';
      roleDist[r] = (roleDist[r] || 0) + 1;
    }

    res.json({
      timeline: Object.values(byDay),
      usersByRole: Object.entries(roleDist).map(([role, count]) => ({
        role,
        labelAr: roles.ROLE_LABELS_AR[role] || role,
        count,
      })),
    });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerAdminDashboardRoutes1 };
