'use strict';

function registerAdminCatalogModerationRoutes(router, deps) {
  const { ctx, logAudit, moderationChange, requireAdminAuth, requirePerm } = deps;
router.patch('/catalog/:id/moderate', requireAdminAuth, requirePerm('catalog:moderate'), async (req, res, next) => {
    try {
    const change = moderationChange(req.body);
    if (!change.ok) return res.status(change.status).json({ message: change.message, code: change.code });
    if (ctx.commerceStore) {
      const audit = {
        at: new Date().toISOString(),
        actorType: 'admin',
        actorId: req.adminUserId || '',
        actorName: req.adminUser?.name || '',
        action: 'catalog.moderate',
        entityType: 'catalog',
        entityId: req.params.id,
        note: req.body.moderationNote || '',
        meta: {},
      };
      const result = await ctx.commerceStore.updateCatalog({
        id: req.params.id,
        asAdmin: true,
        patch: change.patch,
        audit,
      });
      if (!result.ok) return res.status(result.status || 400).json({ message: result.message, code: result.code });
      return res.json({ ...result.item, auditDelivery: 'pending' });
    }
    const item = ctx.store.catalogItems.get(req.params.id);
    if (!item) return res.status(404).json({ message: 'المنتج غير موجود' });
    const commerce = ctx.marketplaceCommerce;
    const applied = commerce.applyCatalogFieldPatch(item, change.patch);
    if (!applied.ok) return res.status(applied.status || 400).json({ message: applied.message, code: applied.code });
    if (change.patch.moderationNote != null) applied.product.moderationNote = change.patch.moderationNote;
    applied.product.id = item.id;
    applied.product.sellerId = item.sellerId;
    applied.product.category = item.category;
    ctx.store.catalogItems.set(item.id, applied.product);
    ctx.saveStore();
    await logAudit(ctx, {
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'catalog.moderate',
      entityType: 'catalog',
      entityId: item.id,
      note: req.body.moderationNote,
    });
    res.json(applied.product);
    } catch (err) { next(err); }
  });

router.delete('/catalog/:id', requireAdminAuth, requirePerm('catalog:moderate'), async (req, res, next) => {
    try {
    const audit = {
      id: `audit:catalog.delete:${req.params.id}`,
      at: new Date().toISOString(),
      actorType: 'admin',
      actorId: req.adminUserId || '',
      actorName: req.adminUser?.name || '',
      action: 'catalog.delete',
      entityType: 'catalog',
      entityId: req.params.id,
      note: '',
      meta: {},
    };
    if (ctx.commerceStore) {
      await ctx.commerceStore.deleteCatalogItem(req.params.id, { audit });
      if (ctx.domainStore) {
        await ctx.domainStore.withUnit(['auditEvents'], async (local, client) => {
          await ctx.domainStore.appendDoc(client, 'auditEvents', audit.id, audit);
        }, { lock: `audit:${audit.id}` });
        await ctx.commerceStore.markOutboxDelivered(`audit:catalog.delete:${req.params.id}`);
      }
    } else {
      ctx.store.catalogItems.delete(req.params.id);
      ctx.saveStore();
      await logAudit(ctx, audit);
    }
    res.json({ ok: true });
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminCatalogModerationRoutes };
