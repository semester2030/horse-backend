'use strict';

function registerAdminUserVerificationRoutes(router, deps) {
  const { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps } = deps;
router.get('/verifications', requireAdminAuth, requirePerm('users:verify'), async (req, res, next) => {
    try {
    const status = req.query.status || 'pending';
    let list = (await loadUsers(ctx)).filter(
      (u) => (u.verificationStatus || 'none') === status,
    );
    if (req.query.role) {
      list = list.filter((u) => u.accountRole === req.query.role);
    }
    list = list.map((u) => {
      const { password, ...rest } = u;
      return roles.migrateLegacyUser(rest);
    });
    list.sort((a, b) => new Date(a.verificationSubmittedAt || a.createdAt) - new Date(b.verificationSubmittedAt || b.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) {
      next(err);
    }
  });

router.post('/users/:id/verify', requireAdminAuth, requirePerm('users:verify'), async (req, res, next) => {
    try {
    const loaded = await loadUser(ctx, req.params.id);
    const u = loaded.user;
    if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
    const action = String(req.body?.action || '').trim();
    const note = String(req.body?.note || '').trim();
    const previousStatus = u.verificationStatus;
    const previousNote = String(u.verificationNote || '');
    const previousEvent = u.lastVerificationEventId || '';
    const idemKey = String(req.get('Idempotency-Key') || '').trim().slice(0, 128);
    const fingerprint = crypto.createHash('sha256').update(JSON.stringify({ action, note })).digest('hex');
    const scopeKey = idemKey ? `admin-verify:${req.adminUserId}:${u.id}:${idemKey}` : '';
    if (scopeKey && ctx.identityStore) {
      const existing = await ctx.identityStore.getIdempotency(scopeKey);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return res.status(409).json({ message: 'مفتاح إعادة المحاولة مستخدم بمحتوى مختلف', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
        }
        return sendStored(res, ctx, existing.response, true);
      }
    }
    if (scopeKey && !ctx.identityStore) {
      const hit = readJsonKey(ctx, scopeKey);
      if (hit) {
        if (hit.fingerprint !== fingerprint) {
          return res.status(409).json({ message: 'مفتاح إعادة المحاولة مستخدم بمحتوى مختلف', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
        }
        try { await flushVerificationEffects(ctx, hit.response && hit.response.eventId); } catch (_) { /* القرار محفوظ والآثار تُستكمل لاحقًا */ }
        return sendStored(res, ctx, hit.response, true);
      }
    }

    const beforeMutate = { ...u };
    if (action === 'approve') {
      u.verificationStatus = 'approved';
      u.verifiedAt = new Date().toISOString();
      u.verifiedBy = req.adminUserId;
      u.verificationNote = note || 'تم القبول';
    } else if (action === 'reject') {
      u.verificationStatus = 'rejected';
      u.verificationNote = note || 'مرفوض';
      u.verifiedBy = req.adminUserId;
    } else if (action === 'suspend') {
      u.verificationStatus = 'suspended';
      u.verificationNote = note;
    } else if (action === 'request_docs') {
      u.verificationStatus = 'pending';
      u.verificationNote = note || 'مطلوب مستندات إضافية';
    } else {
      return res.status(400).json({ message: 'action: approve | reject | suspend | request_docs' });
    }
    const titles = {
      approve: 'تم اعتماد حسابك التجاري',
      reject: 'رُفض طلب التحقق',
      suspend: 'تم تعليق التحقق',
      request_docs: 'مطلوب مستندات إضافية للتحقق',
    };
    const nextStatus = u.verificationStatus;
    const nextNote = u.verificationNote || '';
    if (previousStatus === nextStatus && previousNote === String(nextNote) && previousEvent) {
      Object.assign(u, beforeMutate);
      const unchanged = {
        ...stripUser(u),
        noticeDelivery: 'pending',
        eventId: previousEvent,
        idempotent: Boolean(scopeKey),
        stateUnchanged: true,
      };
      if (scopeKey && ctx.identityStore) {
        const saved = await ctx.identityStore.recordIdempotency({
          scopeKey,
          fingerprint,
          adminId: req.adminUserId,
          response: unchanged,
        });
        return sendStored(res, ctx, saved.response, saved.replayed);
      }
      if (scopeKey && !ctx.identityStore) {
        await ctx.withJsonWrite('store', async () => {
          const hit = readJsonKey(ctx, scopeKey);
          if (hit) {
            if (hit.fingerprint !== fingerprint) {
              return res.status(409).json({ message: 'مفتاح إعادة المحاولة مستخدم بمحتوى مختلف', code: 'IDEMPOTENCY_PAYLOAD_MISMATCH' });
            }
            return sendStored(res, ctx, hit.response, true);
          }
          rememberJsonKey(ctx, scopeKey, {
            fingerprint,
            adminId: req.adminUserId,
            response: unchanged,
          });
          ctx.saveStore();
          return sendStored(res, ctx, unchanged, false);
        });
        return;
      }
      if (ctx.identityStore && typeof ctx.deliverIdentityNotices === 'function') {
        await ctx.deliverIdentityNotices();
      }
      if (ctx.domainStore && previousEvent) {
        try { await flushVerificationEffects(ctx, previousEvent); } catch (_) { /* يُستكمل لاحقًا */ }
      }
      return sendStored(res, ctx, unchanged, true);
    }
    const eventSeq = ctx.identityStore
      ? loaded.version
      : Number(u.verificationSeq || 0) + 1;
    const eventId = `verify:${u.id}:${action}:${eventSeq}`;
    if (!ctx.identityStore) u.verificationSeq = eventSeq;
    u.lastVerificationEventId = eventId;
    u.updatedAt = new Date().toISOString();
    const migrated = roles.migrateLegacyUser(u);
    const audit = {
      id: eventId,
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: `user.verify.${action}`,
      entityType: 'user',
      entityId: u.id,
      note,
      durable: Boolean(ctx.identityStore),
    };
    const notice = {
      eventId,
      userId: u.id,
      title: titles[action] || 'تحديث التحقق',
      body: note || '',
      action,
      at: u.updatedAt,
    };
    if (ctx.identityStore) {
      const stored = {
        ...stripUser(migrated),
        noticeDelivery: 'pending',
        eventId,
        idempotent: Boolean(scopeKey),
      };
      let saved;
      try {
        saved = await ctx.identityStore.saveUser(
          migrated,
          loaded.version,
          audit,
          notice,
          scopeKey ? { scopeKey, fingerprint, adminId: req.adminUserId, response: stored } : null,
        );
      } catch (err) {
        if (err && err.code === 'IDENTITY_VERSION_CONFLICT' && scopeKey) {
          const existing = await ctx.identityStore.getIdempotency(scopeKey);
          if (existing && existing.fingerprint === fingerprint) {
            return sendStored(res, ctx, existing.response, true);
          }
        }
        throw err;
      }
      if (saved && saved.replayed) return sendStored(res, ctx, saved.response, true);
      if (typeof ctx.deliverIdentityNotices === 'function') await ctx.deliverIdentityNotices();
      const noticeDelivery = await currentNoticeDelivery(ctx, eventId);
      return res.json({ ...stripUser(migrated), noticeDelivery, eventId, idempotent: Boolean(scopeKey) });
    }
    if (ctx.domainStore) {
      await ctx.withJsonWrite('store', async () => {
        ctx.store.users.set(u.id, migrated);
        const ledger = verificationOps(ctx.store);
        if (!ledger.audits.some((row) => row && row.id === audit.id)) ledger.audits.push(audit);
        if (!ledger.notices.some((row) => row && row.eventId === eventId)) {
          ledger.notices.push({ ...notice, status: 'pending' });
        }
        if (scopeKey) {
          rememberJsonKey(ctx, scopeKey, {
            fingerprint,
            adminId: req.adminUserId,
            response: { ...stripUser(migrated), noticeDelivery: 'pending', eventId, idempotent: true },
          });
        }
        ctx.saveStore();
      });
      try {
        await flushVerificationEffects(ctx, eventId);
      } catch (_) { /* قرار الاعتماد ثابت؛ التسليم يُستكمل عند الإعادة */ }
      const domainDelivery = await currentNoticeDelivery(ctx, eventId);
      return res.json({ ...stripUser(ctx.store.users.get(u.id) || migrated), noticeDelivery: domainDelivery, eventId, idempotent: Boolean(scopeKey), replayed: false });
    }
    const persisted = await ctx.withJsonWrite('store', async () => {
      ctx.store.users.set(u.id, migrated);
      if (!Array.isArray(ctx.store.messages)) ctx.store.messages = [];
      const messageId = `notice:${eventId}`;
      if (!ctx.store.messages.some((row) => row && row.id === messageId)) {
        ctx.store.messages.push({
          id: messageId,
          fromUserId: 'system',
          toUserId: u.id,
          text: `${notice.title}\n${notice.body || ''}`,
          kind: 'notification',
          meta: { type: 'verification', action, eventId },
          createdAt: u.updatedAt,
          read: false,
        });
      }
      stageAudit(ctx, audit);
      if (scopeKey) {
        rememberJsonKey(ctx, scopeKey, {
          fingerprint,
          adminId: req.adminUserId,
          response: { ...stripUser(migrated), noticeDelivery: 'pending', eventId, idempotent: true },
        });
      }
      ctx.saveStore();
      return true;
    });
    if (!persisted) return;
    const noticeDelivery = await currentNoticeDelivery(ctx, eventId);
    res.json({ ...stripUser(migrated), noticeDelivery, eventId, idempotent: Boolean(scopeKey) });
    } catch (err) {
      next(err);
    }
  });

}

module.exports = { registerAdminUserVerificationRoutes };
