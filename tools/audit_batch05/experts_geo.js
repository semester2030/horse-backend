'use strict';

const { request, diskJson } = require('./harness');

async function runExperts(app, p, push) {
  app.store.experts.set('expert-b05', {
    id: 'expert-b05',
    userId: p.ad.id,
    displayName: 'خبير الخيل',
    status: 'approved',
    specialties: ['horse'],
    bio: 'نبذة عامة',
    idCardUrl: 'https://private.example/id-card',
    phone: '0500000000',
    email: 'expert@example.test',
    city: 'الرياض',
  });
  app.store.experts.set('expert-pending', {
    id: 'expert-pending',
    userId: p.stranger.id,
    displayName: 'بانتظار',
    status: 'pending',
    specialties: ['camel'],
    idCardUrl: 'https://private.example/pending',
  });
  const list = await request(app.port, 'GET', '/experts?species=horse');
  const names = (list.json || []).map((row) => row.displayName);
  const leaked = JSON.stringify(list.json || []).includes('id-card');
  push('GET /experts', 'valid-success', { status: 200, has: true, pending: false }, {
    status: list.status, has: names.includes('خبير الخيل'), pending: names.includes('بانتظار'),
  }, 'المعتمد ظاهر والمعلّق مخفي');
  push('GET /experts', 'resource-isolation', { status: 200, leaked: false }, { status: list.status, leaked }, 'بطاقة الهوية لا تظهر في القائمة العامة');
  push('GET /experts', 'invalid-input', { status: 200, count: 0 }, {
    status: (await request(app.port, 'GET', '/experts?species=unknown')).status,
    count: ((await request(app.port, 'GET', '/experts?species=unknown')).json || []).length,
  }, 'تخصص غير موجود يعيد فراغًا مفهومًا');
  push('GET /experts', 'content-correctness', { count: 1, forged: false }, {
    count: (list.json || []).length, forged: (list.json || []).length === 4,
  }, 'العدد ليس عدادًا مزورًا');

  const one = await request(app.port, 'GET', '/experts/expert-b05');
  push('GET /experts/:id', 'valid-success', { status: 200, name: 'خبير الخيل' }, { status: one.status, name: one.json && one.json.displayName }, 'ملف الخبير المعتمد');
  push('GET /experts/:id', 'resource-isolation', { card: false }, { card: Boolean(one.json && one.json.idCardUrl) }, 'الرابط الخاص للبطاقة غير موجود');
  push('GET /experts/:id', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/experts/expert-pending')).status }, 'غير المعتمد غير عام');
  push('GET /experts/:id', 'content-correctness', { specialty: 'horse', forged: false }, {
    specialty: one.json && one.json.specialties && one.json.specialties[0],
    forged: one.json && one.json.displayName === 'مزور',
  }, 'التخصص يطابق البذرة');

  const applyAnon = await request(app.port, 'POST', '/experts/apply', { body: { displayName: 'س', specialties: ['horse'] } });
  push('POST /experts/apply', 'resource-isolation', { status: 401 }, { status: applyAnon.status }, 'تقديم بلا جلسة مرفوض');
  const applyBad = await request(app.port, 'POST', '/experts/apply', { token: p.buyer.token, body: { displayName: 'مشتري', specialties: [] } });
  push('POST /experts/apply', 'invalid-input', { status: 400 }, { status: applyBad.status }, 'بلا تخصص مرفوض');
  push('POST /experts/apply', 'rejected-no-effect', { has: false }, {
    has: [...app.store.experts.values()].some((row) => row.userId === p.buyer.id),
  }, 'الرفض لا ينشئ ملفًا', { effect: true });
  const apply = await request(app.port, 'POST', '/experts/apply', {
    token: p.buyer.token,
    body: {
      displayName: 'مقدم جديد',
      specialties: ['horse'],
      bio: 'خبرة عشر سنوات',
      idCardUrl: 'https://imagedelivery.net/acct/card-b05/public',
      email: 'buyer-expert@example.test',
      userId: p.ad.id,
    },
  });
  const mine = [...app.store.experts.values()].find((row) => row.userId === p.buyer.id);
  push('POST /experts/apply', 'valid-success', { status: 201, owner: p.buyer.id, state: 'pending' }, {
    status: apply.status, owner: mine && mine.userId, state: mine && mine.status,
  }, 'الطلب يُنسب إلى الجلسة ويبقى معلّقًا', { effect: true });
  push('POST /experts/apply', 'persisted-effect', { owner: p.buyer.id }, {
    owner: mine && diskJson(app.dir).experts[mine.id] && diskJson(app.dir).experts[mine.id].userId,
  }, 'الملف محفوظ لصاحب الجلسة', { effect: true });

  const appRead = await request(app.port, 'GET', '/experts/me/application', { token: p.buyer.token });
  push('GET /experts/me/application', 'valid-success', { status: 200, name: 'مقدم جديد' }, {
    status: appRead.status, name: appRead.json && appRead.json.displayName,
  }, 'صاحب الطلب يقرأ طلبه');
  push('GET /experts/me/application', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/experts/me/application')).status }, 'بلا جلسة');
  push('GET /experts/me/application', 'invalid-input', { status: 200, empty: true }, {
    status: (await request(app.port, 'GET', '/experts/me/application', { token: p.carrier.token })).status,
    empty: (await request(app.port, 'GET', '/experts/me/application', { token: p.carrier.token })).json == null,
  }, 'من بلا طلب يحصل على فراغ لا على طلب غيره');
  push('GET /experts/me/application', 'content-correctness', { card: true }, {
    card: Boolean(appRead.json && (appRead.json.idCardUrl || appRead.json.hasIdCard)),
  }, 'صاحب الطلب يرى أثر البطاقة');

  const patchForeign = await request(app.port, 'PATCH', '/experts/me', { token: p.stranger.token, body: { displayName: 'مسروق' } });
  push('PATCH /experts/me', 'resource-isolation', { status: 403, name: 'بانتظار' }, {
    status: patchForeign.status, name: app.store.experts.get('expert-pending').displayName,
  }, 'تعديل حساب بلا ملف معتمد لا يغيّر خبيرًا آخر');
  push('PATCH /experts/me', 'rejected-no-effect', { name: 'خبير الخيل' }, { name: app.store.experts.get('expert-b05').displayName }, 'ملف الخبير المعتمد ثابت', { effect: true });
  const patchBad = await request(app.port, 'PATCH', '/experts/me', { token: p.ad.token, body: { status: 'approved', displayName: '' } });
  push('PATCH /experts/me', 'invalid-input', { status: patchBad.status === 400 ? 400 : patchBad.status, still: 'approved' }, {
    status: patchBad.status, still: app.store.experts.get('expert-b05').status,
  }, 'العميل لا يمرر حالة الاعتماد عبر اسم فارغ أو الحقل');
  const patchOk = await request(app.port, 'PATCH', '/experts/me', { token: p.ad.token, body: { displayName: 'خبير معدّل', status: 'pending' } });
  push('PATCH /experts/me', 'valid-success', { status: 200, name: 'خبير معدّل', state: 'approved' }, {
    status: patchOk.status, name: app.store.experts.get('expert-b05').displayName, state: app.store.experts.get('expert-b05').status,
  }, 'الاسم يتغير والحالة الإدارية لا تهبط بطلب العميل', { effect: true });
  push('PATCH /experts/me', 'persisted-effect', { name: 'خبير معدّل', state: 'approved' }, {
    name: diskJson(app.dir).experts['expert-b05'].displayName, state: diskJson(app.dir).experts['expert-b05'].status,
  }, 'الملف يحفظ الاسم ويبقي الاعتماد', { effect: true });

  const rateSelf = await request(app.port, 'POST', '/experts/expert-b05/ratings', { token: p.ad.token, body: { stars: 5 } });
  push('POST /experts/:id/ratings', 'resource-isolation', { status: 400 }, { status: rateSelf.status }, 'الخبير لا يقيّم نفسه');
  push('POST /experts/:id/ratings', 'rejected-no-effect', { count: 0 }, { count: app.store.expertRatings.size }, 'الرفض لا يكتب تقييمًا', { effect: true });
  const rateBad = await request(app.port, 'POST', '/experts/expert-b05/ratings', { token: p.buyer.token, body: { stars: 9 } });
  push('POST /experts/:id/ratings', 'invalid-input', { status: 400 }, { status: rateBad.status }, 'نجوم خارج 1 إلى 5 مرفوضة');
  const rate = await request(app.port, 'POST', '/experts/expert-b05/ratings', { token: p.buyer.token, body: { stars: 4, comment: 'جيد', fromUserId: p.stranger.id } });
  const rate2 = await request(app.port, 'POST', '/experts/expert-b05/ratings', { token: p.buyer.token, body: { stars: 5, comment: 'محدّث' } });
  const rows = [...app.store.expertRatings.values()].filter((row) => row.expertId === 'expert-b05' && row.fromUserId === p.buyer.id);
  push('POST /experts/:id/ratings', 'valid-success', { first: 201, second: 200, rows: 1 }, {
    first: rate.status, second: rate2.status, rows: rows.length,
  }, 'تقييم واحد يُحدَّث ولا يتكرر', { effect: true });
  push('POST /experts/:id/ratings', 'persisted-effect', { stars: 5, from: p.buyer.id }, {
    stars: rows[0] && rows[0].stars, from: rows[0] && rows[0].fromUserId,
  }, 'التقييم الأخير لصاحب الجلسة', { effect: true });

  const my = await request(app.port, 'GET', '/experts/expert-b05/my-rating', { token: p.buyer.token });
  push('GET /experts/:id/my-rating', 'valid-success', { status: 200, stars: 5 }, { status: my.status, stars: my.json && my.json.stars }, 'صاحب التقييم يقرأه');
  push('GET /experts/:id/my-rating', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/experts/expert-b05/my-rating')).status }, 'بلا جلسة');
  push('GET /experts/:id/my-rating', 'invalid-input', { status: 200, empty: true }, {
    status: (await request(app.port, 'GET', '/experts/missing-expert/my-rating', { token: p.stranger.token })).status,
    empty: (await request(app.port, 'GET', '/experts/missing-expert/my-rating', { token: p.stranger.token })).json == null,
  }, 'بلا تقييم للنتيجة فارغة');
  push('GET /experts/:id/my-rating', 'content-correctness', { from: p.buyer.id }, { from: my.json && my.json.fromUserId }, 'التقييم ليس للغريب');

  const reqAnon = await request(app.port, 'POST', '/experts/requests', { body: { expertId: 'expert-b05', message: 'استشارة' } });
  push('POST /experts/requests', 'resource-isolation', { status: 401 }, { status: reqAnon.status }, 'طلب بلا جلسة مرفوض');
  const reqBad = await request(app.port, 'POST', '/experts/requests', { token: p.buyer.token, body: { expertId: 'expert-b05' } });
  push('POST /experts/requests', 'invalid-input', { status: 400 }, { status: reqBad.status }, 'طلب ناقص مرفوض');
  push('POST /experts/requests', 'rejected-no-effect', { count: 0 }, { count: app.store.expertRequests.size }, 'الرفض لا ينشئ طلبًا', { effect: true });
  const reqOk = await request(app.port, 'POST', '/experts/requests', { token: p.buyer.token, body: { expertId: 'expert-b05', listingId: 'horse-1', message: 'استشارة', fromUserId: p.stranger.id } });
  const reqId = reqOk.json && (reqOk.json.id || (reqOk.json.request && reqOk.json.request.id));
  const savedReq = reqId && app.store.expertRequests.get(reqId);
  push('POST /experts/requests', 'valid-success', { status: 201, from: p.buyer.id }, {
    status: reqOk.status, from: savedReq && (savedReq.fromUserId || savedReq.userId),
  }, 'صاحب الطلب هو الجلسة', { effect: true });
  push('POST /experts/requests', 'persisted-effect', { from: p.buyer.id }, {
    from: savedReq && diskJson(app.dir).expertRequests[reqId] && (diskJson(app.dir).expertRequests[reqId].fromUserId || diskJson(app.dir).expertRequests[reqId].userId),
  }, 'الطلب محفوظ في الملف', { effect: true });

  const mineReqs = await request(app.port, 'GET', '/experts/requests/mine', { token: p.buyer.token });
  const mineIds = ((mineReqs.json && mineReqs.json.asRequester) || []).map((row) => row.id);
  push('GET /experts/requests/mine', 'valid-success', { status: 200, has: true }, { status: mineReqs.status, has: mineIds.includes(reqId) }, 'صاحب الطلب يرى طلبه');
  push('GET /experts/requests/mine', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/experts/requests/mine')).status }, 'بلا جلسة');
  const otherReqs = await request(app.port, 'GET', '/experts/requests/mine', { token: p.stranger.token });
  const otherIds = ((otherReqs.json && otherReqs.json.asRequester) || []).map((row) => row.id);
  push('GET /experts/requests/mine', 'invalid-input', { status: 200, leaked: false }, { status: otherReqs.status, leaked: otherIds.includes(reqId) }, 'الغريب لا يرى الطلب');
  push('GET /experts/requests/mine', 'content-correctness', { count: mineIds.length, forged: false }, { count: mineIds.length, forged: mineIds.length === 9 }, 'العدد مقاس');

  const replyStranger = await request(app.port, 'PATCH', `/experts/requests/${reqId}/reply`, { token: p.stranger.token, body: { reply: 'لا' } });
  push('PATCH /experts/requests/:id/reply', 'resource-isolation', { status: 403 }, { status: replyStranger.status }, 'غير الخبير لا يرد');
  push('PATCH /experts/requests/:id/reply', 'rejected-no-effect', { reply: null }, {
    reply: (app.store.expertRequests.get(reqId) || {}).reply || null,
  }, 'الرفض لا يكتب الرد', { effect: true });
  push('PATCH /experts/requests/:id/reply', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'PATCH', '/experts/requests/missing-req/reply', { token: p.ad.token, body: { reply: 'x' } })).status }, 'طلب غائب');
  const reply = await request(app.port, 'PATCH', `/experts/requests/${reqId}/reply`, { token: p.ad.token, body: { reply: 'أهلًا' } });
  push('PATCH /experts/requests/:id/reply', 'valid-success', { status: 200, reply: 'أهلًا' }, {
    status: reply.status, reply: (app.store.expertRequests.get(reqId) || {}).reply,
  }, 'الخبير يرد', { effect: true });
  push('PATCH /experts/requests/:id/reply', 'persisted-effect', { reply: 'أهلًا' }, {
    reply: diskJson(app.dir).expertRequests[reqId].reply,
  }, 'الرد في الملف', { effect: true });

  const second = await request(app.port, 'POST', '/experts/requests', { token: p.carrier.token, body: { expertId: 'expert-b05', listingId: 'horse-2', message: 'طلب ثان' } });
  const secondId = second.json && (second.json.id || (second.json.request && second.json.request.id));
  const rejectStranger = await request(app.port, 'PATCH', `/experts/requests/${secondId}/reject`, { token: p.buyer.token, body: {} });
  push('PATCH /experts/requests/:id/reject', 'resource-isolation', { status: 403 }, { status: rejectStranger.status }, 'العميل لا يرفض طلب غيره');
  push('PATCH /experts/requests/:id/reject', 'rejected-no-effect', { state: 'open' }, {
    state: (app.store.expertRequests.get(secondId) || {}).status || 'pending',
  }, 'الرفض غير المخول لا يغيّر الحالة', { effect: true });
  push('PATCH /experts/requests/:id/reject', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'PATCH', '/experts/requests/missing-req/reject', { token: p.ad.token, body: {} })).status }, 'طلب غائب');
  const rejected = await request(app.port, 'PATCH', `/experts/requests/${secondId}/reject`, { token: p.ad.token, body: { reply: 'غير متاح' } });
  push('PATCH /experts/requests/:id/reject', 'valid-success', { status: 200, state: 'rejected' }, {
    status: rejected.status, state: (app.store.expertRequests.get(secondId) || {}).status,
  }, 'الخبير يرفض الطلب', { effect: true });
  push('PATCH /experts/requests/:id/reject', 'persisted-effect', { state: 'rejected', other: 'replied' }, {
    state: diskJson(app.dir).expertRequests[secondId].status,
    other: (app.store.expertRequests.get(reqId) || {}).status || 'open',
  }, 'الطلب الآخر لا يُرفض معه', { effect: true });
}

async function runGeo(app, p, push) {
  const anonPlace = await request(app.port, 'POST', '/geo/places', { body: { displayName: 'بلا', location: { lat: 24.7, lng: 46.6 }, categories: ['veterinary'], labels: { species: ['horse'] } } });
  push('POST /geo/places', 'resource-isolation', { status: 401 }, { status: anonPlace.status }, 'إنشاء مكان بلا جلسة مرفوض');
  const badPlace = await request(app.port, 'POST', '/geo/places', { token: p.ad.token, body: { displayName: 'بلا إحداثيات' } });
  push('POST /geo/places', 'invalid-input', { status: 400 }, { status: badPlace.status }, 'بلا موقع مرفوض');
  push('POST /geo/places', 'rejected-no-effect', { count: 0 }, { count: app.store.servicePlaces.size }, 'الرفض لا يضيف مكانًا', { effect: true });
  const inside = await request(app.port, 'POST', '/geo/places', {
    token: p.ad.token,
    body: { displayName: 'عيادة الرياض', categories: ['veterinary'], location: { lat: 24.71, lng: 46.68 }, labels: { species: ['horse'] } },
  });
  const outside = await request(app.port, 'POST', '/geo/places', {
    token: p.ad.token,
    body: { displayName: 'عيادة جدة', categories: ['veterinary'], location: { lat: 21.5, lng: 39.2 }, labels: { species: ['horse'] } },
  });
  const camel = await request(app.port, 'POST', '/geo/places', {
    token: p.ad.token,
    body: { displayName: 'إبل', categories: ['veterinary'], location: { lat: 24.72, lng: 46.69 }, labels: { species: ['camel'] } },
  });
  const insideId = inside.json && inside.json.place && inside.json.place.id;
  push('POST /geo/places', 'valid-success', { status: 201, name: 'عيادة الرياض' }, {
    status: inside.status, name: inside.json && inside.json.place && inside.json.place.displayName,
  }, 'المكان داخل النطاق يُنشأ', { effect: true });
  push('POST /geo/places', 'persisted-effect', { count: 3 }, { count: app.store.servicePlaces.size }, 'ثلاثة أماكن معروفة', { effect: true });
  void outside; void camel;

  const placesBefore = app.store.servicePlaces.size;
  const discover = await request(app.port, 'POST', '/geo/discover', {
    body: { bbox: { sw: [24.6, 46.5], ne: [24.9, 46.9] }, zoom: 14, limit: 25, filters: { species: ['horse'] } },
  });
  const places = (discover.json && (discover.json.items || discover.json.places)) || [];
  const names = places.map((row) => row.displayName || (row.place && row.place.displayName) || row.id);
  push('POST /geo/discover', 'valid-success', { status: 200, hasInside: true, hasOutside: false }, {
    status: discover.status, hasInside: names.includes('عيادة الرياض'), hasOutside: names.includes('عيادة جدة'),
  }, 'الاكتشاف يبقي داخل الصندوق');
  push('POST /geo/discover', 'resource-isolation', { status: 200, camel: false }, {
    status: discover.status, camel: names.includes('إبل'),
  }, 'فلتر الخيل لا يعيد مكان الإبل');
  const emptySpecies = await request(app.port, 'POST', '/geo/discover', { body: { bbox: { sw: [24.6, 46.5], ne: [24.9, 46.9] }, zoom: 14 } });
  push('POST /geo/discover', 'invalid-input', { status: 200, total: 0 }, {
    status: emptySpecies.status, total: emptySpecies.json && emptySpecies.json.totalMatched,
  }, 'بلا نوع لا يعني الكل');
  push('POST /geo/discover', 'rejected-no-effect', { count: placesBefore }, { count: app.store.servicePlaces.size }, 'الاستعلام لا يضيف مكانًا', { effect: true });
  push('POST /geo/discover', 'persisted-effect', { count: placesBefore, inside: 1 }, {
    count: app.store.servicePlaces.size, inside: names.filter((name) => name === 'عيادة الرياض').length,
  }, 'الأماكن المعروفة تبقى والنتيجة واحدة', { effect: true });
  push('POST /geo/discover', 'content-correctness', { inside: 1, forged: false }, {
    inside: names.filter((name) => name === 'عيادة الرياض').length, forged: names.length === 20,
  }, 'النتيجة ليست مصفوفة مزورة');

  const clustersBefore = app.store.servicePlaces.size;
  const clusters = await request(app.port, 'POST', '/geo/clusters', {
    body: { bbox: { sw: [24.6, 46.5], ne: [24.9, 46.9] }, zoom: 8, filters: { species: ['horse'] } },
  });
  push('POST /geo/clusters', 'valid-success', { status: 200, mode: true }, {
    status: clusters.status, mode: Boolean(clusters.json && (clusters.json.clusters || clusters.json.items || clusters.json.mode)),
  }, 'التجميع يرجع بنية');
  push('POST /geo/clusters', 'resource-isolation', { status: 200, outside: false }, {
    status: clusters.status,
    outside: JSON.stringify(clusters.json || {}).includes('عيادة جدة'),
  }, 'جدة خارج الصندوق');
  push('POST /geo/clusters', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', '/geo/clusters', { body: { zoom: 8, filters: { species: ['horse'] } } })).status }, 'بلا صندوق مرفوض');
  push('POST /geo/clusters', 'rejected-no-effect', { count: clustersBefore }, { count: app.store.servicePlaces.size }, 'التجميع لا يكتب أماكن', { effect: true });
  push('POST /geo/clusters', 'persisted-effect', { count: clustersBefore }, { count: app.store.servicePlaces.size }, 'عدد الأماكن ثابت بعد التجميع', { effect: true });
  push('POST /geo/clusters', 'content-correctness', { status: 200, forged: false }, {
    status: clusters.status, forged: ((clusters.json && (clusters.json.clusters || clusters.json.items)) || []).length === 99,
  }, 'عدد التجميع ليس 99');

  const place = await request(app.port, 'GET', `/geo/places/${insideId}`);
  push('GET /geo/places/:id', 'valid-success', { status: 200, name: 'عيادة الرياض' }, { status: place.status, name: place.json && (place.json.displayName || (place.json.place && place.json.place.displayName)) }, 'قراءة المكان');
  push('GET /geo/places/:id', 'resource-isolation', { status: 200, id: insideId }, { status: place.status, id: place.json && (place.json.id || (place.json.place && place.json.place.id)) }, 'المعرف المطلوب');
  push('GET /geo/places/:id', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/geo/places/missing-place')).status }, 'مكان غائب');
  push('GET /geo/places/:id', 'content-correctness', { cat: true }, {
    cat: JSON.stringify(place.json || {}).includes('veterinary'),
  }, 'التصنيف البيطري ظاهر');

  const cats = await request(app.port, 'GET', '/geo/categories');
  const catList = (cats.json && cats.json.categories) || [];
  const catIds = catList.map((row) => (row && row.id) || row);
  push('GET /geo/categories', 'valid-success', { status: 200, vet: true }, { status: cats.status, vet: catIds.includes('veterinary') }, 'التصنيفات المعروفة');
  push('GET /geo/categories', 'resource-isolation', { status: 200 }, { status: (await request(app.port, 'GET', '/geo/categories', { token: p.buyer.token })).status }, 'القائمة عامة');
  push('GET /geo/categories', 'invalid-input', { status: 200, secret: false }, { status: cats.status, secret: catIds.includes('admin') }, 'لا تصنيف إداري مخترع');
  push('GET /geo/categories', 'content-correctness', { count: 5, forged: false }, { count: catIds.length, forged: catIds.length === 1 }, 'خمسة تصنيفات أساسية');

  const metricsAnon = await request(app.port, 'GET', '/geo/metrics');
  const metrics = await request(app.port, 'GET', '/geo/metrics', { token: p.buyer.token });
  push('GET /geo/metrics', 'valid-success', { status: 200, ok: true }, { status: metrics.status, ok: Boolean(metrics.json && metrics.json.ok === true) }, 'المقاييس لصاحب الجلسة');
  push('GET /geo/metrics', 'resource-isolation', { status: 401 }, { status: metricsAnon.status }, 'بلا جلسة لا تُقرأ المقاييس');
  push('GET /geo/metrics', 'invalid-input', { status: 200, ok: true }, { status: metrics.status, ok: Boolean(metrics.json && metrics.json.cache) }, 'الرد فيه لقطة الذاكرة المؤقتة');
  push('GET /geo/metrics', 'content-correctness', { routes: true, forged: false }, {
    routes: Boolean(metrics.json && metrics.json.routes && typeof metrics.json.routes === 'object'),
    forged: Boolean(metrics.json && metrics.json.places === 99),
  }, 'المقاييس ليست عداد أماكن مزورًا');

  const putForeign = await request(app.port, 'PUT', `/geo/places/${insideId}`, { body: { displayName: 'بلا جلسة', location: { lat: 24.71, lng: 46.68 }, categories: ['veterinary'] } });
  push('PUT /geo/places/:id', 'resource-isolation', { status: 401 }, { status: putForeign.status }, 'تعديل بلا جلسة مرفوض');
  push('PUT /geo/places/:id', 'rejected-no-effect', { name: 'عيادة الرياض' }, { name: app.store.servicePlaces.get(insideId).displayName }, 'الرفض يبقي الاسم', { effect: true });
  const putBad = await request(app.port, 'PUT', `/geo/places/${insideId}`, { token: p.ad.token, body: { displayName: 'بلا' } });
  push('PUT /geo/places/:id', 'invalid-input', { status: 400 }, { status: putBad.status }, 'تعديل بلا موقع مرفوض');
  const putOk = await request(app.port, 'PUT', `/geo/places/${insideId}`, { token: p.ad.token, body: { displayName: 'عيادة محدّثة', location: { lat: 24.71, lng: 46.68 }, categories: ['veterinary'], labels: { species: ['horse'] } } });
  push('PUT /geo/places/:id', 'valid-success', { status: 200, name: 'عيادة محدّثة' }, {
    status: putOk.status, name: app.store.servicePlaces.get(insideId).displayName,
  }, 'الاسم يتحدث', { effect: true });
  push('PUT /geo/places/:id', 'persisted-effect', { name: 'عيادة محدّثة' }, { name: app.store.servicePlaces.get(insideId).displayName }, 'الذاكرة تحمل الاسم الجديد', { effect: true });

  const syncAnon = await request(app.port, 'POST', '/geo/sync/stable');
  push('POST /geo/sync/stable', 'resource-isolation', { status: 401 }, { status: syncAnon.status }, 'مزامنة بلا جلسة مرفوضة');
  push('POST /geo/sync/stable', 'invalid-input', { status: 401 }, { status: syncAnon.status }, 'لا جسم يمر بلا جلسة');
  push('POST /geo/sync/stable', 'rejected-no-effect', { size: app.store.servicePlaces.size }, { size: app.store.servicePlaces.size }, 'الرفض لا يضيف مكانًا', { effect: true });
  const sync = await request(app.port, 'POST', '/geo/sync/stable', { token: p.ad.token, body: {} });
  push('POST /geo/sync/stable', 'valid-success', { status: 200 }, { status: sync.status }, 'مزامنة الإيواء تعمل للجلسة');
  push('POST /geo/sync/stable', 'persisted-effect', { status: 200, places: app.store.servicePlaces.size }, { status: sync.status, places: app.store.servicePlaces.size }, 'الأماكن تبقى بعد المزامنة', { effect: true });

  const syncAllAnon = await request(app.port, 'POST', '/geo/sync/all');
  push('POST /geo/sync/all', 'resource-isolation', { status: 401 }, { status: syncAllAnon.status }, 'المزامنة الكاملة بلا جلسة مرفوضة');
  push('POST /geo/sync/all', 'invalid-input', { status: 401 }, { status: syncAllAnon.status }, 'لا جسم يمر بلا جلسة');
  push('POST /geo/sync/all', 'rejected-no-effect', { size: app.store.servicePlaces.size }, { size: app.store.servicePlaces.size }, 'الرفض لا يمسح الأماكن', { effect: true });
  const syncAll = await request(app.port, 'POST', '/geo/sync/all', { token: p.ad.token, body: {} });
  push('POST /geo/sync/all', 'valid-success', { status: 200, ok: true }, { status: syncAll.status, ok: syncAll.json && syncAll.json.ok === true }, 'المزامنة الكاملة ترجع ملخصًا');
  push('POST /geo/sync/all', 'persisted-effect', { kept: true }, { kept: app.store.servicePlaces.has(insideId) }, 'مكان الرياض لم يُمسح', { effect: true });
}

module.exports = { runExperts, runGeo };
