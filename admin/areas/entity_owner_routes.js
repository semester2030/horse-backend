'use strict';

function registerAdminEntityOwnerRoutes(router, deps) {
  const { ctx, loadUser, loadUsers, logAudit, requireAdminAuth, requirePerm } = deps;
router.post(
    '/professional-entities/:entityId/transfer-owner',
    requireAdminAuth,
    requirePerm('entities:admin'),
    async (req, res, next) => {
      try {
      const entityId = String(req.params.entityId || '');
      const newOwnerUserId = String(req.body?.newOwnerUserId || '').trim();
      const expectedVersion =
        req.body?.version != null ? Number(req.body.version) : null;
      const reason = String(req.body?.reason || 'NOMAS_OFFICIAL_ENTITY_ASSIGNMENT');

      if (!entityId || !newOwnerUserId) {
        return res.status(400).json({
          message: 'entityId و newOwnerUserId مطلوبان',
          code: 'INVALID_TRANSFER_BODY',
        });
      }
      const entityMap = ctx.domainStore
        ? await ctx.domainStore.readMap('professionalEntities')
        : ctx.store.professionalEntities;
      if (!entityMap) {
        return res.status(404).json({
          message: 'الجهة غير موجودة',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      const entity = entityMap.get(entityId);
      if (!entity) {
        return res.status(404).json({
          message: 'الجهة غير موجودة',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      const newOwner = (await loadUser(ctx, newOwnerUserId)).user;
      if (!newOwner) {
        return res.status(404).json({
          message: 'المالك الجديد غير موجود',
          code: 'TARGET_OWNER_NOT_FOUND',
        });
      }
      if (expectedVersion != null && Number(entity.version || 1) !== expectedVersion) {
        return res.status(409).json({
          message: 'تعارض إصدار الجهة — أعد التحميل',
          code: 'VERSION_CONFLICT',
          currentVersion: entity.version || 1,
        });
      }
      if (String(entity.ownerUserId) === newOwnerUserId) {
        return res.json({
          ok: true,
          unchanged: true,
          entity: {
            entityId: entity.id,
            ownerUserId: entity.ownerUserId,
            publicSlug: entity.publicSlug,
            version: entity.version || 1,
          },
        });
      }
      for (const other of entityMap.values()) {
        if (
          String(other.id) !== entityId &&
          String(other.ownerUserId) === newOwnerUserId
        ) {
          return res.status(409).json({
            message: 'الحساب الهدف يملك جهة مهنية بالفعل',
            code: 'TARGET_OWNER_ALREADY_HAS_ENTITY',
            conflictingEntityId: other.id,
          });
        }
      }

      const oldOwnerUserId = String(entity.ownerUserId);
      const transferredAt = new Date().toISOString();
      let transferred = null;
      if (ctx.domainStore) {
        transferred = await ctx.domainStore.withUnit(['professionalEntities'], async (local, client) => {
          const current = local.professionalEntities.get(entityId);
          if (!current) return { missing: true };
          if (expectedVersion != null && Number(current.version || 1) !== expectedVersion) {
            return { conflict: true, version: Number(current.version || 1) };
          }
          const clash = [...local.professionalEntities.values()].find((other) => String(other.id) !== entityId && String(other.ownerUserId) === newOwnerUserId);
          if (clash) return { clash: true, conflictingEntityId: clash.id };
          const next = {
            ...current,
            ownerUserId: newOwnerUserId,
            updatedAt: transferredAt,
            version: Number(current.version || 1) + 1,
          };
          local.professionalEntities.set(entityId, next);
          const auditId = ctx.id();
          await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
            id: auditId,
            at: transferredAt,
            actorType: 'admin',
            actorId: req.adminUserId || '',
            actorName: req.adminUser?.name || req.adminUser?.email || '',
            action: 'professional_entity.transfer_owner',
            entityType: 'ProfessionalEntity',
            entityId,
            note: reason,
            meta: { oldOwnerUserId: current.ownerUserId, newOwnerUserId, publicSlug: current.publicSlug, reason, version: next.version },
          });
          return { entity: next, oldOwnerUserId: current.ownerUserId };
        }, {
          locks: [`entity:${entityId}`, `entity-owner:${oldOwnerUserId}`, `entity-owner:${newOwnerUserId}`],
          barrier: process.env.DOMAIN_FLUSH_WAIT === '1',
        });
        if (transferred.missing) return res.status(404).json({ message: 'الجهة غير موجودة', code: 'ENTITY_NOT_FOUND' });
        if (transferred.conflict) {
          return res.status(409).json({ message: 'تعارض إصدار الجهة — أعد التحميل', code: 'VERSION_CONFLICT', currentVersion: transferred.version });
        }
        if (transferred.clash) {
          return res.status(409).json({ message: 'الحساب الهدف يملك جهة مهنية بالفعل', code: 'TARGET_OWNER_ALREADY_HAS_ENTITY', conflictingEntityId: transferred.conflictingEntityId });
        }
      } else {
        entity.ownerUserId = newOwnerUserId;
        entity.updatedAt = transferredAt;
        entity.version = Number(entity.version || 1) + 1;
        ctx.store.professionalEntities.set(entity.id, entity);
        ctx.saveStore();
      }
      const savedEntity = transferred ? transferred.entity : entity;
      const previousOwner = transferred ? transferred.oldOwnerUserId : oldOwnerUserId;
      if (!transferred) {
        await logAudit(ctx, {
          actorType: 'admin',
          actorId: req.adminUserId,
          actorName: req.adminUser?.name || req.adminUser?.email || '',
          action: 'professional_entity.transfer_owner',
          entityType: 'ProfessionalEntity',
          entityId: entity.id,
          note: reason,
          meta: { oldOwnerUserId, newOwnerUserId, publicSlug: entity.publicSlug, reason },
        });
      }
      return res.json({
        ok: true,
        entity: {
          entityId: savedEntity.id,
          ownerUserId: savedEntity.ownerUserId,
          publicSlug: savedEntity.publicSlug,
          displayName: savedEntity.displayName,
          publicationStatus: savedEntity.publicationStatus,
          version: savedEntity.version,
        },
        transfer: {
          oldOwnerUserId: previousOwner,
          newOwnerUserId,
          performedBy: req.adminUserId,
          reason,
        },
      });
      } catch (err) {
        next(err);
      }
    },
  );
}

module.exports = { registerAdminEntityOwnerRoutes };
