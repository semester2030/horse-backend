'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerLegacyAdminRoutes(app, deps) {
  const { VERIFICATION_DIR, adminConsoleDir, applyStoreSnapshot, cloneStore, commerceStore, domainStore, fs, id, identityStore, loadStore, otpCodes, requireAdmin, restoreStore, saveStore, setupTokens, storagePersistenceStatus, store } = deps;
app.get('/admin', (req, res) => {
    if (fs.existsSync(adminConsoleDir)) {
      return res.redirect('/console/');
    }
    res.redirect('/admin.html');
  });

app.get('/admin/data', requireAdmin, async (req, res, next) => {
    try {
    const users = identityStore
      ? (await identityStore.listUsers()).map((row) => row.user)
      : [...store.users.values()];
    const stripSecrets = (row) => {
      if (!row || typeof row !== 'object') return row;
      const { password, passwordHash, passwordSalt, ...rest } = row;
      return rest;
    };
    const data = {
      users: Object.fromEntries(users.map((user) => [user.id, stripSecrets(user)])),
      horses: Object.fromEntries(store.horses),
      favorites: Object.fromEntries(store.favorites),
      bookings: Object.fromEntries(store.bookings),
      transportRequests: Object.fromEntries(store.transportRequests || []),
      negotiations: Object.fromEntries(store.negotiations || []),
      offers: Object.fromEntries(store.offers || []),
      negotiationEvents: store.negotiationEvents || [],
      trips: Object.fromEntries(store.trips || []),
      tripEvents: store.tripEvents || [],
      drivers: Object.fromEntries(store.drivers || []),
      vehicles: Object.fromEntries(store.vehicles || []),
      trackingSessions: Object.fromEntries(store.trackingSessions || []),
      trackingHistory: store.trackingHistory || [],
      trackingEvents: store.trackingEvents || [],
      evidenceRecords: Object.fromEntries(store.evidenceRecords || []),
      evidenceEvents: store.evidenceEvents || [],
      servicePlaces: Object.fromEntries(store.servicePlaces || []),
      services: Object.fromEntries(store.services),
      catalogItems: Object.fromEntries(store.catalogItems),
      carts: Object.fromEntries(store.carts),
      orders: Object.fromEntries(store.orders),
      videos: Object.fromEntries(store.videos),
      videoComments: store.videoComments,
      messages: store.messages || [],
      contentReports: store.contentReports || [],
      accessTokens: { redacted: true, count: store.accessTokens.size },
      adminUsers: Object.fromEntries([...store.adminUsers.values()].map((admin) => [admin.id, stripSecrets(admin)])),
      auditEvents: store.auditEvents || [],
      apiMetrics: store.apiMetrics,
    };
    res.json(data);
    } catch (err) {
      next(err);
    }
  });

app.post('/admin/restore-store', requireAdmin, (req, res) => {
    if (identityStore || domainStore) {
      return res.status(409).json({
        message: 'استعادة ملف JSON متوقفة لأن PostgreSQL مصدر الحقيقة. استخدم نسخة القاعدة الاحتياطية.',
        code: 'RESTORE_REQUIRES_DATABASE_BACKUP',
      });
    }
    const body = req.body;
    const required = ['users', 'horses', 'bookings', 'services', 'videos', 'adminUsers'];
    const complete = body && typeof body === 'object' && !Array.isArray(body)
      && required.every((key) => body[key] && typeof body[key] === 'object' && !Array.isArray(body[key]));
    if (!complete) {
      return res.status(400).json({ message: 'ملف البيانات غير صالح', code: 'RESTORE_INVALID' });
    }
    const snap = cloneStore(store);
    try {
      applyStoreSnapshot(body, 'admin/restore-store');
      saveStore();
      res.json({
        ok: true,
        message: 'تمت استعادة البيانات',
        counts: {
          users: store.users.size,
          horses: store.horses.size,
          videos: store.videos.size,
          services: store.services.size,
        },
        storage: storagePersistenceStatus(),
      });
    } catch (e) {
      restoreStore(store, snap);
      res.status(400).json({ message: e.message || 'فشلت الاستعادة', code: 'RESTORE_FAILED' });
    }
  });

