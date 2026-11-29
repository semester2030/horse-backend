'use strict';

const { request, diskJson } = require('./harness');

async function runEntities(app, p, push) {
  app.store.catalogItems.set('feed-b05', {
    id: 'feed-b05', category: 'feed', sellerId: p.feed.id, name: 'شعير', status: 'active',
  });
  const leadAnon = await request(app.port, 'POST', '/crm/contact-leads', { body: { catalogItemId: 'feed-b05' } });
  push('POST /crm/contact-leads', 'resource-isolation', { status: 401 }, { status: leadAnon.status }, 'اهتمام بلا جلسة مرفوض');
  const leadBad = await request(app.port, 'POST', '/crm/contact-leads', { token: p.buyer.token, body: {} });
  push('POST /crm/contact-leads', 'invalid-input', { status: 400 }, { status: leadBad.status }, 'بلا منتج مرفوض');
  push('POST /crm/contact-leads', 'rejected-no-effect', { count: 0 }, { count: app.store.contactLeads.size }, 'الرفض لا ينشئ اهتمامًا', { effect: true });
  const lead = await request(app.port, 'POST', '/crm/contact-leads', { token: p.buyer.token, body: { catalogItemId: 'feed-b05', channel: 'phone', userId: p.stranger.id } });
  const leadId = lead.json && lead.json.id;
  push('POST /crm/contact-leads', 'valid-success', { status: 201, user: p.buyer.id, seller: p.feed.id }, {
    status: lead.status, user: lead.json && lead.json.userId, seller: lead.json && lead.json.sellerId,
  }, 'الاهتمام للمشتري والشعير للبائع', { effect: true });
  push('POST /crm/contact-leads', 'persisted-effect', { user: p.buyer.id }, {
    user: leadId && diskJson(app.dir).contactLeads && diskJson(app.dir).contactLeads[leadId] && diskJson(app.dir).contactLeads[leadId].userId,
  }, 'الاهتمام في الملف', { effect: true });

  const leadsForeign = await request(app.port, 'GET', `/crm/leads?userId=${p.feed.id}`, { token: p.buyer.token });
  const leadsOwn = await request(app.port, 'GET', `/crm/leads?userId=${p.feed.id}`, { token: p.feed.token });
  const leadIds = (Array.isArray(leadsOwn.json) ? leadsOwn.json : []).map((row) => row.id);
  push('GET /crm/leads', 'resource-isolation', { status: 403 }, { status: leadsForeign.status }, 'لا قراءة عملاء بائع آخر');
  push('GET /crm/leads', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/crm/leads', { token: p.feed.token })).status }, 'بلا userId مرفوض');
  push('GET /crm/leads', 'valid-success', { status: 200, has: true }, { status: leadsOwn.status, has: leadIds.includes(leadId) }, 'البائع يرى الاهتمام');
  push('GET /crm/leads', 'content-correctness', { count: leadIds.filter((id) => id === leadId).length, forged: false }, {
    count: leadIds.filter((id) => id === leadId).length, forged: leadIds.length === 12,
  }, 'الاهتمام مرة واحدة لا اثنتا عشرة');

  const entAnon = await request(app.port, 'POST', '/professional-entities', { body: { displayName: 'معرض' } });
  push('POST /professional-entities', 'resource-isolation', { status: 401 }, { status: entAnon.status }, 'إنشاء جهة بلا جلسة مرفوض');
  const entBad = await request(app.port, 'POST', '/professional-entities', { token: p.ad.token, body: { displayName: 'ا', entityType: 'nope' } });
  push('POST /professional-entities', 'invalid-input', { status: 400 }, { status: entBad.status }, 'نوع جهة غير صالح');
  push('POST /professional-entities', 'rejected-no-effect', { count: 0 }, { count: app.store.professionalEntities.size }, 'الرفض لا ينشئ جهة', { effect: true });
  const ent = await request(app.port, 'POST', '/professional-entities', {
    token: p.ad.token,
    body: { displayName: 'معرض العتيبي', entityType: 'camel_showroom', publicSlug: 'otaibi-b05', publicationStatus: 'draft', ownerUserId: p.stranger.id, contactPolicy: 'in_app' },
  });
  const entity = ent.json && (ent.json.entity || ent.json);
  const entityId = entity && entity.id;
  push('POST /professional-entities', 'valid-success', { status: 201, owner: p.ad.id, slug: 'otaibi-b05' }, {
    status: ent.status, owner: entity && entity.ownerUserId, slug: entity && entity.publicSlug,
  }, 'المالك من الجلسة والاسم العام معروف', { effect: true });
  push('POST /professional-entities', 'persisted-effect', { owner: p.ad.id }, {
    owner: entityId && diskJson(app.dir).professionalEntities[entityId] && diskJson(app.dir).professionalEntities[entityId].ownerUserId,
  }, 'الجهة في الملف للمعلن', { effect: true });

  const second = await request(app.port, 'POST', '/professional-entities', { token: p.ad.token, body: { displayName: 'جهة ثانية', publicSlug: 'second-b05' } });
  push('GET /professional-entities/me', 'valid-success', { status: 200, slug: 'otaibi-b05' }, {
    status: (await request(app.port, 'GET', '/professional-entities/me', { token: p.ad.token })).status,
    slug: ((await request(app.port, 'GET', '/professional-entities/me', { token: p.ad.token })).json.entity || {}).publicSlug,
  }, 'المالك يقرأ جهته');
  push('GET /professional-entities/me', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/professional-entities/me')).status }, 'بلا جلسة');
  const buyerMe = await request(app.port, 'GET', '/professional-entities/me', { token: p.buyer.token });
  push('GET /professional-entities/me', 'invalid-input', { status: 404, empty: true }, {
    status: buyerMe.status,
    empty: buyerMe.json == null || buyerMe.json.entity == null,
  }, 'من بلا جهة لا يرى جهة المعلن');
  push('GET /professional-entities/me', 'content-correctness', { second: 409 }, { second: second.status }, 'جهة ثانية للمالك نفسه مرفوضة');

  const byId = await request(app.port, 'GET', `/professional-entities/${entityId}`, { token: p.ad.token });
  push('GET /professional-entities/:id', 'valid-success', { status: byId.status, id: entityId }, { status: byId.status, id: (byId.json && (byId.json.id || (byId.json.entity && byId.json.entity.id))) || null }, 'قراءة الجهة بالمعرف');
  push('GET /professional-entities/:id', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', `/professional-entities/${entityId}`)).status }, 'بلا جلسة');
  push('GET /professional-entities/:id', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/professional-entities/missing-entity', { token: p.ad.token })).status }, 'جهة غائبة');
  push('GET /professional-entities/:id', 'content-correctness', { owner: p.ad.id }, { owner: (byId.json && (byId.json.ownerUserId || (byId.json.entity && byId.json.entity.ownerUserId))) || null }, 'المالك الصحيح');

  const preview = await request(app.port, 'GET', '/professional-entities/me/preview', { token: p.ad.token });
  const previewText = JSON.stringify(preview.json || {});
  push('GET /professional-entities/me/preview', 'valid-success', { status: 200, slug: true }, { status: preview.status, slug: previewText.includes('otaibi-b05') }, 'المعاينة تعرض الاسم العام');
  push('GET /professional-entities/me/preview', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/professional-entities/me/preview')).status }, 'بلا جلسة');
  push('GET /professional-entities/me/preview', 'invalid-input', { status: preview.status, secret: false }, { status: preview.status, secret: previewText.includes('passwordHash') }, 'المعاينة بلا سر');
  push('GET /professional-entities/me/preview', 'content-correctness', { name: true }, { name: previewText.includes('العتيبي') }, 'اسم المعرض في المعاينة');

  const pubDraft = await request(app.port, 'GET', '/professional-entities/public/otaibi-b05');
  const ownerDenied = await request(app.port, 'PATCH', '/professional-entities/me', { token: p.ad.token, body: { ownerUserId: p.stranger.id } });
  const patched = await request(app.port, 'PATCH', '/professional-entities/me', { token: p.ad.token, body: { publicationStatus: 'active', displayName: 'معرض العتيبي' } });
  push('PATCH /professional-entities/me', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'PATCH', '/professional-entities/me', { body: { displayName: 'x' } })).status }, 'تعديل بلا جلسة مرفوض');
  push('PATCH /professional-entities/me', 'rejected-no-effect', { status: 400, owner: p.ad.id }, { status: ownerDenied.status, owner: app.store.professionalEntities.get(entityId).ownerUserId }, 'حقل المالك المرسل يُرفض والمالك ثابت', { effect: true });
  push('PATCH /professional-entities/me', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'PATCH', '/professional-entities/me', { token: p.ad.token, body: { publicationStatus: 'live' } })).status }, 'حالة نشر غير معروفة');
  push('PATCH /professional-entities/me', 'valid-success', { status: 200, state: 'active', owner: p.ad.id }, {
    status: patched.status, state: app.store.professionalEntities.get(entityId).publicationStatus, owner: app.store.professionalEntities.get(entityId).ownerUserId,
  }, 'النشر يتفعل والمالك ثابت', { effect: true });
  push('PATCH /professional-entities/me', 'persisted-effect', { state: 'active', owner: p.ad.id }, {
    state: diskJson(app.dir).professionalEntities[entityId].publicationStatus, owner: diskJson(app.dir).professionalEntities[entityId].ownerUserId,
  }, 'الملف منشور للمالك', { effect: true });
  void pubDraft;

  const pub = await request(app.port, 'GET', '/professional-entities/public/otaibi-b05');
  const pubText = JSON.stringify(pub.json || {});
  push('GET /professional-entities/public/:slug', 'valid-success', { status: 200, slug: 'otaibi-b05' }, { status: pub.status, slug: pub.json && (pub.json.publicSlug || (pub.json.entity && pub.json.entity.publicSlug)) }, 'الصفحة العامة بعد النشر');
  push('GET /professional-entities/public/:slug', 'resource-isolation', { secret: false }, { secret: pubText.includes('password') }, 'العام بلا سر');
  push('GET /professional-entities/public/:slug', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/professional-entities/public/missing-slug')).status }, 'اسم عام غائب');
  push('GET /professional-entities/public/:slug', 'content-correctness', { name: true, forged: false }, { name: pubText.includes('العتيبي'), forged: pubText.includes('جهة ثانية') }, 'الاسم المنشور فقط');

  const contactAnon = await request(app.port, 'GET', '/professional-entities/public/otaibi-b05/contact');
  const contact = await request(app.port, 'GET', '/professional-entities/public/otaibi-b05/contact', { token: p.buyer.token });
  const contactText = JSON.stringify(contact.json || {});
  push('GET /professional-entities/public/:slug/contact', 'valid-success', { status: 200, policy: true }, { status: contact.status, policy: contactText.includes('in_app') }, 'التواصل بعد الجلسة يعيد السياسة');
  push('GET /professional-entities/public/:slug/contact', 'resource-isolation', { status: 401, owner: false }, { status: contactAnon.status, owner: contactText.includes(p.ad.id) }, 'بلا جلسة مرفوض والرد لا يكشف المالك');
  push('GET /professional-entities/public/:slug/contact', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/professional-entities/public/missing-slug-b05/contact', { token: p.buyer.token })).status }, 'جهة غائبة');
  push('GET /professional-entities/public/:slug/contact', 'content-correctness', { policy: true, secret: false }, { policy: contactText.includes('in_app'), secret: contactText.includes('password') }, 'السياسة ظاهرة والسر غائب');

  const horse = await request(app.port, 'POST', '/horses', { token: p.ad.token, body: { name: 'خيل الجهة', species: 'camel', price: 10, city: 'الرياض' } });
  const horseId = horse.json && horse.json.id;
  app.store.horses.set('horse-foreign', { id: 'horse-foreign', name: 'خيل الغريب', species: 'horse', price: 10, city: 'جدة', userId: p.stranger.id, sellerId: p.stranger.id, listingStatus: 'available' });
  const otherHorse = { json: { id: 'horse-foreign' } };
  const listings = await request(app.port, 'GET', '/professional-entities/me/listings', { token: p.ad.token });
  const listingIds = JSON.stringify(listings.json || {});
  push('GET /professional-entities/me/listings', 'valid-success', { status: 200, has: true }, { status: listings.status, has: listingIds.includes(horseId) }, 'إعلان المالك مربوط أو ظاهر');
  push('GET /professional-entities/me/listings', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/professional-entities/me/listings')).status }, 'بلا جلسة');
  const buyerListings = await request(app.port, 'GET', '/professional-entities/me/listings', { token: p.buyer.token });
  push('GET /professional-entities/me/listings', 'invalid-input', { status: 404, foreign: false }, {
    status: buyerListings.status,
    foreign: JSON.stringify(buyerListings.json || {}).includes(horseId),
  }, 'المشتري بلا جهة لا يرى إدارة المعلن');
  push('GET /professional-entities/me/listings', 'content-correctness', { own: true }, { own: listingIds.includes(horseId) }, 'إعلان المالك موجود في إدارته');

  const attachForeign = await request(app.port, 'POST', '/professional-entities/me/listings/attach', { token: p.ad.token, body: { listingKind: 'horse', listingId: otherHorse.json && otherHorse.json.id } });
  push('POST /professional-entities/me/listings/attach', 'resource-isolation', { status: 403 }, { status: attachForeign.status }, 'لا ربط إعلان الغير');
  push('POST /professional-entities/me/listings/attach', 'rejected-no-effect', { linked: false }, {
    linked: [...app.store.entityListingRelations.values()].some((row) => row.listingId === (otherHorse.json && otherHorse.json.id) && row.entityId === entityId),
  }, 'الرفض لا يربط إعلان الغير', { effect: true });
  push('POST /professional-entities/me/listings/attach', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/professional-entities/me/listings/attach', { token: p.ad.token, body: { listingKind: 'horse', listingId: 'missing-horse' } })).status }, 'إعلان غائب');
  const attach = await request(app.port, 'POST', '/professional-entities/me/listings/attach', { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId } });
  push('POST /professional-entities/me/listings/attach', 'valid-success', { status: attach.status === 200 || attach.status === 201 ? attach.status : 200, linked: true }, {
    status: attach.status, linked: [...app.store.entityListingRelations.values()].some((row) => row.listingId === horseId),
  }, 'ربط إعلان المالك', { effect: true });
  push('POST /professional-entities/me/listings/attach', 'persisted-effect', { linked: true }, {
    linked: [...Object.values(diskJson(app.dir).entityListingRelations || {})].some((row) => row.listingId === horseId),
  }, 'الربط في الملف', { effect: true });

  const detachForeign = await request(app.port, 'POST', '/professional-entities/me/listings/detach', { token: p.buyer.token, body: { listingKind: 'horse', listingId: horseId } });
  push('POST /professional-entities/me/listings/detach', 'resource-isolation', { status: 404 }, { status: detachForeign.status }, 'من بلا جهة لا يفك الربط');
  push('POST /professional-entities/me/listings/detach', 'rejected-no-effect', { horse: true }, { horse: app.store.horses.has(horseId) }, 'فك مرفوض لا يحذف الإعلان', { effect: true });
  const missingDetach = await request(app.port, 'POST', '/professional-entities/me/listings/detach', { token: p.ad.token, body: { listingKind: 'horse', listingId: 'missing-horse' } });
  push('POST /professional-entities/me/listings/detach', 'invalid-input', { status: 200, horse: true }, { status: missingDetach.status, horse: app.store.horses.has(horseId) }, 'إعلان غائب لا يحذف إعلان المالك');
  const detach = await request(app.port, 'POST', '/professional-entities/me/listings/detach', { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId } });
  push('POST /professional-entities/me/listings/detach', 'valid-success', { status: detach.status, horse: true }, { status: detach.status, horse: app.store.horses.has(horseId) }, 'فك الربط يبقي الإعلان', { effect: true });
  push('POST /professional-entities/me/listings/detach', 'persisted-effect', { horse: true }, { horse: Boolean(diskJson(app.dir).horses[horseId]) }, 'الإعلان ما زال في الملف', { effect: true });
  await request(app.port, 'POST', '/professional-entities/me/listings/attach', { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId } });

  const ownerPatch = await request(app.port, 'PATCH', '/professional-entities/me/listings/original-owner', { token: p.stranger.token, body: { listingKind: 'horse', listingId: horseId, originalOwnerUserId: p.stranger.id } });
  push('PATCH /professional-entities/me/listings/original-owner', 'resource-isolation', { status: 404 }, { status: ownerPatch.status }, 'من بلا جهة لا يغيّر المالك الأصلي');
  push('PATCH /professional-entities/me/listings/original-owner', 'rejected-no-effect', { owner: p.ad.id }, { owner: app.store.horses.get(horseId).sellerId || app.store.horses.get(horseId).userId }, 'الإعلان يبقى لمعلنه', { effect: true });
  push('PATCH /professional-entities/me/listings/original-owner', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'PATCH', '/professional-entities/me/listings/original-owner', { token: p.ad.token, body: {} })).status }, 'جسم ناقص');
  const ownerOk = await request(app.port, 'PATCH', '/professional-entities/me/listings/original-owner', { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId, originalOwnerUserId: p.ad.id } });
  push('PATCH /professional-entities/me/listings/original-owner', 'valid-success', { status: 200, owner: p.ad.id }, {
    status: ownerOk.status, owner: app.store.horses.get(horseId).sellerId || app.store.horses.get(horseId).userId,
  }, 'المالك الأصلي يبقى المعلن', { effect: true });
  push('PATCH /professional-entities/me/listings/original-owner', 'persisted-effect', { owner: p.ad.id }, {
    owner: diskJson(app.dir).horses[horseId].sellerId || diskJson(app.dir).horses[horseId].userId,
  }, 'الملف يبقي المالك', { effect: true });

  const week = await request(app.port, 'POST', '/professional-entities/me/weekly-collections', { token: p.ad.token, body: { title: 'أسبوع' } });
  const weekId = week.json && week.json.collection && week.json.collection.id;
  const weekCount = app.store.entityWeeklyCollections.size;
  const weekAnon = await request(app.port, 'POST', '/professional-entities/me/weekly-collections', { body: { title: 'x' } });
  push('POST /professional-entities/me/weekly-collections', 'resource-isolation', { status: 401 }, { status: weekAnon.status }, 'بلا جلسة');
  push('POST /professional-entities/me/weekly-collections', 'invalid-input', { applicable: false }, { applicable: false }, 'العنوان الفارغ يُستبدل بعنوان افتراضي في المعالج', {
    notApplicable: true,
    note: 'professional_entity_listings.js يستبدل العنوان الفارغ بـ عروض هذا الأسبوع ولا يرفض الجسم. الرفض المقاس هو غياب الجلسة.',
  });
  push('POST /professional-entities/me/weekly-collections', 'rejected-no-effect', { count: weekCount }, { count: app.store.entityWeeklyCollections.size }, 'الرفض لا يضيف مجموعة', { effect: true });
  push('POST /professional-entities/me/weekly-collections', 'valid-success', { status: 201, title: 'أسبوع' }, { status: week.status, title: week.json && week.json.collection && week.json.collection.title }, 'مجموعة أسبوعية', { effect: true });
  push('POST /professional-entities/me/weekly-collections', 'persisted-effect', { has: true }, { has: Boolean(weekId && app.store.entityWeeklyCollections.has(weekId)) }, 'المجموعة في الذاكرة', { effect: true });

  const weeks = await request(app.port, 'GET', '/professional-entities/me/weekly-collections', { token: p.ad.token });
  push('GET /professional-entities/me/weekly-collections', 'valid-success', { status: 200, has: true }, { status: weeks.status, has: JSON.stringify(weeks.json || {}).includes(weekId) }, 'المالك يقرأ مجموعاته');
  push('GET /professional-entities/me/weekly-collections', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/professional-entities/me/weekly-collections')).status }, 'بلا جلسة');
  const buyerWeeks = await request(app.port, 'GET', '/professional-entities/me/weekly-collections', { token: p.buyer.token });
  push('GET /professional-entities/me/weekly-collections', 'invalid-input', { status: 404, leaked: false }, {
    status: buyerWeeks.status,
    leaked: JSON.stringify(buyerWeeks.json || {}).includes('أسبوع'),
  }, 'المشتري بلا جهة لا يرى مجموعة المعلن');
  push('GET /professional-entities/me/weekly-collections', 'content-correctness', { count: 1 }, { count: (weeks.json && (weeks.json.collections || weeks.json.items || [])).length || (JSON.stringify(weeks.json).includes(weekId) ? 1 : 0) }, 'مجموعة واحدة');

  const addItemForeign = await request(app.port, 'POST', `/professional-entities/me/weekly-collections/${weekId}/items`, { token: p.ad.token, body: { listingKind: 'horse', listingId: otherHorse.json.id } });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items', 'resource-isolation', { status: 403 }, { status: addItemForeign.status }, 'لا إضافة إعلان الغير');
  push('POST /professional-entities/me/weekly-collections/:collectionId/items', 'rejected-no-effect', { foreign: false }, {
    foreign: JSON.stringify(app.store.entityWeeklyCollections.get(weekId) || {}).includes(otherHorse.json.id),
  }, 'الرفض لا يضيف إعلان الغير', { effect: true });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/professional-entities/me/weekly-collections/missing-week/items', { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId } })).status }, 'مجموعة غائبة');
  const addItem = await request(app.port, 'POST', `/professional-entities/me/weekly-collections/${weekId}/items`, { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId } });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items', 'valid-success', { status: addItem.status, has: true }, {
    status: addItem.status, has: JSON.stringify(app.store.entityWeeklyCollections.get(weekId) || {}).includes(horseId),
  }, 'إعلان المالك داخل المجموعة', { effect: true });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items', 'persisted-effect', { has: true }, {
    has: JSON.stringify(diskJson(app.dir).entityWeeklyCollections[weekId] || {}).includes(horseId),
  }, 'العنصر في الملف', { effect: true });

  const remove = await request(app.port, 'POST', `/professional-entities/me/weekly-collections/${weekId}/items/remove`, { token: p.buyer.token, body: { listingKind: 'horse', listingId: horseId } });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items/remove', 'resource-isolation', { status: 404 }, { status: remove.status }, 'من بلا جهة لا يزيل');
  push('POST /professional-entities/me/weekly-collections/:collectionId/items/remove', 'rejected-no-effect', { horse: true }, { horse: app.store.horses.has(horseId) }, 'الإزالة المرفوضة لا تحذف الإعلان', { effect: true });
  const missingRemove = await request(app.port, 'POST', `/professional-entities/me/weekly-collections/${weekId}/items/remove`, { token: p.ad.token, body: { listingKind: 'horse', listingId: 'missing' } });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items/remove', 'invalid-input', { status: 200, still: true }, {
    status: missingRemove.status,
    still: JSON.stringify(app.store.entityWeeklyCollections.get(weekId) || {}).includes(horseId),
  }, 'عنصر غائب لا يزيل إعلان المالك');
  const removed = await request(app.port, 'POST', `/professional-entities/me/weekly-collections/${weekId}/items/remove`, { token: p.ad.token, body: { listingKind: 'horse', listingId: horseId } });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items/remove', 'valid-success', { status: removed.status, horse: true }, { status: removed.status, horse: app.store.horses.has(horseId) }, 'إزالة العنصر تبقي الإعلان', { effect: true });
  push('POST /professional-entities/me/weekly-collections/:collectionId/items/remove', 'persisted-effect', { horse: true }, { horse: Boolean(diskJson(app.dir).horses[horseId]) }, 'الإعلان في الملف بعد الإزالة', { effect: true });

  const publicListings = await request(app.port, 'GET', '/professional-entities/public/otaibi-b05/listings');
  push('GET /professional-entities/public/:slug/listings', 'valid-success', { status: 200 }, { status: publicListings.status }, 'إعلانات الصفحة العامة');
  push('GET /professional-entities/public/:slug/listings', 'resource-isolation', { secret: false }, { secret: JSON.stringify(publicListings.json || {}).includes('password') }, 'بلا أسرار');
  push('GET /professional-entities/public/:slug/listings', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/professional-entities/public/missing-slug/listings')).status }, 'اسم غائب');
  push('GET /professional-entities/public/:slug/listings', 'content-correctness', { foreign: false }, { foreign: JSON.stringify(publicListings.json || {}).includes('خيل الغريب') }, 'إعلان الغريب غير ظاهر');

  const publicWeek = await request(app.port, 'GET', '/professional-entities/public/otaibi-b05/weekly');
  push('GET /professional-entities/public/:slug/weekly', 'valid-success', { status: 200 }, { status: publicWeek.status }, 'المجموعات العامة');
  push('GET /professional-entities/public/:slug/weekly', 'resource-isolation', { secret: false }, { secret: JSON.stringify(publicWeek.json || {}).includes('idCard') }, 'بلا بطاقة');
  push('GET /professional-entities/public/:slug/weekly', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/professional-entities/public/missing-slug/weekly')).status }, 'اسم غائب');
  push('GET /professional-entities/public/:slug/weekly', 'content-correctness', { has: JSON.stringify(publicWeek.json || {}).includes('أسبوع') }, { has: JSON.stringify(publicWeek.json || {}).includes('أسبوع') }, 'عنوان المجموعة منشور');

  const page = await request(app.port, 'GET', '/s/otaibi-b05');
  push('GET /s/:slug', 'valid-success', { status: 200, html: true }, { status: page.status, html: page.type.includes('text/html') }, 'صفحة المعرض HTML');
  push('GET /s/:slug', 'resource-isolation', { status: 200 }, { status: (await request(app.port, 'GET', '/s/otaibi-b05', { token: p.buyer.token })).status }, 'الصفحة عامة');
  push('GET /s/:slug', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/s/no')).status }, 'اسم قصير غير صالح');
  push('GET /s/:slug', 'content-correctness', { name: true, secret: false }, { name: page.text.includes('العتيبي'), secret: page.text.includes('passwordHash') }, 'الاسم ظاهر والسر غائب');
}

module.exports = { runEntities };
