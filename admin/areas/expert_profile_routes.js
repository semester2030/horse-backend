'use strict';

function registerAdminExpertProfileRoutes(router, deps) {
  const { ctx, logAudit, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/experts', requireAdminAuth, requirePerm('users:read'), async (req, res, next) => {
    try {
    const experts = ctx.domainStore ? await ctx.domainStore.readMap('experts') : (ctx.store.experts || new Map());
    let list = [...experts.values()];
    if (req.query.status) {
      list = list.filter((e) => e.status === req.query.status);
    }
    list.sort((a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

router.patch('/experts/:id', requireAdminAuth, requirePerm('users:verify'), async (req, res, next) => {
    try {
    if (!ctx.store.experts) ctx.store.experts = new Map();
    const loaded = ctx.domainStore ? await ctx.domainStore.getDoc('experts', req.params.id) : null;
    const e = ctx.domainStore ? (loaded && { ...loaded.payload }) : ctx.store.experts.get(req.params.id);
    if (!e) return res.status(404).json({ message: 'الطلب غير موجود' });

    const status = String(req.body?.status || '').trim();
    if (status) {
      if (!['approved', 'rejected', 'suspended', 'pending'].includes(status)) {
        return res.status(400).json({ message: 'حالة غير صالحة' });
      }
      e.status = status;
      e.updatedAt = new Date().toISOString();
      if (status === 'approved') {
        e.approvedAt = new Date().toISOString();
        // مباشرة بعد الموافقة الإدارية → موثوق
        e.verified = true;
        e.trustBadge = 'verified';
        if (e.acceptingRequests == null) e.acceptingRequests = true;
      } else {
        e.verified = false;
        e.trustBadge = null;
      }
    }

    if (req.body.adminNote != null) {
      e.adminNote = String(req.body.adminNote).slice(0, 500);
    }

    // تقييم الإدارة منفصل عن تقييم العملاء (1–5)
    if (req.body.adminRating != null && req.body.adminRating !== '') {
      const ar = Number(req.body.adminRating);
      if (!Number.isFinite(ar) || ar < 1 || ar > 5) {
        return res.status(400).json({ message: 'تقييم الإدارة من 1 إلى 5' });
      }
      e.adminRating = Math.round(ar);
      e.adminRatingNote = String(req.body.adminRatingNote || '').slice(0, 300);
      e.adminRatedAt = new Date().toISOString();
      e.adminRatedBy = req.adminUserId;
    }

    e.updatedAt = new Date().toISOString();
    if (ctx.domainStore) {
      await ctx.domainStore.withUnit(['experts'], async (local, client) => {
        const current = local.experts.get(e.id);
        if (!current) return;
        const updated = {
          ...current,
          status: e.status,
          verified: e.verified,
          trustBadge: e.trustBadge,
          acceptingRequests: e.acceptingRequests,
          approvedAt: e.approvedAt,
          adminNote: e.adminNote,
          adminRating: e.adminRating,
          adminRatingNote: e.adminRatingNote,
          adminRatedAt: e.adminRatedAt,
          adminRatedBy: e.adminRatedBy,
          updatedAt: e.updatedAt,
        };
        local.experts.set(e.id, updated);
        const auditId = `audit:expert.${status || 'update'}:${e.id}:v${local.rowVersion('experts', e.id)}`;
        await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
          id: auditId,
          at: updated.updatedAt,
          actorType: 'admin',
          actorId: req.adminUserId || '',
          actorName: req.adminUser?.name || '',
          action: status ? `expert.${status}` : 'expert.update',
          entityType: 'expert',
          entityId: e.id,
          note: '',
          meta: {},
        });
      }, { lock: `expert-user:${e.userId || e.id}` });
      return res.json(e);
    } else {
      ctx.store.experts.set(e.id, e);
      ctx.saveStore();
    }
    await logAudit(ctx, {
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: status ? 'expert.' + status : 'expert.update',
      entityType: 'expert',
      entityId: e.id,
    });
    res.json(e);
    } catch (err) { next(err); }
  });

}

module.exports = { registerAdminExpertProfileRoutes };
