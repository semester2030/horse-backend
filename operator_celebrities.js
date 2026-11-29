'use strict';

/**
 * إدارة مشاهير لحساب المطوّر المخوّل فقط.
 * ينشئ ملفات مشاهير مستقلة وينشر إعلاناتها مباشرة دون اعتماد إداري.
 */

const privileged = require('./privileged_access');
const detailMedia = require('./detail_media');
const { ensureMarketingStore, publicPartyView, OPEN_STATUSES } = require('./marketing_requests');
const { ensureCelebrityFields, directoryCard, SPECIALTIES } = require('./celebrities');
const { applyDetailMediaToBody } = detailMedia;

const MAX_LISTING_VIDEOS = 3;
const MAX_LISTING_IMAGES = 15;

function requireOperator(req, res) {
  if (!privileged.isPrivilegedUser(req.authUser)) {
    res.status(403).json({
      message: 'إدارة المشاهير لحساب المطوّر المخوّل فقط',
      code: 'OPERATOR_REQUIRED',
    });
    return false;
  }
  return true;
}

function assertManagedPersona(store, operatorId, celebrityUserId) {
  const persona = store.users.get(String(celebrityUserId));
  if (!persona || persona.isOperatorPersona !== true) return null;
  if (String(persona.managedByUserId) !== String(operatorId)) return null;
  if (persona.celebrityStatus !== 'approved') return null;
  return persona;
}

function countListingMedia(body) {
  const items = Array.isArray(body?.detailMedia) ? body.detailMedia : [];
  let videos = 0;
  let images = 0;
  const videoIds = new Set();
  for (const it of items) {
    const type = String(it?.type || '').toLowerCase();
    if (type === 'video') {
      videos += 1;
      if (it.id) videoIds.add(String(it.id));
    } else if (type === 'image') {
      images += 1;
    }
  }
  const spotlightId = String(body?.cloudflareVideoId || body?.videoId || '').trim();
  const spotlightUrl = String(body?.hlsUrl || body?.videoUrl || '').trim();
  if (spotlightId && !videoIds.has(spotlightId) && !items.some((it) => String(it.url || '') === spotlightUrl)) {
    if (spotlightUrl || spotlightId) videos += 1;
  } else if (!items.length && (spotlightUrl || spotlightId)) {
    videos += 1;
  }
  if (!items.length && Array.isArray(body?.images)) {
    images += body.images.filter(Boolean).length;
  }
  return { videos, images };
}

function validateListingMedia(body) {
  const counts = countListingMedia(body);
  if (counts.videos > MAX_LISTING_VIDEOS) {
    return { ok: false, message: `الحد حتى ${MAX_LISTING_VIDEOS} مقاطع لكل إعلان` };
  }
  if (counts.images > MAX_LISTING_IMAGES) {
    return { ok: false, message: `الحد حتى ${MAX_LISTING_IMAGES} صورة لكل إعلان` };
  }
  if (counts.videos < 1 && counts.images < 1) {
    return { ok: false, message: 'أضف صورة أو مقطعًا واحدًا على الأقل' };
  }
  return { ok: true, counts };
}

function appendAudit(store, row) {
  if (!Array.isArray(store.celebrityOperatorAudit)) store.celebrityOperatorAudit = [];
  store.celebrityOperatorAudit.push(row);
  if (store.celebrityOperatorAudit.length > 2000) {
    store.celebrityOperatorAudit.splice(0, store.celebrityOperatorAudit.length - 2000);
  }
}

function personaPublic(user, store, { publicBase } = {}) {
  ensureCelebrityFields(user);
  const card = directoryCard(store, user, { publicBase });
  return {
    ...card,
    celebrityStatus: user.celebrityStatus,
    isOperatorPersona: true,
    managedByUserId: user.managedByUserId || null,
    createdAt: user.createdAt || null,
  };
}

