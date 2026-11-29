'use strict';

async function putDoc(domainStore, key, id, payload) {
  const existing = await domainStore.getDoc(key, id);
  if (existing) return domainStore.saveDoc(key, id, payload, existing.version);
  return domainStore.saveDoc(key, id, payload, null);
}

function stockQuantity(value) {
  if (value == null || value === '') return null;
  const qty = Number(value);
  if (!Number.isInteger(qty) || qty < 0) {
    const err = new Error('كمية المخزون غير صالحة');
    err.status = 400;
    err.code = 'INVALID_STOCK';
    throw err;
  }
  return qty;
}

function mergeServiceProducts(current, incoming) {
  if (!Array.isArray(incoming)) return current;
  const previous = new Map((Array.isArray(current) ? current : []).map((item) => [String(item.id), item]));
  return incoming.map((item) => {
    const prior = previous.get(String(item && item.id));
    const requested = item && Object.prototype.hasOwnProperty.call(item, 'availableQuantity')
      ? stockQuantity(item.availableQuantity)
      : null;
    if (!prior) return item;
    const next = { ...prior, ...item };
    next.availableQuantity = requested == null ? prior.availableQuantity : requested;
    return next;
  });
}

async function editDoc(domainStore, key, id, mutate, options) {
  return domainStore.withUnit([key], (local) => {
    const map = local[key];
    const current = map.get(String(id)) || null;
    const next = mutate(current);
    if (next === undefined) return { value: current };
    if (next === null) {
      if (current) map.delete(String(id));
      return { value: null, deleted: Boolean(current) };
    }
    const stored = { ...next, id: String(next.id || id) };
    map.set(stored.id, stored);
    return { value: stored };
  }, options || {});
}

async function dropDoc(domainStore, key, id) {
  const existing = await domainStore.getDoc(key, id);
  if (!existing) return false;
  await domainStore.deleteDoc(key, id, existing.version);
  return true;
}

module.exports = { putDoc, dropDoc, editDoc, mergeServiceProducts };
