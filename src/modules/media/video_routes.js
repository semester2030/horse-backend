'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerVideoRoutes(app, deps) {
  const { SHEEP_FEATURES_ENABLED, auth, cfAccountId, cfApiToken, cfFetchJson, detailMedia, domainStore, enrichVideoDistance, filterVideosByOwner, filterVideosForViewer, heritageTB, id, identityStore, isSheepSpecies, normalizeVideoLocation, paginateList, rejectSheepPaused, requireSessionUser, roles, saveStore, setListWindowHeaders, store, storeOffer, userRecord, validateVideoLocation, videoOwnership, viewerFromToken, writeVideo } = deps;
app.get('/videos', async (req, res, next) => {
    try {
    // Optional session: enables owner-visible unpublished (hidden) items.
    const h = req.headers.authorization;
    const t = h && h.startsWith('Bearer ') ? h.slice(7) : null;
    if (t) req.token = t;

    const { type, q, sort, serviceCategory, targetSpecies, subCategory, tag, badge } = req.query;
    let list = domainStore
      ? [...(await domainStore.readMap('videos')).values()]
      : [...store.videos.values()];
    if (type) list = list.filter((v) => v.type === type);

    if (!SHEEP_FEATURES_ENABLED) {
      list = list.filter((v) => {
        if (v.type === 'sheep') return false;
        const ts = String(v.targetSpecies || '').trim().toLowerCase();
        if (ts === 'sheep') return false;
        if (Array.isArray(v.applicableSpecies)) {
          return !v.applicableSpecies.includes('sheep');
        }
        return true;
      });
      if (type === 'sheep') list = [];
    }

    const heritageTypes = ['horse', 'camel', 'falcon', 'sheep'];
    if (type && heritageTypes.includes(String(type))) {
      list = list.filter((v) => {
        if (v.type !== type) return false;
        const sp = String(v.species || '').trim();
        if (sp && sp !== type) return false;
        return true;
      });
    }

    if (type === 'service') {
      list = list.filter((v) => v.type === 'service');
    }

    const sheepSub = req.query.sheepSubCategory != null
      ? String(req.query.sheepSubCategory).trim().toLowerCase()
      : '';
    if (sheepSub) {
      list = list.filter((v) => {
        const sub = String(v.sheepSubCategory || '').trim().toLowerCase();
        const purpose = String(v.purpose || '').trim().toLowerCase();
        if (sub === sheepSub) return true;
        if (sheepSub === 'mandi' && purpose === 'mandi') return true;
        return false;
      });
    }

    const breedQ = req.query.breed != null ? String(req.query.breed).trim() : '';
    if (breedQ) {
      list = list.filter(
        (v) => String(v.breed || v.type || '').trim() === breedQ,
      );
    }

    const ageMonthsQ = parseInt(req.query.ageMonths, 10);
    if (Number.isFinite(ageMonthsQ)) {
      list = list.filter((v) => parseInt(v.ageMonths, 10) === ageMonthsQ);
    }

    const camelColorQ =
      req.query.camelColor != null ? String(req.query.camelColor).trim() : '';
    if (camelColorQ) {
      list = list.filter((v) => {
        const c = String(v.camelColor || v.breed || '').trim();
        return c === camelColorQ;
      });
    }

    const camelAgeGradeQ =
      req.query.camelAgeGrade != null ? String(req.query.camelAgeGrade).trim() : '';
    if (camelAgeGradeQ) {
      list = list.filter(
        (v) => String(v.camelAgeGrade || v.age || '').trim() === camelAgeGradeQ,
      );
    }

    const herdCountQ = parseInt(req.query.herdCount, 10);
    if (Number.isFinite(herdCountQ)) {
      list = list.filter((v) => parseInt(v.herdCount, 10) === herdCountQ);
    }

    const coatColorQ =
      req.query.coatColor != null ? String(req.query.coatColor).trim() : '';
    if (coatColorQ) {
      list = list.filter((v) => String(v.coatColor || '').trim() === coatColorQ);
    }

    const ageYearsQ = req.query.age != null ? String(req.query.age).trim() : '';
    if (ageYearsQ && !Number.isFinite(ageMonthsQ)) {
      list = list.filter((v) => String(v.age || '').trim() === ageYearsQ);
    }

    const genderQ = req.query.gender != null ? String(req.query.gender).trim() : '';
    if (genderQ) {
      list = list.filter((v) => String(v.gender || '').trim() === genderQ);
    }

    const cityQ = req.query.city != null ? String(req.query.city).trim() : '';
    if (cityQ) {
      list = list.filter((v) => String(v.city || '').trim() === cityQ);
    }

    const qq = q != null ? String(q).trim() : '';
    if (qq) {
      const lower = qq.toLowerCase();
      list = list.filter((v) => {
        const title = String(v.title ?? v.name ?? v.serviceName ?? '').toLowerCase();
        const desc = String(v.description ?? '').toLowerCase();
        const sub = String(v.subCategory ?? '').toLowerCase();
        return title.includes(lower) || desc.includes(lower) || sub.includes(lower);
      });
    }

    const cat = serviceCategory != null ? String(serviceCategory) : '';
    if (cat && cat !== 'all') {
      list = list.filter(
        (v) => v.serviceCategory === cat || v.serviceType === cat,
      );
    }

    const excludeCat =
      req.query.excludeServiceCategory != null
        ? String(req.query.excludeServiceCategory).trim()
        : '';
    if (excludeCat) {
      list = list.filter(
        (v) =>
          String(v.serviceCategory || v.serviceType || '') !== excludeCat,
      );
    }

    const subCat = subCategory != null ? String(subCategory).trim() : '';
    if (subCat && subCat !== 'all') {
      list = list.filter((v) => String(v.subCategory ?? '') === subCat);
    }

    const ts = targetSpecies != null ? String(targetSpecies) : '';
    if (ts && ts !== 'all') {
      list = list.filter((v) => {
        const x = v.targetSpecies ?? v.applicableSpecies;
        if (x == null || x === '') return false;
        if (Array.isArray(x)) return x.includes(ts) || x.includes('all');
        return String(x) === ts || String(x) === 'all';
      });
    }

    const clientLat = parseFloat(req.query.lat);
    const clientLng = parseFloat(req.query.lng);
    const hasClient =
      Number.isFinite(clientLat) && Number.isFinite(clientLng);

    const owners = new Map();
    if (hasClient) {
      for (const video of list) {
        const oid = String(video.userId || '');
        if (oid && !owners.has(oid)) owners.set(oid, await userRecord(oid));
      }
    }
    list = list.map((v) => {
      let out = {
        ...v,
        likes: v.likes ?? 0,
        views: v.views ?? 0,
        favorites: v.favorites ?? 0,
        comments: v.comments ?? (store.videoComments[v.id] || []).length,
      };
      if (hasClient) {
        out = enrichVideoDistance(out, clientLat, clientLng, owners.get(String(v.userId || '')), Boolean(identityStore));
      }
      return out;
    });

    const sortKey = sort != null ? String(sort) : 'newest';
    const createdTs = (x) => {
      const d = x.createdAt ? new Date(x.createdAt).getTime() : 0;
      return Number.isFinite(d) ? d : 0;
    };
    if (sortKey === 'distance' && hasClient) {
      list.sort((a, b) => {
        const da = a.distanceKm;
        const db = b.distanceKm;
        if (da == null && db == null) return createdTs(b) - createdTs(a);
        if (da == null) return 1;
        if (db == null) return -1;
        return da - db;
      });
    } else if (sortKey === 'oldest') {
      list.sort((a, b) => createdTs(a) - createdTs(b));
    } else if (sortKey === 'views_desc') {
      list.sort((a, b) => (b.views ?? 0) - (a.views ?? 0));
    } else if (sortKey === 'likes_desc') {
      list.sort((a, b) => (b.likes ?? 0) - (a.likes ?? 0));
    } else {
      list.sort((a, b) => createdTs(b) - createdTs(a));
    }

    list = filterVideosForViewer(list, await viewerFromToken(req));
    if (tag) list = list.filter((v) => heritageTB.itemHasTag(v, tag));
    if (badge) list = list.filter((v) => heritageTB.itemHasBadge(v, badge));

    // Store-scoped browsing: ownerId | sellerId | userId (same merchant key).
    const ownerScope =
      req.query.ownerId != null
        ? String(req.query.ownerId)
        : req.query.sellerId != null
          ? String(req.query.sellerId)
          : req.query.userId != null
            ? String(req.query.userId)
            : '';
    if (ownerScope.trim()) {
      list = filterVideosByOwner(list, ownerScope);
    }

    const page = paginateList(list, {
      limit: req.listLimitValue,
      offset: req.listOffsetValue,
    });
    if (page.invalid) {
      return res.status(400).json({
        message: 'معامل limit/offset غير صالح',
        code: 'INVALID_LIST_WINDOW',
      });
    }
    setListWindowHeaders(res, page);
    const { publishingEntityPublicSummary } = require('../../../professional_entity_listings');
    res.json(
      page.items.map((v) => {
        const scrubbed = heritageTB.scrubItemTags(v);
        const pe = publishingEntityPublicSummary(store, 'video', v);
        if (pe) scrubbed.publishingEntity = pe;
        return scrubbed;
      }),
    );
    } catch (err) {
      next(err);
    }
  });

app.post('/videos/store-offers', auth, requireSessionUser, (req, res) => {
    const roleErr = roles.assertVideoCreate(req.authUser, 'supplies');
    if (roleErr) return res.status(403).json({ message: roleErr });
    const verifyErr = roles.assertMerchantVerified(req.authUser);
    if (verifyErr) return res.status(403).json({ message: verifyErr });
    const result = storeOffer.publishStoreOffer({
      store,
      userId: req.authUserId,
      body: req.body || {},
      createId: id,
    });
    if (!result.ok) {
      return res.status(result.status).json({
        message: result.message,
        ...(result.code ? { code: result.code } : {}),
      });
    }
    saveStore();
    return res.status(result.status).json(result.payload);
  });

app.post('/videos', auth, requireSessionUser, async (req, res, next) => {
    try {
    const serviceType = String(
      req.body?.serviceType || req.body?.serviceCategory || '',
    ).trim();
    if (req.body?.type === 'service' && serviceType) {
      const err = roles.assertVideoCreate(req.authUser, serviceType);
      if (err) return res.status(403).json({ message: err });
      const verifyErr = roles.assertMerchantVerified(req.authUser);
      if (verifyErr) return res.status(403).json({ message: verifyErr });
    }

    const locErr = validateVideoLocation(req.body);
    if (locErr) return res.status(400).json({ message: locErr });
    const normalizedLocation = normalizeVideoLocation(req.body);

    const bodyType = String(req.body?.type || '').trim();
    if (isSheepSpecies(bodyType) && rejectSheepPaused(res)) return;
    const heritageTypes = ['horse', 'camel', 'falcon', 'sheep'];
    if (heritageTypes.includes(bodyType)) {
      const sp = String(req.body?.species || bodyType).trim();
      if (sp !== bodyType) {
        return res.status(400).json({
          message: `نوع الفيديو (${bodyType}) لا يطابق التصنيف (${sp})`,
        });
      }
    }
    if (bodyType === 'service') {
      const st = String(
        req.body?.serviceType || req.body?.serviceCategory || '',
      ).trim();
      if (!st) {
        return res.status(400).json({ message: 'نوع الخدمة مطلوب لفيديو الخدمات' });
      }
      const ts = String(req.body?.targetSpecies || '').trim().toLowerCase();
      if (isSheepSpecies(ts) && rejectSheepPaused(res)) return;
    }

    const body = heritageTB.applyClientListingFields(
      videoOwnership.stripClientOwnershipFields(req.body || {}),
      {},
    );
    const mediaApplied = detailMedia.applyDetailMediaToBody(body, { maxItems: 15 });
    if (!mediaApplied.ok) {
      return res.status(400).json({ message: mediaApplied.message });
    }
    const mediaBody = mediaApplied.body;
    const tagSpecies = heritageTypes.includes(bodyType)
      ? bodyType
      : String(req.body?.targetSpecies || 'horse');
    const videoId = req.body.cloudflareVideoId || id();
    // Ownership SSOT: session UID only — never trust client userId (overwrite).
    const ownerUserId = videoOwnership.resolveCreateVideoUserId(req.authUserId);
    const video = {
      id: videoId,
      ...mediaBody,
      location: normalizedLocation,
      city: normalizedLocation?.city || req.body.city || '',
      ...(heritageTypes.includes(bodyType) ? { species: bodyType } : {}),
      tags: heritageTB.sanitizeTags(mediaBody.tags, tagSpecies),
      badges: [],
      userId: ownerUserId,
      createdAt: new Date().toISOString(),
      likes: req.body.likes ?? 0,
      likedBy: req.body.likedBy ?? [],
      favorites: req.body.favorites ?? 0,
      favoritedBy: req.body.favoritedBy ?? [],
      views: req.body.views ?? 0,
      comments: req.body.comments ?? 0,
    };
    const attach = (model) => {
      try {
        require('../../../professional_entity_listings').autoAttachNewListing(model, {
          userId: ownerUserId,
          listingKind: 'video',
          listingId: videoId,
        });
      } catch (_) {
        /* non-fatal */
      }
    };
    if (domainStore) {
      await domainStore.withUnit(
        ['videos', 'professionalEntities', 'entityListingRelations', 'horses', 'services'],
        (local) => {
          local.videos.set(videoId, video);
          local.catalogItems = store.catalogItems;
          attach(local);
        },
        { lock: `video:${videoId}` },
      );
    } else {
      store.videos.set(videoId, video);
      attach(store);
      saveStore();
    }
    res.status(201).json(heritageTB.scrubItemTags(video));
    } catch (err) { next(err); }
  });

app.patch('/videos/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
    const result = await writeVideo(req.params.id, (existing) => {
    const id = req.params.id;
    const gate = videoOwnership.assertVideoOwner(req.authUserId, existing);
    if (!gate.ok) return { reject: { status: gate.status, body: { message: gate.message, code: gate.code } } };
    const picked = videoOwnership.pickOwnerEditablePatch(req.body || {});
    if (!picked.ok) return { reject: { status: picked.status, body: { message: picked.message, code: picked.code } } };
    const priceErr = videoOwnership.validatePrice(picked.patch.price);
    if (priceErr) return { reject: { status: 400, body: { message: priceErr, code: 'VIDEO_PRICE_INVALID' } } };

    if (picked.patch.location != null) {
      const locErr = validateVideoLocation({
        ...picked.patch,
        location: picked.patch.location,
        city: picked.patch.city || picked.patch.location?.city,
      });
      if (locErr) return { reject: { status: 400, body: { message: locErr, code: 'VIDEO_LOCATION_INVALID' } } };
      picked.patch.location = normalizeVideoLocation({
        ...picked.patch,
        location: picked.patch.location,
        city: picked.patch.city || picked.patch.location?.city,
      });
      if (picked.patch.location?.city) {
        picked.patch.city = picked.patch.location.city;
      }
    }

    // Soft-deleted videos cannot be republished via generic hidden:false alone.
    if (
      picked.patch.hidden === false &&
      String(existing.status || '') === 'removed'
    ) {
      return { reject: { status: 400, body: { message: 'لا يمكن إعادة نشر إعلان محذوف', code: 'VIDEO_REPUBLISH_DELETED' } } };
    }

    const body = heritageTB.applyClientListingFields(picked.patch, existing);
    const mediaApplied = detailMedia.applyDetailMediaToBody(body, { maxItems: 15 });
    if (!mediaApplied.ok) return { reject: { status: 400, body: { message: mediaApplied.message } } };
    const mediaBody = mediaApplied.body;
    const tagSpecies =
      mediaBody.species ||
      mediaBody.type ||
      existing.species ||
      existing.type ||
      'horse';
    const updated = {
      ...existing,
      ...mediaBody,
      id,
      userId: existing.userId,
      badges: Array.isArray(existing.badges) ? existing.badges : [],
      cloudflareVideoId: existing.cloudflareVideoId,
      hlsUrl: existing.hlsUrl,
      updatedAt: new Date().toISOString(),
    };
    if (Object.prototype.hasOwnProperty.call(mediaBody, 'detailMedia')) {
      updated.detailMedia = mediaBody.detailMedia;
    }
    updated.tags = heritageTB.sanitizeTags(updated.tags, tagSpecies);
    if (Array.isArray(updated.primaryImages)) {
      const imagesResult = storeOffer.sanitizePrimaryImages(updated.primaryImages);
      if (!imagesResult.ok) return { reject: { status: 400, body: { message: imagesResult.message } } };
      updated.primaryImages = imagesResult.images;
    }
    if (String(updated.offerChannel || '') === 'video_store') {
      const images = Array.isArray(updated.primaryImages) ? updated.primaryImages : [];
      const hlsOk = /^https:\/\//i.test(String(updated.hlsUrl || ''));
      if (images.length === 0 && !hlsOk) {
        return { reject: { status: 400, body: { message: 'العرض المنشور يحتاج وسيطًا رئيسيًا صالحًا' } } };
      }
    }
    storeOffer.syncCommercialFromVideo(store, updated, picked.patch);
    return updated;
    });
    if (result.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
    if (result.reject) return res.status(result.reject.status).json(result.reject.body);
    res.json(heritageTB.scrubItemTags(result.video));
    } catch (err) { next(err); }
  });

app.delete('/videos/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      const result = await writeVideo(req.params.id, (existing) => {
        const gate = videoOwnership.assertVideoOwner(req.authUserId, existing);
        if (!gate.ok) return { reject: { status: gate.status, body: { message: gate.message, code: gate.code } } };
        return videoOwnership.applySoftDelete(existing);
      });
      if (result.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
      if (result.reject) return res.status(result.reject.status).json(result.reject.body);
      res.json({ ok: true, video: heritageTB.scrubItemTags(result.video) });
    } catch (err) { next(err); }
  });

app.post('/videos/:id/replace-media', auth, requireSessionUser, async (req, res, next) => {
    try {
    const { id } = req.params;
    const loaded = domainStore ? await domainStore.getDoc('videos', id) : null;
    const existing = domainStore ? (loaded && loaded.payload) : store.videos.get(id);
    if (!existing) return res.status(404).json({ message: 'الفيديو غير موجود' });
    const gate = videoOwnership.assertVideoOwner(req.authUserId, existing);
    if (!gate.ok) {
      return res.status(gate.status).json({ message: gate.message, code: gate.code });
    }
    if (String(existing.status || '') === 'removed') {
      return res.status(400).json({
        message: 'لا يمكن استبدال وسائط إعلان محذوف',
        code: 'VIDEO_REPLACE_DELETED',
      });
    }

    const uid = String(req.body?.cloudflareVideoId || req.body?.uid || '').trim();
    if (!uid) {
      return res.status(400).json({
        message: 'معرّف الفيديو الجديد مطلوب',
        code: 'VIDEO_REPLACE_UID_REQUIRED',
      });
    }
    if (!cfAccountId() || !cfApiToken()) {
      return res.status(503).json({
        message: 'استبدال الوسائط يتطلب مزود التخزين. لم يُبدَّل الملف.',
        code: 'MEDIA_PROVIDER_UNCONFIGURED',
      });
    }

    let streamDetails = null;
    try {
      const accountId = cfAccountId();
      if (accountId && cfApiToken()) {
        const data = await cfFetchJson(
          `https://api.cloudflare.com/client/v4/accounts/${accountId}/stream/${uid}`,
          { method: 'GET' },
        );
        streamDetails = data.result || data;
      }
    } catch (e) {
      console.error('[videos/replace-media] stream lookup', e.message);
    }

    const validated = videoOwnership.validateReplaceMediaPayload(
      req.body || {},
      streamDetails,
    );
    if (!validated.ok) {
      return res.status(validated.status).json({
        message: validated.message,
        code: validated.code,
      });
    }

    const switched = await writeVideo(id, (current) => {
      const again = videoOwnership.assertVideoOwner(req.authUserId, current);
      if (!again.ok) return { reject: { status: again.status, body: { message: again.message, code: again.code } } };
      if (String(current.status || '') === 'removed') {
        return { reject: { status: 400, body: { message: 'لا يمكن استبدال وسائط إعلان محذوف', code: 'VIDEO_REPLACE_DELETED' } } };
      }
      return videoOwnership.applyMediaSwitch(current, validated.media);
    });
    if (switched.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
    if (switched.reject) return res.status(switched.reject.status).json(switched.reject.body);
    const updated = switched.video;
    console.log(
      '[videos/replace-media] switched',
      id,
      'old=',
      updated.previousCloudflareVideoId,
      'new=',
      updated.cloudflareVideoId,
      'cleanupQueue=',
      (updated.pendingCleanupCloudflareVideoIds || []).join(','),
    );
    res.json(heritageTB.scrubItemTags(updated));
    } catch (err) { next(err); }
  });

app.patch('/videos/:id/likes', auth, requireSessionUser, async (req, res, next) => {
    try {
      const { userId, isLiked } = req.body || {};
      if (userId != null && String(userId) !== '' && String(userId) !== req.authUserId) {
        return res.status(403).json({ message: 'لا يمكن تسجيل الإعجاب باسم مستخدم آخر' });
      }
      const actorId = req.authUserId;
      const result = await writeVideo(req.params.id, (video) => {
        const likedBy = Array.isArray(video.likedBy) ? video.likedBy.slice() : [];
        const hadLiked = likedBy.includes(actorId);
        if (isLiked && !hadLiked) {
          likedBy.push(actorId);
          video.likes = (video.likes || 0) + 1;
        } else if (!isLiked && hadLiked) {
          video.likedBy = likedBy.filter((u) => u !== actorId);
          video.likes = Math.max(0, (video.likes || 0) - 1);
          return video;
        }
        video.likedBy = likedBy;
        return video;
      });
      if (result.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
      res.json({ ok: true });
    } catch (err) { next(err); }
  });

app.patch('/videos/:id/favorites', auth, requireSessionUser, async (req, res, next) => {
    try {
      const { userId, isFavorite } = req.body || {};
      if (userId != null && String(userId) !== '' && String(userId) !== req.authUserId) {
        return res.status(403).json({ message: 'لا يمكن تسجيل المفضلة باسم مستخدم آخر' });
      }
      const actorId = req.authUserId;
      const result = await writeVideo(req.params.id, (video) => {
        const favoritedBy = Array.isArray(video.favoritedBy) ? video.favoritedBy.slice() : [];
        const hadFav = favoritedBy.includes(actorId);
        if (isFavorite && !hadFav) {
          favoritedBy.push(actorId);
          video.favorites = (video.favorites || 0) + 1;
        } else if (!isFavorite && hadFav) {
          video.favoritedBy = favoritedBy.filter((u) => u !== actorId);
          video.favorites = Math.max(0, (video.favorites || 0) - 1);
          return video;
        }
        video.favoritedBy = favoritedBy;
        return video;
      });
      if (result.missing) return res.status(404).json({ message: 'الفيديو غير موجود' });
      res.json({ ok: true });
    } catch (err) { next(err); }
  });
}

module.exports = { registerVideoRoutes };
