'use strict';

function registerAdminModerationRoutes1(router, deps) {
  const { ctx, logAudit, paginate, requireAdminAuth, requirePerm } = deps;
router.get('/content-reports', requireAdminAuth, requirePerm('content:moderate'), async (req, res, next) => {
    try {
    const source = ctx.domainStore
      ? [...(await ctx.domainStore.readMap('contentReports')).values()]
      : (Array.isArray(ctx.store.contentReports) ? ctx.store.contentReports : []);
    let list = [...source];
    if (req.query.status) {
      list = list.filter((r) => r.status === req.query.status);
    }
    list.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    res.json(paginate(list, req.query.page, req.query.limit));
    } catch (err) { next(err); }
  });

router.patch('/content-reports/:id', requireAdminAuth, requirePerm('content:moderate'), async (req, res, next) => {
    try {
    const apply = (list) => {
      const source = Array.isArray(list) ? list : [];
      const index = source.findIndex((r) => r.id === req.params.id);
      if (index === -1) return { missing: true };
      const report = { ...source[index] };
      if (req.body.status) report.status = req.body.status;
      if (req.body.adminNote) report.adminNote = String(req.body.adminNote).slice(0, 500);
      report.resolvedAt = new Date().toISOString();
      report.resolvedBy = req.adminUserId;
      const nextList = source.slice();
      nextList[index] = report;
      return { report, list: nextList };
    };
    let outcome;
    if (ctx.domainStore) {
      outcome = await ctx.domainStore.withUnit(['contentReports'], async (local, client) => {
        const result = apply(local.contentReports);
        if (result.list) local.contentReports = result.list;
        if (result.report) {
          const auditId = ctx.id();
          await ctx.domainStore.appendDoc(client, 'auditEvents', auditId, {
            id: auditId,
            at: result.report.resolvedAt,
            actorType: 'admin',
            actorId: req.adminUserId || '',
            actorName: req.adminUser?.name || '',
            action: 'content_report.resolve',
            entityType: 'content_report',
            entityId: result.report.id,
            note: '',
            meta: { status: result.report.status },
          });
        }
        return result;
      }, { lock: `report:${req.params.id}` });
    } else {
      outcome = apply(ctx.store.contentReports);
      if (outcome.list) {
        ctx.store.contentReports = outcome.list;
        ctx.saveStore();
      }
    }
    if (outcome.missing) return res.status(404).json({ message: 'البلاغ غير موجود' });
    const report = outcome.report;
    if (!ctx.domainStore) {
      await logAudit(ctx, {
        actorId: req.adminUserId,
        actorName: req.adminUser.name,
        action: 'content_report.resolve',
        entityType: 'content_report',
        entityId: report.id,
      });
    }
    res.json(report);
    } catch (err) { next(err); }
  });
}

module.exports = { registerAdminModerationRoutes1 };