app.delete('/admin/users/:id', requireAdmin, async (req, res, next) => {
    try {
      const { eraseUserAccount } = require('../../../account_lifecycle');
      const result = await eraseUserAccount({
        store,
        saveStore,
        loadStore,
        identityStore,
        commerceStore,
        domainStore,
        otpCodes,
        setupTokens,
        verificationDir: VERIFICATION_DIR,
        deletionAudit: {
          id: `user.delete:${req.params.id}`,
          actorId: 'legacy-admin',
          action: 'user.delete',
          entityType: 'user',
          entityId: req.params.id,
          note: 'legacy-admin',
        },
      }, req.params.id);
      if (!result.ok) return res.status(404).json({ message: result.message || 'المستخدم غير موجود' });
      res.json({ ok: true, message: 'تم حذف المستخدم' });
    } catch (err) {
      next(err);
    }
  });

app.patch('/admin/users/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      const loaded = identityStore
        ? await identityStore.getUser(id)
        : { user: store.users.get(id), version: null };
      const existing = loaded && loaded.user;
      if (!existing) return res.status(404).json({ message: 'المستخدم غير موجود' });
      const allowed = ['name', 'city', 'phone', 'riskFlags', 'moderationNote'];
      const updated = { ...existing, id, updatedAt: new Date().toISOString() };
      for (const key of allowed) {
        if (req.body && Object.prototype.hasOwnProperty.call(req.body, key)) updated[key] = req.body[key];
      }
      if (req.body && Object.prototype.hasOwnProperty.call(req.body, 'active')) {
        updated.active = req.body.active !== false;
        updated.accountState = updated.active ? 'active' : 'disabled';
      }
      if (identityStore) await identityStore.saveUser(updated, loaded.version);
      store.users.set(id, updated);
      try {
        saveStore();
      } catch (err) {
        if (!identityStore) throw err;
        console.error('[admin] تعذر عكس تعديل المستخدم على JSON بعد اعتماده', err && err.message);
      }
      const { password, passwordHash, passwordSalt, ...rest } = updated;
      res.json(rest);
    } catch (err) {
      next(err);
    }
  });

app.delete('/admin/horses/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      if (domainStore) {
        const removed = await require('../../storage/domain_http').dropDoc(domainStore, 'horses', id);
        if (!removed) return res.status(404).json({ message: 'الخيل غير موجود' });
        store.horses.delete(id);
        return res.json({ ok: true, message: 'تم حذف الخيل' });
      }
      if (!store.horses.has(id)) return res.status(404).json({ message: 'الخيل غير موجود' });
      store.horses.delete(id);
      saveStore();
      res.json({ ok: true, message: 'تم حذف الخيل' });
    } catch (err) {
      next(err);
    }
  });

app.patch('/admin/horses/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      const row = domainStore ? await domainStore.getDoc('horses', id) : null;
      const existing = domainStore ? (row && row.payload) : store.horses.get(id);
      if (!existing) return res.status(404).json({ message: 'الخيل غير موجود' });
      const updated = { ...existing, ...req.body, id, updatedAt: new Date().toISOString() };
      if (req.body.stats && typeof req.body.stats === 'object') {
        updated.stats = { ...(existing.stats || {}), ...req.body.stats };
      }
      if (domainStore) await domainStore.saveDoc('horses', id, updated, row.version);
      else {
        store.horses.set(id, updated);
        saveStore();
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

app.delete('/admin/videos/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      if (domainStore) {
        const removed = await domainStore.withUnit(['videos', 'videoComments'], (local) => {
          if (!local.videos.has(id)) return false;
          local.videos.delete(id);
          local.videoComments[id] = [];
          return true;
        }, { lock: `video:${id}` });
        if (!removed) return res.status(404).json({ message: 'الفيديو غير موجود' });
        store.videos.delete(id);
        return res.json({ ok: true, message: 'تم حذف الفيديو' });
      }
      if (!store.videos.has(id)) return res.status(404).json({ message: 'الفيديو غير موجود' });
      store.videos.delete(id);
      if (store.videoComments[id]) delete store.videoComments[id];
      saveStore();
      res.json({ ok: true, message: 'تم حذف الفيديو' });
    } catch (err) {
      next(err);
    }
  });

app.patch('/admin/videos/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      const row = domainStore ? await domainStore.getDoc('videos', id) : null;
      const existing = domainStore ? (row && row.payload) : store.videos.get(id);
      if (!existing) return res.status(404).json({ message: 'الفيديو غير موجود' });
      const updated = { ...existing, ...req.body, id, updatedAt: new Date().toISOString() };
      if (domainStore) await domainStore.saveDoc('videos', id, updated, row.version);
      else {
        store.videos.set(id, updated);
        saveStore();
      }
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

app.delete('/admin/videos/:videoId/comments/:commentId', requireAdmin, async (req, res, next) => {
    try {
    const { videoId, commentId } = req.params;
    if (domainStore) {
      const removed = await domainStore.withUnit(['videos', 'videoComments'], (local) => {
        const list = local.videoComments[videoId] || [];
        const idx = list.findIndex((row) => row.id === commentId);
        if (idx === -1) return false;
        list.splice(idx, 1);
        local.videoComments[videoId] = list;
        const video = local.videos.get(videoId);
        if (video) {
          video.comments = list.length;
          local.videos.set(videoId, video);
        }
        return true;
      }, { lock: `video:${videoId}` });
      if (!removed) return res.status(404).json({ message: 'التعليق غير موجود' });
      return res.json({ ok: true, message: 'تم حذف التعليق' });
    }
    const list = store.videoComments[videoId];
    if (!Array.isArray(list)) return res.status(404).json({ message: 'التعليق غير موجود' });
    const idx = list.findIndex(c => c.id === commentId);
    if (idx === -1) return res.status(404).json({ message: 'التعليق غير موجود' });
    list.splice(idx, 1);
    const video = store.videos.get(videoId);
    if (video) {
      video.comments = Math.max(0, (video.comments || 0) - 1);
      store.videos.set(videoId, video);
    }
    saveStore();
    res.json({ ok: true, message: 'تم حذف التعليق' });
    } catch (err) {
      next(err);
    }
  });

app.delete('/admin/bookings/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      if (domainStore) {
        const removed = await require('../../storage/domain_http').dropDoc(domainStore, 'bookings', id);
        if (!removed) return res.status(404).json({ message: 'الحجز غير موجود' });
        store.bookings.delete(id);
        return res.json({ ok: true, message: 'تم حذف الحجز' });
      }
      if (!store.bookings.has(id)) return res.status(404).json({ message: 'الحجز غير موجود' });
      store.bookings.delete(id);
      saveStore();
      res.json({ ok: true, message: 'تم حذف الحجز' });
    } catch (err) {
      next(err);
    }
  });

app.delete('/admin/services/:id', requireAdmin, async (req, res, next) => {
    try {
      const { id } = req.params;
      if (domainStore) {
        const removed = await require('../../storage/domain_http').dropDoc(domainStore, 'services', id);
        if (!removed) return res.status(404).json({ message: 'الخدمة غير موجودة' });
        store.services.delete(id);
        return res.json({ ok: true, message: 'تم حذف الخدمة' });
      }
      if (!store.services.has(id)) return res.status(404).json({ message: 'الخدمة غير موجودة' });
      store.services.delete(id);
      saveStore();
      res.json({ ok: true, message: 'تم حذف الخدمة' });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerLegacyAdminRoutes };
