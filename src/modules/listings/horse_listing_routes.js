'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerHorseListingRoutes(app, deps) {
  const { applyListWindow, auth, bookingOccupancy, detailMedia, domainStore, filterListingsForViewer, heritageTB, id, isSheepSpecies, rejectSheepPaused, requireSessionUser, roles, saveStore, sessionUserIdFromToken, setListWindowHeaders, store, stripSheepListings, validateSheepListing, viewerFromToken } = deps;
app.get('/horses', async (req, res, next) => {
    try {
    const { type, gender, city, minPrice, maxPrice, sortBy, species, ownerId, tag, badge } = req.query;
    const horseMap = domainStore ? await domainStore.readMap('horses') : store.horses;
    let list = [...horseMap.values()];
    // فئة المنصة: horse | camel | falcon — البيانات القديمة تُعامل كـ horse
    if (species) {
      list = list.filter((h) => (h.species || 'horse') === species);
    }
    if (ownerId) {
      const oid = String(ownerId);
      list = list.filter(
        (h) => String(h.ownerId || h.userId || '') === oid,
      );
    }
    if (type) list = list.filter(h => h.type === type);
    if (gender) list = list.filter(h => h.gender === gender);
    if (city) list = list.filter(h => h.city === city);
    if (tag) list = list.filter((h) => heritageTB.itemHasTag(h, tag));
    if (badge) list = list.filter((h) => heritageTB.itemHasBadge(h, badge));
    const num = (v) => (v == null ? null : Number(v));
    if (num(minPrice) != null) list = list.filter(h => Number(h.price) >= num(minPrice));
    if (num(maxPrice) != null) list = list.filter(h => Number(h.price) <= num(maxPrice));
    if (sortBy === 'price_asc') list.sort((a, b) => Number(a.price) - Number(b.price));
    if (sortBy === 'price_desc') list.sort((a, b) => Number(b.price) - Number(a.price));
    list = stripSheepListings(list);
    list = filterListingsForViewer(list, await viewerFromToken(req));
    const viewerId = await sessionUserIdFromToken(
      (req.headers.authorization || '').startsWith('Bearer ')
        ? req.headers.authorization.slice(7)
        : null,
    );
    list = list.filter((h) => {
      if (bookingOccupancy.isListingPubliclyVisible(h)) return true;
      const owner = String(h.sellerId || h.userId || h.ownerId || '');
      return viewerId && owner === viewerId;
    });
    const page = applyListWindow(list, req.listLimit, req.listOffset);
    setListWindowHeaders(res, page);
    res.json(page.items.map((h) => heritageTB.scrubItemTags(h)));
    } catch (err) {
      next(err);
    }
  });

app.get('/horses/:id', async (req, res, next) => {
    try {
      const row = domainStore ? await domainStore.getDoc('horses', req.params.id) : null;
      const h = domainStore ? (row && row.payload) : store.horses.get(req.params.id);
      if (!h) return res.status(404).json({ message: 'الخيل غير موجود' });
      res.json(heritageTB.scrubItemTags(h));
    } catch (err) {
      next(err);
    }
  });

app.post('/horses', auth, requireSessionUser, async (req, res, next) => {
    try {
    const species =
      req.body?.species ||
      req.body?.listingSpecies ||
      req.body?.applicableSpecies?.[0] ||
      'horse';
    const err = roles.assertListingCreate(req.authUser, species);
    if (err) return res.status(403).json({ message: err });
    if (isSheepSpecies(species) && rejectSheepPaused(res)) return;
    if (species === 'sheep') {
      const sheepErr = validateSheepListing(req.body);
      if (sheepErr) return res.status(400).json({ message: sheepErr });
    }
    const mediaApplied = detailMedia.applyDetailMediaToBody(req.body || {}, {
      maxItems: 15,
    });
    if (!mediaApplied.ok) {
      return res.status(400).json({ message: mediaApplied.message });
    }
    const body = heritageTB.applyClientListingFields(mediaApplied.body || {}, {});
    const horseId = id();
    const horse = {
      ...body,
      id: horseId,
      tags: heritageTB.sanitizeTags(body.tags, species),
      badges: [],
      species,
      listingStatus: bookingOccupancy.listingStatusOf(body) || 'available',
      userId: req.authUserId,
      sellerId: req.authUserId,
      createdAt: new Date().toISOString(),
    };
    if (domainStore) {
      await domainStore.withUnit(
        ['horses', 'professionalEntities', 'entityListingRelations'],
        (local) => {
          if (local.horses.has(horseId)) {
            const err = new Error('معرّف الإعلان موجود');
            err.status = 409;
            err.code = 'LISTING_ID_CONFLICT';
            throw err;
          }
          local.horses.set(horseId, horse);
          try {
            require('../../../professional_entity_listings').autoAttachNewListing(local, {
              userId: req.authUserId,
              listingKind: 'horse',
              listingId: horseId,
            });
          } catch (_) {
            /* الإعلان يبقى محفوظًا إن لم يوجد كيان مهني */
          }
        },
      );
      store.horses.set(horseId, horse);
    } else {
      store.horses.set(horseId, horse);
      try {
        require('../../../professional_entity_listings').autoAttachNewListing(store, {
          userId: req.authUserId,
          listingKind: 'horse',
          listingId: horseId,
        });
      } catch (_) {
        /* non-fatal */
      }
      saveStore();
    }
    res.status(201).json(heritageTB.scrubItemTags(horse));
    } catch (err) {
      next(err);
    }
  });

app.patch('/horses/:id', auth, requireSessionUser, async (req, res, next) => {
    const { id } = req.params;
    let expectedVersion = null;
    let existing;
    try {
      if (domainStore) {
        const row = await domainStore.getDoc('horses', id);
        existing = row && row.payload;
        expectedVersion = row && row.version;
      } else {
        existing = store.horses.get(id);
      }
    } catch (err) {
      return next(err);
    }
    if (!existing) return res.status(404).json({ message: 'الخيل غير موجود' });
    const ownerId = String(existing.sellerId || existing.userId || '');
    if (ownerId !== req.authUserId) {
      return res.status(403).json({ message: 'غير مصرح بتعديل هذا الإعلان' });
    }
    const mergedSpecies =
      req.body?.species || req.body?.listingSpecies || existing.species || 'horse';
    if (isSheepSpecies(mergedSpecies) && rejectSheepPaused(res)) return;
    if (mergedSpecies === 'sheep') {
      const sheepErr = validateSheepListing({ ...existing, ...req.body });
      if (sheepErr) return res.status(400).json({ message: sheepErr });
    }
    const mediaApplied = detailMedia.applyDetailMediaToBody(req.body || {}, {
      maxItems: 15,
    });
    if (!mediaApplied.ok) {
      return res.status(400).json({ message: mediaApplied.message });
    }
    const body = heritageTB.applyClientListingFields(
      mediaApplied.body || {},
      existing,
    );
    const nextListingStatus = body.listingStatus || body.status;
    if (
      nextListingStatus != null &&
      String(nextListingStatus) !== bookingOccupancy.listingStatusOf(existing)
    ) {
      const from = bookingOccupancy.listingStatusOf(existing);
      const to = String(nextListingStatus).trim().toLowerCase();
      if (!bookingOccupancy.canListingStatusTransition(from, to)) {
        return res.status(400).json({
          message: `انتقال حالة الإعلان غير مسموح من ${from} إلى ${to}`,
        });
      }
      body.listingStatus = to;
    }
    const updated = {
      ...existing,
      ...body,
      id,
      sellerId: existing.sellerId || existing.userId,
      userId: existing.userId || existing.sellerId,
      badges: Array.isArray(existing.badges) ? existing.badges : [],
      listingStatus:
        body.listingStatus || bookingOccupancy.listingStatusOf(existing),
      updatedAt: new Date().toISOString(),
    };
    updated.tags = heritageTB.sanitizeTags(updated.tags, mergedSpecies);
    if (req.body.stats && typeof req.body.stats === 'object') {
      updated.stats = { ...(existing.stats || {}), ...req.body.stats };
    }
    store.horses.set(id, updated);
    if (domainStore) {
      try {
        await domainStore.saveDoc('horses', id, updated, expectedVersion);
      } catch (err) {
        return next(err);
      }
    } else {
      saveStore();
    }
    res.json(heritageTB.scrubItemTags(updated));
  });
}

module.exports = { registerHorseListingRoutes };
