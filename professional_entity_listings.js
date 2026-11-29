/**
 * PH-03 / PH-04 — Entity ⟷ Listing relation, scoped query, weekly collections,
 * private original-owner refs. Listing remains source of truth (no clones).
 */
'use strict';

const { findByOwner, findBySlug, validateSlug, ensurePeStore } = require('./src/modules/entities/entity_lookup');

const LISTING_KINDS = new Set([
  'video',
  'horse',
  'catalog',
  'service',
]);

const CONTENT_TYPES = new Set([
  'camel',
  'horse',
  'falcon',
  'store',
  'trailer',
  'equipment',
  'feed',
  'service',
  'all',
]);

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

function ensureRelationStore(store) {
  ensurePeStore(store);
  if (!store.entityListingRelations) store.entityListingRelations = new Map();
  if (!store.entityWeeklyCollections) store.entityWeeklyCollections = new Map();
}

function relationKey(entityId, listingKind, listingId) {
  return `${entityId}::${listingKind}::${listingId}`;
}

function listingOwnerId(kind, item) {
  if (!item) return '';
  if (kind === 'video') return String(item.userId || item.ownerId || '').trim();
  if (kind === 'horse') {
    return String(item.sellerId || item.userId || item.ownerId || '').trim();
  }
  if (kind === 'catalog') return String(item.sellerId || '').trim();
  if (kind === 'service') return String(item.providerId || item.userId || '').trim();
  return '';
}

function resolveListing(store, kind, listingId) {
  const id = String(listingId || '');
  if (kind === 'video') return store.videos?.get(id) || null;
  if (kind === 'horse') return store.horses?.get(id) || null;
  if (kind === 'catalog') return store.catalogItems?.get(id) || null;
  if (kind === 'service') return store.services?.get(id) || null;
  return null;
}

function contentTypeOf(kind, item) {
  if (kind === 'video') {
    const t = String(item?.type || item?.videoType || '').toLowerCase();
    if (t === 'camel') return 'camel';
    if (t === 'horse') return 'horse';
    if (t === 'falcon') return 'falcon';
    if (t === 'service' || item?.listingChannel === 'video_store') return 'store';
    return t || 'store';
  }
  if (kind === 'horse') {
    const sp = String(item?.species || '').toLowerCase();
    if (sp.includes('جمل') || sp.includes('camel') || sp === 'camels') return 'camel';
    if (sp.includes('صقر') || sp.includes('falcon')) return 'falcon';
    if (sp.includes('مقطور') || sp.includes('trailer')) return 'trailer';
    if (sp.includes('معد') || sp.includes('equipment')) return 'equipment';
    return 'horse';
  }
  if (kind === 'catalog') {
    const c = String(item?.category || '').toLowerCase();
    if (c === 'feed') return 'feed';
    if (c === 'equipment') return 'equipment';
    return 'store';
  }
  if (kind === 'service') return 'service';
  return 'all';
}

function isPubliclyListable(kind, item) {
  if (!item) return false;
  if (kind === 'video') {
    const st = String(item.status || 'active').toLowerCase();
    if (st === 'deleted' || st === 'removed') return false;
    if (item.listingChannel === 'video_store' && st === 'draft') return false;
    return st === 'active' || st === 'published' || !item.status;
  }
  if (kind === 'horse') {
    const st = String(item.listingStatus || item.status || 'active').toLowerCase();
    return !['deleted', 'removed', 'draft'].includes(st);
  }
  if (kind === 'catalog') {
    const st = String(item.status || 'active').toLowerCase();
    if (st === 'draft' || st === 'deleted') return false;
    return true;
  }
  if (kind === 'service') {
    const st = String(item.status || 'active').toLowerCase();
    return st !== 'deleted' && st !== 'inactive';
  }
  return true;
}

function createdAtOf(item) {
  return String(item?.createdAt || item?.updatedAt || '1970-01-01T00:00:00.000Z');
}

function encodeCursor(row) {
  return Buffer.from(
    JSON.stringify({ t: row.createdAt, i: row.listingId, k: row.listingKind }),
    'utf8',
  ).toString('base64url');
}

function decodeCursor(raw) {
  if (!raw) return null;
  try {
    const o = JSON.parse(Buffer.from(String(raw), 'base64url').toString('utf8'));
    if (!o || !o.t || !o.i || !o.k) return null;
    return o;
  } catch {
    return null;
  }
}

function compareRows(a, b) {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
  if (a.listingId !== b.listingId) return a.listingId < b.listingId ? 1 : -1;
  return a.listingKind < b.listingKind ? 1 : a.listingKind > b.listingKind ? -1 : 0;
}

function afterCursor(row, cursor) {
  if (!cursor) return true;
  if (row.createdAt < cursor.t) return true;
  if (row.createdAt > cursor.t) return false;
  if (row.listingId < cursor.i) return true;
  if (row.listingId > cursor.i) return false;
  return row.listingKind < cursor.k;
}

function publicListingCard(kind, item, relation) {
  const contentType = contentTypeOf(kind, item);
  const title =
    item.title ||
    item.name ||
    item.displayName ||
    item.breed ||
    `${contentType}`;
  const thumb =
    item.thumbnailUrl ||
    item.coverUrl ||
    (Array.isArray(item.images) && item.images[0]) ||
    item.imageUrl ||
    item.posterUrl ||
    '';
  const card = {
    listingKind: kind,
    listingId: String(item.id),
    contentType,
    title: String(title),
    thumbnailUrl: String(thumb || ''),
    createdAt: createdAtOf(item),
    status:
      item.listingStatus ||
      item.status ||
      (kind === 'catalog' ? (item.inStock === false ? 'unavailable' : 'active') : 'active'),
    price: item.price != null ? item.price : null,
    currency: item.currency || 'SAR',
    // never expose originalOwnerRef publicly
    relationAttachedAt: relation?.attachedAt || null,
  };
  // Immersive entity feed needs playback fields — same listing record, not a clone.
  if (kind === 'video') {
    card.id = String(item.id);
    card.userId = item.userId || item.ownerId || null;
    card.type = item.type || contentType;
    card.species = item.species || item.type || null;
    card.description = item.description || '';
    card.hlsUrl = item.hlsUrl || null;
    card.cloudflareVideoId = item.cloudflareVideoId || null;
    card.views = item.views ?? 0;
    card.likes = item.likes ?? 0;
    card.favorites = item.favorites ?? 0;
    card.comments = item.comments ?? 0;
    card.shares = item.shares ?? 0;
    card.city = item.city || null;
    card.location = item.location || null;
    card.gender = item.gender || null;
    card.age = item.age || null;
    card.breed = item.breed || null;
    card.tags = item.tags || [];
    card.badges = item.badges || [];
    card.images = item.images || [];
    card.listingChannel = item.listingChannel || null;
    card.catalogItemId = item.catalogItemId || null;
  }
  if (kind === 'catalog') {
    card.catalogItemId = String(item.id);
    card.inStock = item.inStock;
    card.stock = item.stock;
    card.availability = item.availability;
  }
  if (kind === 'service') {
    card.providerId = item.providerId || item.userId || null;
    card.serviceType = item.serviceType || item.type || null;
    card.lat = item.lat ?? item.location?.lat ?? null;
    card.lng = item.lng ?? item.location?.lng ?? null;
  }
  return card;
}

/** Public summary for general feed → entity entry (no private fields). */
function publishingEntityPublicSummary(store, listingKind, item) {
  ensureRelationStore(store);
  if (!item) return null;
  const ownerId = listingOwnerId(listingKind, item);
  let entity = null;
  const pe = item.publishingEntityId != null ? String(item.publishingEntityId) : '';
  if (pe) {
    entity = store.professionalEntities.get(pe) || null;
  } else if (ownerId) {
    entity = findByOwner(store, ownerId);
  }
  if (!entity) return null;
  if (String(entity.publicationStatus || '') !== 'active') return null;
  const key = relationKey(entity.id, listingKind, item.id);
  const rel = store.entityListingRelations.get(key);
  if (rel?.detached) return null;
  return {
    entityId: entity.id,
    publicSlug: entity.publicSlug,
    displayName: entity.displayName,
    logoUrl: entity.logoUrl || null,
  };
}

/** Collect entity-scoped rows: explicit relations + ownership inherit (publishingEntityId null/match). */
function collectEntityListingRows(store, entity, { contentType = 'all', forPublic = true } = {}) {
  ensureRelationStore(store);
  const entityId = String(entity.id);
  const ownerId = String(entity.ownerUserId);
  const rows = [];
  const seen = new Set();

  const push = (kind, item, relation) => {
    if (!item) return;
    if (forPublic && !isPubliclyListable(kind, item)) return;
    const ct = contentTypeOf(kind, item);
    if (contentType && contentType !== 'all' && ct !== contentType) return;
    const key = relationKey(entityId, kind, item.id);
    if (seen.has(key)) return;
    // Explicit detach tombstone
    if (relation && relation.detached === true) return;
    // publishingEntityId override: if set to another entity, skip inherit
    const pe = item.publishingEntityId != null ? String(item.publishingEntityId) : '';
    if (pe && pe !== entityId) return;
    seen.add(key);
    rows.push({
      listingKind: kind,
      listingId: String(item.id),
      contentType: ct,
      createdAt: createdAtOf(item),
      item,
      relation: relation || null,
    });
  };

  // Explicit relations first
  for (const rel of store.entityListingRelations.values()) {
    if (String(rel.entityId) !== entityId) continue;
    if (rel.detached) continue;
    const item = resolveListing(store, rel.listingKind, rel.listingId);
    push(rel.listingKind, item, rel);
  }

  // Inherit ownership for listings without conflicting publishingEntityId
  const inheritMaps = [
    ['video', store.videos],
    ['horse', store.horses],
    ['catalog', store.catalogItems],
    ['service', store.services],
  ];
  for (const [kind, map] of inheritMaps) {
    if (!map) continue;
    for (const item of map.values()) {
      if (listingOwnerId(kind, item) !== ownerId) continue;
      const pe = item.publishingEntityId != null ? String(item.publishingEntityId) : '';
      if (pe && pe !== entityId) continue;
      const key = relationKey(entityId, kind, item.id);
      const existing = store.entityListingRelations.get(key);
      if (existing?.detached) continue;
      push(kind, item, existing || null);
    }
  }

  rows.sort(compareRows);
  return rows;
}

function pageRows(rows, { cursor, limit }) {
  const limRaw = limit != null ? parseInt(limit, 10) : DEFAULT_LIMIT;
  const lim = Math.min(
    Math.max(Number.isFinite(limRaw) && limRaw > 0 ? limRaw : DEFAULT_LIMIT, 1),
    MAX_LIMIT,
  );
  const cur = decodeCursor(cursor);
  const filtered = cur ? rows.filter((r) => afterCursor(r, cur)) : rows;
  const slice = filtered.slice(0, lim);
  const hasMore = filtered.length > slice.length;
  const nextCursor =
    hasMore && slice.length
      ? encodeCursor(slice[slice.length - 1])
      : null;
  return { items: slice, nextCursor, hasMore, limit: lim };
}

function assertOwnerOfEntity(store, userId, entityId) {
  const entity = store.professionalEntities.get(String(entityId));
  if (!entity) {
    return { ok: false, status: 404, code: 'ENTITY_NOT_FOUND', message: 'الجهة غير موجودة' };
  }
  if (String(entity.ownerUserId) !== String(userId)) {
    return {
      ok: false,
      status: 403,
      code: 'ENTITY_FORBIDDEN',
      message: 'غير مصرح بإدارة هذه الجهة',
    };
  }
  return { ok: true, entity };
}

function attachListing(store, {
  entityId,
  listingKind,
  listingId,
  actorUserId,
  originalOwnerRef,
}) {
  ensureRelationStore(store);
  if (!LISTING_KINDS.has(listingKind)) {
    return { ok: false, status: 400, code: 'INVALID_LISTING_KIND', message: 'نوع السجل غير مدعوم' };
  }
  const authz = assertOwnerOfEntity(store, actorUserId, entityId);
  if (!authz.ok) return authz;
  const item = resolveListing(store, listingKind, listingId);
  if (!item) {
    return { ok: false, status: 404, code: 'LISTING_NOT_FOUND', message: 'المعروض غير موجود' };
  }
  if (listingOwnerId(listingKind, item) !== String(actorUserId)) {
    return {
      ok: false,
      status: 403,
      code: 'LISTING_NOT_OWNED',
      message: 'لا تملك هذا المعروض',
    };
  }
  const key = relationKey(entityId, listingKind, listingId);
  const existing = store.entityListingRelations.get(key);
  if (existing && !existing.detached) {
    // idempotent
    if (originalOwnerRef !== undefined) {
      existing.originalOwnerRef = sanitizeOriginalOwnerRef(originalOwnerRef);
      existing.updatedAt = new Date().toISOString();
      store.entityListingRelations.set(key, existing);
    }
    item.publishingEntityId = String(entityId);
    return { ok: true, relation: existing, created: false };
  }
  const now = new Date().toISOString();
  const relation = {
    id: key,
    entityId: String(entityId),
    listingKind,
    listingId: String(listingId),
    attachedAt: existing?.attachedAt || now,
    attachedBy: String(actorUserId),
    updatedAt: now,
    detached: false,
    originalOwnerRef: sanitizeOriginalOwnerRef(
      originalOwnerRef !== undefined ? originalOwnerRef : existing?.originalOwnerRef,
    ),
    version: Number(existing?.version || 0) + 1,
  };
  store.entityListingRelations.set(key, relation);
  item.publishingEntityId = String(entityId);
  return { ok: true, relation, created: !existing };
}

function detachListing(store, { entityId, listingKind, listingId, actorUserId }) {
  ensureRelationStore(store);
  const authz = assertOwnerOfEntity(store, actorUserId, entityId);
  if (!authz.ok) return authz;
  const item = resolveListing(store, listingKind, listingId);
  const key = relationKey(entityId, listingKind, listingId);
  const existing = store.entityListingRelations.get(key);
  const now = new Date().toISOString();
  const relation = {
    id: key,
    entityId: String(entityId),
    listingKind,
    listingId: String(listingId),
    attachedAt: existing?.attachedAt || now,
    attachedBy: existing?.attachedBy || String(actorUserId),
    updatedAt: now,
    detached: true,
    detachedAt: now,
    detachedBy: String(actorUserId),
    originalOwnerRef: existing?.originalOwnerRef || null,
    version: Number(existing?.version || 0) + 1,
  };
  store.entityListingRelations.set(key, relation);
  if (item && String(item.publishingEntityId || '') === String(entityId)) {
    item.publishingEntityId = null;
  }
  // Listing itself preserved
  return { ok: true, relation, listingStillExists: Boolean(item) };
}

function sanitizeOriginalOwnerRef(raw) {
  if (raw == null) return null;
  if (typeof raw !== 'object') return null;
  const displayLabel = String(raw.displayLabel || raw.label || '')
    .trim()
    .slice(0, 120);
  const internalNotes = String(raw.internalNotes || raw.notes || '')
    .trim()
    .slice(0, 500);
  if (!displayLabel && !internalNotes) return null;
  return {
    displayLabel: displayLabel || undefined,
    internalNotes: internalNotes || undefined,
  };
}

/** Auto-attach newly created owned listing when owner has a PE (server-side). */
function autoAttachNewListing(store, { userId, listingKind, listingId }) {
  ensureRelationStore(store);
  const entity = findByOwner(store, userId);
  if (!entity) return { attached: false, reason: 'NO_ENTITY' };
  const result = attachListing(store, {
    entityId: entity.id,
    listingKind,
    listingId,
    actorUserId: userId,
  });
  return { attached: Boolean(result.ok), result };
}

function classifyLegacyForOwner(store, userId) {
  ensureRelationStore(store);
  const entity = findByOwner(store, userId);
  const out = { SAFE_AUTO_LINK: [], AMBIGUOUS: [], UNLINKABLE: [], ALREADY_LINKED: [] };
  if (!entity) return out;
  const entityId = String(entity.id);
  const maps = [
    ['video', store.videos],
    ['horse', store.horses],
    ['catalog', store.catalogItems],
    ['service', store.services],
  ];
  for (const [kind, map] of maps) {
    if (!map) continue;
    for (const item of map.values()) {
      if (listingOwnerId(kind, item) !== String(userId)) continue;
      const key = relationKey(entityId, kind, item.id);
      const rel = store.entityListingRelations.get(key);
      if (rel && !rel.detached) {
        out.ALREADY_LINKED.push({ listingKind: kind, listingId: item.id });
        continue;
      }
      const pe = item.publishingEntityId != null ? String(item.publishingEntityId) : '';
      if (pe && pe !== entityId) {
        out.AMBIGUOUS.push({
          listingKind: kind,
          listingId: item.id,
          reason: 'OTHER_ENTITY',
        });
        continue;
      }
      out.SAFE_AUTO_LINK.push({ listingKind: kind, listingId: item.id });
    }
  }
  return out;
}

