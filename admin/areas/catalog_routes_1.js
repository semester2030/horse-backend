'use strict';

function registerAdminCatalogRoutes1(router, deps) {
  const { ctx, estimateMediaSize, formatBytes, matchQuery, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/catalog', requireAdminAuth, requirePerm('catalog:read'), async (req, res, next) => {
    try {
    let list = ctx.commerceStore
      ? await ctx.commerceStore.listCatalog()
      : [...ctx.store.catalogItems.values()];
    if (req.query.category) list = list.filter((c) => c.category === req.query.category);
    if (req.query.city) {
      const c = String(req.query.city).toLowerCase();
      list = list.filter((x) => String(x.city || '').toLowerCase().includes(c));
    }
    if (req.query.status) list = list.filter((x) => (x.status || 'active') === req.query.status);
    if (req.query.sellerId) list = list.filter((x) => x.sellerId === req.query.sellerId);
    if (req.query.minPrice) list = list.filter((x) => Number(x.price) >= Number(req.query.minPrice));
    if (req.query.maxPrice) list = list.filter((x) => Number(x.price) <= Number(req.query.maxPrice));
    if (req.query.q) {
      const q = String(req.query.q).toLowerCase();
      list = list.filter((x) => matchQuery(x.name, q) || matchQuery(x.description, q));
    }
    list = list.map((item) => ({
      ...item,
      mediaSizeLabel: formatBytes(estimateMediaSize(item)),
      imageCount: (item.images || []).length,
    }));
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminCatalogRoutes1 };
