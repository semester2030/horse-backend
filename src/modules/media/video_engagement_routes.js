'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerVideoEngagementRoutes(app, deps) {
  const { auth, domainStore, id, loadVideoRow, requireSessionUser, saveStore, store, writeVideo } = deps;
app.patch('/videos/:id/views', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await writeVideo(req.params.id, (video) => {
        video.views = (video.views || 0) + 1;
        return video;
      });
      if (result.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
      res.json({ ok: true, views: result.video.views });
    } catch (err) { next(err); }
  });

app.get('/videos/:id/like-status', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (req.query.userId && String(req.query.userId) !== req.authUserId) {
        return res.status(403).json({ message: 'لا يمكن قراءة حالة مستخدم آخر' });
      }
      const video = await loadVideoRow(req.params.id);
      if (!video) return res.status(404).json({ message: 'الفيديو غير موجود' });
      const likedBy = Array.isArray(video.likedBy) ? video.likedBy : [];
      res.json({ isLiked: likedBy.includes(req.authUserId) });
    } catch (err) { next(err); }
  });

app.get('/videos/:id/favorite-status', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (req.query.userId && String(req.query.userId) !== req.authUserId) {
        return res.status(403).json({ message: 'لا يمكن قراءة حالة مستخدم آخر' });
      }
      const video = await loadVideoRow(req.params.id);
      if (!video) return res.status(404).json({ message: 'الفيديو غير موجود' });
      const favoritedBy = Array.isArray(video.favoritedBy) ? video.favoritedBy : [];
      res.json({ isFavorite: favoritedBy.includes(req.authUserId) });
    } catch (err) { next(err); }
  });

app.post('/videos/:id/comments', auth, requireSessionUser, async (req, res, next) => {
    try {
    const videoId = req.params.id;
    const { userId, text } = req.body || {};
    if (userId != null && String(userId) !== '' && String(userId) !== req.authUserId) {
      return res.status(403).json({ message: 'لا يمكن التعليق باسم مستخدم آخر' });
    }
    const bodyText = text != null ? String(text).trim() : '';
    if (!bodyText) return res.status(400).json({ message: 'نص التعليق مطلوب' });
    const videoRow = domainStore ? await domainStore.getDoc('videos', videoId) : null;
    const video = domainStore ? (videoRow && videoRow.payload) : store.videos.get(videoId);
    if (!video) return res.status(404).json({ message: 'الفيديو غير موجود' });
    const comment = {
      id: id(),
      userId: req.authUserId,
      text: bodyText,
      videoId,
      createdAt: new Date().toISOString(),
    };
    if (domainStore) {
      const saved = await domainStore.withUnit(['videos', 'videoComments'], (local) => {
        const current = local.videos.get(videoId);
        if (!current) return null;
        if (!local.videoComments[videoId]) local.videoComments[videoId] = [];
        local.videoComments[videoId].push(comment);
        current.comments = local.videoComments[videoId].length;
        local.videos.set(videoId, current);
        return comment;
      }, { lock: `video:${videoId}` });
      if (!saved) return res.status(404).json({ message: 'الفيديو غير موجود' });
      return res.status(201).json(saved);
    }
    if (!store.videoComments[videoId]) store.videoComments[videoId] = [];
    store.videoComments[videoId].push(comment);
    video.comments = (video.comments || 0) + 1;
    store.videos.set(videoId, video);
    saveStore();
    res.status(201).json(comment);
    } catch (err) {
      next(err);
    }
  });

app.get('/videos/:id/comments', auth, async (req, res, next) => {
    try {
    const videoId = req.params.id;
    const list = domainStore
      ? [...(await domainStore.readMap('videoComments')).values()].filter((row) => row.videoId === videoId)
      : (store.videoComments[videoId] || []);
    res.json(list);
    } catch (err) {
      next(err);
    }
  });

app.patch('/videos/:id/shares', auth, requireSessionUser, async (req, res, next) => {
    try {
      const before = await loadVideoRow(req.params.id);
      if (!before) return res.status(404).json({ message: 'الفيديو غير موجود' });
      const result = await writeVideo(req.params.id, (video) => {
        video.shares = (Number(video.shares) || 0) + 1;
        return video;
      });
      if (result.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
      res.json({ ok: true, shares: result.video.shares });
    } catch (err) { next(err); }
  });
}

module.exports = { registerVideoEngagementRoutes };
