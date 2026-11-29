'use strict';

function registerAdminVideoQueueRoutes(router, deps) {
  const { ADMIN_ROLES, cityFromItem, ctx, estimateMediaSize, formatBytes, logAudit, matchQuery, paginate, permissionsForRole, requireAdminAuth, requirePerm } = deps;
router.get('/videos', requireAdminAuth, requirePerm('videos:read'), async (req, res, next) => {
    try {
    const videos = ctx.domainStore ? await ctx.domainStore.readMap('videos') : ctx.store.videos;
    const comments = ctx.domainStore ? [...(await ctx.domainStore.readMap('videoComments')).values()] : null;
    let list = [...videos.values()];
    if (req.query.type) list = list.filter((v) => v.type === req.query.type);
    if (req.query.serviceType) {
      list = list.filter(
        (v) =>
          v.serviceType === req.query.serviceType ||
          v.serviceCategory === req.query.serviceType,
      );
    }
    if (req.query.city) {
      const c = String(req.query.city).toLowerCase();
      list = list.filter((v) => String(cityFromItem(v)).toLowerCase().includes(c));
    }
    if (req.query.q) {
      const q = String(req.query.q).toLowerCase();
      list = list.filter((v) => matchQuery(v.title, q) || matchQuery(v.description, q));
    }
    list = list.map((v) => {
      const videoComments = comments
        ? comments.filter((row) => String(row.videoId) === String(v.id))
        : (ctx.store.videoComments[v.id] || []);
      return {
        ...v,
        commentCount: videoComments.length,
        sizeBytes: estimateMediaSize(v),
        sizeLabel: formatBytes(estimateMediaSize(v)),
        durationSec: v.durationSec || v.duration || null,
      };
    });
    list.sort((a, b) => (b.views || 0) - (a.views || 0));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

}

module.exports = { registerAdminVideoQueueRoutes };
