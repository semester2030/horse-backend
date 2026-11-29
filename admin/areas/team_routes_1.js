'use strict';

function registerAdminTeamRoutes1(router, deps) {
  const { ADMIN_ROLES, ctx, hashPassword, logAudit, permissionsForRole, publicAdmin, requireAdminAuth, requirePerm } = deps;
router.get('/team', requireAdminAuth, requirePerm('team:read'), async (req, res, next) => {
    try {
      const list = ctx.identityStore
        ? (await ctx.identityStore.listAdmins()).map((row) => publicAdmin(row.admin))
        : [...ctx.store.adminUsers.values()].map(publicAdmin);
      res.json({ items: list });
    } catch (err) {
      next(err);
    }
  });

router.post('/team', requireAdminAuth, requirePerm('team:write'), async (req, res, next) => {
    try {
    const email = String(req.body?.email || '').toLowerCase().trim();
    const password = String(req.body?.password || '');
    const name = String(req.body?.name || '').trim();
    const role = req.body?.role || ADMIN_ROLES.support;
    if (!email || password.length < 8) {
      return res.status(400).json({ message: 'البريد وكلمة مرور (8+ أحرف) مطلوبان' });
    }
    if (!Object.values(ADMIN_ROLES).includes(role)) {
      return res.status(400).json({ message: 'دور غير معروف', code: 'UNKNOWN_ADMIN_ROLE' });
    }
    if (role === ADMIN_ROLES.super_admin && req.adminUser.role !== ADMIN_ROLES.super_admin) {
      return res.status(403).json({ message: 'رفع الصلاحية إلى مدير عام غير مسموح', code: 'PRIVILEGE_ESCALATION' });
    }
    if (ctx.identityStore) {
      const existing = await ctx.identityStore.findAdminByEmail(email);
      if (existing) return res.status(400).json({ message: 'البريد مستخدم' });
    } else if ([...ctx.store.adminUsers.values()].some((a) => a.email === email)) {
      return res.status(400).json({ message: 'البريد مستخدم' });
    }
    const { salt, hash } = hashPassword(password);
    const adminId = ctx.id();
    let admin = {
      id: adminId,
      email,
      name: name || email,
      role,
      permissions: permissionsForRole(role),
      passwordSalt: salt,
      passwordHash: hash,
      active: true,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const createAudit = {
      id: ctx.id(),
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'team.create',
      entityType: 'admin',
      entityId: adminId,
      durable: Boolean(ctx.identityStore),
    };
    if (ctx.identityStore) {
      const saved = await ctx.identityStore.createAdmin(admin, createAudit);
      admin = saved.admin;
    } else {
      ctx.store.adminUsers.set(adminId, admin);
    }
    try {
      await logAudit(ctx, createAudit);
    } catch (err) {
      if (!ctx.identityStore) {
        ctx.store.adminUsers.delete(admin.id);
        ctx.store.auditEvents = (ctx.store.auditEvents || []).filter((event) => event.id !== createAudit.id);
      }
      throw err;
    }
    res.status(201).json(publicAdmin(admin));
    } catch (err) {
      if (err && err.code === 'IDENTITY_CONFLICT') {
        return res.status(400).json({ message: 'البريد مستخدم' });
      }
      next(err);
    }
  });

router.patch('/team/:id', requireAdminAuth, requirePerm('team:write'), async (req, res, next) => {
    try {
    const loaded = ctx.identityStore
      ? await ctx.identityStore.getAdmin(req.params.id)
      : { admin: ctx.store.adminUsers.get(req.params.id), version: null };
    const admin = loaded && loaded.admin;
    if (!admin) return res.status(404).json({ message: 'غير موجود' });
    if (req.body.name) admin.name = req.body.name;
    if (req.body.role) {
      const nextRole = String(req.body.role);
      if (!Object.values(ADMIN_ROLES).includes(nextRole)) {
        return res.status(400).json({ message: 'دور غير معروف', code: 'UNKNOWN_ADMIN_ROLE' });
      }
      if (nextRole === ADMIN_ROLES.super_admin && req.adminUser.role !== ADMIN_ROLES.super_admin) {
        return res.status(403).json({ message: 'رفع الصلاحية إلى مدير عام غير مسموح', code: 'PRIVILEGE_ESCALATION' });
      }
      admin.role = nextRole;
      admin.permissions = permissionsForRole(nextRole);
    }
    if (req.body.active !== undefined) admin.active = Boolean(req.body.active);
    if (req.body.password && String(req.body.password).length >= 8) {
      const { salt, hash } = hashPassword(req.body.password);
      admin.passwordSalt = salt;
      admin.passwordHash = hash;
    }
    admin.updatedAt = new Date().toISOString();
    let published = admin;
    const teamAudit = {
      id: ctx.id(),
      actorId: req.adminUserId,
      actorName: req.adminUser.name,
      action: 'team.update',
      entityType: 'admin',
      entityId: admin.id,
      durable: Boolean(ctx.identityStore),
    };
    if (ctx.identityStore) {
      const saved = await ctx.identityStore.saveAdmin(admin, loaded.version, teamAudit);
      published = saved.admin;
    } else {
      ctx.store.adminUsers.set(admin.id, admin);
    }
    await logAudit(ctx, teamAudit);
    res.json(publicAdmin(published));
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerAdminTeamRoutes1 };
