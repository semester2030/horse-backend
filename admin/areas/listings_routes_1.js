'use strict';

function registerAdminListingsRoutes1(router, deps) {
  const { cityFromItem, ctx, logAudit, matchQuery, neighborhoodFromItem, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/listings', requireAdminAuth, requirePerm('content:read'), async (req, res, next) => {
    try {
    const horses = ctx.domainStore ? await ctx.domainStore.readMap('horses') : ctx.store.horses;
    let list = [...horses.values()];
    if (req.query.species) list = list.filter((h) => (h.species || 'horse') === req.query.species);
    if (req.query.city) {
      const c = String(req.query.city).toLowerCase();
      list = list.filter((h) => String(cityFromItem(h)).toLowerCase().includes(c));
    }
    if (req.query.neighborhood) {
      const n = String(req.query.neighborhood).toLowerCase();
      list = list.filter((h) => String(neighborhoodFromItem(h)).toLowerCase().includes(n));
    }
    if (req.query.q) {
      const q = String(req.query.q).toLowerCase();
      list = list.filter((h) => matchQuery(h.name, q) || matchQuery(h.title, q));
    }
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

router.patch('/listings/:id/moderate', requireAdminAuth, requirePerm('content:moderate'), async (req, res, next) => {
    try {
    if (ctx.domainStore) {
      const saved = await ctx.domainStore.withUnit(['horses'], async (local, client) => {
        const current = local.horses.get(req.params.id);
        if (!current) return { missing: true };
        const next = { ...current, id: current.id };
        if (req.body.status) next.status = req.body.status;
        if (req.body.hidden !== undefined) next.hidden = req.body.hidden;
        next.updatedAt = new Date().toISOString();
        local.horses.set(next.id, next);
        const auditId = ctx.id();
        await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
          id: auditId,
          at: next.updatedAt,
          actorType: 'admin',
          actorId: req.adminUserId || '',
          actorName: req.adminUser?.name || '',
          action: 'listing.moderate',
          entityType: 'listing',
          entityId: next.id,
          note: '',
          meta: { hidden: next.hidden === true },
        });
        return { horse: next };
      }, { lock: `horse:${req.params.id}` });
      if (saved.missing) return res.status(404).json({ message: 'الإعلان غير موجود' });
      return res.json(saved.horse);
    }
    const h = ctx.store.horses.get(req.params.id);
    if (!h) return res.status(404).json({ message: 'الإعلان غير موجود' });
    if (req.body.status) h.status = req.body.status;
    if (req.body.hidden !== undefined) h.hidden = req.body.hidden;
    h.updatedAt = new Date().toISOString();
    ctx.store.horses.set(h.id, h);
    ctx.saveStore();
    await logAudit(ctx, {
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'listing.moderate',
      entityType: 'listing',
      entityId: h.id,
    });
    res.json(h);
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerAdminListingsRoutes1 };
