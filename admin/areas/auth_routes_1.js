'use strict';

function registerAdminAuthRoutes1(router, deps) {
  const { ADMIN_ROLE_LABELS_AR, ALL_PERMISSIONS, ctx, logAudit, permissionsForRole, publicAdmin, requireAdminAuth, signToken, verifyPassword } = deps;
router.post('/auth/login', async (req, res, next) => {
    try {
    if (!ctx.adminJwtSecret) {
      return res.status(503).json({
        message: 'لوحة الإدارة غير مفعّلة — اضبط ADMIN_JWT_SECRET على الخادم',
      });
    }
    const email = String(req.body?.email || '').toLowerCase().trim();
    const password = String(req.body?.password || '');
    let adminVersion = null;
    let admin = null;
    if (ctx.identityStore) {
      const row = await ctx.identityStore.findAdminByEmail(email);
      if (row && row.admin.active) {
        admin = row.admin;
        adminVersion = row.version;
      }
    } else {
      admin = [...ctx.store.adminUsers.values()].find(
        (a) => a.email === email && a.active,
      );
    }
    if (!admin || !verifyPassword(password, admin.passwordSalt, admin.passwordHash)) {
      return res.status(401).json({ message: 'البريد أو كلمة المرور غير صحيحة' });
    }
    admin.lastLoginAt = new Date().toISOString();
    const loginAudit = {
      id: ctx.id(),
      actorId: admin.id,
      actorName: admin.name,
      action: 'admin.login',
      entityType: 'admin',
      entityId: admin.id,
      durable: Boolean(ctx.identityStore),
    };
    if (ctx.identityStore) {
      const saved = await ctx.identityStore.saveAdmin(admin, adminVersion, loginAudit);
      admin = saved.admin;
    } else {
      ctx.store.adminUsers.set(admin.id, admin);
    }
    const token = signToken({ sub: admin.id, role: admin.role }, ctx.adminJwtSecret);
    await logAudit(ctx, loginAudit);
    res.json({ token, admin: publicAdmin(admin) });
    } catch (err) {
      next(err);
    }
  });

router.get('/auth/me', requireAdminAuth, (req, res) => {
    res.json({ admin: publicAdmin(req.adminUser) });
  });

router.get('/auth/permissions', requireAdminAuth, (req, res) => {
    res.json({
      roles: Object.entries(ADMIN_ROLE_LABELS_AR).map(([id, labelAr]) => ({
        id,
        labelAr,
        permissions: permissionsForRole(id),
      })),
      allPermissions: ALL_PERMISSIONS,
    });
  });
}

module.exports = { registerAdminAuthRoutes1 };
