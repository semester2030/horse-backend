'use strict';

function registerAdminVideoBadgeRoutes(router, deps) {
  const { ADMIN_ROLES, cityFromItem, ctx, estimateMediaSize, formatBytes, logAudit, matchQuery, paginate, permissionsForRole, requireAdminAuth, requirePerm } = deps;
router.patch('/videos/:id/badges', requireAdminAuth, async (req, res, next) => {
    try {
    const perms = permissionsForRole(req.adminUser.role);
    if (
      !perms.includes('videos:moderate') &&
      !perms.includes('users:verify') &&
      req.adminUser.role !== ADMIN_ROLES.super_admin
    ) {
      return res.status(403).json({ message: 'لا صلاحية لمنح الشارات' });
    }
    const heritageTB = require('../../heritage_tags_badges');
    const badges = heritageTB.sanitizeBadges(req.body?.badges);
    let v;
    if (ctx.domainStore) {
      v = await ctx.domainStore.withUnit(['videos'], async (local, client) => {
        const current = local.videos.get(req.params.id);
        if (!current) return null;
        if (JSON.stringify(current.badges || []) === JSON.stringify(badges)) return current;
        const updated = { ...current, badges, updatedAt: new Date().toISOString() };
        local.videos.set(updated.id, updated);
        const auditId = `audit:video.badges:${updated.id}:v${local.rowVersion('videos', updated.id)}`;
        await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
          id: auditId,
          at: updated.updatedAt,
          actorType: 'admin',
          actorId: req.adminUserId || '',
          actorName: req.adminUser?.name || '',
          action: 'video.badges',
          entityType: 'video',
          entityId: updated.id,
          note: '',
          meta: { badges },
        });
        return updated;
      }, { lock: `video:${req.params.id}` });
      if (!v) return res.status(404).json({ message: 'الفيديو غير موجود' });
      return res.json(v);
    } else {
      v = ctx.store.videos.get(req.params.id);
      if (v) {
        v.badges = badges;
        v.updatedAt = new Date().toISOString();
        ctx.store.videos.set(v.id, v);
        ctx.saveStore();
      }
    }
    if (!v) return res.status(404).json({ message: 'الفيديو غير موجود' });
    await logAudit(ctx, {
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'video.badges',
      entityType: 'video',
      entityId: v.id,
      meta: { badges: v.badges },
    });
    res.json(v);
    } catch (err) { next(err); }
  });

}

module.exports = { registerAdminVideoBadgeRoutes };
