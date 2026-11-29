'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerAccountDashboardRoutes(app, deps) {
  const { auth, requireSessionUser, store } = deps;
app.get('/dashboard/summary', auth, requireSessionUser, (req, res) => {
    const userId = String(req.query.userId || '').trim();
    if (!userId) {
      return res.status(400).json({ message: 'userId مطلوب' });
    }
    if (userId !== req.authUserId) {
      return res.status(403).json({ message: 'لا يمكن جلب ملخص مستخدم آخر' });
    }
    const horsesListed = [...store.horses.values()].filter(
      (h) => String(h.ownerId || h.userId || '') === userId,
    ).length;
    const servicesListed = [...store.services.values()].filter(
      (s) => String(s.providerId || '') === userId,
    ).length;
    const catalogItemsListed = [...store.catalogItems.values()].filter(
      (c) => String(c.sellerId || '') === userId && (c.status || 'active') === 'active',
    ).length;
    const asSellerOrders = [...store.orders.values()].filter(
      (o) => String(o.sellerId || '') === userId,
    );
    const pendingSellerOrders = asSellerOrders.filter(
      (o) => ['paid', 'preparing'].includes(String(o.status || '')),
    ).length;
    const completedOrderRevenue = asSellerOrders
      .filter((o) => String(o.status || '') === 'delivered')
      .reduce((sum, o) => sum + (Number(o.total) || 0), 0);
    const videosListed = [...store.videos.values()].filter(
      (v) => String(v.userId || '') === userId,
    ).length;
    const allBookings = [...store.bookings.values()];
    const asProvider = allBookings.filter((b) => String(b.providerId || '') === userId);
    const asCustomer = allBookings.filter((b) => String(b.userId || '') === userId);
    const pendingProviderBookings = asProvider.filter((b) => (b.status || 'pending') === 'pending').length;
    const fav = store.favorites.get(userId) || { horseIds: [] };
    const favoriteHorsesCount = (fav.horseIds || []).length;
    res.json({
      userId,
      horsesListed,
      servicesListed,
      catalogItemsListed,
      videosListed,
      bookingsAsProvider: asProvider.length,
      bookingsAsCustomer: asCustomer.length,
      pendingProviderBookings,
      ordersAsSeller: asSellerOrders.length,
      pendingSellerOrders,
      completedOrderRevenue,
      favoriteHorsesCount,
    });
  });
}

module.exports = { registerAccountDashboardRoutes };