function createOperatorCelebritiesApi({
  store,
  saveStore,
  id,
  auth,
  requireSessionUser,
  identityStore,
  videoRuntime,
}) {
  const { validateVideoLocation, normalizeVideoLocation } = videoRuntime || {};

  function registerAppRoutes(app) {
    app.get('/operator/celebrities', auth, requireSessionUser, async (req, res, next) => {
      try {
        if (!requireOperator(req, res)) return;
        const operatorId = String(req.authUserId);
        const publicBase = (() => {
          try {
            const { requestPublicBase } = require('./celebrities');
            return null;
          } catch (_) {
            return null;
          }
        })();
        const host = (typeof req.get === 'function' ? req.get('host') : null) || req.headers?.host;
        const xf = typeof req.get === 'function' ? req.get('x-forwarded-proto') : null;
        const proto = String(xf || req.protocol || 'http').split(',')[0].trim();
        const base = host ? `${proto}://${host}`.replace(/\/+$/, '') : '';
        const items = [...store.users.values()]
          .filter(
            (u) =>
              u &&
              u.isOperatorPersona === true &&
              String(u.managedByUserId) === operatorId &&
              u.celebrityStatus === 'approved',
          )
          .map((u) => personaPublic(u, store, { publicBase: base }))
          .sort((a, b) =>
            String(b.createdAt || '').localeCompare(String(a.createdAt || '')),
          );
        res.json({ items, total: items.length, operator: true });
      } catch (err) {
        next(err);
      }
    });

    app.post('/operator/celebrities', auth, requireSessionUser, async (req, res, next) => {
      try {
        if (!requireOperator(req, res)) return;
        const operatorId = String(req.authUserId);
        const displayName = String(req.body?.displayName || '').trim().slice(0, 80);
        const pageImageUrl = String(req.body?.pageImageUrl || '').trim().slice(0, 500);
        const specsRaw = Array.isArray(req.body?.specialties) ? req.body.specialties : [];
        const specialties = [];
        for (const s of specsRaw) {
          const k = String(s || '').trim().toLowerCase();
          if (!SPECIALTIES.has(k)) {
            return res.status(400).json({ message: 'تخصص غير مدعوم' });
          }
          if (!specialties.includes(k)) specialties.push(k);
        }
        if (!displayName) return res.status(400).json({ message: 'اسم المشهور مطلوب' });
        if (!pageImageUrl) return res.status(400).json({ message: 'صورة المشهور مطلوبة' });
        if (!specialties.length) {
          return res.status(400).json({ message: 'اختر تخصصًا واحدًا على الأقل' });
        }

        const now = new Date().toISOString();
        const personaId = id();
        const persona = {
          id: personaId,
          name: displayName,
          accountRole: 'heritage_advertiser',
          verificationStatus: 'approved',
          celebrityStatus: 'approved',
          celebrityApprovedAt: now,
          celebritySubmittedAt: now,
          isOperatorPersona: true,
          managedByUserId: operatorId,
          cannotLogin: true,
          createdAt: now,
          updatedAt: now,
          celebrityApplication: {
            id: id(),
            userId: personaId,
            displayName,
            pageImageUrl,
            specialties,
            socialPlatform: 'operator',
            socialHandle: `operator:${operatorId}`,
            socialSelfVerified: true,
            proofSnapshotRef: null,
            submittedAt: now,
            updatedAt: now,
            publishedDirectly: true,
            publishedByUserId: operatorId,
          },
        };
        store.users.set(personaId, persona);
        appendAudit(store, {
          id: id(),
          at: now,
          actorUserId: operatorId,
          action: 'create_celebrity',
          celebrityUserId: personaId,
          displayName,
        });
        saveStore();
        const host = (typeof req.get === 'function' ? req.get('host') : null) || req.headers?.host;
        const xf = typeof req.get === 'function' ? req.get('x-forwarded-proto') : null;
        const proto = String(xf || req.protocol || 'http').split(',')[0].trim();
        const base = host ? `${proto}://${host}`.replace(/\/+$/, '') : '';
        return res.status(201).json({
          published: true,
          celebrity: personaPublic(persona, store, { publicBase: base }),
        });
      } catch (err) {
        next(err);
      }
    });

    app.get('/operator/celebrities/:id', auth, requireSessionUser, (req, res, next) => {
      try {
        if (!requireOperator(req, res)) return;
        const persona = assertManagedPersona(store, req.authUserId, req.params.id);
        if (!persona) return res.status(404).json({ message: 'المشهور غير موجود ضمن إدارتك' });
        const host = (typeof req.get === 'function' ? req.get('host') : null) || req.headers?.host;
        const xf = typeof req.get === 'function' ? req.get('x-forwarded-proto') : null;
        const proto = String(xf || req.protocol || 'http').split(',')[0].trim();
        const base = host ? `${proto}://${host}`.replace(/\/+$/, '') : '';
        res.json(personaPublic(persona, store, { publicBase: base }));
      } catch (err) {
        next(err);
      }
    });

    app.post('/operator/celebrities/:id/listings', auth, requireSessionUser, async (req, res, next) => {
      try {
        if (!requireOperator(req, res)) return;
        const operatorId = String(req.authUserId);
        const persona = assertManagedPersona(store, operatorId, req.params.id);
        if (!persona) return res.status(404).json({ message: 'المشهور غير موجود ضمن إدارتك' });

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
          { maxItems: MAX_LISTING_IMAGES + MAX_LISTING_VIDEOS },
        );
        if (!applied.ok) return res.status(400).json({ message: applied.message });
        const mediaBody = applied.body;

        const pricingMode =
          String(req.body?.pricingMode || '').trim() === 'auction' ? 'auction' : 'fixed';
        const priceRaw = req.body?.price;
        const price =
          priceRaw == null || priceRaw === '' ? null : Number(priceRaw);
        if (pricingMode === 'fixed' && !(Number.isFinite(price) && price > 0)) {
          return res.status(400).json({ message: 'أدخل سعرًا أو اختر على السوم' });
        }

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
          userId: persona.id,
          ownerId: persona.id,
          celebrityUserId: persona.id,
          publishedByUserId: operatorId,
          publishedAsCelebrity: true,
          hidden: false,
          status: 'active',
          createdAt: now,
          updatedAt: now,
          likes: 0,
          likedBy: [],
          favorites: 0,
          favoritedBy: [],
          views: 0,
          comments: 0,
        };
        store.videos.set(listingId, listing);
        appendAudit(store, {
          id: id(),
          at: now,
          actorUserId: operatorId,
          action: 'publish_listing',
          celebrityUserId: persona.id,
          listingId,
          title,
        });
        saveStore();
        res.status(201).json({
          published: true,
          listing,
          celebrity: {
            userId: persona.id,
            displayName: persona.celebrityApplication?.displayName || persona.name,
            pageImageUrl: persona.celebrityApplication?.pageImageUrl || null,
          },
        });
      } catch (err) {
        next(err);
      }
    });

    app.get('/operator/celebrities/:id/inbox', auth, requireSessionUser, (req, res, next) => {
      try {
        if (!requireOperator(req, res)) return;
        const persona = assertManagedPersona(store, req.authUserId, req.params.id);
        if (!persona) return res.status(404).json({ message: 'المشهور غير موجود ضمن إدارتك' });
        const map = ensureMarketingStore(store);
        const items = [...map.values()]
          .filter((r) => String(r.celebrityUserId) === String(persona.id))
          .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
          .map((r) => publicPartyView(r, { viewerUserId: persona.id }));
        res.json({ items, total: items.length, celebrityUserId: persona.id });
      } catch (err) {
        next(err);
      }
    });

    function decideInbox(to) {
      return (req, res, next) => {
        try {
          if (!requireOperator(req, res)) return;
          const persona = assertManagedPersona(store, req.authUserId, req.params.id);
          if (!persona) return res.status(404).json({ message: 'المشهور غير موجود ضمن إدارتك' });
          const map = ensureMarketingStore(store);
          const row = map.get(String(req.params.requestId));
          if (!row) return res.status(404).json({ message: 'الطلب غير موجود' });
          if (String(row.celebrityUserId) !== String(persona.id)) {
            return res.status(403).json({ message: 'الطلب لا يخص هذا المشهور' });
          }
          if (!OPEN_STATUSES.has(row.status) && row.status !== 'submitted') {
            return res.status(409).json({ message: 'الطلب مغلق', status: row.status });
          }
          const now = new Date().toISOString();
          row.status = to;
          row.updatedAt = now;
          row.decidedAt = now;
          row.decidedByUserId = String(req.authUserId);
          map.set(row.id, row);
          saveStore();
          res.json(publicPartyView(row, { viewerUserId: persona.id }));
        } catch (err) {
          next(err);
        }
      };
    }

    app.post(
      '/operator/celebrities/:id/marketing-requests/:requestId/accept',
      auth,
      requireSessionUser,
      decideInbox('accepted'),
    );
    app.post(
      '/operator/celebrities/:id/marketing-requests/:requestId/decline',
      auth,
      requireSessionUser,
      decideInbox('declined'),
    );
  }

  return {
    registerAppRoutes,
    requireOperator,
    assertManagedPersona,
    validateListingMedia,
    MAX_LISTING_VIDEOS,
    MAX_LISTING_IMAGES,
  };
}

module.exports = {
  createOperatorCelebritiesApi,
  validateListingMedia,
  MAX_LISTING_VIDEOS,
  MAX_LISTING_IMAGES,
};
