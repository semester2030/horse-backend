'use strict';

function registerAdminExpertRequestRoutes(router, deps) {
  const { ctx, logAudit, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/expert-requests', requireAdminAuth, requirePerm('content:read'), async (req, res, next) => {
    try {
    const source = ctx.domainStore
      ? await ctx.domainStore.readMap('expertRequests')
      : (ctx.store.expertRequests || new Map());
    const list = [...source.values()].sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminExpertRequestRoutes };
