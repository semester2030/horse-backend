'use strict';

/**
 * Shared entity lookup. Both the entity module and the listings module
 * depend on this file, and neither depends on the other through it.
 */
const SLUG_MIN = 3;
const SLUG_MAX = 48;

const RESERVED_SLUGS = new Set([
  'me',
  'admin',
  'api',
  'www',
  'nomas',
  'null',
  'undefined',
  'create',
  'new',
  'edit',
  'settings',
  'official',
  'support',
  'help',
  'public',
  's',
]);

function ensurePeStore(store) {
  if (!store.professionalEntities) store.professionalEntities = new Map();
}

function normalizeSlug(raw) {
  let s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/_/g, '-')
    .replace(/[^a-z0-9\u0600-\u06ff-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  return s;
}

function findByOwner(store, userId) {
  ensurePeStore(store);
  return [...store.professionalEntities.values()].find(
    (e) => String(e.ownerUserId) === String(userId),
  );
}

function findBySlug(store, slug, { excludeId } = {}) {
  ensurePeStore(store);
  const n = normalizeSlug(slug);
  return [...store.professionalEntities.values()].find(
    (e) =>
      normalizeSlug(e.publicSlug) === n &&
      (!excludeId || String(e.id) !== String(excludeId)),
  );
}

function validateSlug(slug) {
  const s = normalizeSlug(slug);
  if (s.length < SLUG_MIN || s.length > SLUG_MAX) {
    return {
      ok: false,
      message: `المعرّف العام يجب أن يكون بين ${SLUG_MIN} و ${SLUG_MAX} حرفاً`,
      code: 'INVALID_SLUG',
    };
  }
  if (RESERVED_SLUGS.has(s)) {
    return {
      ok: false,
      message: 'هذا المعرّف العام محجوز',
      code: 'RESERVED_SLUG',
    };
  }
  return { ok: true, value: s };
}

module.exports = {
  SLUG_MIN,
  SLUG_MAX,
  RESERVED_SLUGS,
  ensurePeStore,
  normalizeSlug,
  findByOwner,
  findBySlug,
  validateSlug,
};
