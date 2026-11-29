'use strict';

function createOrderPersistence(deps) {
  const { store, getCommerceStore, ensureCommerceHydrated, saveStore } = deps;

  async function mirrorCatalog(item) {
    const commerceStore = getCommerceStore();
    if (!commerceStore || !item) return;
    await ensureCommerceHydrated();
    await commerceStore.upsertCatalog(item);
  }

  async function removeCatalogMirror(id) {
    const commerceStore = getCommerceStore();
    if (!commerceStore) return;
    await ensureCommerceHydrated();
    await commerceStore.deleteCatalogItem(id);
  }

  function stockSnapshot() {
    const snap = new Map();
    for (const [itemId, product] of store.catalogItems.entries()) {
      snap.set(itemId, product ? product.stockQuantity : null);
    }
    return snap;
  }

  function stockDeltas(before) {
    const deltas = [];
    for (const [itemId, qty] of before.entries()) {
      const product = store.catalogItems.get(itemId);
      const after = product ? product.stockQuantity : qty;
      if (typeof after === 'number' && typeof qty === 'number' && after !== qty) {
        deltas.push({ id: itemId, delta: after - qty });
      }
    }
    return deltas;
  }

  async function persistOrder(order, deltas) {
    const commerceStore = getCommerceStore();
    if (commerceStore) {
      await ensureCommerceHydrated();
      await commerceStore.saveOrderAndStock(order, deltas || []);
    }
    saveStore();
  }

  return {
    mirrorCatalog,
    removeCatalogMirror,
    stockSnapshot,
    stockDeltas,
    persistOrder,
  };
}

module.exports = { createOrderPersistence };
