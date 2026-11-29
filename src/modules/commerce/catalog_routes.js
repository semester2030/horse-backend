'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerCatalogRoutes(app, deps) {
  const { auth, catalogMatchesSpecies, commerceStore, detailMedia, enrichCatalogItem, geoDiscoveryApi, id, identityStore, marketplaceCommerce, mirrorCatalog, parseSpeciesList, requireSessionUser, roles, saveStore, saveStoreAuxiliary, sessionUserIdFromToken, store, syncCatalogItemToPlaces, userRecord, viewerFromToken } = deps;
app.get('/catalog/items', auth, async (req, res, next) => {
    const category = req.query.category != null ? String(req.query.category).trim() : '';
    const species = req.query.species != null ? String(req.query.species).trim().toLowerCase() : '';
    const subCategory = req.query.subCategory != null ? String(req.query.subCategory).trim() : '';
    const sellerId = req.query.sellerId != null ? String(req.query.sellerId).trim() : '';
    const clientLat = parseFloat(req.query.lat);
    const clientLng = parseFloat(req.query.lng);
    const hasClientLoc = Number.isFinite(clientLat) && Number.isFinite(clientLng);
    const sort = String(req.query.sort || '');
    // بائع يدير منتجاته: يعيد النشطة والموقوفة؛ المتصفح يرى النشطة فقط.
    let sessionUserId = null;
    try {
      sessionUserId = await sessionUserIdFromToken(req.token);
    } catch (err) {
      return next(err);
    }
    const sellerManagingOwn =
      Boolean(sellerId) && Boolean(sessionUserId) && String(sellerId) === sessionUserId;

    let list;
    try {
      list = commerceStore ? await commerceStore.listCatalog() : [...store.catalogItems.values()];
    } catch (err) {
      return next(err);
    }
    if (!sellerManagingOwn) {
      list = list.filter((i) => (i.status || 'active') === 'active');
    }
    if (category) list = list.filter((i) => String(i.category || '') === category);
    if (species && species !== 'all') list = list.filter((i) => catalogMatchesSpecies(i, species));
    if (subCategory) {
      list = list.filter((i) => String(i.subCategory || '').includes(subCategory));
    }
    if (sellerId) list = list.filter((i) => String(i.sellerId || '') === sellerId);

    const identityOn = Boolean(identityStore);
    try {
    const sellers = new Map();
    for (const item of list) {
      const sid = String(item.sellerId || '');
      if (sid && !sellers.has(sid)) sellers.set(sid, await userRecord(sid));
    }
    list = list.map((i) =>
      enrichCatalogItem(
        i,
        hasClientLoc ? clientLat : null,
        hasClientLoc ? clientLng : null,
        sellers.get(String(i.sellerId || '')),
        identityOn,
      ),
    );

    if (hasClientLoc && (sort === 'distance' || !sort)) {
      list.sort((a, b) => (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999));
    } else {
      list.sort((a, b) => {
        const ta = a.createdAt ? new Date(a.createdAt).getTime() : 0;
        const tb = b.createdAt ? new Date(b.createdAt).getTime() : 0;
        return tb - ta;
      });
    }
    res.json(list);
    } catch (err) {
      return next(err);
    }
  });

app.get('/catalog/items/:id', async (req, res, next) => {
    const h = req.headers.authorization;
    const t = h && h.startsWith('Bearer ') ? h.slice(7) : null;
    if (t) req.token = t;

    let item;
    try {
      item = commerceStore
        ? await commerceStore.getCatalogItem(req.params.id)
        : store.catalogItems.get(req.params.id);
    } catch (err) {
      return next(err);
    }
    if (!item) {
      return res.status(404).json({ message: 'المنتج غير موجود', code: 'NOT_FOUND' });
    }
    const status = String(item.status || 'active');
    let viewer = null;
    try {
      viewer = await viewerFromToken(req);
    } catch (err) {
      return next(err);
    }
    const viewerId = viewer ? String(viewer.id || '') : '';
    const isOwner =
      Boolean(viewerId) && String(item.sellerId || '') === viewerId;
    if (status !== 'active' && !isOwner) {
      // Same opaque 404 as missing — do not leak paused inventory to strangers.
      return res.status(404).json({ message: 'المنتج غير موجود', code: 'NOT_FOUND' });
    }
    const clientLat = parseFloat(req.query.lat);
    const clientLng = parseFloat(req.query.lng);
    const hasClientLoc = Number.isFinite(clientLat) && Number.isFinite(clientLng);
    let seller = null;
    try {
      seller = await userRecord(item.sellerId);
    } catch (err) {
      return next(err);
    }
    res.json(
      enrichCatalogItem(item, hasClientLoc ? clientLat : null, hasClientLoc ? clientLng : null, seller, Boolean(identityStore)),
    );
  });

app.post('/catalog/items', auth, requireSessionUser, async (req, res, next) => {
    const body = req.body || {};
    const category = String(body.category || '').trim();
    if (category !== 'feed' && category !== 'supplies' && category !== 'equipment') {
      return res.status(400).json({ message: 'category يجب أن يكون feed أو supplies أو equipment' });
    }
    const roleErr = roles.assertCatalogCreate(req.authUser, category);
    if (roleErr) return res.status(403).json({ message: roleErr });
    const verifyErr = roles.assertMerchantVerified(req.authUser);
    if (verifyErr) return res.status(403).json({ message: verifyErr });
    if (!body.name || !String(body.name).trim()) {
      return res.status(400).json({ message: 'اسم المنتج مطلوب' });
    }
    const priced = marketplaceCommerce.quoteCatalogPrice(body.price, body.currency);
    if (!priced.ok) {
      return res.status(priced.status).json({ message: priced.message, code: priced.code });
    }
    const mediaApplied = detailMedia.applyDetailMediaToBody(body, { maxItems: 8 });
    if (!mediaApplied.ok) {
      return res.status(400).json({ message: mediaApplied.message });
    }
    const mediaBody = mediaApplied.body || body;
    const itemId = id();
    const item = {
      id: itemId,
      sellerId: req.authUserId,
      sellerRole: req.authUser.accountRole,
      category,
      applicableSpecies: parseSpeciesList(mediaBody.applicableSpecies).length
        ? parseSpeciesList(mediaBody.applicableSpecies)
        : ['horse'],
      subCategory: String(mediaBody.subCategory || '').trim(),
      name: String(mediaBody.name).trim(),
      description: String(mediaBody.description || '').trim(),
      images: Array.isArray(mediaBody.images) ? mediaBody.images.map(String) : [],
      ...(Array.isArray(mediaBody.detailMedia)
        ? { detailMedia: mediaBody.detailMedia }
        : {}),
      ...(mediaBody.videoUrl
        ? {
            videoId: mediaBody.videoId || '',
            videoUrl: mediaBody.videoUrl || '',
          }
        : {}),
      price: priced.price,
      currency: priced.currency,
      unit: String(body.unit || '').trim(),
      location: body.location && typeof body.location === 'object' ? body.location : {},
      contactPhone: body.contactPhone ? String(body.contactPhone) : '',
      contactWhatsapp: body.contactWhatsapp ? String(body.contactWhatsapp) : '',
      condition: body.condition ? String(body.condition) : 'new',
      inStock: body.inStock !== false,
      stockQuantity:
        category === 'supplies'
          ? marketplaceCommerce.normalizeStockQuantity(
              body.stockQuantity != null ? body.stockQuantity : 100,
            )
          : marketplaceCommerce.normalizeStockQuantity(body.stockQuantity),
      shopType:
        req.authUser.accountRole === roles.ACCOUNT_ROLES.vet_clinic && category === 'supplies'
          ? 'vet'
          : category,
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    marketplaceCommerce.syncInStockFlag(item);
    store.catalogItems.set(itemId, item);
    try {
      syncCatalogItemToPlaces(store, item);
      geoDiscoveryApi.bumpCache();
    } catch (_) {
      /* geo index best-effort */
    }
    try {
      await mirrorCatalog(item);
      if (commerceStore) saveStoreAuxiliary();
      else saveStore();
      res.status(201).json(item);
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerCatalogRoutes };
