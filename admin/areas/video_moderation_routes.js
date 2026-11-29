'use strict';

function registerAdminVideoModerationRoutes(router, deps) {
  const { ADMIN_ROLES, cityFromItem, ctx, estimateMediaSize, formatBytes, logAudit, matchQuery, paginate, permissionsForRole, requireAdminAuth, requirePerm } = deps;
router.patch('/videos/:id/moderate', requireAdminAuth, requirePerm('videos:moderate'), async (req, res, next) => {
    try {
    const apply = (v) => {
      if (!v) return null;
      const nextVideo = { ...v };
      if (req.body.hidden !== undefined) nextVideo.hidden = req.body.hidden;
      if (req.body.status) nextVideo.status = req.body.status;
      if (req.body.moderationNote) nextVideo.moderationNote = req.body.moderationNote;
      nextVideo.updatedAt = new Date().toISOString();
      return nextVideo;
    };
    let v;
    if (ctx.domainStore) {
      v = await ctx.domainStore.withUnit(['videos'], async (local, client) => {
        const current = local.videos.get(req.params.id);
        const updated = apply(current);
        if (!updated) return null;
        local.videos.set(updated.id, updated);
        const auditId = ctx.id();
        await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
          id: auditId,
          at: updated.updatedAt,
          actorType: 'admin',
          actorId: req.adminUserId || '',
          actorName: req.adminUser?.name || '',
          action: 'video.moderate',
          entityType: 'video',
          entityId: updated.id,
          note: '',
          meta: {},
        });
        return updated;
      }, { lock: `video:${req.params.id}` });
    } else {
      v = apply(ctx.store.videos.get(req.params.id));
      if (v) {
        ctx.store.videos.set(v.id, v);
        ctx.saveStore();
      }
    }
    if (!v) return res.status(404).json({ message: 'الفيديو غير موجود' });
    if (!ctx.domainStore) {
      await logAudit(ctx, {
        actorId: req.adminUserId,
        actorName: req.adminUser.name,
        action: 'video.moderate',
        entityType: 'video',
        entityId: v.id,
      });
    }
    res.json(v);
    } catch (err) { next(err); }
  });

}

module.exports = { registerAdminVideoModerationRoutes };
