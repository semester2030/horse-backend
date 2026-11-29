'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerMessageRoutes(app, deps) {
  const { auth, commerceStore, deliverIdentityNotices, domainStore, id, identityStore, recoverCommerceOutbox, requireSessionUser, saveStore, store } = deps;
app.get('/messages', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (commerceStore) {
        try {
          await recoverCommerceOutbox();
        } catch (err) {
          console.error('[commerce] outbox', err && err.message ? err.message : err);
        }
      }
      if (identityStore && domainStore) {
        try {
          await deliverIdentityNotices();
        } catch (err) {
          console.error('[identity] notice outbox', err && err.message ? err.message : err);
        }
      }
      const userId = req.authUserId;
      const source = domainStore
        ? [...(await domainStore.readMap('messages')).values()]
        : (store.messages || []);
      const list = source
        .filter((m) => m.fromUserId === userId || m.toUserId === userId)
        .sort((a, b) => {
          const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
          const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
          return tb - ta;
        });
      res.json(list);
    } catch (err) {
      next(err);
    }
  });

app.post('/messages', auth, requireSessionUser, async (req, res, next) => {
    try {
    const fromUserId = req.authUserId;
    const { toUserId, text, fromUserId: spoofFrom } = req.body || {};
    if (spoofFrom != null && String(spoofFrom) !== '' && String(spoofFrom) !== fromUserId) {
      return res.status(403).json({ message: 'لا يمكن الإرسال باسم مستخدم آخر' });
    }
    const to = toUserId != null ? String(toUserId).trim() : '';
    const bodyText = text != null ? String(text).trim() : '';
    if (!to || !bodyText) {
      return res.status(400).json({ message: 'toUserId والنص مطلوبان' });
    }
    if (to === fromUserId) {
      return res.status(400).json({ message: 'لا يمكن إرسال رسالة إلى نفسك' });
    }
    const recipient = identityStore ? await identityStore.getUser(to) : store.users.get(to);
    if (!recipient) {
      return res.status(400).json({ message: 'المستقبل غير موجود' });
    }
    const maxLen = 8000;
    if (bodyText.length > maxLen) {
      return res.status(400).json({ message: `النص يتجاوز الحد (${maxLen} حرفاً)` });
    }
    const contextType = req.body?.contextType != null ? String(req.body.contextType).trim() : '';
    const contextId = req.body?.contextId != null ? String(req.body.contextId).trim() : '';
    if (contextType && contextType !== 'video_offer') {
      return res.status(400).json({ message: 'سياق الرسالة غير مدعوم' });
    }
    if (contextId.length > 120) {
      return res.status(400).json({ message: 'معرف سياق الرسالة غير صالح' });
    }
    if (contextType === 'video_offer') {
      const video = store.videos.get(contextId);
      if (!video) return res.status(400).json({ message: 'العرض المرتبط بالرسالة غير موجود' });
      const owner = String(video.userId || '');
      if (to !== owner && fromUserId !== owner) {
        return res.status(403).json({ message: 'الرسالة يجب أن تكون مع صاحب العرض' });
      }
    }
    const msg = {
      id: id(),
      fromUserId,
      toUserId: to,
      text: bodyText,
      createdAt: new Date().toISOString(),
      read: false,
      ...(contextType ? { contextType, contextId } : {}),
    };
    if (domainStore) {
      await domainStore.withUnit(['messages'], (local) => {
        if (!Array.isArray(local.messages)) local.messages = [];
        local.messages.push(msg);
      }, { lock: `message:${msg.id}` });
    } else {
      if (!Array.isArray(store.messages)) store.messages = [];
      store.messages.push(msg);
      saveStore();
    }
    res.status(201).json(msg);
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerMessageRoutes };
