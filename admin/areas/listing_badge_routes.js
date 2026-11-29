'use strict';

function registerAdminListingBadgeRoutes(router, deps) {
  const { canGrantBadges, ctx, logAudit, requireAdminAuth, requirePerm } = deps;
router.patch('/listings/:id/badges', requireAdminAuth, async (req, res, next) => {
    try {
    if (!canGrantBadges(req)) {
      return res.status(403).json({ message: 'لا صلاحية لمنح الشارات' });
    }
    const heritageTB = require('../../heritage_tags_badges');
    const badges = heritageTB.sanitizeBadges(req.body?.badges);
    let h;
    if (ctx.domainStore) {
      h = await ctx.domainStore.withUnit(['horses'], async (local, client) => {
        const current = local.horses.get(req.params.id);
        if (!current) return null;
        if (JSON.stringify(current.badges || []) === JSON.stringify(badges)) return current;
        const updated = { ...current, badges, updatedAt: new Date().toISOString() };
        local.horses.set(updated.id, updated);
        const auditId = `audit:listing.badges:${updated.id}:v${local.rowVersion('horses', updated.id)}`;
        await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
          id: auditId,
          at: updated.updatedAt,
          actorType: 'admin',
          actorId: req.adminUserId || '',
          actorName: req.adminUser?.name || '',
          action: 'listing.badges',
          entityType: 'listing',
          entityId: updated.id,
          note: '',
          meta: { badges },
        });
        return updated;
      }, { lock: `horse:${req.params.id}` });
      if (!h) return res.status(404).json({ message: 'الإعلان غير موجود' });
      return res.json(h);
    } else {
      h = ctx.store.horses.get(req.params.id);
      if (h) {
        h.badges = badges;
        h.updatedAt = new Date().toISOString();
        ctx.store.horses.set(h.id, h);
        ctx.saveStore();
      }
    }
    if (!h) return res.status(404).json({ message: 'الإعلان غير موجود' });
    await logAudit(ctx, {
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'listing.badges',
      entityType: 'listing',
      entityId: h.id,
      meta: { badges: h.badges },
    });
    res.json(h);
    } catch (err) { next(err); }
  });

router.delete('/listings/:id', requireAdminAuth, requirePerm('content:moderate'), async (req, res, next) => {
    try {
      if (ctx.domainStore) {
        const removed = await require('../../src/storage/domain_http').dropDoc(ctx.domainStore, 'horses', req.params.id);
        if (!removed) return res.status(404).json({ message: 'الإعلان غير موجود' });
        ctx.store.horses.delete(req.params.id);
        return res.json({ ok: true });
      }
      if (!ctx.store.horses.has(req.params.id)) return res.status(404).json({ message: 'الإعلان غير موجود' });
      ctx.store.horses.delete(req.params.id);
      ctx.saveStore();
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerAdminListingBadgeRoutes };
