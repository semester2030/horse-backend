'use strict';

/**
 * مشاهير نوماس B1.1 — طلب انضمام + وسائط + اعتماد + دليل عام
 * celebrityStatus مستقل عن verificationStatus؛ لا يمس ملكية المتجر/الكيان المهني.
 */

const fs = require('fs');
const path = require('path');
const multer = require('multer');

const SPECIALTIES = new Set(['camel', 'horse', 'falcon']);
const SOCIAL_PLATFORMS = new Set(['snapchat', 'tiktok']);
const CELEBRITY_STATUSES = new Set([
  'none',
  'pending',
  'needs_info',
  'approved',
  'rejected',
  'suspended',
]);

const PROOF_MAX_BYTES = 8 * 1024 * 1024;
const PAGE_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

function ensureCelebrityFields(user) {
  if (!user || typeof user !== 'object') return user;
  if (!user.celebrityStatus) user.celebrityStatus = 'none';
  if (!user.celebrityApplication || typeof user.celebrityApplication !== 'object') {
    user.celebrityApplication = null;
  }
  return user;
}

function publicSafeUser(user) {
  if (!user) return null;
  ensureCelebrityFields(user);
  return {
    id: user.id,
    name: user.name || null,
    accountRole: user.accountRole || null,
    celebrityStatus: user.celebrityStatus || 'none',
    celebrityApprovedAt: user.celebrityApprovedAt || null,
    celebrityDisplayName: user.celebrityApplication?.displayName || user.name || null,
    celebrityPageImageUrl: user.celebrityApplication?.pageImageUrl || null,
    celebritySpecialties: Array.isArray(user.celebrityApplication?.specialties)
      ? user.celebrityApplication.specialties
      : [],
  };
}

function requestPublicBase(req) {
  try {
    if (req) {
      const host = (typeof req.get === 'function' ? req.get('host') : null) || req.headers?.host;
      if (host) {
        const xf = typeof req.get === 'function' ? req.get('x-forwarded-proto') : null;
        const proto = String(xf || req.protocol || 'http')
          .split(',')[0]
          .trim();
        return `${proto}://${host}`.replace(/\/+$/, '');
      }
    }
    const { publicBaseUrl } = require('./professional_entity');
    return String(publicBaseUrl() || '').replace(/\/+$/, '');
  } catch (_) {
    return '';
  }
}

function absolutizePublicUrl(url, base) {
  const u = String(url || '').trim();
  if (!u) return null;
  if (/^https?:\/\//i.test(u)) return u;
  const b = String(base || '').replace(/\/+$/, '');
  if (!b) return u;
  if (u.startsWith('/')) return `${b}${u}`;
  return `${b}/${u}`;
}

function applicationPublicView(app, celebrityStatus, { publicBase } = {}) {
  if (!app) return null;
  const base = {
    displayName: app.displayName || null,
    pageImageUrl: absolutizePublicUrl(app.pageImageUrl, publicBase) || app.pageImageUrl || null,
    specialties: Array.isArray(app.specialties) ? app.specialties : [],
    socialPlatform: app.socialPlatform || null,
    socialHandle: app.socialHandle || null,
    socialSelfVerified: app.socialSelfVerified === true,
    submittedAt: app.submittedAt || null,
    updatedAt: app.updatedAt || null,
    // إثبات موجود دون تسريب المرجع الخاص للتطبيق
    hasProofSnapshot: Boolean(app.proofSnapshotRef),
    // proofSnapshot* intentionally omitted — admin-only
  };
  // عند طلب الاستكمال: أظهر ملاحظة الإدارة للمستخدم مع الإبقاء على بقية الحقول
  if (celebrityStatus === 'needs_info' && app.adminNote) {
    base.adminNote = app.adminNote;
  }
  return base;
}

function applicationAdminView(app) {
  if (!app) return null;
  return {
    ...applicationPublicView(app),
    proofSnapshotRef: app.proofSnapshotRef || null,
    proofSnapshotId: app.proofSnapshotId || null,
    proofSnapshotMimeType: app.proofSnapshotMimeType || null,
    proofSnapshotPrivate: true,
    adminNote: app.adminNote || null,
  };
}

function normalizeSpecialties(raw) {
  if (!Array.isArray(raw) || raw.length === 0) {
    return { ok: false, message: 'اختر تخصصًا واحدًا على الأقل: إبل أو خيل أو صقور' };
  }
  const out = [];
  for (const item of raw) {
    const s = String(item || '').trim().toLowerCase();
    if (!SPECIALTIES.has(s)) {
      return { ok: false, message: 'تخصص غير مدعوم' };
    }
    if (!out.includes(s)) out.push(s);
  }
  return { ok: true, value: out };
}

function parseApplicationBody(body, { requireProof = true } = {}) {
  const displayName = String(body?.displayName || '').trim().slice(0, 80);
  const pageImageUrl = String(body?.pageImageUrl || '').trim().slice(0, 500);
  const socialPlatform = String(body?.socialPlatform || '').trim().toLowerCase();
  const socialHandle = String(body?.socialHandle || '').trim().slice(0, 120);
  const socialSelfVerified = body?.socialSelfVerified === true;
  const proofSnapshotRef = String(body?.proofSnapshotRef || '').trim().slice(0, 500);
  const specialties = normalizeSpecialties(body?.specialties);

  if (!displayName) return { ok: false, message: 'اسم العرض مطلوب' };
  if (!pageImageUrl) return { ok: false, message: 'صورة الصفحة العامة مطلوبة' };
  if (!specialties.ok) return specialties;
  if (!SOCIAL_PLATFORMS.has(socialPlatform)) {
    return { ok: false, message: 'المنصة الاجتماعية: snapchat أو tiktok' };
  }
  if (!socialHandle) return { ok: false, message: 'معرّف أو رابط الحساب الاجتماعي مطلوب' };
  if (requireProof && !proofSnapshotRef) {
    return { ok: false, message: 'لقطة إثبات الحساب الاجتماعي مطلوبة للمراجعة' };
  }

  return {
    ok: true,
    value: {
      displayName,
      pageImageUrl,
      specialties: specialties.value,
      socialPlatform,
      socialHandle,
      socialSelfVerified,
      proofSnapshotRef: proofSnapshotRef || null,
      proofSnapshotPrivate: true,
    },
  };
}

/** مرجع الإثبات يجب أن يخص نفس userId (celebrity-private:{userId}/…) */
function proofOwnedByUser(proofRef, userId) {
  const ref = String(proofRef || '');
  const uid = String(userId || '');
  if (!ref || !uid) return false;
  if (!ref.startsWith('celebrity-private:')) return false;
  const rel = ref.slice('celebrity-private:'.length);
  const ownerFolder = rel.split('/')[0];
  return ownerFolder === uid;
}

function findEntityForOwner(store, ownerUserId) {
  try {
    const { findByOwner } = require('./src/modules/entities/entity_lookup');
    return findByOwner(store, ownerUserId);
  } catch (_) {
    if (!store?.professionalEntities) return null;
    for (const e of store.professionalEntities.values()) {
      if (String(e.ownerUserId) === String(ownerUserId)) return e;
    }
    return null;
  }
}

function isPublicPublishedVideo(video) {
  try {
    const videoOwnership = require('./video_ownership');
    if (typeof videoOwnership.includeVideoForViewer === 'function') {
      return videoOwnership.includeVideoForViewer(video, null) === true;
    }
  } catch (_) { /* fall through */ }
  const status = String(video?.status || 'active');
  if (status === 'removed') return false;
  if (video?.hidden === true) return false;
  return true;
}

function offerCoversForOwner(store, ownerUserId, limit = 4) {
  const oid = String(ownerUserId || '');
  const videos = [];
  if (store?.videos) {
    for (const v of store.videos.values()) {
      const owner = String(v.userId || v.ownerId || '');
      if (owner !== oid) continue;
      if (!isPublicPublishedVideo(v)) continue;
      videos.push(v);
    }
  }
  videos.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  return videos.slice(0, limit).map((v) => ({
    id: v.id,
    title: v.title || v.name || null,
    thumbUrl: v.thumbnailUrl || v.coverUrl || null,
    videoUrl: v.videoUrl || v.hlsUrl || null,
    type: v.type || null,
    targetSpecies: v.targetSpecies || v.species || null,
    serviceCategory: v.serviceCategory || v.serviceType || null,
    status: v.status || 'active',
    hidden: v.hidden === true,
  }));
}

/**
 * فتح عرض بعينه لمشهور معتمد — لا يُستبدل بعرض آخر إن غاب أو أُخفي.
 */
function resolveCelebrityOffer(store, celebrityUserId, offerId) {
  const oid = String(celebrityUserId || '');
  const vid = String(offerId || '');
  if (!oid || !vid) {
    return { available: false, reason: 'missing_ids', message: 'معرّف العرض غير صالح' };
  }
  const video = store?.videos?.get(vid) || null;
  if (!video) {
    return {
      available: false,
      reason: 'not_found',
      message: 'هذا العرض لم يعد متاحًا',
      offerId: vid,
    };
  }
  const owner = String(video.userId || video.ownerId || '');
  if (owner !== oid) {
    return {
      available: false,
      reason: 'not_owner',
      message: 'هذا العرض لا يخص هذا المشهور',
      offerId: vid,
    };
  }
  if (!isPublicPublishedVideo(video)) {
    const status = String(video.status || '');
    const reason =
      status === 'removed' ? 'removed' : video.hidden === true ? 'hidden' : 'unavailable';
    return {
      available: false,
      reason,
      message:
        reason === 'hidden'
          ? 'هذا العرض غير منشور حاليًا'
          : reason === 'removed'
            ? 'تم حذف هذا العرض'
            : 'هذا العرض غير متاح للزوار',
      offerId: vid,
      status: video.status || null,
      hidden: video.hidden === true,
    };
  }
  const rawType = String(video.type || video.species || '').toLowerCase();
  const playKind = rawType === 'service' ? 'service' : 'listing';
  let listingType = 'horse';
  if (playKind === 'service') {
    listingType = 'service';
  } else if (['horse', 'camel', 'falcon', 'sheep'].includes(rawType)) {
    listingType = rawType;
  } else {
    const sp = String(video.species || video.targetSpecies || '').toLowerCase();
    if (['horse', 'camel', 'falcon', 'sheep'].includes(sp)) listingType = sp;
  }
  const videoOut = { ...video };
  if (playKind === 'listing' && !videoOut.type) {
    videoOut.type = listingType;
  }
  return {
    available: true,
    offerId: vid,
    celebrityUserId: oid,
    video: videoOut,
    playKind,
    listingType,
  };
}

function directoryCard(store, user, { publicBase } = {}) {
  ensureCelebrityFields(user);
  const app = user.celebrityApplication || {};
  const entity = findEntityForOwner(store, user.id);
  const activeSlug =
    entity && String(entity.publicationStatus || '') === 'active'
      ? entity.publicSlug
      : null;
  let canonicalUrl = null;
  if (activeSlug) {
    try {
      const { canonicalPublicUrl } = require('./professional_entity');
      if (typeof canonicalPublicUrl === 'function') {
        canonicalUrl = canonicalPublicUrl(activeSlug);
      }
    } catch (_) {
      canonicalUrl = `/s/${activeSlug}`;
    }
  }
  // B1 قبول تشغيلي: خمسة أغلفة مميّزة على البطاقة (الرابع قابل للضغط ضمن ١–٥)
  const covers = offerCoversForOwner(store, user.id, 5).map((c) => ({
    ...c,
    thumbUrl: absolutizePublicUrl(c.thumbUrl, publicBase) || c.thumbUrl,
  }));
  const offerIds = offerCoversForOwner(store, user.id, 50).map((o) => o.id);
  return {
    userId: user.id,
    displayName: app.displayName || user.name || null,
    pageImageUrl:
      absolutizePublicUrl(app.pageImageUrl, publicBase) || app.pageImageUrl || null,
    specialties: Array.isArray(app.specialties) ? app.specialties : [],
    publicSlug: activeSlug || null,
    canonicalUrl,
    publicationStatus: entity ? entity.publicationStatus || null : null,
    hasActivePublicPage: Boolean(activeSlug),
    isOperatorPersona: user.isOperatorPersona === true,
    managedByUserId: user.managedByUserId || null,
    offerCovers: covers,
    offerIds,
  };
}

function detectImageMime(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46) return 'image/webp';
  return null;
}

function createCelebritiesApi({
  store,
  saveStore,
  id,
  auth,
  requireSessionUser,
  identityStore,
  domainStore,
  dataDir,
  videoRuntime,
}) {
  const rootDir = dataDir
    ? path.resolve(dataDir)
    : path.resolve(process.cwd(), 'data');
  const publicMediaDir = path.join(rootDir, 'celebrity-public');
  const privateMediaDir = path.join(rootDir, 'celebrity-private');
  fs.mkdirSync(publicMediaDir, { recursive: true });
  fs.mkdirSync(privateMediaDir, { recursive: true });

  const { validateVideoLocation, normalizeVideoLocation } = videoRuntime || {};
  const { validateListingMedia } = require('./operator_celebrities');
  const { applyDetailMediaToBody } = require('./detail_media');

  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Math.max(PROOF_MAX_BYTES, PAGE_IMAGE_MAX_BYTES) + 1024 },
  });

  /** موحّد: identityStore إن وُجد، وإلا store.users — قراءة وكتابة بنفس المصدر */
  async function loadUserRecord(userId) {
    const key = String(userId || '');
    if (identityStore && typeof identityStore.getUser === 'function') {
      const row = await identityStore.getUser(key);
      if (!row || !row.user) return null;
      return { user: row.user, version: row.version };
    }
    const user = store.users.get(key) || null;
    return user ? { user, version: null } : null;
  }

  async function saveUserRecord(record) {
    const user = record.user;
    ensureCelebrityFields(user);
    user.updatedAt = new Date().toISOString();
    if (identityStore && typeof identityStore.saveUser === 'function' && record.version != null) {
      const saved = await identityStore.saveUser(user, record.version);
      const nextUser = saved.user || user;
      store.users.set(String(nextUser.id), nextUser);
      if (typeof saveStore === 'function') {
        try {
          saveStore();
        } catch (_) { /* identity هو المصدر */ }
      }
      return { user: nextUser, version: saved.version };
    }
    store.users.set(String(user.id), user);
    if (typeof saveStore === 'function') saveStore();
    return { user, version: null };
  }

  async function listUserRecords() {
    const byId = new Map();
    if (identityStore && typeof identityStore.listUsers === 'function') {
      try {
        const rows = await identityStore.listUsers();
        if (Array.isArray(rows)) {
          for (const row of rows) {
            const user = row.user || row;
            if (user && user.id) byId.set(String(user.id), user);
          }
        }
      } catch (_) { /* fall through */ }
    }
    for (const user of store.users.values()) {
      if (!user || !user.id) continue;
      const key = String(user.id);
      if (!byId.has(key) || user.isOperatorPersona === true) {
        byId.set(key, user);
      }
    }
    return [...byId.values()];
  }

  function registerAppRoutes(app) {
    app.get('/celebrities/me', auth, requireSessionUser, async (req, res, next) => {
      try {
        const loaded = await loadUserRecord(req.authUserId);
        if (!loaded) return res.status(404).json({ message: 'المستخدم غير موجود' });
        ensureCelebrityFields(loaded.user);
        const publicBase = requestPublicBase(req);
        res.json({
          ...publicSafeUser(loaded.user),
          application: applicationPublicView(
            loaded.user.celebrityApplication,
            loaded.user.celebrityStatus,
            { publicBase },
          ),
          directoryEligible: loaded.user.celebrityStatus === 'approved',
        });
      } catch (err) {
        next(err);
      }
    });

    /** نشر مباشر من صفحة المشهور المعتمد — الجلسة = صاحب الصفحة فقط */
    app.post('/celebrities/me/listings', auth, requireSessionUser, async (req, res, next) => {
      try {
        const loaded = await loadUserRecord(req.authUserId);
        if (!loaded) return res.status(404).json({ message: 'المستخدم غير موجود' });
        ensureCelebrityFields(loaded.user);
        if (loaded.user.celebrityStatus !== 'approved') {
          return res.status(403).json({
            message: 'النشر المباشر لمشاهير نوماس المعتمدين فقط',
            code: 'CELEBRITY_NOT_APPROVED',
          });
        }
        if (loaded.user.cannotLogin === true || loaded.user.isOperatorPersona === true) {
          return res.status(403).json({
            message: 'هذا الملف يُدار من حساب المطوّر فقط',
            code: 'OPERATOR_PERSONA',
          });
        }

        const locErr =
          typeof validateVideoLocation === 'function' ? validateVideoLocation(req.body || {}) : null;
        if (locErr) return res.status(400).json({ message: locErr });
        const location =
          typeof normalizeVideoLocation === 'function'
            ? normalizeVideoLocation(req.body || {})
            : req.body?.location || null;

        const mediaCheck = validateListingMedia(req.body || {});
        if (!mediaCheck.ok) return res.status(400).json({ message: mediaCheck.message });

        const bodyType = String(req.body?.type || req.body?.species || 'horse').trim().toLowerCase();
        const heritageTypes = ['horse', 'camel', 'falcon'];
        if (!heritageTypes.includes(bodyType)) {
          return res.status(400).json({ message: 'النوع: horse | camel | falcon' });
        }

        const applied = applyDetailMediaToBody(
          { ...req.body, type: bodyType, species: bodyType },
          { maxItems: 18 },
        );
        if (!applied.ok) return res.status(400).json({ message: applied.message });
        const mediaBody = applied.body;

        const pricingMode =
          String(req.body?.pricingMode || '').trim() === 'auction' ? 'auction' : 'fixed';
        const priceRaw = req.body?.price;
        const price = priceRaw == null || priceRaw === '' ? null : Number(priceRaw);
        if (pricingMode === 'fixed' && !(Number.isFinite(price) && price > 0)) {
          return res.status(400).json({ message: 'أدخل سعرًا أو اختر على السوم' });
        }

        const uid = String(loaded.user.id);
        const title = String(req.body?.title || '').trim().slice(0, 120) || 'إعلان';
        const now = new Date().toISOString();
        const listingId = String(req.body?.cloudflareVideoId || '').trim() || id();
        const listing = {
          id: listingId,
          ...mediaBody,
          title,
          description: String(req.body?.description || '').trim().slice(0, 2000),
          type: bodyType,
          species: bodyType,
          pricingMode,
          price: pricingMode === 'auction' ? (Number.isFinite(price) ? price : 0) : price,
          location,
          city: location?.city || req.body?.city || '',
          userId: uid,
          ownerId: uid,
          celebrityUserId: uid,
          publishedByUserId: uid,
          publishedAsCelebrity: true,
          hidden: false,
          status: 'active',
          createdAt: now,
          updatedAt: now,
          likes: 0,
          likedBy: [],
          favorites: 0,
          favoritedBy: [],
        };
        // لا تُقبل حقول ملكية من العميل
        delete listing.sellerId;
        delete listing.providerId;

        store.videos.set(listingId, listing);
        if (typeof saveStore === 'function') saveStore();
        return res.status(201).json({
          published: true,
          listing: {
            id: listing.id,
            title: listing.title,
            type: listing.type,
            status: listing.status,
            publishedAsCelebrity: true,
            celebrityUserId: uid,
          },
        });
      } catch (err) {
        next(err);
      }
    });

    /** ربط عرض موجود يملكه المشهور بصفحته (بدون إعادة رفع) */
    app.post('/celebrities/me/listings/link', auth, requireSessionUser, async (req, res, next) => {
      try {
        const loaded = await loadUserRecord(req.authUserId);
        if (!loaded) return res.status(404).json({ message: 'المستخدم غير موجود' });
        ensureCelebrityFields(loaded.user);
        if (loaded.user.celebrityStatus !== 'approved') {
          return res.status(403).json({
            message: 'الربط لمشاهير نوماس المعتمدين فقط',
            code: 'CELEBRITY_NOT_APPROVED',
          });
        }
        const uid = String(loaded.user.id);
        const sourceId = String(req.body?.sourceListingId || req.body?.listingId || '').trim();
        if (!sourceId) return res.status(400).json({ message: 'sourceListingId مطلوب' });
        const video = store.videos.get(sourceId);
        if (!video) return res.status(404).json({ message: 'العرض غير موجود' });
        const owner = String(video.userId || video.ownerId || video.sellerId || '');
        if (owner !== uid) {
          return res.status(403).json({
            message: 'يمكنك ربط عروضك فقط',
            code: 'LISTING_NOT_OWNED',
          });
        }
        video.celebrityUserId = uid;
        video.publishedAsCelebrity = true;
        video.publishedByUserId = uid;
        video.hidden = false;
        video.status = video.status === 'draft' ? 'active' : video.status || 'active';
        video.updatedAt = new Date().toISOString();
        store.videos.set(sourceId, video);
        if (typeof saveStore === 'function') saveStore();
        return res.json({
          linked: true,
          listing: {
            id: video.id,
            title: video.title || video.name || null,
            publishedAsCelebrity: true,
          },
        });
      } catch (err) {
        next(err);
      }
    });

    // رفع صورة الصفحة (عامة) أو لقطة الإثبات (خاصة) — مسار وسائط نوماس المحلي/المعتمد
    app.post(
      '/celebrities/applications/assets',
      auth,
      requireSessionUser,
      (req, res, next) => {
        upload.single('file')(req, res, (err) => {
          if (err && err.code === 'LIMIT_FILE_SIZE') {
            return res.status(413).json({ message: 'حجم الملف يتجاوز الحد', code: 'FILE_TOO_LARGE' });
          }
          if (err) return next(err);
          return next();
        });
      },
      async (req, res, next) => {
        try {
          const kind = String(req.body?.kind || req.query?.kind || '').trim();
          if (kind !== 'page_image' && kind !== 'proof_snapshot') {
            return res.status(400).json({ message: 'kind: page_image | proof_snapshot' });
          }
          if (!req.file) return res.status(400).json({ message: 'الملف مطلوب' });
          const mime = detectImageMime(req.file.buffer);
          if (!mime) {
            return res.status(400).json({
              message: 'يُقبل JPEG أو PNG أو WebP فقط',
              code: 'FILE_CONTENT_REJECTED',
            });
          }
          const max = kind === 'proof_snapshot' ? PROOF_MAX_BYTES : PAGE_IMAGE_MAX_BYTES;
          if (req.file.size > max) {
            return res.status(413).json({ message: 'حجم الملف يتجاوز الحد', code: 'FILE_TOO_LARGE' });
          }

          const loaded = await loadUserRecord(req.authUserId);
          if (!loaded) return res.status(404).json({ message: 'المستخدم غير موجود' });

          const ext = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' }[mime];
          const assetId = id();
          const userId = String(req.authUserId);

          if (kind === 'page_image') {
            const dir = path.join(publicMediaDir, userId);
            fs.mkdirSync(dir, { recursive: true });
            const filename = `${assetId}${ext}`;
            const abs = path.join(dir, filename);
            fs.writeFileSync(abs, req.file.buffer);
            const publicUrl = `/celebrities/media/${userId}/${filename}`;
            const publicBase = requestPublicBase(req);
            return res.status(201).json({
              kind: 'page_image',
              public: true,
              url: publicUrl,
              absoluteUrl: absolutizePublicUrl(publicUrl, publicBase),
              assetId,
              mimeType: mime,
            });
          }

          // proof — private disk, never a public URL
          const dir = path.join(privateMediaDir, userId);
          fs.mkdirSync(dir, { recursive: true });
          const filename = `${assetId}${ext}`;
          const abs = path.join(dir, filename);
          fs.writeFileSync(abs, req.file.buffer);
          const proofRef = `celebrity-private:${userId}/${filename}`;
          // اربط الملف بالمالك فور الرفع (لا يُقبل لاحقًا لحساب آخر)
          if (!store.celebrityProofAssets) store.celebrityProofAssets = new Map();
          store.celebrityProofAssets.set(proofRef, {
            ownerUserId: userId,
            assetId,
            mimeType: mime,
            path: abs,
            createdAt: new Date().toISOString(),
          });
          if (typeof saveStore === 'function') saveStore();
          return res.status(201).json({
            kind: 'proof_snapshot',
            public: false,
            proofSnapshotRef: proofRef,
            proofSnapshotId: assetId,
            mimeType: mime,
            ownerUserId: userId,
            // no url — admin opens via /admin/v2/users/:id/celebrity/proof
          });
        } catch (err) {
          next(err);
        }
      },
    );

    // خدمة صورة الصفحة العامة فقط
    app.get('/celebrities/media/:userId/:filename', (req, res) => {
      const userId = String(req.params.userId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const filename = path.basename(String(req.params.filename || ''));
      if (!userId || !filename || filename.includes('..')) {
        return res.status(400).json({ message: 'مسار غير صالح' });
      }
      const abs = path.join(publicMediaDir, userId, filename);
      if (!abs.startsWith(path.join(publicMediaDir, userId)) || !fs.existsSync(abs)) {
        return res.status(404).json({ message: 'غير موجود' });
      }
      const ext = path.extname(filename).toLowerCase();
      const mime =
        ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      fs.createReadStream(abs).pipe(res);
    });

    app.post('/celebrities/applications', auth, requireSessionUser, async (req, res, next) => {
      try {
        const loaded = await loadUserRecord(req.authUserId);
        if (!loaded) return res.status(404).json({ message: 'المستخدم غير موجود' });
        const user = loaded.user;
        ensureCelebrityFields(user);
        const status = user.celebrityStatus || 'none';
        const prevApp = user.celebrityApplication || {};
        const hasExistingProof =
          Boolean(prevApp.proofSnapshotRef) && proofOwnedByUser(prevApp.proofSnapshotRef, user.id);
        const incomingProof = String(req.body?.proofSnapshotRef || '').trim();
        const requireProof = !hasExistingProof && !incomingProof;
        const parsed = parseApplicationBody(req.body || {}, { requireProof });
        if (!parsed.ok) return res.status(400).json({ message: parsed.message });

        let proofRef = incomingProof || null;
        let proofId = req.body?.proofSnapshotId || null;
        let proofMime = req.body?.proofSnapshotMimeType || null;

        if (proofRef) {
          if (/^https?:\/\//i.test(proofRef) || proofRef.startsWith('/celebrities/media/')) {
            return res.status(400).json({
              message: 'لقطة الإثبات يجب أن تُرفع عبر المسار الخاص وليست رابطًا عامًا',
            });
          }
          if (!proofOwnedByUser(proofRef, user.id)) {
            return res.status(403).json({
              message: 'لقطة الإثبات لا تخص هذا الحساب',
              code: 'PROOF_OWNER_MISMATCH',
            });
          }
          const asset =
            store.celebrityProofAssets && store.celebrityProofAssets.get(proofRef);
          if (!asset) {
            return res.status(400).json({
              message: 'مرجع الإثبات غير مسجّل — ارفع اللقطة من التطبيق أولًا',
              code: 'PROOF_NOT_REGISTERED',
            });
          }
          if (String(asset.ownerUserId) !== String(user.id)) {
            return res.status(403).json({
              message: 'لقطة الإثبات لا تخص هذا الحساب',
              code: 'PROOF_OWNER_MISMATCH',
            });
          }
          const absPath = asset.path;
          if (!absPath || !fs.existsSync(absPath)) {
            return res.status(400).json({
              message: 'ملف الإثبات غير موجود على الخادم — أعد الرفع',
              code: 'PROOF_FILE_MISSING',
            });
          }
          // المالك والنوع والمعرّف من سجل الرفع فقط
          proofMime = asset.mimeType || null;
          proofId = asset.assetId || null;
        } else if (hasExistingProof) {
          // استكمال بدون صورة جديدة — احتفظ بالإثبات السابق
          proofRef = prevApp.proofSnapshotRef;
          proofId = prevApp.proofSnapshotId || null;
          proofMime = prevApp.proofSnapshotMimeType || null;
        } else {
          return res.status(400).json({ message: 'لقطة إثبات الحساب الاجتماعي مطلوبة للمراجعة' });
        }

        const now = new Date().toISOString();
        const publicBase = requestPublicBase(req);
        const fields = {
          ...parsed.value,
          proofSnapshotRef: proofRef,
          proofSnapshotPrivate: true,
          proofSnapshotId: proofId,
          proofSnapshotMimeType: proofMime,
          proofOwnerUserId: String(user.id),
        };

        if (status === 'pending' || status === 'needs_info') {
          user.celebrityApplication = {
            ...prevApp,
            ...fields,
            id: prevApp.id || id(),
            proofSnapshotPath: prevApp.proofSnapshotPath || null,
            submittedAt: prevApp.submittedAt || now,
            updatedAt: now,
            userId: user.id,
            adminNote: status === 'needs_info' ? null : prevApp.adminNote,
          };
          user.celebrityStatus = 'pending';
          await saveUserRecord({ user, version: loaded.version });
          return res.json({
            reused: true,
            celebrityStatus: user.celebrityStatus,
            application: applicationPublicView(user.celebrityApplication, user.celebrityStatus, {
              publicBase,
            }),
          });
        }

        if (status === 'approved') {
          return res.json({
            reused: true,
            celebrityStatus: 'approved',
            application: applicationPublicView(user.celebrityApplication, 'approved', {
              publicBase,
            }),
            message: 'الحساب معتمد بالفعل ضمن مشاهير نوماس',
          });
        }

        user.celebrityApplication = {
          ...fields,
          id: id(),
          userId: user.id,
          submittedAt: now,
          updatedAt: now,
          adminNote: null,
        };
        user.celebrityStatus = 'pending';
        user.celebritySubmittedAt = now;
        await saveUserRecord({ user, version: loaded.version });
        return res.status(201).json({
          reused: false,
          celebrityStatus: user.celebrityStatus,
          application: applicationPublicView(user.celebrityApplication, user.celebrityStatus, {
            publicBase,
          }),
        });
      } catch (err) {
        next(err);
      }
    });

    app.get('/celebrities', async (req, res, next) => {
      try {
        const species = String(req.query.species || req.query.specialty || 'all')
          .trim()
          .toLowerCase();
        const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 6, 1), 50);
        const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
        const publicBase = requestPublicBase(req);
        const users = await listUserRecords();
        let cards = users
          .map((u) => ensureCelebrityFields(u))
          .filter((u) => u.celebrityStatus === 'approved')
          .map((u) => directoryCard(store, u, { publicBase }));

        if (species && species !== 'all') {
          if (!SPECIALTIES.has(species)) {
            return res
              .status(400)
              .json({ message: 'فلتر التخصص: all | camel | horse | falcon' });
          }
          cards = cards.filter((c) => (c.specialties || []).includes(species));
        }

        cards.sort((a, b) =>
          String(a.displayName || '').localeCompare(String(b.displayName || ''), 'ar'),
        );
        const slice = cards.slice(offset, offset + limit);
        res.json({
          items: slice,
          total: cards.length,
          offset,
          limit,
          hasMore: offset + slice.length < cards.length,
        });
      } catch (err) {
        next(err);
      }
    });

    async function findApprovedCelebrity(key) {
      const users = await listUserRecords();
      let user = users.find((u) => String(u.id) === key);
      if (!user && store.professionalEntities) {
        for (const e of store.professionalEntities.values()) {
          if (String(e.publicSlug || '').toLowerCase() === key.toLowerCase()) {
            user = users.find((u) => String(u.id) === String(e.ownerUserId));
            break;
          }
        }
      }
      if (!user) return null;
      ensureCelebrityFields(user);
      if (user.celebrityStatus !== 'approved') return null;
      return user;
    }

    app.get('/celebrities/:idOrSlug/offers/:offerId', async (req, res, next) => {
      try {
        const key = String(req.params.idOrSlug || '').trim();
        const offerId = String(req.params.offerId || '').trim();
        const user = await findApprovedCelebrity(key);
        if (!user) return res.status(404).json({ message: 'غير ظاهر في دليل المشاهير' });
        const resolved = resolveCelebrityOffer(store, user.id, offerId);
        if (!resolved.available) {
          return res.status(404).json(resolved);
        }
        const publicBase = requestPublicBase(req);
        const video = { ...resolved.video };
        if (video.thumbnailUrl) {
          video.thumbnailUrl =
            absolutizePublicUrl(video.thumbnailUrl, publicBase) || video.thumbnailUrl;
        }
        res.json({
          ...resolved,
          video,
        });
      } catch (err) {
        next(err);
      }
    });

    app.get('/celebrities/:idOrSlug', async (req, res, next) => {
      try {
        const key = String(req.params.idOrSlug || '').trim();
        if (!key) return res.status(404).json({ message: 'غير موجود' });
        if (key === 'me' || key === 'applications' || key === 'media') {
          return res.status(404).json({ message: 'غير موجود' });
        }
        const user = await findApprovedCelebrity(key);
        if (!user) return res.status(404).json({ message: 'غير موجود' });
        const publicBase = requestPublicBase(req);
        const card = directoryCard(store, user, { publicBase });
        res.json({
          ...card,
          celebrityStatus: user.celebrityStatus,
          pathWithoutActivePage: card.hasActivePublicPage
            ? null
            : 'لا توجد صفحة عامة نشطة — تُعرض بطاقة المشاهير وعروض الحساب المنشورة فقط. أنشئ أو فعّل «صفحتي نوماس» من الملف الشخصي لرابط المشاركة.',
        });
      } catch (err) {
        next(err);
      }
    });
  }

  return {
    registerAppRoutes,
    ensureCelebrityFields,
    publicSafeUser,
    applicationAdminView,
    applicationPublicView,
    directoryCard,
    parseApplicationBody,
    loadUserRecord,
    saveUserRecord,
    publicMediaDir,
    privateMediaDir,
    CELEBRITY_STATUSES,
    SPECIALTIES,
  };
}

async function persistCelebrityUser(ctx, loaded) {
  const u = loaded.user;
  if (ctx.identityStore && typeof ctx.identityStore.saveUser === 'function' && loaded.version != null) {
    const saved = await ctx.identityStore.saveUser(u, loaded.version);
    ctx.store.users.set(String(saved.user.id), saved.user);
    try {
      if (typeof ctx.saveStore === 'function') ctx.saveStore();
    } catch (_) { /* identity canonical */ }
    return saved;
  }
  const persist = () => {
    ctx.store.users.set(u.id, u);
    if (typeof ctx.saveStore === 'function') ctx.saveStore();
  };
  if (typeof ctx.withJsonWrite === 'function') {
    await ctx.withJsonWrite('store', async () => {
      persist();
    });
  } else {
    persist();
  }
  return { user: u, version: null };
}

function registerAdminCelebrityRoutes(router, deps) {
  const {
    ctx,
    requireAdminAuth,
    requirePerm,
    loadUser,
    loadUsers,
    paginate,
    logAudit,
    stripUser,
  } = deps;

  router.get(
    '/celebrity-applications',
    requireAdminAuth,
    requirePerm('users:verify'),
    async (req, res, next) => {
      try {
        const status = String(req.query.status || 'pending').trim();
        let list = (await loadUsers(ctx)).map((u) => {
          ensureCelebrityFields(u);
          return u;
        });
        if (status !== 'all') {
          list = list.filter((u) => (u.celebrityStatus || 'none') === status);
        } else {
          list = list.filter((u) => (u.celebrityStatus || 'none') !== 'none');
        }
        list.sort(
          (a, b) =>
            new Date(a.celebritySubmittedAt || a.celebrityApplication?.submittedAt || 0) -
            new Date(b.celebritySubmittedAt || b.celebrityApplication?.submittedAt || 0),
        );
        const items = list.map((u) => {
          const base =
            typeof stripUser === 'function' ? stripUser(u) : { ...u, password: undefined };
          return {
            ...base,
            celebrityStatus: u.celebrityStatus,
            celebrityApplication: applicationAdminView(u.celebrityApplication),
          };
        });
        res.json(paginate(items, req.query.page, req.query.limit));
      } catch (err) {
        next(err);
      }
    },
  );

  router.get(
    '/users/:id/celebrity/proof',
    requireAdminAuth,
    requirePerm('users:verify'),
    async (req, res, next) => {
      try {
        const loaded = await loadUser(ctx, req.params.id);
        const u = loaded && loaded.user;
        if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
        ensureCelebrityFields(u);
        const app = u.celebrityApplication;
        if (!app?.proofSnapshotRef) {
          return res.status(404).json({ message: 'لا توجد لقطة إثبات' });
        }
        const ref = String(app.proofSnapshotRef);
        let abs = null;
        if (ref.startsWith('celebrity-private:')) {
          const rel = ref.slice('celebrity-private:'.length);
          const root = path.resolve(ctx.dataDir || path.join(process.cwd(), 'data'), 'celebrity-private');
          abs = path.resolve(root, rel);
          if (!abs.startsWith(root)) {
            return res.status(400).json({ message: 'مرجع غير صالح' });
          }
        } else if (app.proofSnapshotPath && fs.existsSync(app.proofSnapshotPath)) {
          abs = app.proofSnapshotPath;
        }
        if (!abs || !fs.existsSync(abs)) {
          return res.status(404).json({ message: 'الملف غير موجود على الخادم' });
        }
        if (app.proofOwnerUserId && String(app.proofOwnerUserId) !== String(u.id)) {
          return res.status(403).json({ message: 'مرجع الإثبات لا يطابق صاحب الطلب' });
        }
        if (!proofOwnedByUser(ref, u.id) && ref.startsWith('celebrity-private:')) {
          return res.status(403).json({ message: 'مرجع الإثبات لا يطابق صاحب الطلب' });
        }
        const asset =
          ctx.store.celebrityProofAssets && ctx.store.celebrityProofAssets.get(ref);
        const mime =
          (asset && asset.mimeType) ||
          app.proofSnapshotMimeType ||
          'image/jpeg';
        res.setHeader('Content-Type', mime);
        res.setHeader('Content-Disposition', 'inline; filename="celebrity-proof"');
        res.setHeader('Cache-Control', 'private, no-store');
        fs.createReadStream(abs).pipe(res);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post(
    '/users/:id/celebrity',
    requireAdminAuth,
    requirePerm('users:verify'),
    async (req, res, next) => {
      try {
        const loaded = await loadUser(ctx, req.params.id);
        const u = loaded && loaded.user;
        if (!u || !u.id) return res.status(404).json({ message: 'المستخدم غير موجود' });
        ensureCelebrityFields(u);
        const action = String(req.body?.action || '').trim();
        const note = String(req.body?.note || '').trim();
        const now = new Date().toISOString();
        const merchantStatus = u.verificationStatus;
        const merchantRole = u.accountRole;

        if (action === 'approve') {
          u.celebrityStatus = 'approved';
          u.celebrityApprovedAt = now;
          u.celebrityApprovedBy = req.adminUserId;
        } else if (action === 'reject') {
          u.celebrityStatus = 'rejected';
        } else if (action === 'needs_info' || action === 'request_docs') {
          u.celebrityStatus = 'needs_info';
        } else if (action === 'suspend') {
          u.celebrityStatus = 'suspended';
        } else {
          return res.status(400).json({
            message: 'action: approve | reject | needs_info | suspend',
          });
        }
        if (!u.celebrityApplication) u.celebrityApplication = {};
        u.celebrityApplication.adminNote = note || u.celebrityApplication.adminNote || null;
        u.celebrityApplication.updatedAt = now;
        u.updatedAt = now;
        u.verificationStatus = merchantStatus;
        u.accountRole = merchantRole;

        await persistCelebrityUser(ctx, loaded);

        if (typeof logAudit === 'function') {
          try {
            logAudit(ctx, {
              id: `celeb:${u.id}:${action}:${Date.now()}`,
              actorId: req.adminUserId,
              action: `user.celebrity.${action}`,
              entityType: 'user',
              entityId: u.id,
              note,
            });
          } catch (_) { /* audit optional */ }
        }

        ensureCelebrityFields(u);
        res.json({
          id: u.id,
          celebrityStatus: u.celebrityStatus,
          verificationStatus: u.verificationStatus,
          accountRole: u.accountRole,
          celebrityApplication: applicationAdminView(u.celebrityApplication),
          celebrityApprovedAt: u.celebrityApprovedAt || null,
        });
      } catch (err) {
        next(err);
      }
    },
  );
}

module.exports = {
  createCelebritiesApi,
  registerAdminCelebrityRoutes,
  ensureCelebrityFields,
  applicationAdminView,
  applicationPublicView,
  directoryCard,
  parseApplicationBody,
  offerCoversForOwner,
  resolveCelebrityOffer,
  isPublicPublishedVideo,
  absolutizePublicUrl,
  proofOwnedByUser,
  SPECIALTIES,
  CELEBRITY_STATUSES,
};
