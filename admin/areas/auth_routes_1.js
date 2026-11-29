'use strict';

const { hashPassword } = require('../auth');

function registerAdminAuthRoutes1(router, deps) {
  const {
    ADMIN_ROLE_LABELS_AR,
    ALL_PERMISSIONS,
    ctx,
    logAudit,
    permissionsForRole,
    publicAdmin,
    requireAdminAuth,
    signToken,
    verifyPassword,
  } = deps;

  function safeVerify(password, salt, hash) {
    try {
      if (!salt || !hash) return false;
      return verifyPassword(password, salt, hash) === true;
    } catch (_) {
      return false;
    }
  }

  function envAdminPassword() {
    return String(process.env.ADMIN_PASSWORD || '').trim();
  }

  function envAdminEmail() {
    return String(process.env.ADMIN_EMAIL || 'admin@nomas.sa')
      .toLowerCase()
      .trim();
  }

  router.post('/auth/login', async (req, res, next) => {
    try {
      if (!ctx.adminJwtSecret) {
        return res.status(503).json({
          message: 'لوحة الإدارة غير مفعّلة — اضبط ADMIN_JWT_SECRET على الخادم',
        });
      }
      const email = String(req.body?.email || '').toLowerCase().trim();
      const password = String(req.body?.password || '').trim();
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
          (a) => String(a.email || '').toLowerCase() === email && a.active !== false,
        );
      }

      let ok = admin ? safeVerify(password, admin.passwordSalt, admin.passwordHash) : false;

      // مسار استعادة: إذا طابق ADMIN_EMAIL + ADMIN_PASSWORD نعيد كتابة التجزئة ونمرّر الدخول
      if (!ok && email && password && email === envAdminEmail() && password === envAdminPassword()) {
        const { salt, hash } = hashPassword(password);
        const now = new Date().toISOString();
        if (admin) {
          admin.passwordSalt = salt;
          admin.passwordHash = hash;
          admin.active = true;
          admin.updatedAt = now;
        } else {
          const { ADMIN_ROLES } = require('../permissions');
          admin = {
            id: ctx.id(),
            email,
            name: 'مدير النظام',
            role: ADMIN_ROLES.super_admin,
            permissions: permissionsForRole(ADMIN_ROLES.super_admin),
            passwordSalt: salt,
            passwordHash: hash,
            active: true,
            createdAt: now,
            updatedAt: now,
          };
          adminVersion = null;
        }
        ok = true;
        if (ctx.identityStore) {
          if (adminVersion != null) {
            const saved = await ctx.identityStore.saveAdmin(admin, adminVersion);
            admin = saved.admin;
            adminVersion = saved.version;
          } else {
            const created = await ctx.identityStore.createAdmin(admin);
            admin = created.admin;
            adminVersion = created.version;
          }
        } else {
          ctx.store.adminUsers.set(admin.id, admin);
          if (typeof ctx.saveStore === 'function') ctx.saveStore();
        }
      }

      if (!admin || !ok) {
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
      if (ctx.identityStore && adminVersion != null) {
        const saved = await ctx.identityStore.saveAdmin(admin, adminVersion, loginAudit);
        admin = saved.admin;
      } else if (!ctx.identityStore) {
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
