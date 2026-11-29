'use strict';

function registerAdminVideoRemovalRoutes(router, deps) {
  const { ADMIN_ROLES, cityFromItem, ctx, estimateMediaSize, formatBytes, logAudit, matchQuery, paginate, permissionsForRole, requireAdminAuth, requirePerm } = deps;
router.delete('/videos/:id', requireAdminAuth, requirePerm('videos:moderate'), async (req, res, next) => {
    try {
    const id = req.params.id;
    if (ctx.domainStore) {
      const removed = await ctx.domainStore.withUnit(['videos', 'videoComments'], async (local, client) => {
        if (!local.videos.has(id)) return false;
        local.videos.delete(id);
        if (local.videoComments) delete local.videoComments[id];
        const auditId = ctx.id();
        await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
          id: auditId,
          at: new Date().toISOString(),
          actorType: 'admin',
          actorId: req.adminUserId || '',
          actorName: req.adminUser?.name || '',
          action: 'video.delete',
          entityType: 'video',
          entityId: id,
          note: '',
          meta: {},
        });
        return true;
      }, { lock: `video:${id}` });
      if (!removed) return res.status(404).json({ message: 'الفيديو غير موجود' });
    } else {
      if (!ctx.store.videos.has(id)) return res.status(404).json({ message: 'الفيديو غير موجود' });
      ctx.store.videos.delete(id);
      delete ctx.store.videoComments[id];
      ctx.saveStore();
      await logAudit(ctx, {
        actorId: req.adminUserId,
        actorName: req.adminUser.name,
        action: 'video.delete',
        entityType: 'video',
        entityId: id,
      });
    }
    res.json({ ok: true });
    } catch (err) { next(err); }
  });

}

module.exports = { registerAdminVideoRemovalRoutes };
