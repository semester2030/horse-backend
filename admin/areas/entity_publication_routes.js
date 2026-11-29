'use strict';

function registerAdminEntityPublicationRoutes(router, deps) {
  const { ctx, loadUser, loadUsers, logAudit, requireAdminAuth, requirePerm } = deps;
router.patch(
    '/professional-entities/:entityId/publication',
    requireAdminAuth,
    requirePerm('entities:admin'),
    async (req, res, next) => {
      try {
      const entityId = String(req.params.entityId || '');
      const status = String(req.body?.publicationStatus || '').trim().toLowerCase();
      if (!['draft', 'active', 'paused'].includes(status)) {
        return res.status(400).json({
          message: 'حالة النشر غير صالحة',
          code: 'INVALID_PUBLICATION_STATUS',
        });
      }
      const loaded = ctx.domainStore ? await ctx.domainStore.getDoc('professionalEntities', entityId) : null;
      const entity = ctx.domainStore ? (loaded && loaded.payload) : ctx.store.professionalEntities?.get(entityId);
      if (!entity) {
        return res.status(404).json({
          message: 'الجهة غير موجودة',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      const prev = entity.publicationStatus || 'draft';
      const updated = { ...entity, publicationStatus: status, updatedAt: new Date().toISOString(), version: Number(entity.version || 1) + 1 };
      if (ctx.domainStore) {
        await ctx.domainStore.withUnit(['professionalEntities'], (local) => {
          const current = local.professionalEntities.get(entityId);
          if (!current) return;
          local.professionalEntities.set(entityId, { ...current, publicationStatus: status, updatedAt: updated.updatedAt, version: Number(current.version || 1) + 1 });
        }, { lock: `entity:${entityId}` });
      } else {
        ctx.store.professionalEntities.set(entity.id, updated);
        ctx.saveStore();
      }
      await logAudit(ctx, {
        actorType: 'admin',
        actorId: req.adminUserId,
        actorName: req.adminUser?.name || req.adminUser?.email || '',
        action: 'professional_entity.set_publication',
        entityType: 'ProfessionalEntity',
        entityId: entity.id,
        note: `${prev}→${status}`,
        meta: { previousStatus: prev, publicationStatus: status },
      });
      return res.json({
        ok: true,
        entity: {
          entityId: entity.id,
          ownerUserId: entity.ownerUserId,
          publicSlug: entity.publicSlug,
          publicationStatus: status,
          version: updated.version,
        },
      });
      } catch (err) { next(err); }
    },
  );

}

module.exports = { registerAdminEntityPublicationRoutes };
