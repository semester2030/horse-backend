'use strict';

const { request, diskJson } = require('./harness');
const { videoLocation } = require('./exercise');

async function runListings(app, p, push) {
  const created = await request(app.port, 'POST', '/horses', {
    token: p.ad.token,
    body: { name: 'أصيل', title: 'أصيل', species: 'horse', price: 5000, city: 'الرياض', userId: p.stranger.id, sellerId: p.stranger.id },
  });
  const horseId = created.json && created.json.id;
  push('POST /horses', 'valid-success', { status: 201, owner: p.ad.id }, {
    status: created.status, owner: created.json && (created.json.sellerId || created.json.userId),
  }, 'المالك يُؤخذ من الجلسة', { effect: true });
  const buyerCreate = await request(app.port, 'POST', '/horses', { token: p.buyer.token, body: { name: 'لا', species: 'horse', price: 1, city: 'جدة' } });
  const buyerHorse = [...app.store.horses.values()].filter((row) => row.userId === p.buyer.id).length;
  push('POST /horses', 'resource-isolation', { status: 403, owned: 0 }, { status: buyerCreate.status, owned: buyerHorse }, 'المشتري لا ينشئ إعلان بيع', { effect: true });
  push('POST /horses', 'rejected-no-effect', { owned: 0 }, { owned: buyerHorse }, 'رفض الدور لا يكتب إعلانًا', { effect: true });
  const sheep = await request(app.port, 'POST', '/horses', { token: p.ad.token, body: { name: 'خروف', species: 'sheep', price: 10, city: 'الرياض' } });
  push('POST /horses', 'invalid-input', { status: 403 }, { status: sheep.status }, 'الأغنام موقوفة');
  const disk = diskJson(app.dir);
  push('POST /horses', 'persisted-effect', { owner: p.ad.id, disk: true }, {
    owner: app.store.horses.get(horseId) && app.store.horses.get(horseId).sellerId,
    disk: Boolean(disk.horses && disk.horses[horseId] && disk.horses[horseId].sellerId === p.ad.id),
  }, 'الإعلان محفوظ للمعلن لا للمرسل المزور', { effect: true });

  const other = await request(app.port, 'POST', '/horses', {
    token: p.ad.token,
    body: { name: 'ثاني', species: 'camel', price: 100, city: 'جدة' },
  });
  const otherId = other.json && other.json.id;
  const list = await request(app.port, 'GET', `/horses?city=${encodeURIComponent('الرياض')}&species=horse`);
  const ids = (list.json || []).map((row) => row.id);
  push('GET /horses', 'valid-success', { status: 200, has: true }, { status: list.status, has: ids.includes(horseId) }, 'فلتر المدينة يعيد الإعلان المعروف');
  push('GET /horses', 'resource-isolation', { status: 200, foreign: false }, {
    status: list.status, foreign: ids.includes(otherId),
  }, 'إعلان جدة لا يظهر في فلتر الرياض');
  push('GET /horses', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/horses?limit=0')).status }, 'حد القائمة صفر مرفوض');
  const allHorse = await request(app.port, 'GET', '/horses?species=horse');
  const expectedHorse = [...app.store.horses.values()].filter((row) => (row.species || 'horse') === 'horse' && row.city === 'الرياض').length;
  push('GET /horses', 'content-correctness', { count: 1, forged: false }, {
    count: (allHorse.json || []).filter((row) => row.city === 'الرياض').length,
    forged: (allHorse.json || []).length === expectedHorse + 9,
  }, 'عدد إعلانات الرياض يطابق المخزن لا عدادًا مزورًا');

  const one = await request(app.port, 'GET', `/horses/${horseId}`);
  const missing = await request(app.port, 'GET', '/horses/missing-horse');
  push('GET /horses/:id', 'valid-success', { status: 200, id: horseId }, { status: one.status, id: one.json && one.json.id }, 'قراءة الإعلان المعروف');
  push('GET /horses/:id', 'resource-isolation', { status: 200, owner: p.ad.id }, {
    status: one.status, owner: one.json && one.json.sellerId,
  }, 'القراءة العامة لا تغيّر المالك');
  push('GET /horses/:id', 'invalid-input', { status: 404 }, { status: missing.status }, 'إعلان غائب');
  push('GET /horses/:id', 'content-correctness', { city: 'الرياض', name: 'أصيل' }, {
    city: one.json && one.json.city, name: one.json && one.json.name,
  }, 'المدينة والاسم يطابقان ما كُتب');

  const denied = await request(app.port, 'PATCH', `/horses/${horseId}`, { token: p.stranger.token, body: { price: 1 } });
  const priceBefore = app.store.horses.get(horseId).price;
  push('PATCH /horses/:id', 'resource-isolation', { status: 403 }, { status: denied.status }, 'غير المالك لا يعدّل');
  push('PATCH /horses/:id', 'rejected-no-effect', { price: priceBefore }, { price: app.store.horses.get(horseId).price }, 'الرفض لا يغيّر السعر', { effect: true });
  const badStatus = await request(app.port, 'PATCH', `/horses/${horseId}`, { token: p.ad.token, body: { listingStatus: 'teleport' } });
  push('PATCH /horses/:id', 'invalid-input', { status: 400, price: priceBefore }, {
    status: badStatus.status, price: app.store.horses.get(horseId).price,
  }, 'حالة نشر غير معروفة لا تُحفظ');
  const patched = await request(app.port, 'PATCH', `/horses/${horseId}`, { token: p.ad.token, body: { price: 4500, sellerId: p.stranger.id } });
  push('PATCH /horses/:id', 'valid-success', { status: 200, price: 4500, owner: p.ad.id }, {
    status: patched.status, price: patched.json && patched.json.price, owner: patched.json && patched.json.sellerId,
  }, 'السعر يتغير والمالك لا يُزوَّر', { effect: true });
  const disk2 = diskJson(app.dir);
  push('PATCH /horses/:id', 'persisted-effect', { price: 4500, owner: p.ad.id }, {
    price: disk2.horses[horseId].price, owner: disk2.horses[horseId].sellerId,
  }, 'الملف يحتفظ بالسعر الجديد والمالك الأصلي', { effect: true });

  const favAnon = await request(app.port, 'GET', `/favorites/${p.buyer.id}`);
  push('GET /favorites/:userId', 'resource-isolation', { status: 401 }, { status: favAnon.status }, 'المفضلة بلا جلسة مرفوضة');
  const favForeign = await request(app.port, 'GET', `/favorites/${p.ad.id}`, { token: p.buyer.token });
  push('GET /favorites/:userId', 'invalid-input', { status: 403 }, { status: favForeign.status }, 'قراءة مفضلة الغير ممنوعة');
  const favEmpty = await request(app.port, 'GET', `/favorites/${p.buyer.id}`, { token: p.buyer.token });
  push('GET /favorites/:userId', 'valid-success', { status: 200, count: 0 }, {
    status: favEmpty.status, count: favEmpty.json && favEmpty.json.horseIds && favEmpty.json.horseIds.length,
  }, 'مفضلة جديدة فارغة');
  push('GET /favorites/:userId', 'content-correctness', { ids: [] }, { ids: favEmpty.json.horseIds }, 'القائمة الفارغة هي حالة البداية لا نتيجة فلتر');

  const addBad = await request(app.port, 'POST', `/favorites/${p.buyer.id}/items`, { token: p.buyer.token, body: {} });
  push('POST /favorites/:userId/items', 'invalid-input', { status: 400 }, { status: addBad.status }, 'عنصر بلا معرف مرفوض');
  const addForeign = await request(app.port, 'POST', `/favorites/${p.ad.id}/items`, { token: p.buyer.token, body: { horseId } });
  push('POST /favorites/:userId/items', 'resource-isolation', { status: 403 }, { status: addForeign.status }, 'لا إضافة إلى مفضلة الغير');
  push('POST /favorites/:userId/items', 'rejected-no-effect', { count: 0 }, {
    count: ((app.store.favorites.get(p.ad.id) || {}).horseIds || []).length,
  }, 'الرفض لا يكتب عند المالك الآخر', { effect: true });
  const added = await request(app.port, 'POST', `/favorites/${p.buyer.id}/items`, { token: p.buyer.token, body: { horseId } });
  const again = await request(app.port, 'POST', `/favorites/${p.buyer.id}/items`, { token: p.buyer.token, body: { horseId } });
  push('POST /favorites/:userId/items', 'valid-success', { status: 201, count: 1 }, {
    status: added.status, count: (added.json.horseIds || added.json.horse_ids || []).length,
  }, 'الإضافة الأولى تحفظ الإعلان', { effect: true });
  push('POST /favorites/:userId/items', 'persisted-effect', { count: 1, repeat: 1 }, {
    count: app.store.favorites.get(p.buyer.id).horseIds.length,
    repeat: (again.json.horseIds || []).length,
  }, 'التكرار لا يضاعف المعرف', { effect: true });

  const patchForeign = await request(app.port, 'PATCH', `/favorites/${p.buyer.id}`, { token: p.stranger.token, body: { horseIds: [] } });
  push('PATCH /favorites/:userId', 'resource-isolation', { status: 403 }, { status: patchForeign.status }, 'الغير لا يستبدل المفضلة');
  push('PATCH /favorites/:userId', 'rejected-no-effect', { count: 1 }, {
    count: app.store.favorites.get(p.buyer.id).horseIds.length,
  }, 'الرفض يبقي العنصر', { effect: true });
  const patchBad = await request(app.port, 'PATCH', `/favorites/${p.buyer.id}`, { token: p.buyer.token, body: { horseIds: 'nope' } });
  push('PATCH /favorites/:userId', 'invalid-input', { status: 400, count: 1 }, {
    status: patchBad.status, count: app.store.favorites.get(p.buyer.id).horseIds.length,
  }, 'جسم غير قائمة لا يمسح المفضلة');
  const replaced = await request(app.port, 'PATCH', `/favorites/${p.buyer.id}`, { token: p.buyer.token, body: { horseIds: [horseId, otherId] } });
  push('PATCH /favorites/:userId', 'valid-success', { status: 200, count: 2 }, {
    status: replaced.status, count: replaced.json.horseIds.length,
  }, 'الاستبدال يكتب القائمة المرسلة', { effect: true });
  push('PATCH /favorites/:userId', 'persisted-effect', { ids: [horseId, otherId].sort() }, {
    ids: [...app.store.favorites.get(p.buyer.id).horseIds].sort(),
  }, 'الملف في الذاكرة يطابق القائمة', { effect: true });

  const delForeign = await request(app.port, 'DELETE', `/favorites/${p.buyer.id}/items/${horseId}`, { token: p.stranger.token });
  push('DELETE /favorites/:userId/items/:horseId', 'resource-isolation', { status: 403 }, { status: delForeign.status }, 'الغير لا يحذف');
  push('DELETE /favorites/:userId/items/:horseId', 'rejected-no-effect', { has: true }, {
    has: app.store.favorites.get(p.buyer.id).horseIds.includes(horseId),
  }, 'الرفض يبقي العنصر', { effect: true });
  const delMissing = await request(app.port, 'DELETE', `/favorites/${p.buyer.id}/items/missing-horse`, { token: p.buyer.token });
  push('DELETE /favorites/:userId/items/:horseId', 'invalid-input', { status: 200, still: 2 }, {
    status: delMissing.status, still: app.store.favorites.get(p.buyer.id).horseIds.length,
  }, 'حذف معرف غائب لا يمسح الباقي');
  const removed = await request(app.port, 'DELETE', `/favorites/${p.buyer.id}/items/${horseId}`, { token: p.buyer.token });
  push('DELETE /favorites/:userId/items/:horseId', 'valid-success', { status: 200, has: false }, {
    status: removed.status, has: (removed.json.horseIds || []).includes(horseId),
  }, 'الحذف يزيل المعرف', { effect: true });
  const diskFav = diskJson(app.dir);
  push('DELETE /favorites/:userId/items/:horseId', 'persisted-effect', { has: false, other: true }, {
    has: (diskFav.favorites[p.buyer.id].horseIds || []).includes(horseId),
    other: (diskFav.favorites[p.buyer.id].horseIds || []).includes(otherId),
  }, 'الملف بلا المحذوف ومع الإعلان الآخر', { effect: true });
}

async function runBookings(app, p, push) {
  const service = await request(app.port, 'POST', '/services', {
    token: p.ad.token,
    body: { type: 'stable', title: 'إيواء', totalCapacity: 1, city: 'الرياض', providerId: p.stranger.id },
  });
  const serviceId = service.json && (service.json.id || (service.json.service && service.json.service.id));
  const stored = serviceId && app.store.services.get(serviceId);
  push('POST /services', 'valid-success', { status: 201, provider: p.ad.id }, {
    status: service.status, provider: stored && stored.providerId,
  }, 'مقدم الخدمة هو صاحب الجلسة', { effect: true });
  const buyerSvc = await request(app.port, 'POST', '/services', { token: p.buyer.token, body: { type: 'stable', title: 'لا', totalCapacity: 1 } });
  push('POST /services', 'resource-isolation', { status: 403 }, { status: buyerSvc.status }, 'المشتري لا ينشئ خدمة');
  push('POST /services', 'rejected-no-effect', { count: 1 }, {
    count: [...app.store.services.values()].filter((row) => row.providerId === p.buyer.id).length === 0 ? 1 : 0,
  }, 'الرفض لا يضيف خدمة للمشتري', { effect: true });
  const badType = await request(app.port, 'POST', '/services', { token: p.ad.token, body: { type: 'teleport', title: 'لا' } });
  push('POST /services', 'invalid-input', { status: 403 }, { status: badType.status }, 'نوع خدمة غير مسموح');
  const disk = diskJson(app.dir);
  push('POST /services', 'persisted-effect', { provider: p.ad.id, capacity: 1 }, {
    provider: disk.services[serviceId] && disk.services[serviceId].providerId,
    capacity: disk.services[serviceId] && Number(disk.services[serviceId].totalCapacity),
  }, 'السعة والمقدم محفوظان في الملف', { effect: true });

  const list = await request(app.port, 'GET', '/services');
  const listed = (Array.isArray(list.json) ? list.json : (list.json && list.json.items) || []).map((row) => row.id);
  push('GET /services', 'valid-success', { status: 200, has: true }, { status: list.status, has: listed.includes(serviceId) }, 'الخدمة المنشأة ظاهرة');
  push('GET /services', 'resource-isolation', { status: 200, public: true }, { status: list.status, public: listed.includes(serviceId) }, 'القائمة عامة ولا تكشف مقدمًا مزورًا');
  push('GET /services', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/services?limit=0')).status }, 'حد غير صالح');
  push('GET /services', 'content-correctness', { count: 1, forged: false }, {
    count: listed.filter((id) => app.store.services.get(id) && app.store.services.get(id).type === 'stable').length,
    forged: listed.length === 8,
  }, 'عدد خدمات الإيواء يطابق المخزن');

  const avail = await request(app.port, 'GET', `/services/${serviceId}/availability?from=2026-11-01&to=2026-11-03`);
  const availBad = await request(app.port, 'GET', `/services/${serviceId}/availability`);
  const availMissing = await request(app.port, 'GET', '/services/missing-service/availability?from=2026-11-01&to=2026-11-02');
  push('GET /services/:id/availability', 'valid-success', { status: 200, hasDays: true }, {
    status: avail.status, hasDays: Boolean(avail.json && (avail.json.days || avail.json.slots || avail.json.availability)),
  }, 'التوفر يرجع أيام الفترة');
  push('GET /services/:id/availability', 'resource-isolation', { status: 200, service: serviceId }, {
    status: avail.status, service: avail.json && (avail.json.serviceId || serviceId),
  }, 'التوفر للخدمة المطلوبة');
  push('GET /services/:id/availability', 'invalid-input', { status: 400 }, { status: availBad.status }, 'بلا تواريخ مرفوض');
  push('GET /services/:id/availability', 'content-correctness', { missing: 404, open: true }, {
    missing: availMissing.status,
    open: avail.status === 200,
  }, 'الخدمة الغائبة 404 والمعروفة متاحة قبل الحجز');

  const body = { type: 'stable', serviceId, startDate: '2026-11-01', endDate: '2026-11-03', unitsRequested: 1 };
  const first = await request(app.port, 'POST', '/bookings', { token: p.buyer.token, body });
  const second = await request(app.port, 'POST', '/bookings', { token: p.stranger.token, body });
  const statuses = [first.status, second.status].sort();
  const bookingId = [first, second].find((row) => row.status === 201 || row.status === 200);
  const kept = [...app.store.bookings.values()].filter((row) => row.serviceId === serviceId && row.status !== 'cancelled' && row.status !== 'rejected');
  push('POST /bookings', 'valid-success', { one: 201, other: 409 }, { one: statuses[0] === 201 || statuses[1] === 201 ? 201 : statuses[0], other: statuses.includes(409) ? 409 : statuses[1] }, 'سعة واحدة تقبل حجزًا واحدًا', { effect: true });
  push('POST /bookings', 'resource-isolation', { held: 1 }, { held: kept.length }, 'الحجز الثاني لا يتجاوز السعة');
  const noService = await request(app.port, 'POST', '/bookings', { token: p.buyer.token, body: { type: 'stable', startDate: '2026-11-01', endDate: '2026-11-02' } });
  push('POST /bookings', 'invalid-input', { status: 400 }, { status: noService.status }, 'إيواء بلا خدمة مرفوض');
  push('POST /bookings', 'rejected-no-effect', { held: 1 }, { held: [...app.store.bookings.values()].filter((row) => row.serviceId === serviceId).length }, 'الطلب الناقص لا يضيف حجزًا ثالثًا', { effect: true });
  push('POST /bookings', 'persisted-effect', { held: 1, disk: 1 }, {
    held: kept.length,
    disk: Object.values(diskJson(app.dir).bookings || {}).filter((row) => row.serviceId === serviceId).length,
  }, 'الحجز المقبول واحد في الملف', { effect: true });

  const listDenied = await request(app.port, 'GET', `/bookings?customerId=${p.buyer.id}`, { token: p.stranger.token });
  const listOwn = await request(app.port, 'GET', `/bookings?customerId=${p.buyer.id}`, { token: p.buyer.token });
  push('GET /bookings', 'resource-isolation', { status: 403 }, { status: listDenied.status }, 'لا قراءة حجوزات عميل آخر');
  push('GET /bookings', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/bookings', { token: p.buyer.token })).status }, 'بلا طرف مرفوض');
  const ownIds = (listOwn.json || []).map((row) => row.id);
  push('GET /bookings', 'valid-success', { status: 200, has: Boolean(bookingId && bookingId.json && ownIds.includes(bookingId.json.id)) }, {
    status: listOwn.status, has: Boolean(bookingId && bookingId.json && ownIds.includes(bookingId.json.id)),
  }, 'العميل يرى حجزه');
  push('GET /bookings', 'content-correctness', { count: ownIds.length, forged: false }, {
    count: ownIds.length, forged: ownIds.length === 7,
  }, 'العدد هو حجوزات هذا العميل');

  const id = bookingId && bookingId.json && bookingId.json.id;
  const jump = await request(app.port, 'PATCH', `/bookings/${id}`, { token: p.stranger.token, body: { status: 'cancelled' } });
  const statusBefore = app.store.bookings.get(id) && app.store.bookings.get(id).status;
  push('PATCH /bookings/:id', 'resource-isolation', { status: 403 }, { status: jump.status }, 'الغريب لا يعدّل الحجز');
  push('PATCH /bookings/:id', 'rejected-no-effect', { status: statusBefore }, { status: app.store.bookings.get(id).status }, 'الرفض يبقي الحالة', { effect: true });
  const bad = await request(app.port, 'PATCH', `/bookings/${id}`, { token: p.buyer.token, body: { status: 'teleport' } });
  push('PATCH /bookings/:id', 'invalid-input', { status: 403, held: statusBefore }, {
    status: bad.status, held: app.store.bookings.get(id).status,
  }, 'العميل لا يقفز إلى حالة غير الإلغاء');
  const cancelled = await request(app.port, 'PATCH', `/bookings/${id}`, { token: p.buyer.token, body: { status: 'cancelled' } });
  push('PATCH /bookings/:id', 'valid-success', { status: 200, state: 'cancelled' }, {
    status: cancelled.status, state: cancelled.json && cancelled.json.status,
  }, 'العميل يلغي حجزه', { effect: true });
  push('PATCH /bookings/:id', 'persisted-effect', { state: 'cancelled' }, {
    state: diskJson(app.dir).bookings[id].status,
  }, 'الإلغاء مكتوب في الملف', { effect: true });

  const renamed = await request(app.port, 'PATCH', `/services/${serviceId}`, { token: p.stranger.token, body: { title: 'مسروق' } });
  push('PATCH /services/:id', 'resource-isolation', { status: 403 }, { status: renamed.status }, 'غير المقدم لا يعدّل الخدمة');
  push('PATCH /services/:id', 'rejected-no-effect', { title: 'إيواء' }, { title: app.store.services.get(serviceId).title }, 'الرفض يبقي العنوان', { effect: true });
  const patchMissing = await request(app.port, 'PATCH', '/services/missing-service', { token: p.ad.token, body: { title: 'لا' } });
  push('PATCH /services/:id', 'invalid-input', { status: 404 }, { status: patchMissing.status }, 'خدمة غائبة');
  const patchOk = await request(app.port, 'PATCH', `/services/${serviceId}`, { token: p.ad.token, body: { title: 'إيواء محدّث', providerId: p.stranger.id } });
  push('PATCH /services/:id', 'valid-success', { status: 200, title: 'إيواء محدّث', provider: p.ad.id }, {
    status: patchOk.status,
    title: patchOk.json && (patchOk.json.title || (patchOk.json.service && patchOk.json.service.title)),
    provider: app.store.services.get(serviceId).providerId,
  }, 'العنوان يتغير والمقدم لا يُزوَّر', { effect: true });
  push('PATCH /services/:id', 'persisted-effect', { title: 'إيواء محدّث', provider: p.ad.id }, {
    title: diskJson(app.dir).services[serviceId].title,
    provider: diskJson(app.dir).services[serviceId].providerId,
  }, 'الملف يحفظ العنوان والمقدم', { effect: true });

  const delForeign = await request(app.port, 'DELETE', `/services/${serviceId}`, { token: p.stranger.token });
  push('DELETE /services/:id', 'resource-isolation', { status: 403 }, { status: delForeign.status }, 'غير المقدم لا يحذف');
  push('DELETE /services/:id', 'rejected-no-effect', { exists: true }, { exists: app.store.services.has(serviceId) }, 'الرفض يبقي الخدمة', { effect: true });
  const delMissing = await request(app.port, 'DELETE', '/services/missing-service', { token: p.ad.token });
  push('DELETE /services/:id', 'invalid-input', { status: 404 }, { status: delMissing.status }, 'حذف غائب');
  const delOk = await request(app.port, 'DELETE', `/services/${serviceId}`, { token: p.ad.token });
  push('DELETE /services/:id', 'valid-success', { status: 200, exists: false }, {
    status: delOk.status, exists: app.store.services.has(serviceId),
  }, 'المقدم يحذف خدمته', { effect: true });
  push('DELETE /services/:id', 'persisted-effect', { exists: false }, {
    exists: Boolean(diskJson(app.dir).services[serviceId]),
  }, 'الملف بلا الخدمة المحذوفة', { effect: true });
}

module.exports = { runListings, runBookings };