function activeWeeklyCollections(store, entityId, { now = new Date() } = {}) {
  ensureRelationStore(store);
  const eid = String(entityId);
  const list = [];
  for (const c of store.entityWeeklyCollections.values()) {
    if (String(c.entityId) !== eid) continue;
    if (String(c.status || 'active') !== 'active') continue;
    const start = c.startAt ? new Date(c.startAt) : null;
    const end = c.endAt ? new Date(c.endAt) : null;
    if (start && now < start) continue;
    if (end && now > end) continue;
    list.push(c);
  }
  return list;
}

function registerEntityListingRoutes(app, { store, saveStore, id, auth, requireSessionUser, domainStore }) {
  ensureRelationStore(store);
  const GRAPH = ['professionalEntities', 'entityListingRelations', 'entityWeeklyCollections', 'horses', 'videos', 'services'];
  function decorate(model) {
    ensureRelationStore(model);
    if (!model.catalogItems) model.catalogItems = store.catalogItems;
    return model;
  }
  async function viewStore() {
    if (!domainStore) return store;
    const model = {};
    for (const key of GRAPH) model[key] = await domainStore.readMap(key);
    return decorate(model);
  }
  async function commitGraph(lock, fn) {
    if (!domainStore) {
      const result = await fn(store);
      if (!(result && result.persist === false)) saveStore();
      return result;
    }
    return domainStore.withUnit(GRAPH, (local) => fn(decorate(local)), { lock });
  }

  /** Public entity listings — server-scoped */
  app.get('/professional-entities/public/:slug/listings', async (req, res, next) => {
    try {
    const slugCheck = validateSlug(req.params.slug);
    if (!slugCheck.ok) {
      return res.status(400).json({ message: slugCheck.message, code: slugCheck.code });
    }
    const model = await viewStore();
    const entity = findBySlug(model, slugCheck.value);
    const status = entity?.publicationStatus || 'draft';
    if (!entity || status === 'draft') {
      return res.status(404).json({
        message: 'المعرض غير موجود',
        code: 'ENTITY_PUBLIC_NOT_FOUND',
      });
    }
    if (status === 'paused') {
      return res.status(403).json({
        message: 'هذا المعرض غير متاح حاليًا',
        code: 'ENTITY_PAUSED',
      });
    }
    let contentType = String(req.query.type || req.query.contentType || 'all')
      .trim()
      .toLowerCase();
    if (!CONTENT_TYPES.has(contentType)) contentType = 'all';
    const rows = collectEntityListingRows(model, entity, {
      contentType,
      forPublic: true,
    });
    const page = pageRows(rows, {
      cursor: req.query.cursor,
      limit: req.query.limit,
    });
    const availableTypes = [
      ...new Set(
        collectEntityListingRows(model, entity, { contentType: 'all', forPublic: true }).map(
          (r) => r.contentType,
        ),
      ),
    ].sort();
    res.set('Cache-Control', 'private, max-age=30');
    return res.json({
      entityId: entity.id,
      publicSlug: entity.publicSlug,
      contentType,
      availableTypes,
      listings: page.items.map((r) => publicListingCard(r.listingKind, r.item, r.relation)),
      nextCursor: page.nextCursor,
      hasMore: page.hasMore,
      limit: page.limit,
      // query identity for clients
      queryKey: {
        entityId: entity.id,
        contentType,
        sort: 'createdAt_desc_id_desc',
      },
    });
    } catch (err) { next(err); }
  });

  /** Owner management list (includes private originalOwnerRef + detached filter) */
  app.get(
    '/professional-entities/me/listings',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({
          message: 'لا توجد جهة مهنية لهذا الحساب',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      let contentType = String(req.query.type || 'all').trim().toLowerCase();
      if (!CONTENT_TYPES.has(contentType)) contentType = 'all';
      const includeDetached = String(req.query.includeDetached || '') === '1';
      const rows = collectEntityListingRows(model, entity, {
        contentType,
        forPublic: false,
      });
      const legacy = classifyLegacyForOwner(model, req.authUserId);
      const page = pageRows(rows, {
        cursor: req.query.cursor,
        limit: req.query.limit,
      });
      const counts = {
        total: rows.length,
        byType: {},
      };
      for (const r of rows) {
        counts.byType[r.contentType] = (counts.byType[r.contentType] || 0) + 1;
      }
      return res.json({
        entityId: entity.id,
        counts,
        unlinkedSafe: legacy.SAFE_AUTO_LINK,
        unlinkedAmbiguous: legacy.AMBIGUOUS,
        listings: page.items.map((r) => {
          const card = publicListingCard(r.listingKind, r.item, r.relation);
          return {
            ...card,
            originalOwnerRef: r.relation?.originalOwnerRef || null,
            onBehalf: Boolean(r.relation?.originalOwnerRef?.displayLabel),
            publishingEntityId: r.item.publishingEntityId || entity.id,
          };
        }),
        nextCursor: page.nextCursor,
        hasMore: page.hasMore,
        limit: page.limit,
        includeDetached,
        queryKey: {
          entityId: entity.id,
          contentType,
          scope: 'owner',
        },
      });
      } catch (err) { next(err); }
    },
  );

  app.post(
    '/professional-entities/me/listings/attach',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({
          message: 'لا توجد جهة مهنية لهذا الحساب',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      const listingKind = String(req.body?.listingKind || '').trim();
      const listingId = String(req.body?.listingId || '').trim();
      const outcome = await commitGraph(`entity:${entity.id}`, (local) => {
        const result = attachListing(local, {
          entityId: entity.id,
          listingKind,
          listingId,
          actorUserId: req.authUserId,
          originalOwnerRef: req.body?.originalOwnerRef,
        });
        if (!result.ok) return { persist: false, result };
        return { result };
      });
      if (!outcome.result.ok) {
        return res.status(outcome.result.status).json({
          message: outcome.result.message,
          code: outcome.result.code,
        });
      }
      const result = outcome.result;
      return res.json({
        ok: true,
        created: result.created,
        relation: {
          entityId: result.relation.entityId,
          listingKind: result.relation.listingKind,
          listingId: result.relation.listingId,
          attachedAt: result.relation.attachedAt,
          version: result.relation.version,
          originalOwnerRef: result.relation.originalOwnerRef,
        },
      });
      } catch (err) { next(err); }
    },
  );

  app.post(
    '/professional-entities/me/listings/detach',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({
          message: 'لا توجد جهة مهنية لهذا الحساب',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      const outcome = await commitGraph(`entity:${entity.id}`, (local) => {
        const result = detachListing(local, {
          entityId: entity.id,
          listingKind: String(req.body?.listingKind || '').trim(),
          listingId: String(req.body?.listingId || '').trim(),
          actorUserId: req.authUserId,
        });
        if (!result.ok) return { persist: false, result };
        return { result };
      });
      if (!outcome.result.ok) {
        return res.status(outcome.result.status).json({
          message: outcome.result.message,
          code: outcome.result.code,
        });
      }
      const result = outcome.result;
      return res.json({
        ok: true,
        listingStillExists: result.listingStillExists,
        relation: {
          entityId: result.relation.entityId,
          listingKind: result.relation.listingKind,
          listingId: result.relation.listingId,
          detached: true,
        },
      });
      } catch (err) { next(err); }
    },
  );

  app.patch(
    '/professional-entities/me/listings/original-owner',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({
          message: 'لا توجد جهة مهنية لهذا الحساب',
          code: 'ENTITY_NOT_FOUND',
        });
      }
      const listingKind = String(req.body?.listingKind || '').trim();
      const listingId = String(req.body?.listingId || '').trim();
      if (domainStore && process.env.DOMAIN_FLUSH_WAIT === '1' && process.env.DOMAIN_FLUSH_BARRIER) {
        const fs = require('fs');
        const file = process.env.DOMAIN_FLUSH_BARRIER;
        fs.writeFileSync(file, 'waiting');
        const started = Date.now();
        const gate = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('go')) {
          if (Date.now() - started > 8000) break;
          Atomics.wait(gate, 0, 0, 20);
        }
      }
      const outcome = await commitGraph(`entity:${entity.id}`, (local) => {
        const authz = assertOwnerOfEntity(local, req.authUserId, entity.id);
        if (!authz.ok) return { persist: false, error: authz };
        const key = relationKey(authz.entity.id, listingKind, listingId);
        let rel = local.entityListingRelations.get(key);
        if (!rel || rel.detached) {
          const att = attachListing(local, {
            entityId: entity.id,
            listingKind,
            listingId,
            actorUserId: req.authUserId,
            originalOwnerRef: req.body?.originalOwnerRef,
          });
          if (!att.ok) return { persist: false, error: att };
          return { originalOwnerRef: att.relation.originalOwnerRef };
        }
        rel = { ...rel, originalOwnerRef: sanitizeOriginalOwnerRef(req.body?.originalOwnerRef), updatedAt: new Date().toISOString(), version: Number(rel.version || 1) + 1 };
        local.entityListingRelations.set(key, rel);
        return { originalOwnerRef: rel.originalOwnerRef };
      });
      if (outcome.error) return res.status(outcome.error.status).json({ message: outcome.error.message, code: outcome.error.code });
      return res.json({ ok: true, originalOwnerRef: outcome.originalOwnerRef });
      } catch (err) { next(err); }
    },
  );

  /** Weekly collections — owner CRUD */
  app.get(
    '/professional-entities/me/weekly-collections',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({ code: 'ENTITY_NOT_FOUND', message: 'لا توجد جهة' });
      }
      const list = [...model.entityWeeklyCollections.values()].filter(
        (c) => String(c.entityId) === String(entity.id),
      );
      return res.json({ collections: list });
      } catch (err) { next(err); }
    },
  );

  app.post(
    '/professional-entities/me/weekly-collections',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({ code: 'ENTITY_NOT_FOUND', message: 'لا توجد جهة' });
      }
      const title = String(req.body?.title || 'عروض هذا الأسبوع').trim().slice(0, 80);
      const now = new Date();
      const startAt = req.body?.startAt || now.toISOString();
      const endAt =
        req.body?.endAt ||
        new Date(now.getTime() + 7 * 24 * 3600 * 1000).toISOString();
      const col = {
        id: id(),
        entityId: entity.id,
        title,
        listingRefs: [], // [{listingKind, listingId}]
        startAt,
        endAt,
        timezone: 'Asia/Riyadh',
        status: 'active',
        version: 1,
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
      };
      if (domainStore && process.env.DOMAIN_FLUSH_WAIT === '1' && process.env.DOMAIN_FLUSH_BARRIER) {
        const fs = require('fs');
        const file = process.env.DOMAIN_FLUSH_BARRIER;
        fs.writeFileSync(file, 'waiting');
        const started = Date.now();
        const gate = new Int32Array(new SharedArrayBuffer(4));
        while (!fs.existsSync(file) || !fs.readFileSync(file, 'utf8').includes('go')) {
          if (Date.now() - started > 8000) break;
          Atomics.wait(gate, 0, 0, 20);
        }
      }
      const saved = await commitGraph(`entity:${entity.id}`, (local) => {
        const authz = assertOwnerOfEntity(local, req.authUserId, entity.id);
        if (!authz.ok) return { persist: false, forbidden: authz };
        const row = { ...col, entityId: authz.entity.id };
        local.entityWeeklyCollections.set(row.id, row);
        return { collection: row };
      });
      if (saved.forbidden) {
        return res.status(saved.forbidden.status).json({ message: saved.forbidden.message, code: saved.forbidden.code });
      }
      return res.status(201).json({ collection: saved.collection });
      } catch (err) { next(err); }
    },
  );

  app.post(
    '/professional-entities/me/weekly-collections/:collectionId/items',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({ code: 'ENTITY_NOT_FOUND', message: 'لا توجد جهة' });
      }
      const listingKind = String(req.body?.listingKind || '').trim();
      const listingId = String(req.body?.listingId || '').trim();
      const rows = collectEntityListingRows(model, entity, { forPublic: false });
      const owned = rows.some(
        (r) => r.listingKind === listingKind && r.listingId === listingId,
      );
      if (!owned) {
        return res.status(403).json({
          code: 'LISTING_NOT_IN_ENTITY',
          message: 'المعروض ليس ضمن جهتك',
        });
      }
      const saved = await commitGraph(`entity:${entity.id}`, (local) => {
        const authz = assertOwnerOfEntity(local, req.authUserId, entity.id);
        if (!authz.ok) return { persist: false, forbidden: authz };
        const current = local.entityWeeklyCollections.get(String(req.params.collectionId));
        if (!current || String(current.entityId) !== String(authz.entity.id)) return { persist: false, missing: true };
        const refs = Array.isArray(current.listingRefs) ? current.listingRefs.slice() : [];
        const exists = refs.some((r) => r.listingKind === listingKind && r.listingId === listingId);
        if (!exists) refs.push({ listingKind, listingId });
        const next = { ...current, listingRefs: refs, updatedAt: new Date().toISOString(), version: Number(current.version || 1) + 1 };
        local.entityWeeklyCollections.set(next.id, next);
        return { collection: next, created: !exists };
      });
      if (saved.forbidden) return res.status(saved.forbidden.status).json({ message: saved.forbidden.message, code: saved.forbidden.code });
      if (saved.missing) return res.status(404).json({ code: 'COLLECTION_NOT_FOUND', message: 'المجموعة غير موجودة' });
      return res.json({ collection: saved.collection, created: saved.created });
      } catch (err) { next(err); }
    },
  );

  app.post(
    '/professional-entities/me/weekly-collections/:collectionId/items/remove',
    auth,
    requireSessionUser,
    async (req, res, next) => {
      try {
      const model = await viewStore();
      const entity = findByOwner(model, req.authUserId);
      if (!entity) {
        return res.status(404).json({ code: 'ENTITY_NOT_FOUND', message: 'لا توجد جهة' });
      }
      const listingKind = String(req.body?.listingKind || '').trim();
      const listingId = String(req.body?.listingId || '').trim();
      const saved = await commitGraph(`entity:${entity.id}`, (local) => {
        const authz = assertOwnerOfEntity(local, req.authUserId, entity.id);
        if (!authz.ok) return { persist: false, forbidden: authz };
        const current = local.entityWeeklyCollections.get(String(req.params.collectionId));
        if (!current || String(current.entityId) !== String(authz.entity.id)) return { persist: false, missing: true };
        const before = (current.listingRefs || []).length;
        const refs = (current.listingRefs || []).filter((r) => !(r.listingKind === listingKind && r.listingId === listingId));
        const next = { ...current, listingRefs: refs, updatedAt: new Date().toISOString(), version: Number(current.version || 1) + 1 };
        local.entityWeeklyCollections.set(next.id, next);
        return { collection: next, removed: before !== refs.length, listingStillExists: Boolean(resolveListing(local, listingKind, listingId)) };
      });
      if (saved.forbidden) return res.status(saved.forbidden.status).json({ message: saved.forbidden.message, code: saved.forbidden.code });
      if (saved.missing) return res.status(404).json({ code: 'COLLECTION_NOT_FOUND', message: 'المجموعة غير موجودة' });
      return res.json({
        collection: saved.collection,
        removed: saved.removed,
        listingStillExists: saved.listingStillExists,
      });
      } catch (err) { next(err); }
    },
  );

  /** Public weekly section (refs only — clients load listing cards via scoped API) */
  app.get('/professional-entities/public/:slug/weekly', async (req, res, next) => {
    try {
    const slugCheck = validateSlug(req.params.slug);
    if (!slugCheck.ok) {
      return res.status(400).json({ message: slugCheck.message, code: slugCheck.code });
    }
    const model = await viewStore();
    const entity = findBySlug(model, slugCheck.value);
    const status = entity?.publicationStatus || 'draft';
    if (!entity || status !== 'active') {
      return res.status(404).json({
        message: 'المعرض غير موجود',
        code: 'ENTITY_PUBLIC_NOT_FOUND',
      });
    }
    const cols = activeWeeklyCollections(model, entity.id).map((c) => ({
      id: c.id,
      title: c.title,
      listingRefs: c.listingRefs || [],
      startAt: c.startAt,
      endAt: c.endAt,
      timezone: c.timezone || 'Asia/Riyadh',
    }));
    return res.json({ entityId: entity.id, collections: cols });
    } catch (err) { next(err); }
  });
}

module.exports = {
  registerEntityListingRoutes,
  ensureRelationStore,
  attachListing,
  detachListing,
  autoAttachNewListing,
  collectEntityListingRows,
  classifyLegacyForOwner,
  publishingEntityPublicSummary,
  publicListingCard,
  pageRows,
  encodeCursor,
  decodeCursor,
  LISTING_KINDS: [...LISTING_KINDS],
  CONTENT_TYPES: [...CONTENT_TYPES],
  DEFAULT_LIMIT,
  MAX_LIMIT,
  relationKey,
  listingOwnerId,
  contentTypeOf,
  sanitizeOriginalOwnerRef,
  activeWeeklyCollections,
};
