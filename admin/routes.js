/**
 * مسارات لوحة الإدارة v2
 */

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const roles = require('../account_roles');
const { logAudit, stageAudit, filterAudit } = require('./audit');
const {
  hashPassword,
  verifyPassword,
  signToken,
  publicAdmin,
  createAdminAuthMiddleware,
} = require('./auth');
const {
  ADMIN_ROLES,
  ADMIN_ROLE_LABELS_AR,
  ALL_PERMISSIONS,
  permissionsForRole,
  requirePerm,
  can,
} = require('./permissions');
const {
  paginate,
  matchQuery,
  filterByDate,
  neighborhoodFromItem,
  cityFromItem,
  estimateMediaSize,
  formatBytes,
} = require('./query_helpers');

async function currentNoticeDelivery(ctx, eventId) {
  if (!eventId) return 'pending';
  try {
    if (ctx.identityStore) {
      if (!ctx.domainStore || typeof ctx.identityStore.noticeStatus !== 'function') return 'pending';
      const status = await ctx.identityStore.noticeStatus(eventId);
      return status === 'delivered' ? 'delivered' : 'pending';
    }
    if (ctx.domainStore && typeof ctx.domainStore.readMap === 'function') {
      const messages = await ctx.domainStore.readMap('messages');
      const id = `notice:${eventId}`;
      return [...messages.values()].some((row) => row && (row.id === id || (row.meta && row.meta.eventId === eventId)))
        ? 'delivered'
        : 'pending';
    }
    const messages = Array.isArray(ctx.store.messages) ? ctx.store.messages : [];
    const id = `notice:${eventId}`;
    return messages.some((row) => row && (row.id === id || (row.meta && row.meta.eventId === eventId)))
      ? 'delivered'
      : 'pending';
  } catch (_) {
    return 'pending';
  }
}

async function sendStored(res, ctx, response, replayed) {
  const body = response || {};
  const noticeDelivery = await currentNoticeDelivery(ctx, body.eventId);
  return res.json({ ...body, replayed: Boolean(replayed), noticeDelivery });
}

function verificationOps(store) {
  if (!store.verificationOps || typeof store.verificationOps !== 'object') {
    store.verificationOps = { keys: {}, audits: [], notices: [] };
  }
  if (!store.verificationOps.keys || typeof store.verificationOps.keys !== 'object') {
    store.verificationOps.keys = {};
  }
  if (!Array.isArray(store.verificationOps.audits)) store.verificationOps.audits = [];
  if (!Array.isArray(store.verificationOps.notices)) store.verificationOps.notices = [];
  return store.verificationOps;
}

function readJsonKey(ctx, scopeKey) {
  const memory = ctx.store.idempotencyKeys && ctx.store.idempotencyKeys.get(scopeKey);
  if (memory) return memory;
  return verificationOps(ctx.store).keys[scopeKey] || null;
}

function rememberJsonKey(ctx, scopeKey, value) {
  if (!ctx.store.idempotencyKeys) ctx.store.idempotencyKeys = new Map();
  ctx.store.idempotencyKeys.set(scopeKey, value);
  verificationOps(ctx.store).keys[scopeKey] = value;
}

async function flushVerificationEffects(ctx, eventId) {
  if (!ctx.domainStore || !eventId) return;
  const ledger = verificationOps(ctx.store);
  const audit = ledger.audits.find((row) => row && row.id === eventId);
  if (audit && !audit.domainWritten) {
    await ctx.domainStore.withUnit(['auditEvents'], async (local, client) => {
      await ctx.domainStore.appendDoc(client, 'auditEvents', audit.id, {
        ...audit,
        at: audit.at || new Date().toISOString(),
        actorType: audit.actorType || 'admin',
        meta: audit.meta || {},
      });
    }, { lock: `audit:${audit.id}` });
    audit.domainWritten = true;
  }
  const notice = ledger.notices.find((row) => row && row.eventId === eventId);
  if (notice && notice.status !== 'delivered') {
    await ctx.notifyEvent(notice.userId, notice.title, notice.body, {
      type: 'verification',
      action: notice.action,
      eventId,
    });
    notice.status = 'delivered';
  }
  if ((audit && audit.domainWritten) || (notice && notice.status === 'delivered')) {
    ctx.saveStore();
  }
}

async function drainVerificationOps(ctx) {
  const ledger = ctx.store && ctx.store.verificationOps;
  if (!ledger || !Array.isArray(ledger.notices) || !ctx.domainStore) return { drained: 0, pending: 0 };
  let drained = 0;
  for (const notice of ledger.notices) {
    if (!notice || notice.status === 'delivered' || !notice.eventId) continue;
    try {
      await flushVerificationEffects(ctx, notice.eventId);
      if (notice.status === 'delivered') drained += 1;
    } catch (err) {
      console.error('[verification] drain', err && err.message ? err.message : err);
    }
  }
  const pending = ledger.notices.filter((row) => row && row.status !== 'delivered').length;
  return { drained, pending };
}

function stripUser(user) {
  const { password, passwordHash, passwordSalt, ...rest } = user || {};
  return rest;
}

async function loadUser(ctx, id) {
  if (ctx.identityStore) {
    const row = await ctx.identityStore.getUser(id);
    return row || { user: null, version: null };
  }
  return { user: ctx.store.users.get(id) || null, version: null };
}

async function loadUsers(ctx) {
  if (ctx.identityStore) {
    const rows = await ctx.identityStore.listUsers();
    return rows.map((row) => row.user);
  }
  return [...ctx.store.users.values()];
}

const MERCHANT_ROLES = [
  roles.ACCOUNT_ROLES.feed_merchant,
  roles.ACCOUNT_ROLES.supplies_merchant,
  roles.ACCOUNT_ROLES.equipment_dealer,
  roles.ACCOUNT_ROLES.vet_clinic,
  roles.ACCOUNT_ROLES.transport_provider,
];

function createAdminRouter(ctx) {
  const router = express.Router();
  const requireAdminAuth = createAdminAuthMiddleware(ctx);

  const upload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const dir = path.join(ctx.verificationDir, req.authUserId || 'unknown');
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (req, file, cb) => {
        const ext = path.extname(file.originalname) || '.bin';
        cb(null, `${ctx.id()}${ext}`);
      },
    }),
    limits: { fileSize: 15 * 1024 * 1024 },
  });

  const adminUpload = multer({
    storage: multer.diskStorage({
      destination: (req, file, cb) => {
        const dir = path.join(ctx.verificationDir, req.params.id || 'docs');
        fs.mkdirSync(dir, { recursive: true });
        cb(null, dir);
      },
      filename: (req, file, cb) => {
        cb(null, `${ctx.id()}${path.extname(file.originalname) || '.pdf'}`);
      },
    }),
    limits: { fileSize: 20 * 1024 * 1024 },
  });

  // ——— Auth ———
    require('./areas/auth_routes_1.js').registerAdminAuthRoutes1(router, { ADMIN_ROLE_LABELS_AR, ALL_PERMISSIONS, ctx, logAudit, permissionsForRole, publicAdmin, requireAdminAuth, signToken, verifyPassword });

  // ——— Dashboard ———
    require('./areas/dashboard_routes_1.js').registerAdminDashboardRoutes1(router, { ctx, loadUsers, requireAdminAuth, requirePerm, roles });

  // ——— Users ———
    require('./areas/user_directory_routes.js').registerAdminUserDirectoryRoutes(router, { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps });
    require('./areas/user_verification_routes.js').registerAdminUserVerificationRoutes(router, { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps });
    require('./areas/user_document_routes.js').registerAdminUserDocumentRoutes(router, { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps });
    require('./areas/user_account_routes.js').registerAdminUserAccountRoutes(router, { can, crypto, ctx, currentNoticeDelivery, flushVerificationEffects, fs, loadUser, loadUsers, logAudit, matchQuery, paginate, readJsonKey, rememberJsonKey, requireAdminAuth, requirePerm, roles, sendStored, stageAudit, stripUser, verificationOps });

  // ——— Catalog ———
    require('./areas/catalog_routes_1.js').registerAdminCatalogRoutes1(router, { ctx, estimateMediaSize, formatBytes, matchQuery, paginate, requireAdminAuth, requirePerm });

    const { moderationChange } = require('./catalog_moderation_rules');
    require('./areas/catalog_moderation_routes.js').registerAdminCatalogModerationRoutes(router, { ctx, logAudit, moderationChange, requireAdminAuth, requirePerm });

  // ——— Listings (horses) ———
    require('./areas/listings_routes_1.js').registerAdminListingsRoutes1(router, { cityFromItem, ctx, logAudit, matchQuery, neighborhoodFromItem, paginate, requireAdminAuth, requirePerm });

    const { canGrantBadges } = require('./badge_grant');
    require('./areas/listing_badge_routes.js').registerAdminListingBadgeRoutes(router, { canGrantBadges, ctx, logAudit, requireAdminAuth, requirePerm });

  // ——— Videos ———
    const videoDeps = { ADMIN_ROLES, cityFromItem, ctx, estimateMediaSize, formatBytes, logAudit, matchQuery, paginate, permissionsForRole, requireAdminAuth, requirePerm };
    require('./areas/video_queue_routes.js').registerAdminVideoQueueRoutes(router, videoDeps);
    require('./areas/video_moderation_routes.js').registerAdminVideoModerationRoutes(router, videoDeps);
    require('./areas/video_badge_routes.js').registerAdminVideoBadgeRoutes(router, videoDeps);
    require('./areas/video_removal_routes.js').registerAdminVideoRemovalRoutes(router, videoDeps);
    require('./areas/video_comment_routes.js').registerAdminVideoCommentRoutes(router, videoDeps);

  // ——— Orders & Bookings ———
    require('./areas/orders_routes_1.js').registerAdminOrdersRoutes1(router, { ctx, filterByDate, paginate, requireAdminAuth, requirePerm });

    require('./areas/booking_queue_routes.js').registerAdminBookingQueueRoutes(router, { ctx, paginate, requireAdminAuth, requirePerm });
    require('./areas/trip_queue_routes.js').registerAdminTripQueueRoutes(router, { ctx, paginate, requireAdminAuth, requirePerm });

  const { createAdminOpsModel } = require('./ops_model');
  const adminOpsModel = createAdminOpsModel(ctx);

    require('./areas/trip_ops_routes.js').registerAdminTripOpsRoutes(router, { adminOpsModel, ctx, logAudit, requireAdminAuth, requirePerm });

  // ——— Analytics ———
    require('./areas/analytics_routes.js').registerAdminAnalyticsRoutes(router, { cityFromItem, ctx, filterAudit, neighborhoodFromItem, paginate, requireAdminAuth, requirePerm });

  // ——— Team ———
    require('./areas/team_routes_1.js').registerAdminTeamRoutes1(router, { ADMIN_ROLES, ctx, hashPassword, logAudit, permissionsForRole, publicAdmin, requireAdminAuth, requirePerm });

  // ——— Reports export (CSV as JSON rows) ———
    require('./areas/report_export_routes.js').registerAdminReportExportRoutes(router, { ctx, loadUsers, requireAdminAuth, requirePerm, stripUser });

  // ——— Content reports (UGC) ———
    require('./areas/moderation_routes_1.js').registerAdminModerationRoutes1(router, { ctx, logAudit, paginate, requireAdminAuth, requirePerm });

  // ——— Experts ———
    require('./areas/expert_profile_routes.js').registerAdminExpertProfileRoutes(router, { ctx, logAudit, paginate, requireAdminAuth, requirePerm });
    require('./areas/expert_request_routes.js').registerAdminExpertRequestRoutes(router, { ctx, logAudit, paginate, requireAdminAuth, requirePerm });

  // ——— Celebrities B1 ———
    const { registerAdminCelebrityRoutes } = require('../celebrities');
    registerAdminCelebrityRoutes(router, {
      ctx,
      requireAdminAuth,
      requirePerm,
      loadUser,
      loadUsers,
      paginate,
      logAudit,
      stripUser,
    });

  try {
    const { registerAuctionAdminRoutes } = require('../auctions/routes');
    registerAuctionAdminRoutes(router, {
      ...ctx,
      requireAdminAuth,
      requirePerm,
      logAudit,
    });
  } catch (e) {
    console.warn('[auctions] admin routes skip:', e.message);
  }

  // ========== PH-02 ProfessionalEntity admin (ownership) ==========
    require('./areas/entity_directory_routes.js').registerAdminEntityDirectoryRoutes(router, { ctx, loadUser, loadUsers, logAudit, requireAdminAuth, requirePerm });
    require('./areas/entity_publication_routes.js').registerAdminEntityPublicationRoutes(router, { ctx, loadUser, loadUsers, logAudit, requireAdminAuth, requirePerm });
    require('./areas/entity_owner_routes.js').registerAdminEntityOwnerRoutes(router, { ctx, loadUser, loadUsers, logAudit, requireAdminAuth, requirePerm });

  router.drainVerificationOps = () => drainVerificationOps(ctx);
  return router;
}

const VERIFICATION_MAX_BYTES = 15 * 1024 * 1024;
const { inspectVerification } = require('../verification_content');

/** مسار رفع مستندات التحقق من التطبيق */
function registerAppVerificationRoutes(app, ctx, auth, requireSessionUser) {
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: VERIFICATION_MAX_BYTES + 1024 },
  });

  function receiveFile(req, res, next) {
    upload.single('file')(req, res, (err) => {
      if (err && err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ message: 'حجم الملف يتجاوز 15 ميغابايت', code: 'FILE_TOO_LARGE' });
      }
      if (err) return next(err);
      return next();
    });
  }

  async function requireEligibleUploader(req, res, next) {
    try {
      const loaded = await loadUser(ctx, req.authUserId);
      const u = loaded && loaded.user;
      if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
      if (!MERCHANT_ROLES.includes(u.accountRole)) {
        return res.status(400).json({ message: 'هذا الحساب لا يتطلب مستندات تحقق' });
      }
      req.verificationLoaded = loaded;
      return next();
    } catch (err) {
      return next(err);
    }
  }

  app.post(
    '/verification/documents',
    auth,
    requireSessionUser,
    requireEligibleUploader,
    receiveFile,
    async (req, res, next) => {
      let writtenPath = null;
      let stored = false;
      try {
        if (!req.file) return res.status(400).json({ message: 'الملف مطلوب' });
        if (req.file.size > VERIFICATION_MAX_BYTES) {
          return res.status(413).json({ message: 'حجم الملف يتجاوز 15 ميغابايت', code: 'FILE_TOO_LARGE' });
        }
        const detected = inspectVerification(req.file.buffer);
        if (!detected) {
          return res.status(400).json({
            message: 'محتوى الملف لا يطابق الأنواع المسموحة',
            code: 'FILE_CONTENT_REJECTED',
          });
        }
        const loaded = req.verificationLoaded;
        const u = loaded.user;
        const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'application/pdf': '.pdf' }[detected];
        const dir = path.join(ctx.verificationDir, req.authUserId);
        fs.mkdirSync(dir, { recursive: true });
        writtenPath = path.join(dir, `${ctx.id()}${ext}`);
        fs.writeFileSync(writtenPath, req.file.buffer);
        const doc = {
          id: ctx.id(),
          type: String(req.body?.type || 'commercial_register'),
          filename: req.file.originalname || `document${ext}`,
          path: writtenPath,
          sizeBytes: req.file.size,
          mimeType: detected,
          uploadedAt: new Date().toISOString(),
        };
        if (!Array.isArray(u.verificationDocuments)) u.verificationDocuments = [];
        u.verificationDocuments.push(doc);
        u.verificationStatus = 'pending';
        u.verificationSubmittedAt = new Date().toISOString();
        u.updatedAt = new Date().toISOString();
        if (ctx.identityStore) await ctx.identityStore.saveUser(u, loaded.version);
        else ctx.store.users.set(u.id, u);
        try { ctx.saveStore(); } catch (err) {
          if (!ctx.identityStore) throw err;
        }
        stored = true;
        res.status(201).json({ ok: true, document: { id: doc.id, type: doc.type, filename: doc.filename, sizeBytes: doc.sizeBytes } });
      } catch (err) {
        if (!stored && writtenPath) fs.unlink(writtenPath, () => {});
        next(err);
      }
    },
  );
}

module.exports = { createAdminRouter, registerAppVerificationRoutes, MERCHANT_ROLES };
