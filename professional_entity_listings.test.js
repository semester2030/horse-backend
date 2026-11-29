/**
 * PH-03 / PH-04 — entity listings relation, isolation, pagination, weekly, privacy
 */
'use strict';

const assert = require('assert');
const express = require('express');
const {
  createProfessionalEntityApi,
  findByOwner,
} = require('./professional_entity');
const {
  attachListing,
  detachListing,
  collectEntityListingRows,
  pageRows,
  classifyLegacyForOwner,
  sanitizeOriginalOwnerRef,
  autoAttachNewListing,
} = require('./professional_entity_listings');

function makeIdFactory() {
  let n = 1;
  return () => `id-${n++}`;
}

function buildApp() {
  const store = {
    users: new Map([
      ['user-a', { id: 'user-a', phone: '+966500000001', name: 'A' }],
      ['user-b', { id: 'user-b', phone: '+966500000002', name: 'B' }],
    ]),
    professionalEntities: new Map(),
    entityListingRelations: new Map(),
    entityWeeklyCollections: new Map(),
    videos: new Map(),
    horses: new Map(),
    catalogItems: new Map(),
    services: new Map(),
    imageAssets: new Map(),
    accessTokens: new Map([
      ['tok-a', { userId: 'user-a' }],
      ['tok-b', { userId: 'user-b' }],
    ]),
  };
  let saved = 0;
  const saveStore = () => {
    saved += 1;
  };
  const id = makeIdFactory();
  const auth = (req, res, next) => {
    const h = req.headers.authorization || '';
    const t = h.replace(/^Bearer\s+/i, '');
    const sess = store.accessTokens.get(t);
    if (!sess) return res.status(401).json({ message: 'unauthorized' });
    req.authUserId = sess.userId;
    next();
  };
  const requireSessionUser = (req, res, next) => next();
  const app = express();
  app.use(express.json());
  createProfessionalEntityApi({
    store,
    saveStore,
    id,
    auth,
    requireSessionUser,
  }).registerAppRoutes(app);

  // seed entities
  const now = new Date().toISOString();
  store.professionalEntities.set('ent-a', {
    id: 'ent-a',
    ownerUserId: 'user-a',
    displayName: 'معرض أ',
    publicSlug: 'entity-a',
    entityType: 'mixed',
    publicationStatus: 'active',
    contactPolicy: 'in_app',
    createdAt: now,
    updatedAt: now,
    version: 1,
  });
  store.professionalEntities.set('ent-b', {
    id: 'ent-b',
    ownerUserId: 'user-b',
    displayName: 'معرض ب',
    publicSlug: 'entity-b',
    entityType: 'mixed',
    publicationStatus: 'active',
    contactPolicy: 'in_app',
    createdAt: now,
    updatedAt: now,
    version: 1,
  });

  // 200 videos for A, 5 for B
  for (let i = 0; i < 200; i++) {
    const vid = `va-${String(i).padStart(3, '0')}`;
    store.videos.set(vid, {
      id: vid,
      userId: 'user-a',
      type: i % 3 === 0 ? 'camel' : i % 3 === 1 ? 'horse' : 'falcon',
      title: `A-${i}`,
      status: 'active',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
    });
  }
  for (let i = 0; i < 5; i++) {
    const vid = `vb-${i}`;
    store.videos.set(vid, {
      id: vid,
      userId: 'user-b',
      type: 'camel',
      title: `B-${i}`,
      status: 'active',
      createdAt: new Date(Date.UTC(2026, 0, 2, 0, 0, i)).toISOString(),
    });
  }

  return { app, store, saved: () => saved };
}

async function json(app, method, path, { token, body } = {}) {
  const server = app.listen(0);
  const port = server.address().port;
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
    return { status: res.status, data };
  } finally {
    server.close();
  }
}

