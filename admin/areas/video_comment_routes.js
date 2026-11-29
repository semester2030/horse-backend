'use strict';

function registerAdminVideoCommentRoutes(router, deps) {
  const { ADMIN_ROLES, cityFromItem, ctx, estimateMediaSize, formatBytes, logAudit, matchQuery, paginate, permissionsForRole, requireAdminAuth, requirePerm } = deps;
router.get('/videos/:id/comments', requireAdminAuth, requirePerm('videos:read'), async (req, res, next) => {
    try {
    const list = ctx.domainStore
      ? [...(await ctx.domainStore.readMap('videoComments')).values()].filter((row) => String(row.videoId) === String(req.params.id))
      : (ctx.store.videoComments[req.params.id] || []);
    res.json({ items: list });
    } catch (err) { next(err); }
  });

router.delete('/videos/:videoId/comments/:commentId', requireAdminAuth, requirePerm('videos:moderate'), async (req, res, next) => {
    try {
    const { videoId, commentId } = req.params;
    const remove = (model) => {
      const list = model.videoComments && model.videoComments[videoId];
      if (!Array.isArray(list)) return { missing: true };
      const idx = list.findIndex((c) => c.id === commentId);
      if (idx === -1) return { missing: true };
      const nextList = list.slice();
      nextList.splice(idx, 1);
      model.videoComments[videoId] = nextList;
      const video = model.videos.get(videoId);
      if (video) model.videos.set(videoId, { ...video, comments: Math.max(0, (video.comments || 0) - 1) });
      return { ok: true };
    };
    const result = ctx.domainStore
      ? await ctx.domainStore.withUnit(['videos', 'videoComments'], (local) => remove(local), { lock: `video:${videoId}` })
      : remove(ctx.store);
    if (!ctx.domainStore) ctx.saveStore();
    if (result.missing) return res.status(404).json({ message: 'غير موجود' });
    res.json({ ok: true });
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminVideoCommentRoutes };
