/**
 * باك اند تطبيق العاديات - عرض وبيع الخيل
 * يعمل على المنفذ 4000
 * واجهات API متوافقة مع تطبيق Flutter (lib/core/services/backend/*)
 * توثيق API: http://localhost:4000/api-docs
 */

const {
  SHEEP_FEATURES_ENABLED,
  isSheepSpecies,
  rejectSheepPaused,
  stripSheepListings,
} = require('../modules/listings/sheep_policy');

const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const APP_ROOT = path.join(__dirname, '..', '..');
const swaggerUi = require('swagger-ui-express');
const roles = require('../../account_roles');
const detailMedia = require('../../detail_media');
const matchingEngine = require('../modules/transport/matching_engine');
const { validateSheepListing } = require('../../sheep_listing');
const { registerAccountLifecycleRoutes } = require('../../account_lifecycle');
const {
  registerContentModerationRoutes,
  isTargetHiddenForUser,
  isUserBlocked,
  ensureModerationStore,
} = require('../../content_moderation');
const bookingOccupancy = require('../modules/bookings/booking_occupancy');
const verticalTxnPrimitives = require('../../vertical_txn_primitives');
const verticalFeedStock = require('../../vertical_feed_stock');
const verticalEquipmentRental = require('../../vertical_equipment_rental');
const verticalTrainingCapacity = require('../../vertical_training_capacity');
const verticalTxnRelease = require('../../vertical_txn_release');
const transportRequestsApi = require('../modules/transport/transport_requests');
const { registerNegotiationRoutes } = require('../modules/negotiation/negotiation_routes');
const { registerJourneyRoutes } = require('../modules/journeys/journey_routes');
const { registerTrackingRoutes } = require('../modules/tracking/tracking_routes');
const { registerEvidenceRoutes } = require('../modules/evidence/evidence_routes');
const { registerGeoDiscoveryRoutes } = require('../../geo_discovery');
const { createWsHub } = require('../../ws_hub');
const marketplaceCommerce = require('../modules/commerce/marketplace_commerce');
const storeOffer = require('../../store_offer');
const {
  filterVideosByOwner,
  paginateList,
} = require('../../videos_list_query');
const cartIntent = require('../../cart_intent');
const { registerCartRoutes, getOrCreateCart } = require('../modules/cart/registerCartRoutes');
const { checkoutContentHash } = require('../storage/commerce_fingerprint');
const { cloneStore, restoreStore } = require('../storage/store_snapshot');
const { openCommerceStore } = require('../storage/commerce_repository');
const { openIdentityStore } = require('../storage/identity_repository');
const {
  JSON_BODY_LIMIT,
  clampListQuery,
  applyListWindow,
  setListWindowHeaders,
} = require('../shared/input_limits');
const { readHorseIdList, readHorseIdItem } = require('../shared/favorite_ids');
const { createSessionGuards } = require('../shared/session_guard');
const opsNotify = require('../../ops_notify');
const {
  initAuctionsModule,
  registerAuctions,
  startAuctionsLifecycle,
  stopAuctionsLifecycle,
  ENABLE_AUCTIONS,
  isDbConfigured: isAuctionsDbConfigured,
  getAuctionsPublicStatus,
} = require('../modules/auctions/public_api');

let swaggerDocument;
try {
  swaggerDocument = JSON.parse(fs.readFileSync('./swagger.json', 'utf8'));
} catch (e) {
  swaggerDocument = {
    openapi: '3.0.0',
    info: { title: 'Aladiyat API', version: '1.0.0', description: 'Backend API' },
    servers: [{ url: 'http://localhost:4000', description: 'Development' }],
    paths: {
      '/': { get: { summary: 'Health', responses: { 200: { description: 'OK' } } } },
      '/auth/login': { post: { summary: 'Login', requestBody: { content: { 'application/json': { schema: { type: 'object', properties: { email: { type: 'string' }, password: { type: 'string' } } } } } }, responses: { 200: { description: 'Token' } } } },
      '/auth/register': { post: { summary: 'Register', responses: { 201: { description: 'Created' } } } },
      '/horses': { get: { summary: 'List horses', responses: { 200: { description: 'List' } } } },
      '/users': { get: { summary: 'List users', responses: { 200: { description: 'List' } } } },
    },
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
  };
}

const { createEmptyStore } = require('../bootstrap/emptyStore');

/**
 * Build a fully wired Express app + runtime deps.
 * Importing this module does NOT call createApp, listen, workers, or persist data.
 *
 * @param {object} [userOptions]
 * @param {string} [userOptions.dataDir] isolated data directory
 * @param {object} [userOptions.store] inject store (tests)
 * @param {boolean} [userOptions.loadFromDisk=false]
 * @param {boolean} [userOptions.persistGeo=false]
 * @param {boolean} [userOptions.rebuildGeo=false]
 * @param {boolean} [userOptions.seedAdmin=false]
 * @param {number|string} [userOptions.port]
 * @param {string} [userOptions.host]
 * @param {boolean} [userOptions.enableMdns=false] mDNS/Bonjour; off unless explicitly enabled
 */
function createApp(userOptions = {}) {
  const options = {
    loadFromDisk: false,
    persistGeo: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
    ...userOptions,
  };

  const PORT = options.port != null ? options.port : (process.env.PORT || 4000);
    const HOST = options.host || process.env.HOST || '0.0.0.0';
    const app = express();

  // مسار حفظ البيانات — محلياً: ./data | على Render: قرص دائم /var/data (انظر render.yaml)
  const DATA_DIR = options.dataDir
      ? path.resolve(options.dataDir)
      : (process.env.DATA_DIR
        ? path.resolve(process.env.DATA_DIR)
        : path.join(APP_ROOT, 'data'));
  const DATA_FILE = path.join(DATA_DIR, 'store.json');
  const LEGACY_DATA_FILE = path.join(APP_ROOT, 'data', 'store.json');
  const PERSISTENT_DATA_DIR = '/var/data';

  const VERIFICATION_DIR = path.join(DATA_DIR, 'verification');

  function isProductionEnv() {
    return String(process.env.NODE_ENV || '').toLowerCase() === 'production';
  }

  /** No hardcoded secret fallbacks. Production refuses to boot without admin secrets. */
  function resolveRequiredSecret(name, { allowAdminSecretAlias = false } = {}) {
    const direct = String(process.env[name] || '').trim();
    if (direct) return direct;
    if (allowAdminSecretAlias) {
      const alias = String(process.env.ADMIN_SECRET || '').trim();
      if (alias) return alias;
    }
    if (isProductionEnv()) {
      console.error(`[FATAL] Missing required secret: ${name}`);
      process.exit(1);
    }
    return '';
  }

  /** Accept ADMIN_SECRET or ADMIN_JWT_SECRET — Render may have only one configured. */
  function resolveAdminSecrets() {
    const secretEnv = String(process.env.ADMIN_SECRET || '').trim();
    const jwtEnv = String(process.env.ADMIN_JWT_SECRET || '').trim();
    const adminSecret = secretEnv || jwtEnv;
    const adminJwtSecret = jwtEnv || secretEnv;
    if (isProductionEnv() && !adminSecret) {
      console.error(
        '[FATAL] Missing required secret: set ADMIN_SECRET or ADMIN_JWT_SECRET in Render Environment',
      );
      process.exit(1);
    }
    return { adminSecret, adminJwtSecret };
  }

  const { adminSecret: ADMIN_SECRET, adminJwtSecret: ADMIN_JWT_SECRET } =
    resolveAdminSecrets();

  if (isProductionEnv()) {
    const expose = String(process.env.OTP_EXPOSE_CODE || 'false').toLowerCase();
    if (expose === 'true' || expose === '1' || expose === 'yes') {
      console.error('[FATAL] OTP_EXPOSE_CODE must be false in production');
      process.exit(1);
    }
    process.env.OTP_EXPOSE_CODE = 'false';
  }

  const { createAdminRouter, registerAppVerificationRoutes } = require('../../admin/routes');
  const { seedSuperAdmin } = require('../../admin/auth');
  const heritageTB = require('../../heritage_tags_badges');
  const videoOwnership = require('../../video_ownership');
  const videoMediaCleanup = require('../../video_media_cleanup');
  const { createExpertsApi } = require('../../experts');
  const { createProfessionalEntityApi } = require('../../professional_entity');
  const otpRateLimit = require('../../otp_rate_limit');

  // تخزين في الذاكرة + حفظ في ملف
  const store = options.store || createEmptyStore();


  /** رموز OTP وإعداد الحساب (ذاكرة — تُعاد إرسالها عند الحاجة) */
  const otpCodes = new Map();
  const setupTokens = new Map();
  const OTP_TTL_MS = 5 * 60 * 1000;

  const smsOtp = require('../../sms');
  const otpDev = require('../../otp_dev');

  /** إظهار الرمز على الشاشة — للتطوير فقط. يُعطَّل تلقائياً عند تفعيل SMS. */
  function shouldExposeOtpCode() {
    return smsOtp.exposeDevCodeOnScreen();
  }
  const SETUP_TTL_MS = 30 * 60 * 1000;

  const fileState = { storeLoadFailed: false, commerceHydrateFailed: false, storeGeneration: 0 };
  let commerceStore = null;
  let identityStore = null;
  let domainStore = null;
  const {
    applyStoreSnapshot,
    loadStore,
    saveStore,
    saveStoreAuxiliary,
  } = require('./json_file_store').createJsonFileStore({
    store,
    dataFile: DATA_FILE,
    dataDir: DATA_DIR,
    getOptions: () => options,
    getBackends: () => ({ commerceStore, identityStore, domainStore }),
    state: fileState,
    ensureModerationStore,
  });

  const id = () => `${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
  const storageLifecycle = require('./storage_lifecycle').createStorageLifecycle({
    fs,
    dataDir: DATA_DIR,
    dataFile: DATA_FILE,
    legacyDataFile: LEGACY_DATA_FILE,
    persistentDataDir: PERSISTENT_DATA_DIR,
    verificationDir: VERIFICATION_DIR,
    store,
    fileState,
    getOptions: () => options,
    getCommerceStore: () => commerceStore,
    getIdentityStore: () => identityStore,
    getDomainStore: () => domainStore,
    newId: id,
    saveStore,
    loadStore,
    otpCodes,
    setupTokens,
  });
  const {
    storagePersistenceStatus,
    ensureDataMigrated,
    ensureDomainReady,
    ensureCommerceHydrated,
    ensureIdentityReady,
    resetCommerceHydration,
  } = storageLifecycle;
  const notifications = require('../modules/notifications/runtime').createNotificationRuntime({
    getStore: () => store,
    getDomainStore: () => domainStore,
    getCommerceStore: () => commerceStore,
    getIdentityStore: () => identityStore,
    newId: id,
    opsNotify,
    ensureCommerceHydrated,
  });
  const {
    deliverCommerceOutbox,
    deliverIdentityNotices,
    startNoticeWorker,
    stopNoticeWorker,
    recoverCommerceOutbox,
    notifyEvent,
    noticeWorkerRunning,
  } = notifications;
  const { runLazyExpiry } = require('../modules/bookings/lazy_expiry').createLazyExpiry({
    store,
    bookingOccupancy,
    verticalTxnRelease,
  });
  const { withJsonWrite } = require('./json_write_chain').createJsonWriteChain();

  ensureModerationStore(store);

  if (options.loadFromDisk) {
    ensureDataMigrated();
    if (!fs.existsSync(VERIFICATION_DIR)) {
      fs.mkdirSync(VERIFICATION_DIR, { recursive: true });
    }
    loadStore();
    const persistence = storagePersistenceStatus();
    if (persistence.warning) {
      console.error(`[store] تحذير: ${persistence.warning}`);
    }
  }

  if (options.commerceDatabaseUrl) {
    commerceStore = openCommerceStore(options.commerceDatabaseUrl, {
      fault: options.commerceFault || null,
    });
  }
  if (options.identityDatabaseUrl) {
    identityStore = openIdentityStore(options.identityDatabaseUrl, {
      fault: options.identityFault || null,
    });
  }
  if (options.domainDatabaseUrl) {
    const { openDomainStore } = require('../storage/domain_repository');
    domainStore = openDomainStore(options.domainDatabaseUrl);
    if (options.domainFault) domainStore.setFault(options.domainFault);
  }

  const adminCtx = {
    store,
    saveStore,
    id,
    roles,
    dataDir: DATA_DIR,
    verificationDir: VERIFICATION_DIR,
    adminJwtSecret: ADMIN_JWT_SECRET,
    marketplaceCommerce,
    bookingOccupancy,
    notifyEvent,
    deliverIdentityNotices,
    identityStore,
    commerceStore,
    domainStore,
    otpCodes,
    setupTokens,
    loadStore,
    withJsonWrite,
  };
  if (options.seedAdmin) {
    seedSuperAdmin(adminCtx);
  }

  // توكن بسيط (للاستبدال لاحقاً بـ JWT إن رغبت)
  const token = () => `tk_${id()}`;

  const CORS_ORIGINS = String(process.env.CORS_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  app.use(
    cors({
      origin(origin, callback) {
        // Mobile / native clients typically send no Origin.
        if (!origin) return callback(null, true);
        if (CORS_ORIGINS.length === 0) {
          if (isProductionEnv()) {
            return callback(null, false);
          }
          return callback(null, true);
        }
        if (CORS_ORIGINS.includes(origin)) return callback(null, true);
        return callback(null, false);
      },
    }),
  );
  app.use(express.json({ limit: JSON_BODY_LIMIT }));
  app.use(clampListQuery);
  app.use((req, res, next) => {
    ensureCommerceHydrated()
      .then(() => ensureIdentityReady())
      .then(() => ensureDomainReady())
      .then(() => next())
      .catch((err) => {
        err.code = err.code || 'STORE_PERSIST_FAILED';
        next(err);
      });
  });
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return next();
    try {
      req._storeSnap = cloneStore(store);
      req._storeGeneration = fileState.storeGeneration;
    } catch (_) {
      req._storeSnap = null;
    }
    next();
  });

  const harajObs = require('../../auctions/services/haraj_observability');
  try {
    harajObs.assertProductionInjectForbidden();
  } catch (e) {
    console.error(JSON.stringify({ event: 'g17.inject.boot_forbidden', code: e.code, message: e.message }));
    throw e;
  }
  app.use(harajObs.observabilityMiddleware);

  // مقاييس زمن استجابة API
  app.use((req, res, next) => {
    const start = Date.now();
    res.on('finish', () => {
      if (!req.path.startsWith('/admin/v2') && req.path === '/health') return;
      const ms = Date.now() - start;
      const key = `${req.method} ${req.route?.path || req.path}`;
      if (!store.apiMetrics.routes[key]) {
        store.apiMetrics.routes[key] = { count: 0, totalMs: 0, maxMs: 0, errors: 0 };
      }
      const r = store.apiMetrics.routes[key];
      r.count++;
      r.totalMs += ms;
      r.maxMs = Math.max(r.maxMs, ms);
      if (res.statusCode >= 400) r.errors++;
      if (!Array.isArray(store.apiMetrics.recent)) store.apiMetrics.recent = [];
      store.apiMetrics.recent.unshift({
        at: new Date().toISOString(),
        method: req.method,
        path: req.path,
        status: res.statusCode,
        ms,
      });
      if (store.apiMetrics.recent.length > 500) store.apiMetrics.recent.length = 500;
    });
    next();
  });

  // PH-02 — Universal/App Link discovery + lightweight /s/:slug web fallback (before static)
  const {
    registerProfessionalEntityWebRoutes,
  } = require('../../professional_entity_web');
  registerProfessionalEntityWebRoutes(app, { store });

  // ملفات ثابتة (لوحة الإدارة القديمة + الجديدة)
  app.use(express.static(path.join(APP_ROOT, 'public')));
  const adminConsoleDir = path.join(APP_ROOT, 'public', 'admin-console');
    require('../modules/platform/console_ready_routes.js').registerConsoleReadyRoutes(app, { adminConsoleDir, express, fs, getAuctionsPublicStatus, harajObs, path });

  // ========== Swagger API Docs (مثل الصور التي أرسلتها) ==========
  app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerDocument, {
    explorer: true,
    customSiteTitle: 'باك اند العاديات - API',
  }));

  // ========== Health ==========
    require('../modules/platform/root_routes.js').registerRootRoutes(app, { PORT });
  /**
   * جزء subdomain الخاص بـ Stream يظهر في كل روابط التشغيل العامة (customer-XXXX.cloudflarestream.com).
   * ضعه على Render كـ CLOUDFLARE_STREAM_CUSTOMER_HASH أو CLOUDFLARE_CUSTOMER_HASH — انسخه من رابط HLS في لوحة Stream.
   */
    require('../modules/media/stream_customer_routes.js').registerStreamCustomerRoutes(app, {  });

    require('../modules/platform/health_routes.js').registerHealthRoutes(app, { ENABLE_AUCTIONS, commerceStore, getAuctionsPublicStatus, harajObs, isProductionEnv, otpDev, smsOtp, storagePersistenceStatus, store });

  // ========== Middleware: التحقق من التوكن (يجب تعريفه قبل المسارات التي تستخدمه) ==========
  const { auth, requireSessionUser, requireResourceOwner } = createSessionGuards({
    getStore: () => store,
    getIdentity: () => identityStore,
    migrateUser(raw) {
      const { applyStagingAuctioneerBootstrap } = require('../../auctions/services/haraj_auctioneer_auth');
      return applyStagingAuctioneerBootstrap(roles.migrateLegacyUser({ ...raw }));
    },
  });

  // لوحة الإدارة v2 API
  const adminRouter = createAdminRouter(adminCtx);
  app.use('/admin/v2', adminRouter);
  const drainVerificationOps = typeof adminRouter.drainVerificationOps === 'function'
    ? adminRouter.drainVerificationOps
    : async () => ({ drained: 0, pending: 0 });
  registerAppVerificationRoutes(app, adminCtx, auth, requireSessionUser);
  require('../modules/live/live_bridge').registerLiveRoutes(app, { auth, requireSessionUser });
  registerAccountLifecycleRoutes(app, {
    store,
    saveStore,
    auth,
    requireSessionUser,
    otpCodes,
    setupTokens,
    identityStore,
    commerceStore,
    domainStore,
    loadStore,
    verificationDir: VERIFICATION_DIR,
  });
  registerContentModerationRoutes(app, {
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    identityStore,
    domainStore,
  });

    const expertsApi = createExpertsApi({
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    identityStore,
    domainStore,
    notifyEvent,
    bookingOccupancy,
  });
  expertsApi.registerAppRoutes(app);

  const professionalEntityApi = createProfessionalEntityApi({
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    identityStore,
    domainStore,
  });
  professionalEntityApi.registerAppRoutes(app);

  const { createMarketingRequestsApi } = require('../../marketing_requests');
  const marketingRequestsApi = createMarketingRequestsApi({
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    identityStore,
  });
  marketingRequestsApi.registerAppRoutes(app);

  async function viewerFromToken(req) {
    if (identityStore) {
      const session = await identityStore.readSession(req.token);
      const accountAccess = require('../../account_access');
      if (!session || accountAccess.isAccountDisabled(session.user)) return null;
      return session.user;
    }
    const entry = store.accessTokens.get(req.token);
    if (!entry?.userId) return null;
    return store.users.get(String(entry.userId)) || null;
  }

  const { filterListingsForViewer, filterVideosForViewer } = require('../modules/listings/viewer_filters').createViewerFilters({
    isUserBlocked,
    isTargetHiddenForUser,
    videoOwnership,
  });

  const { registerIdentityRoutes } = require('../modules/identity/registerIdentityRoutes');
  registerIdentityRoutes(app, {
    store,
    saveStore,
    identityStore,
    domainStore,
    id,
    token,
    roles,
    countries: require('../../countries'),
    otpCodes,
    setupTokens,
    otpRateLimit,
    smsOtp,
    otpDev,
    shouldExposeOtpCode,
    isProductionEnv,
    otpSixDigits: () => String(Math.floor(100000 + Math.random() * 900000)),
    OTP_TTL_MS,
    SETUP_TTL_MS,
    auth,
    requireSessionUser,
    ADMIN_SECRET,
    mailer: options.mailer || null,
  });

  async function sessionUserIdFromToken(t) {
    const accountAccess = require('../../account_access');
    if (identityStore) {
      const session = await identityStore.readSession(t);
      if (!session || accountAccess.isAccountDisabled(session.user)) return null;
      return String(session.userId);
    }
    const entry = store.accessTokens.get(t);
    if (!entry || !entry.userId || !accountAccess.stillValid(entry.expiresAt, entry.issuedAt, accountAccess.ACCESS_TTL_MS)) {
      return null;
    }
    return String(entry.userId);
  }

  // ========== Middleware: صلاحيات الإدارة (كلمة سر الإدارة) ==========
  const requireAdmin = (req, res, next) => {
    if (!ADMIN_SECRET) {
      return res.status(503).json({ message: 'ADMIN_SECRET غير مضبوط على الخادم' });
    }
    const key = req.headers['x-admin-key'] || req.query.adminKey || '';
    if (key !== ADMIN_SECRET) {
      return res.status(403).json({ message: 'صلاحية الإدارة مطلوبة' });
    }
    next();
  };

  // ========== Horses ==========
  // GET /horses بدون auth حتى يعمل "دخول تجريبي" وعرض الخيل للجميع
    require('../modules/listings/horse_listing_routes.js').registerHorseListingRoutes(app, { applyListWindow, auth, bookingOccupancy, detailMedia, domainStore, filterListingsForViewer, heritageTB, id, isSheepSpecies, rejectSheepPaused, requireSessionUser, roles, saveStore, sessionUserIdFromToken, setListWindowHeaders, store, stripSheepListings, validateSheepListing, viewerFromToken });

  // ========== Favorites ==========
  const requireFavoritesOwner = requireResourceOwner('userId', {
    code: 'FAVORITES_IDOR',
    message: 'غير مسموح بالوصول لمفضلات مستخدم آخر',
  });

    require('../modules/listings/favorite_routes.js').registerFavoriteRoutes(app, { auth, domainStore, readHorseIdItem, readHorseIdList, requireFavoritesOwner, requireSessionUser, saveStore, store });

  // ========== Bookings ==========
    require('../modules/bookings/booking_routes.js').registerBookingRoutes(app, { auth, bookingOccupancy, domainStore, id, notifyEvent, requireSessionUser, runLazyExpiry, saveStore, store, verticalEquipmentRental, verticalFeedStock, verticalTrainingCapacity, verticalTxnPrimitives, verticalTxnRelease });

  // ========== Transport requests (T2 — قبل اختيار مقدم) ==========
    require('../modules/transport/transport_request_routes.js').registerTransportRequestRoutes(app, { auth, domainStore, id, identityStore, requireSessionUser, saveStore, store, transportRequestsApi });

  const wsHub = createWsHub({
    async resolveUserFromToken(tokenValue) {
      if (!tokenValue) return null;
      if (identityStore) {
        const session = await identityStore.readSession(String(tokenValue));
        const accountAccess = require('../../account_access');
        if (!session || accountAccess.isAccountDisabled(session.user)) return null;
        return roles.migrateLegacyUser({ ...session.user });
      }
      const entry = store.accessTokens.get(String(tokenValue));
      if (!entry?.userId) return null;
      const raw = store.users.get(String(entry.userId));
      if (!raw) return null;
      return roles.migrateLegacyUser({ ...raw });
    },
    canSubscribeRoom(client, room) {
      if (String(room).startsWith('haraj-room:')) return Boolean(client?.userId);
      if (!String(room).startsWith('auction:')) return true;
      const auctionId = String(room).slice('auction:'.length);
      if (!auctionId) return false;
      try {
        const { createAuctionRealtime } = require('../../auctions/realtime/auction_realtime');
        const auctionDb = require('../../auctions/db');
        if (!auctionDb.isDbConfigured()) return false;
        const rt = createAuctionRealtime({
          wsHub: null,
          getPool: () => auctionDb.getPool(),
        });
        return rt.canSubscribe(client.userId, auctionId);
      } catch (_) {
        return false;
      }
    },
  });

  let auctionRealtime = null;
  let auctionWsBridge = null;
  try {
    const { createAuctionRealtime } = require('../../auctions/realtime/auction_realtime');
    const auctionDb = require('../../auctions/db');
    auctionRealtime = createAuctionRealtime({
      wsHub,
      getPool: () => auctionDb.getPool(),
    });
  } catch (_) {
    auctionRealtime = null;
  }

  async function startAuctionWsCrossInstance() {
    try {
      const auctionDb = require('../../auctions/db');
      if (!auctionDb.isDbConfigured()) return null;
      const { createPgAuctionWsBridge } = require('../../ws_pg_broker');
      const { getTransportConfig } = require('../../transport_config');
      auctionWsBridge = createPgAuctionWsBridge({
        getPool: () => auctionDb.getPool(),
        wsHub,
        replayWindow: getTransportConfig().wsReplayWindow,
      });
      wsHub.setAuctionCrossInstance(auctionWsBridge);
      await auctionWsBridge.startListening();
      console.log('[ws] auction PostgreSQL cross-instance fan-out active');
      return auctionWsBridge;
    } catch (e) {
      console.warn('[ws] auction cross-instance disabled:', e.message);
      return null;
    }
  }

  registerAuctions(app, {
    auth,
    requireSessionUser,
    store,
    saveStore,
    id,
    wsHub,
    auctionRealtime,
  });

  registerNegotiationRoutes(app, {
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    wsHub,
    notifyEvent,
    domainStore,
  });

  registerJourneyRoutes(app, {
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    wsHub,
    notifyEvent,
    domainStore,
  });

  registerTrackingRoutes(app, {
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    wsHub,
    notifyEvent,
    domainStore,
  });

  registerEvidenceRoutes(app, {
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    wsHub,
    notifyEvent,
    domainStore,
  });

  const geoDiscoveryApi = registerGeoDiscoveryRoutes(app, {
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    domainStore,
  });
  const syncStableServiceToPlaces = geoDiscoveryApi.syncStableServiceToPlaces;
  const syncCatalogItemToPlaces = geoDiscoveryApi.syncCatalogItemToPlaces;
  const removeCatalogItemPlace = geoDiscoveryApi.removeCatalogItemPlace;

  const { rebuildGeoDiscoveryIndex } = require('../modules/geo/service_index').createServiceIndex({
    store,
    saveStore,
    syncStableServiceToPlaces,
    geoDiscoveryApi,
  });

  if (options.rebuildGeo) {
    rebuildGeoDiscoveryIndex({ persist: Boolean(options.persistGeo) });
  }

  // ========== Services ==========
  // GET /services بدون auth — تصفح الزائر قبل التسجيل
    require('../modules/bookings/service_routes.js').registerServiceRoutes(app, { auth, bookingOccupancy, detailMedia, domainStore, geoDiscoveryApi, id, matchingEngine, requireSessionUser, roles, saveStore, store });

  const orderPersistence = require('../modules/commerce/order_persistence').createOrderPersistence({
    store,
    getCommerceStore: () => commerceStore,
    ensureCommerceHydrated,
    saveStore,
  });
  const { mirrorCatalog, removeCatalogMirror, stockSnapshot, stockDeltas, persistOrder } = orderPersistence;

  // ========== Catalog (أعلاف + أدوات) ==========
  const catalogRules = require('../modules/commerce/catalog_rules');
  const { haversineKm } = require('../shared/haversine');
  const { userRecord } = require('../modules/identity/user_record').createUserRecord({
    store,
    getIdentityStore: () => identityStore,
  });
  const parseSpeciesList = catalogRules.parseSpeciesList;
  const catalogMatchesSpecies = catalogRules.catalogMatchesSpecies;
  const enrichCatalogItem = (item, clientLat, clientLng, seller, resolved) =>
    catalogRules.enrichCatalogItem(item, clientLat, clientLng, seller, resolved, store);
    require('../modules/commerce/catalog_routes.js').registerCatalogRoutes(app, { auth, catalogMatchesSpecies, commerceStore, detailMedia, enrichCatalogItem, geoDiscoveryApi, id, identityStore, marketplaceCommerce, mirrorCatalog, parseSpeciesList, requireSessionUser, roles, saveStore, saveStoreAuxiliary, sessionUserIdFromToken, store, syncCatalogItemToPlaces, userRecord, viewerFromToken });

  const catalogPatchFromBody = (mediaBody, body) => catalogRules.catalogPatchFromBody(mediaBody, body, marketplaceCommerce);
  const syncCatalogPlaces = (item) => catalogRules.syncCatalogPlaces(item, {
    store,
    syncCatalogItemToPlaces,
    removeCatalogItemPlace,
    bumpCache: () => geoDiscoveryApi.bumpCache(),
  });
    require('../modules/commerce/catalog_mutation_routes.js').registerCatalogMutationRoutes(app, { auth, catalogPatchFromBody, commerceStore, detailMedia, geoDiscoveryApi, id, marketplaceCommerce, mirrorCatalog, removeCatalogItemPlace, removeCatalogMirror, requireSessionUser, saveStore, saveStoreAuxiliary, store, syncCatalogPlaces });

  // ========== Cart (src/modules/cart) ==========
  registerCartRoutes(app, {
    store,
    saveStore,
    auth,
    requireSessionUser,
    prepareCart: async (userId) => {
      if (!commerceStore) return;
      await ensureCommerceHydrated();
      const cart = await commerceStore.readCart(userId);
      if (cart) store.carts.set(userId, cart);
    },
    refreshCatalogItem: async (itemId) => {
      if (!commerceStore) return store.catalogItems.get(itemId) || null;
      await ensureCommerceHydrated();
      const item = await commerceStore.getCatalogItem(itemId);
      if (item) store.catalogItems.set(item.id, item);
      else store.catalogItems.delete(itemId);
      return item;
    },
    readCartMutation: async (userId, mutationId) => {
      if (!commerceStore) return null;
      return commerceStore.readCartMutation(userId, mutationId);
    },
    deferCartMutation: Boolean(commerceStore),
    commitCart: async (userId, draft) => {
      if (!commerceStore) {
        saveStore();
        return { ok: true };
      }
      await ensureCommerceHydrated();
      const current = draft || { userId, items: [] };
      const pending = draft && draft.mutation ? draft.mutation : null;
      const written = await commerceStore.writeCart(
        current,
        pending ? { mutation: pending } : undefined,
      );
      if (!written.ok) {
        if (pending && store.cartMutations) {
          store.cartMutations.delete(`${userId}::${pending.id}`);
        }
        const fresh = await commerceStore.readCart(userId);
        if (fresh) store.carts.set(userId, fresh);
        return written;
      }
      if (pending) {
        if (!store.cartMutations) store.cartMutations = new Map();
        store.cartMutations.set(`${userId}::${pending.id}`, pending);
      }
      store.carts.set(userId, written.cart);
      saveStoreAuxiliary();
      return written;
    },
  });

  // ========== Orders (أدوات — تجارة) ==========
    require('../modules/commerce/order_routes.js').registerOrderRoutes(app, { auth, checkoutContentHash, commerceStore, deliverCommerceOutbox, getOrCreateCart, id, marketplaceCommerce, notifyEvent, persistOrder, requireSessionUser, saveStore, saveStoreAuxiliary, stockDeltas, stockSnapshot, store });

  // ========== Videos ==========
  const { createVideoRuntime } = require('../modules/media/video_runtime');
  const cfAccountId = () => process.env.CLOUDFLARE_ACCOUNT_ID || '';
  const cfApiToken = () => process.env.CLOUDFLARE_API_TOKEN || '';
  const {
    validateVideoLocation,
    normalizeVideoLocation,
    enrichVideoDistance,
    loadVideoRow,
    writeVideo,
    cfFetchJson,
  } = createVideoRuntime({
    store,
    saveStore,
    getDomainStore: () => domainStore,
    haversineKm,
    cfApiToken,
  });

  const { createCelebritiesApi } = require('../../celebrities');
  const celebritiesApi = createCelebritiesApi({
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    identityStore,
    domainStore,
    dataDir: DATA_DIR,
    videoRuntime: { validateVideoLocation, normalizeVideoLocation },
  });
  celebritiesApi.registerAppRoutes(app);

  const { createOperatorCelebritiesApi } = require('../../operator_celebrities');
  const operatorCelebritiesApi = createOperatorCelebritiesApi({
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
    identityStore,
    videoRuntime: { validateVideoLocation, normalizeVideoLocation },
  });
  operatorCelebritiesApi.registerAppRoutes(app);

    require('../modules/media/video_routes.js').registerVideoRoutes(app, { SHEEP_FEATURES_ENABLED, auth, cfAccountId, cfApiToken, cfFetchJson, detailMedia, domainStore, enrichVideoDistance, filterVideosByOwner, filterVideosForViewer, heritageTB, id, identityStore, isSheepSpecies, normalizeVideoLocation, paginateList, rejectSheepPaused, requireSessionUser, roles, saveStore, setListWindowHeaders, store, storeOffer, userRecord, validateVideoLocation, videoOwnership, viewerFromToken, writeVideo });
    require('../modules/media/video_engagement_routes.js').registerVideoEngagementRoutes(app, { auth, domainStore, id, loadVideoRow, requireSessionUser, saveStore, store, writeVideo });

  // ========== لوحة التحكم (ملخص للمستخدم الحالي) ==========
    require('../modules/accounts/account_dashboard_routes.js').registerAccountDashboardRoutes(app, { auth, requireSessionUser, store });

  // ========== CRM — طلبات قيد الانتظار لمقدم الخدمة ==========
    require('../modules/entities/crm_routes.js').registerCrmRoutes(app, { auth, domainStore, id, requireSessionUser, runLazyExpiry, saveStore, store });

  // ========== الرسائل (هوية المرسل من التوكن فقط) ==========
    require('../modules/messages/message_routes.js').registerMessageRoutes(app, { auth, commerceStore, deliverIdentityNotices, domainStore, id, identityStore, recoverCommerceOutbox, requireSessionUser, saveStore, store });

  // ========== إدارة - لوحة التحكم وتصدير البيانات ==========
  // لوحة الإدارة — التوجيه للوحة الاحترافية الجديدة
    require('../modules/admin/legacy_admin_routes.js').registerLegacyAdminRoutes(app, { VERIFICATION_DIR, adminConsoleDir, applyStoreSnapshot, cloneStore, commerceStore, domainStore, fs, id, identityStore, loadStore, otpCodes, requireAdmin, restoreStore, saveStore, setupTokens, storagePersistenceStatus, store });
  /** جلسة رفع Stream — يعيد uploadURL لمرة واحدة (لا يُعرَّض التوكن للتطبيق) */
    require('../modules/media/media_upload_routes.js').registerMediaUploadRoutes(app, { auth, cfAccountId, cfApiToken, cfFetchJson, requireSessionUser, saveStore, store, token });

  app.use((err, req, res, next) => {
    if (!err) return next();
    const persistFailed =
      err.code === 'STORE_PERSIST_FAILED' ||
      err.code === 'STORE_LOAD_FAILED' ||
      err.code === 'ENOSPC';
    if (persistFailed) {
      if (req && req._storeSnap && req._storeGeneration === fileState.storeGeneration) {
        restoreStore(store, req._storeSnap);
      } else if (req && req._storeGeneration != null && req._storeGeneration !== fileState.storeGeneration) {
        loadStore();
      }
      resetCommerceHydration();
    }
    harajObs.logStructured('error', 'http.unhandled', {
      requestId: req.correlationId,
      taxonomy: harajObs.classify(err, persistFailed ? 503 : err.status || 500),
      code: err.code || null,
    });
    if (res.headersSent) return next(err);
    if (persistFailed) {
      return res.status(503).json({
        message: 'تعذر حفظ البيانات',
        code: 'PERSIST_FAILED',
      });
    }
    res.status(err.status || 500).json(harajObs.safeErrorBody(err, req));
  });

  return {
    app,
    store,
    saveStore,
    commerceStore,
    closeCommerce: async () => {
      await stopNoticeWorker();
      if (commerceStore) await commerceStore.close();
      if (identityStore) await identityStore.close();
      if (domainStore) await domainStore.close();
    },
    identityStore,
    domainStore,
    ensureIdentityReady,
    ensureDomainReady,
    recoverCommerceOutbox,
    deliverIdentityNotices,
    drainVerificationOps,
    startNoticeWorker,
    stopNoticeWorker,
    noticeWorkerRunning,
    auth,
    requireSessionUser,
    PORT,
    HOST,
    wsHub,
    initAuctionsModule,
    startAuctionsLifecycle,
    stopAuctionsLifecycle,
    closePool: require('../modules/auctions/public_api').closePool,
    startAuctionWsCrossInstance,
    getAuctionWsBridge: () => auctionWsBridge,
    get auctionRealtime() {
      return auctionRealtime;
    },
    smsOtp,
    videoMediaCleanup,
    cfAccountId,
    cfApiToken,
    enableMdns: options.enableMdns === true,
    options,
  };
}


module.exports = { createApp };