async function run() {
  const { app, store } = buildApp();

  // PH03-ISO-001 / 002
  let r = await json(app, 'GET', '/professional-entities/public/entity-a/listings?limit=50');
  assert.equal(r.status, 200, 'A listings 200');
  assert.equal(r.data.listings.length, 50);
  assert.ok(r.data.hasMore);
  assert.ok(r.data.nextCursor);
  assert.ok(r.data.listings.every((x) => String(x.title || '').startsWith('A-')));

  r = await json(app, 'GET', '/professional-entities/public/entity-b/listings?limit=50');
  assert.equal(r.status, 200);
  assert.equal(r.data.listings.length, 5);
  assert.equal(r.data.hasMore, false);
  assert.ok(r.data.listings.every((x) => String(x.title || '').startsWith('B-')));

  // PH03-ISO-003 paginate all 200 A — never B
  let cursor = null;
  const allA = [];
  for (let page = 0; page < 10; page++) {
    const q = cursor
      ? `/professional-entities/public/entity-a/listings?limit=50&cursor=${encodeURIComponent(cursor)}`
      : '/professional-entities/public/entity-a/listings?limit=50';
    r = await json(app, 'GET', q);
    assert.equal(r.status, 200);
    allA.push(...r.data.listings);
    if (!r.data.hasMore) break;
    cursor = r.data.nextCursor;
  }
  assert.equal(allA.length, 200, 'A-200 complete');
  assert.ok(allA.every((x) => !String(x.title).startsWith('B-')));
  console.log('PASS PH03-ISO-001/002/003 pagination+isolation');

  // Category filter scoped
  r = await json(
    app,
    'GET',
    '/professional-entities/public/entity-a/listings?type=camel&limit=50',
  );
  assert.ok(r.data.listings.every((x) => x.contentType === 'camel'));
  console.log('PASS PH03-ISO-005 category scoped');

  // Attach authorization
  r = await json(app, 'POST', '/professional-entities/me/listings/attach', {
    token: 'tok-a',
    body: { listingKind: 'video', listingId: 'vb-0' },
  });
  assert.equal(r.status, 403);
  assert.equal(r.data.code, 'LISTING_NOT_OWNED');
  console.log('PASS PH03-LINK-002 non-owner denied');

  r = await json(app, 'POST', '/professional-entities/me/listings/attach', {
    token: 'tok-a',
    body: { listingKind: 'video', listingId: 'va-001' },
  });
  assert.equal(r.status, 200);
  // idempotent
  const r2 = await json(app, 'POST', '/professional-entities/me/listings/attach', {
    token: 'tok-a',
    body: { listingKind: 'video', listingId: 'va-001' },
  });
  assert.equal(r2.status, 200);
  assert.equal(r2.data.created, false);
  console.log('PASS PH03-LINK-001/004 attach+idempotent');

  // Detach preserves listing
  r = await json(app, 'POST', '/professional-entities/me/listings/detach', {
    token: 'tok-a',
    body: { listingKind: 'video', listingId: 'va-001' },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.listingStillExists, true);
  assert.ok(store.videos.get('va-001'));
  console.log('PASS PH03-LINK-005 detach preserves');

  // Re-attach for later tests
  await json(app, 'POST', '/professional-entities/me/listings/attach', {
    token: 'tok-a',
    body: { listingKind: 'video', listingId: 'va-001' },
  });

  // Original owner privacy
  r = await json(app, 'PATCH', '/professional-entities/me/listings/original-owner', {
    token: 'tok-a',
    body: {
      listingKind: 'video',
      listingId: 'va-001',
      originalOwnerRef: { displayLabel: 'مالك داخلي', internalNotes: 'سري' },
    },
  });
  assert.equal(r.status, 200);
  assert.equal(r.data.originalOwnerRef.displayLabel, 'مالك داخلي');
  // Owner list exposes private ref; public list must not (paginate — MAX_LIMIT=50)
  let owned = null;
  let ownerCursor = null;
  for (let page = 0; page < 10; page++) {
    const q = ownerCursor
      ? `/professional-entities/me/listings?type=horse&limit=50&cursor=${encodeURIComponent(ownerCursor)}`
      : '/professional-entities/me/listings?type=horse&limit=50';
    r = await json(app, 'GET', q, { token: 'tok-a' });
    assert.equal(r.status, 200);
    owned = r.data.listings.find((x) => x.listingId === 'va-001') || owned;
    if (owned || !r.data.hasMore) break;
    ownerCursor = r.data.nextCursor;
  }
  assert.ok(owned, 'owner horse pages should include va-001');
  assert.equal(owned.originalOwnerRef.displayLabel, 'مالك داخلي');
  let pubCursor = null;
  for (let page = 0; page < 10; page++) {
    const q = pubCursor
      ? `/professional-entities/public/entity-a/listings?type=horse&limit=50&cursor=${encodeURIComponent(pubCursor)}`
      : '/professional-entities/public/entity-a/listings?type=horse&limit=50';
    r = await json(app, 'GET', q);
    assert.equal(r.status, 200);
    assert.ok(!JSON.stringify(r.data).includes('سري'));
    assert.ok(!JSON.stringify(r.data).includes('مالك داخلي'));
    assert.ok(!JSON.stringify(r.data).includes('originalOwnerRef'));
    if (!r.data.hasMore) break;
    pubCursor = r.data.nextCursor;
  }
  console.log('PASS PH04-OWNERREF-001/002 privacy');

  // B cannot read A management
  r = await json(app, 'GET', '/professional-entities/me/listings', { token: 'tok-b' });
  assert.equal(r.status, 200);
  assert.ok(r.data.listings.every((x) => String(x.title).startsWith('B-')));
  console.log('PASS PH04-MGMT-001 owner scope');

  // Weekly collection
  r = await json(app, 'POST', '/professional-entities/me/weekly-collections', {
    token: 'tok-a',
    body: { title: 'عروض هذا الأسبوع' },
  });
  assert.equal(r.status, 201);
  const colId = r.data.collection.id;
  r = await json(
    app,
    'POST',
    `/professional-entities/me/weekly-collections/${colId}/items`,
    {
      token: 'tok-a',
      body: { listingKind: 'video', listingId: 'va-002' },
    },
  );
  assert.equal(r.status, 200);
  // cannot add B listing
  r = await json(
    app,
    'POST',
    `/professional-entities/me/weekly-collections/${colId}/items`,
    {
      token: 'tok-a',
      body: { listingKind: 'video', listingId: 'vb-0' },
    },
  );
  assert.equal(r.status, 403);
  // remove does not delete listing
  r = await json(
    app,
    'POST',
    `/professional-entities/me/weekly-collections/${colId}/items/remove`,
    {
      token: 'tok-a',
      body: { listingKind: 'video', listingId: 'va-002' },
    },
  );
  assert.equal(r.status, 200);
  assert.equal(r.data.listingStillExists, true);
  assert.ok(store.videos.get('va-002'));
  console.log('PASS PH04-WEEK-001/002/003/004');

  // Public weekly
  r = await json(app, 'GET', '/professional-entities/public/entity-a/weekly');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.collections));
  console.log('PASS public weekly section');

  // Empty entity
  store.professionalEntities.set('ent-empty', {
    id: 'ent-empty',
    ownerUserId: 'user-empty',
    displayName: 'فارغ',
    publicSlug: 'entity-empty',
    entityType: 'mixed',
    publicationStatus: 'active',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    version: 1,
  });
  r = await json(app, 'GET', '/professional-entities/public/entity-empty/listings');
  assert.equal(r.status, 200);
  assert.equal(r.data.listings.length, 0);
  assert.equal(r.data.hasMore, false);
  console.log('PASS PH03-ISO-008 empty no global fallback');

  // Unit helpers
  assert.equal(sanitizeOriginalOwnerRef(null), null);
  const legacy = classifyLegacyForOwner(store, 'user-a');
  assert.ok(legacy.ALREADY_LINKED.length >= 1 || legacy.SAFE_AUTO_LINK.length >= 1);

  // auto attach
  store.videos.set('va-new', {
    id: 'va-new',
    userId: 'user-a',
    type: 'camel',
    title: 'new',
    status: 'active',
    createdAt: new Date().toISOString(),
  });
  const aa = autoAttachNewListing(store, {
    userId: 'user-a',
    listingKind: 'video',
    listingId: 'va-new',
  });
  assert.equal(aa.attached, true);

  console.log('ALL professional_entity_listings PH-03/PH-04 core tests PASS');
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
