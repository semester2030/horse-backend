'use strict';

function registerAdminReportExportRoutes(router, deps) {
  const { ctx, loadUsers, requireAdminAuth, requirePerm, stripUser } = deps;
router.get('/reports/:type', requireAdminAuth, requirePerm('reports:export'), async (req, res, next) => {
    try {
    const type = req.params.type;
    let rows = [];
    if (type === 'users') {
      rows = (await loadUsers(ctx)).map((u) => ({
        id: u.id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        accountRole: u.accountRole,
        city: u.city,
        verificationStatus: u.verificationStatus,
        createdAt: u.createdAt,
      }));
    } else if (type === 'orders') {
      rows = [...ctx.store.orders.values()];
    } else if (type === 'catalog') {
      rows = [...ctx.store.catalogItems.values()];
    } else if (type === 'videos') {
      rows = [...(ctx.domainStore ? await ctx.domainStore.readMap('videos') : ctx.store.videos).values()];
    } else {
      return res.status(400).json({ message: 'نوع التقرير غير مدعوم' });
    }
    res.json({ type, exportedAt: new Date().toISOString(), count: rows.length, rows });
    } catch (err) {
      next(err);
    }
  });

router.get('/data/all', requireAdminAuth, requirePerm('dashboard:read'), async (req, res, next) => {
    try {
    const users = await loadUsers(ctx);
    res.json({
      users: Object.fromEntries(users.map((user) => [user.id, stripUser(user)])),
      horses: Object.fromEntries(ctx.store.horses),
      catalogItems: Object.fromEntries(ctx.store.catalogItems),
      orders: Object.fromEntries(ctx.store.orders),
      bookings: Object.fromEntries(ctx.store.bookings),
      services: Object.fromEntries(ctx.store.services),
      videos: Object.fromEntries(ctx.store.videos),
      videoComments: ctx.store.videoComments,
    });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerAdminReportExportRoutes };
