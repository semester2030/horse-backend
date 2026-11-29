'use strict';

/**
 * HTTP routes extracted from createApp. Behavior is the previous handler body.
 * Dependencies are the createApp bindings this block closes over.
 */
function registerCatalogMutationRoutes(app, deps) {
  const { auth, catalogPatchFromBody, commerceStore, detailMedia, geoDiscoveryApi, id, marketplaceCommerce, mirrorCatalog, removeCatalogItemPlace, removeCatalogMirror, requireSessionUser, saveStore, saveStoreAuxiliary, store, syncCatalogPlaces } = deps;
app.patch('/catalog/items/:id', auth, requireSessionUser, async (req, res, next) => {
    const { id } = req.params;
    if (commerceStore) {
      try {
        const body = req.body || {};
        const mediaApplied = detailMedia.applyDetailMediaToBody(body, { maxItems: 8 });
        if (!mediaApplied.ok) {
          return res.status(400).json({ message: mediaApplied.message });
        }
        const mediaBody = mediaApplied.body || body;
        const patch = catalogPatchFromBody(mediaBody, body);
        const result = await commerceStore.updateCatalog({
          id,
          sellerId: req.authUserId,
          patch,
        });
        if (!result.ok) {
          return res.status(result.status).json({ message: result.message, code: result.code });
        }
        store.catalogItems.set(id, result.item);
        syncCatalogPlaces(result.item);
        saveStoreAuxiliary();
        return res.json(result.item);
      } catch (err) {
        return next(err);
      }
    }
    const existing = store.catalogItems.get(id);
    if (!existing) return res.status(404).json({ message: 'المنتج غير موجود' });
    if (String(existing.sellerId || '') !== req.authUserId) {
      return res.status(403).json({ message: 'غير مصرح بتعديل هذا المنتج' });
    }
    const body = req.body || {};
    const mediaApplied = detailMedia.applyDetailMediaToBody(body, { maxItems: 8 });
    if (!mediaApplied.ok) {
      return res.status(400).json({ message: mediaApplied.message });
    }
    const mediaBody = mediaApplied.body || body;
    const applied = marketplaceCommerce.applyCatalogFieldPatch(
      existing,
      catalogPatchFromBody(mediaBody, body),
    );
    if (!applied.ok) {
      return res.status(applied.status || 400).json({ message: applied.message, code: applied.code });
    }
    const updated = applied.product;
    updated.id = id;
    updated.sellerId = existing.sellerId;
    updated.category = existing.category;
    store.catalogItems.set(id, updated);
    syncCatalogPlaces(updated);
    try {
      await mirrorCatalog(updated);
      saveStore();
      res.json(updated);
    } catch (err) {
      next(err);
    }
  });

app.delete('/catalog/items/:id', auth, requireSessionUser, async (req, res, next) => {
    const { id } = req.params;
    const existing = store.catalogItems.get(id);
    if (!existing) return res.status(404).json({ message: 'المنتج غير موجود' });
    if (String(existing.sellerId || '') !== req.authUserId) {
      return res.status(403).json({ message: 'غير مصرح بحذف هذا المنتج' });
    }
    store.catalogItems.delete(id);
    try {
      removeCatalogItemPlace(store, id);
      geoDiscoveryApi.bumpCache();
    } catch (_) {
      /* ignore */
    }
    try {
      await removeCatalogMirror(id);
      if (commerceStore) saveStoreAuxiliary();
      else saveStore();
      res.status(200).json({ ok: true });
    } catch (err) {
      next(err);
    }
  });
}

module.exports = { registerCatalogMutationRoutes };
