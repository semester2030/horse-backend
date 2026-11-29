'use strict';

function registerAdminUserDocumentRoutes(router, deps) {
  const { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps } = deps;
router.get('/users/:id/documents/:docId', async (req, res, next) => {
    try {
      const { verifyToken } = require('../auth');
      if (req.query && (req.query.t || req.query.token || req.query.access_token)) {
        return res.status(401).json({ message: 'توكن الإدارة لا يُقبل في الرابط', code: 'QUERY_TOKEN_REJECTED' });
      }
      const header = req.headers.authorization || '';
      const bearer = header.startsWith('Bearer ') ? header.slice(7) : '';
      const payload = verifyToken(String(bearer || ''), ctx.adminJwtSecret);
      if (!payload?.sub) return res.status(401).json({ message: 'توكن غير صالح' });
      const loadedAdmin = ctx.identityStore
        ? await ctx.identityStore.getAdmin(payload.sub)
        : { admin: ctx.store.adminUsers.get(String(payload.sub)) };
      req.adminUser = loadedAdmin && loadedAdmin.admin;
      if (!req.adminUser?.active) return res.status(401).json({ message: 'غير مصرح' });
      if (!can(req.adminUser, 'users:verify')) {
        return res.status(403).json({ message: 'ليس لديك صلاحية لهذا الإجراء' });
      }
      const loaded = await loadUser(ctx, req.params.id);
      const u = loaded.user;
      if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
      const doc = (u.verificationDocuments || []).find((d) => d.id === req.params.docId);
      if (!doc || !doc.path) return res.status(404).json({ message: 'المستند غير موجود' });
      if (!fs.existsSync(doc.path)) return res.status(404).json({ message: 'الملف غير موجود على الخادم' });
      res.setHeader('Content-Type', doc.mimeType || 'application/octet-stream');
      res.setHeader('Content-Disposition', `inline; filename="${doc.filename || 'document'}"`);
      fs.createReadStream(doc.path).pipe(res);
    } catch (err) {
      next(err);
    }
  });

}

module.exports = { registerAdminUserDocumentRoutes };
