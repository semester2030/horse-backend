'use strict';

function registerAdminUserAccountRoutes(router, deps) {
  const { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps } = deps;
router.patch('/users/:id', requireAdminAuth, requirePerm('users:write'), async (req, res, next) => {
    try {
    const loaded = ctx.identityStore
      ? await ctx.identityStore.getUser(req.params.id)
      : { user: ctx.store.users.get(req.params.id), version: null };
    const u = loaded && loaded.user;
    if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
    const allowed = ['name', 'city', 'phone', 'riskFlags', 'moderationNote'];
    for (const k of allowed) {
      if (req.body[k] !== undefined) u[k] = req.body[k];
    }
    if (req.body.accountRole && roles.isValidAccountRole(req.body.accountRole)) {
      u.accountRole = req.body.accountRole;
      u.capabilities = roles.capabilitiesForRole(req.body.accountRole);
    }
    u.updatedAt = new Date().toISOString();
    const migrated = roles.migrateLegacyUser(u);
    const audit = {
      id: ctx.id(),
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'user.update',
      entityType: 'user',
      entityId: u.id,
      durable: Boolean(ctx.identityStore),
    };
    if (ctx.identityStore) await ctx.identityStore.saveUser(migrated, loaded.version, audit);
    else {
      ctx.store.users.set(u.id, migrated);
    }
    await logAudit(ctx, audit);
    res.json(stripUser(migrated));
    } catch (err) {
      next(err);
    }
  });

router.delete('/users/:id', requireAdminAuth, requirePerm('users:write'), async (req, res, next) => {
    try {
      const { eraseUserAccount } = require('../../account_lifecycle');
      const audit = {
        id: `user.delete:${req.params.id}`,
        actorId: req.adminUserId,
        actorName: req.adminUser.name,
        action: 'user.delete',
        entityType: 'user',
        entityId: req.params.id,
        durable: Boolean(ctx.identityStore),
      };
      const result = await eraseUserAccount(
        { ...ctx, deletionAudit: ctx.identityStore ? audit : null },
        req.params.id,
      );
      if (!result.ok) return res.status(404).json({ message: result.message || 'غير موجود' });
      await logAudit(ctx, audit);
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerAdminUserAccountRoutes };
