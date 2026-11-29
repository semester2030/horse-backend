'use strict';

function registerAdminUserDirectoryRoutes(router, deps) {
  const { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps } = deps;
router.get('/users', requireAdminAuth, requirePerm('users:read'), async (req, res, next) => {
    try {
    let list = (await loadUsers(ctx)).map((u) => {
      const { password, passwordHash, passwordSalt, ...rest } = u;
      return roles.migrateLegacyUser(rest);
    });

    if (req.query.role) {
      list = list.filter((u) => u.accountRole === req.query.role);
    }
    if (req.query.verificationStatus) {
      list = list.filter((u) => (u.verificationStatus || 'none') === req.query.verificationStatus);
    }
    if (req.query.city) {
      const c = String(req.query.city).toLowerCase();
      list = list.filter((u) => String(u.city || '').toLowerCase().includes(c));
    }
    if (req.query.q) {
      const q = String(req.query.q).toLowerCase();
      list = list.filter(
        (u) =>
          matchQuery(u.name, q) ||
          matchQuery(u.email, q) ||
          matchQuery(u.phone, q) ||
          matchQuery(u.id, q),
      );
    }
    list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    const result = paginate(list, req.query.page, req.query.limit);
    res.json(result);
    } catch (err) {
      next(err);
    }
  });

router.get('/users/:id', requireAdminAuth, requirePerm('users:read'), async (req, res, next) => {
    try {
    const loaded = await loadUser(ctx, req.params.id);
    const u = loaded.user;
    if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
    const user = roles.publicUser(u);
    const orders = ctx.commerceStore
      ? await ctx.commerceStore.listAllOrders()
      : [...ctx.store.orders.values()];
    const bookings = ctx.domainStore
      ? [...(await ctx.domainStore.readMap('bookings')).values()]
      : [...ctx.store.bookings.values()];
    const videos = ctx.domainStore
      ? [...(await ctx.domainStore.readMap('videos')).values()]
      : [...ctx.store.videos.values()];
    const catalog = ctx.commerceStore
      ? await ctx.commerceStore.listCatalog()
      : [...ctx.store.catalogItems.values()];
    const horses = ctx.domainStore
      ? [...(await ctx.domainStore.readMap('horses')).values()]
      : [...ctx.store.horses.values()];
    const same = (value) => String(value || '') === String(user.id);
    const userOrders = orders.filter((o) => same(o.userId) || same(o.buyerId) || same(o.sellerId));
    const userBookings = bookings.filter((b) => same(b.userId) || same(b.providerId) || same(b.customerId));
    const userVideos = videos.filter((v) => same(v.userId) || same(v.ownerId));
    const userCatalog = catalog.filter((c) => same(c.sellerId));
    const userListings = horses.filter((h) => same(h.ownerId) || same(h.userId));
    res.json({
      user,
      stats: {
        orders: userOrders.length,
        bookings: userBookings.length,
        videos: userVideos.length,
        catalog: userCatalog.length,
        listings: userListings.length,
      },
      orders: userOrders.slice(0, 20),
      bookings: userBookings.slice(0, 20),
    });
    } catch (err) {
      next(err);
    }
  });

}

module.exports = { registerAdminUserDirectoryRoutes };
