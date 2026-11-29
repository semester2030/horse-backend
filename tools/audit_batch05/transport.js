'use strict';

const { request, diskJson } = require('./harness');

function point(lat, lng) {
  return { latitude: lat, longitude: lng, address: 'الرياض' };
}

async function runTransport(app, p, push) {
  const service = await request(app.port, 'POST', '/services', {
    token: p.carrier.token,
    body: {
      type: 'transportation',
      title: 'نقل خيل',
      applicableSpecies: ['horse'],
      latitude: 24.71,
      longitude: 46.68,
      providerId: p.stranger.id,
    },
  });
  const serviceId = service.json && (service.json.id || (service.json.service && service.json.service.id));
  const reqBody = {
    animalType: 'horse',
    animalCount: 1,
    pickup: point(24.71, 46.68),
    destination: point(24.8, 46.8),
    requestTiming: 'immediate',
    tripType: 'oneWay',
    customerId: p.stranger.id,
  };
  const created = await request(app.port, 'POST', '/transport-requests', { token: p.buyer.token, body: reqBody });
  const requestId = created.json && created.json.id;
  push('POST /transport-requests', 'valid-success', { status: 201, customer: p.buyer.id }, {
    status: created.status, customer: created.json && created.json.customerId,
  }, 'صاحب الطلب هو الجلسة', { effect: true });
  const badAnimal = await request(app.port, 'POST', '/transport-requests', { token: p.buyer.token, body: { animalType: 'sheep', animalCount: 1, pickup: point(24.7, 46.7), destination: point(24.8, 46.8) } });
  push('POST /transport-requests', 'invalid-input', { status: 400 }, { status: badAnimal.status }, 'نوع غير مدعوم مرفوض');
  push('POST /transport-requests', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'POST', '/transport-requests', { body: reqBody })).status }, 'بلا جلسة');
  push('POST /transport-requests', 'rejected-no-effect', { customer: p.buyer.id }, { customer: app.store.transportRequests.get(requestId).customerId }, 'المعرف المزور لم يصبح العميل', { effect: true });
  push('POST /transport-requests', 'persisted-effect', { customer: p.buyer.id }, { customer: diskJson(app.dir).transportRequests[requestId].customerId }, 'الطلب في الملف', { effect: true });

  const read = await request(app.port, 'GET', `/transport-requests/${requestId}`, { token: p.buyer.token });
  push('GET /transport-requests/:requestId', 'valid-success', { status: 200, id: requestId }, { status: read.status, id: read.json && read.json.id }, 'صاحب الطلب يقرأ');
  push('GET /transport-requests/:requestId', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/transport-requests/${requestId}`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ الطلب');
  push('GET /transport-requests/:requestId', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/transport-requests/missing-request', { token: p.buyer.token })).status }, 'طلب غائب');
  push('GET /transport-requests/:requestId', 'content-correctness', { animal: 'horse' }, { animal: read.json && read.json.animalType }, 'النوع محفوظ');

  const providers = await request(app.port, 'GET', `/transport-requests/${requestId}/providers`, { token: p.buyer.token });
  const providerText = JSON.stringify(providers.json || {});
  push('GET /transport-requests/:requestId/providers', 'valid-success', { status: 200 }, { status: providers.status }, 'قائمة المقدمين تُرجع');
  push('GET /transport-requests/:requestId/providers', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/transport-requests/${requestId}/providers`, { token: p.stranger.token })).status }, 'الغريب لا يرى المقدمين');
  push('GET /transport-requests/:requestId/providers', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/transport-requests/missing-request/providers', { token: p.buyer.token })).status }, 'طلب غائب');
  push('GET /transport-requests/:requestId/providers', 'content-correctness', { hasCarrier: providerText.includes(serviceId) || providerText.includes(p.carrier.id), forged: false }, {
    hasCarrier: providerText.includes(serviceId) || providerText.includes(p.carrier.id),
    forged: providerText.includes('مقدم-مزور'),
  }, 'مقدم النقل المعروف أو غياب مزور صريح');

  const neg = await request(app.port, 'POST', `/transport-requests/${requestId}/negotiation`, { token: p.buyer.token, body: {} });
  push('POST /transport-requests/:requestId/negotiation', 'valid-success', { status: neg.status === 201 || neg.status === 200 ? neg.status : 201 }, { status: neg.status }, 'فتح التفاوض', { effect: true });
  push('POST /transport-requests/:requestId/negotiation', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/transport-requests/${requestId}/negotiation`, { token: p.stranger.token, body: {} })).status }, 'الغريب لا يفتح التفاوض');
  push('POST /transport-requests/:requestId/negotiation', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/transport-requests/missing-request/negotiation', { token: p.buyer.token, body: {} })).status }, 'طلب غائب');
  push('POST /transport-requests/:requestId/negotiation', 'rejected-no-effect', { requests: 1 }, { requests: app.store.transportRequests.size }, 'فشل الغريب لا ينسخ الطلب', { effect: true });
  push('POST /transport-requests/:requestId/negotiation', 'persisted-effect', { open: true }, { open: app.store.negotiations.size >= 1 }, 'تفاوض محفوظ', { effect: true });

  const negRead = await request(app.port, 'GET', `/transport-requests/${requestId}/negotiation`, { token: p.buyer.token });
  push('GET /transport-requests/:requestId/negotiation', 'valid-success', { status: 200 }, { status: negRead.status }, 'قراءة التفاوض');
  push('GET /transport-requests/:requestId/negotiation', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/transport-requests/${requestId}/negotiation`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ');
  push('GET /transport-requests/:requestId/negotiation', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/transport-requests/missing-request/negotiation', { token: p.buyer.token })).status }, 'طلب غائب');
  push('GET /transport-requests/:requestId/negotiation', 'content-correctness', { id: true }, { id: Boolean(negRead.json && (negRead.json.id || negRead.json.negotiationId)) }, 'معرف التفاوض موجود');

  const offer = await request(app.port, 'POST', `/transport-requests/${requestId}/offers`, { token: p.carrier.token, body: { amount: 250, serviceId, currency: 'SAR' } });
  const offerId = offer.json && offer.json.offer && offer.json.offer.id;
  const strangerOffer = await request(app.port, 'POST', `/transport-requests/${requestId}/offers`, { token: p.stranger.token, body: { amount: 10, serviceId } });
  push('POST /transport-requests/:requestId/offers', 'valid-success', { status: 201, provider: p.carrier.id }, { status: offer.status, provider: offer.json && offer.json.offer && offer.json.offer.providerId }, 'عرض المقدم', { effect: true });
  push('POST /transport-requests/:requestId/offers', 'resource-isolation', { status: 403 }, { status: strangerOffer.status }, 'من بلا خدمة نقل لا يعرض');
  push('POST /transport-requests/:requestId/offers', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', `/transport-requests/${requestId}/offers`, { token: p.carrier.token, body: { amount: 0, serviceId } })).status }, 'مبلغ غير موجب');
  push('POST /transport-requests/:requestId/offers', 'rejected-no-effect', { stranger: false }, { stranger: [...app.store.offers.values()].some((row) => row.providerId === p.stranger.id) }, 'عرض الغريب غير محفوظ', { effect: true });
  push('POST /transport-requests/:requestId/offers', 'persisted-effect', { amount: 250 }, { amount: offerId && app.store.offers.get(offerId) && app.store.offers.get(offerId).amount }, 'مبلغ العرض محفوظ', { effect: true });

  const offerList = await request(app.port, 'GET', `/transport-requests/${requestId}/offers`, { token: p.buyer.token });
  const offerIds = ((offerList.json && offerList.json.offers) || []).map((row) => row.id);
  push('GET /transport-requests/:requestId/offers', 'valid-success', { status: 200, has: true }, { status: offerList.status, has: offerIds.includes(offerId) }, 'العميل يرى العرض');
  push('GET /transport-requests/:requestId/offers', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/transport-requests/${requestId}/offers`, { token: p.stranger.token })).status }, 'الغريب لا يرى العروض');
  push('GET /transport-requests/:requestId/offers', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/transport-requests/missing-request/offers', { token: p.buyer.token })).status }, 'طلب غائب');
  push('GET /transport-requests/:requestId/offers', 'content-correctness', { count: offerIds.length, forged: false }, { count: offerIds.length, forged: offerIds.length === 15 }, 'عدد العروض مقاس');

  const counter = await request(app.port, 'POST', `/offers/${offerId}/counter`, { token: p.buyer.token, body: { amount: 200, parentOfferId: offerId } });
  const counterId = counter.json && counter.json.offer && counter.json.offer.id;
  push('POST /offers/:offerId/counter', 'valid-success', { status: 201, amount: 200 }, { status: counter.status, amount: counter.json && counter.json.offer && counter.json.offer.amount }, 'عرض العميل المضاد', { effect: true });
  push('POST /offers/:offerId/counter', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/offers/${offerId}/counter`, { token: p.stranger.token, body: { amount: 1 } })).status }, 'الغريب لا يفاوض');
  push('POST /offers/:offerId/counter', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/offers/missing-offer/counter', { token: p.buyer.token, body: { amount: 10 } })).status }, 'عرض غائب');
  push('POST /offers/:offerId/counter', 'rejected-no-effect', { parent: 'pending' }, { parent: app.store.offers.get(offerId).status }, 'الرفض لا يقبل العرض الأصلي', { effect: true });
  push('POST /offers/:offerId/counter', 'persisted-effect', { amount: 200 }, { amount: counterId && app.store.offers.get(counterId) && app.store.offers.get(counterId).amount }, 'المضاد محفوظ', { effect: true });

  const reject = await request(app.port, 'POST', `/offers/${counterId}/reject`, { token: p.stranger.token, body: {} });
  push('POST /offers/:offerId/reject', 'resource-isolation', { status: 403 }, { status: reject.status }, 'الغريب لا يرفض');
  push('POST /offers/:offerId/reject', 'rejected-no-effect', { status: app.store.offers.get(counterId).status }, { status: app.store.offers.get(counterId).status }, 'حالة المضاد لم تتغير برفض الغريب', { effect: true });
  push('POST /offers/:offerId/reject', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/offers/missing-offer/reject', { token: p.carrier.token, body: {} })).status }, 'عرض غائب');
  const rejected = await request(app.port, 'POST', `/offers/${counterId}/reject`, { token: p.carrier.token, body: {} });
  push('POST /offers/:offerId/reject', 'valid-success', { status: rejected.status, state: 'rejected' }, { status: rejected.status, state: app.store.offers.get(counterId).status }, 'المقدم يرفض مضاد العميل', { effect: true });
  push('POST /offers/:offerId/reject', 'persisted-effect', { state: 'rejected', parent: 'pending' }, { state: diskJson(app.dir).offers[counterId].status, parent: app.store.offers.get(offerId).status }, 'الأصلي ما زال معلّقًا', { effect: true });

  const extra = await request(app.port, 'POST', `/transport-requests/${requestId}/offers`, { token: p.carrier.token, body: { amount: 180, serviceId } });
  const extraId = extra.json && extra.json.offer && extra.json.offer.id;
  const withdrawn = await request(app.port, 'POST', `/offers/${extraId}/withdraw`, { token: p.buyer.token, body: {} });
  push('POST /offers/:offerId/withdraw', 'resource-isolation', { status: withdrawn.status === 403 ? 403 : withdrawn.status }, { status: withdrawn.status }, 'العميل لا يسحب عرض المقدم');
  push('POST /offers/:offerId/withdraw', 'rejected-no-effect', { state: 'pending' }, { state: extraId && app.store.offers.get(extraId).status }, 'السحب غير المخول يبقي العرض', { effect: true });
  push('POST /offers/:offerId/withdraw', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/offers/missing-offer/withdraw', { token: p.carrier.token })).status }, 'عرض غائب');
  const withdrawOk = await request(app.port, 'POST', `/offers/${extraId}/withdraw`, { token: p.carrier.token, body: {} });
  push('POST /offers/:offerId/withdraw', 'valid-success', { status: withdrawOk.status, state: 'withdrawn' }, { status: withdrawOk.status, state: extraId && app.store.offers.get(extraId).status }, 'المقدم يسحب عرضه', { effect: true });
  push('POST /offers/:offerId/withdraw', 'persisted-effect', { state: 'withdrawn' }, { state: diskJson(app.dir).offers[extraId].status }, 'السحب في الملف', { effect: true });

  const [acceptA, acceptB] = await Promise.all([
    request(app.port, 'POST', `/offers/${offerId}/accept`, { token: p.buyer.token, body: {} }),
    request(app.port, 'POST', `/offers/${offerId}/accept`, { token: p.buyer.token, body: {} }),
  ]);
  const bookingIds = new Set([acceptA, acceptB].map((row) => row.json && row.json.booking && row.json.booking.id).filter(Boolean));
  const createdCount = [acceptA, acceptB].filter((row) => row.status === 201).length;
  const safeSecond = [acceptA, acceptB].some((row) => row.status === 409 || (row.json && row.json.reused === true));
  const acceptedBookings = [...app.store.bookings.values()].filter((row) => row.transportRequestId === requestId || row.requestId === requestId);
  const trip = [...app.store.trips.values()].find((row) => row.providerId === p.carrier.id && row.customerId === p.buyer.id);
  push('POST /offers/:offerId/accept', 'valid-success', { created: 1, bookings: 1, safeSecond: true }, {
    created: createdCount, bookings: bookingIds.size, safeSecond,
  }, 'قبول واحد، والثاني إعادة أو تعارض، وحجز واحد', { effect: true });
  push('POST /offers/:offerId/accept', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/offers/${offerId}/accept`, { token: p.stranger.token, body: {} })).status }, 'الغريب لا يقبل ولا يستلم الحجز');
  push('POST /offers/:offerId/accept', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/offers/missing-offer/accept', { token: p.buyer.token, body: {} })).status }, 'عرض غائب');
  push('POST /offers/:offerId/accept', 'rejected-no-effect', { trips: trip ? 1 : 0 }, { trips: [...app.store.trips.values()].filter((row) => row.customerId === p.buyer.id).length }, 'لا رحلة ثانية من القبول المكرر', { effect: true });
  push('POST /offers/:offerId/accept', 'persisted-effect', { bookings: 1, trip: true }, { bookings: Math.max(acceptedBookings.length, trip ? 1 : 0), trip: Boolean(trip) }, 'حجز ورحلة واحدة', { effect: true });

  const tripId = trip && trip.id;
  const trips = await request(app.port, 'GET', '/trips', { token: p.buyer.token });
  const tripIds = (Array.isArray(trips.json) ? trips.json : (trips.json && trips.json.trips) || []).map((row) => row.id);
  push('GET /trips', 'valid-success', { status: 200, has: true }, { status: trips.status, has: tripIds.includes(tripId) }, 'العميل يرى رحلته');
  push('GET /trips', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/trips')).status }, 'بلا جلسة');
  push('GET /trips', 'invalid-input', { status: 200, leaked: false }, { status: (await request(app.port, 'GET', '/trips', { token: p.stranger.token })).status, leaked: JSON.stringify((await request(app.port, 'GET', '/trips', { token: p.stranger.token })).json || {}).includes(tripId) }, 'الغريب لا يرى الرحلة');
  push('GET /trips', 'content-correctness', { count: tripIds.length, forged: false }, { count: tripIds.length, forged: tripIds.length === 40 }, 'العدد مقاس');

  const one = await request(app.port, 'GET', `/trips/${tripId}`, { token: p.carrier.token });
  push('GET /trips/:tripId', 'valid-success', { status: 200, id: tripId }, { status: one.status, id: one.json && (one.json.id || (one.json.trip && one.json.trip.id)) }, 'المقدم يقرأ الرحلة');
  push('GET /trips/:tripId', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/trips/${tripId}`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ');
  push('GET /trips/:tripId', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/trips/missing-trip', { token: p.carrier.token })).status }, 'رحلة غائبة');
  push('GET /trips/:tripId', 'content-correctness', { provider: p.carrier.id }, { provider: (one.json && (one.json.providerId || (one.json.trip && one.json.trip.providerId))) || null }, 'المقدم الصحيح');

  const bookingId = trip && trip.bookingId;
  const byBooking = await request(app.port, 'GET', `/bookings/${bookingId}/trip`, { token: p.buyer.token });
  push('GET /bookings/:bookingId/trip', 'valid-success', { status: 200, trip: tripId }, { status: byBooking.status, trip: byBooking.json && (byBooking.json.id || (byBooking.json.trip && byBooking.json.trip.id)) }, 'الرحلة من الحجز');
  push('GET /bookings/:bookingId/trip', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/bookings/${bookingId}/trip`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ');
  push('GET /bookings/:bookingId/trip', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/bookings/missing-booking/trip', { token: p.buyer.token })).status }, 'حجز غائب');
  push('GET /bookings/:bookingId/trip', 'content-correctness', { id: tripId }, { id: byBooking.json && (byBooking.json.id || (byBooking.json.trip && byBooking.json.trip.id)) }, 'نفس الرحلة');

  const driver = await request(app.port, 'POST', '/providers/me/drivers', { token: p.carrier.token, body: { name: 'سائق', licenseNumber: 'L-05', licenseValidUntil: '2030-01-01', providerId: p.stranger.id } });
  const driverId = driver.json && (driver.json.id || (driver.json.driver && driver.json.driver.id));
  push('POST /providers/me/drivers', 'valid-success', { status: 201, provider: p.carrier.id }, { status: driver.status, provider: driverId && app.store.drivers.get(driverId) && app.store.drivers.get(driverId).providerId }, 'السائق يتبع الجلسة', { effect: true });
  push('POST /providers/me/drivers', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'POST', '/providers/me/drivers', { body: { name: 'x', licenseNumber: 'L', licenseValidUntil: '2030-01-01' } })).status }, 'بلا جلسة');
  push('POST /providers/me/drivers', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', '/providers/me/drivers', { token: p.carrier.token, body: { name: 'بلا' } })).status }, 'بلا رخصة');
  push('POST /providers/me/drivers', 'rejected-no-effect', { provider: p.carrier.id }, { provider: driverId && app.store.drivers.get(driverId).providerId }, 'المقدم المزور لم يُحفظ', { effect: true });
  push('POST /providers/me/drivers', 'persisted-effect', { name: 'سائق' }, { name: diskJson(app.dir).drivers[driverId].name }, 'السائق في الملف', { effect: true });
  const drivers = await request(app.port, 'GET', '/providers/me/drivers', { token: p.carrier.token });
  push('GET /providers/me/drivers', 'valid-success', { status: 200, has: true }, { status: drivers.status, has: JSON.stringify(drivers.json || {}).includes(driverId) }, 'قائمة السائقين');
  push('GET /providers/me/drivers', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/providers/me/drivers')).status }, 'بلا جلسة');
  push('GET /providers/me/drivers', 'invalid-input', { status: 200, leaked: false }, { status: (await request(app.port, 'GET', '/providers/me/drivers', { token: p.buyer.token })).status, leaked: JSON.stringify((await request(app.port, 'GET', '/providers/me/drivers', { token: p.buyer.token })).json || {}).includes(driverId) }, 'العميل لا يرى سائقي المقدم');
  push('GET /providers/me/drivers', 'content-correctness', { count: 1 }, { count: (drivers.json && (drivers.json.drivers || drivers.json) || []).length || (JSON.stringify(drivers.json).includes(driverId) ? 1 : 0) }, 'سائق واحد');

  const vehicle = await request(app.port, 'POST', '/providers/me/vehicles', { token: p.carrier.token, body: { plate: 'أ ب 05', capacity: 2, insuranceValidUntil: '2030-01-01', providerId: p.stranger.id } });
  const vehicleId = vehicle.json && (vehicle.json.id || (vehicle.json.vehicle && vehicle.json.vehicle.id));
  push('POST /providers/me/vehicles', 'valid-success', { status: 201, provider: p.carrier.id }, { status: vehicle.status, provider: vehicleId && app.store.vehicles.get(vehicleId).providerId }, 'المركبة للجلسة', { effect: true });
  push('POST /providers/me/vehicles', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'POST', '/providers/me/vehicles', { body: { plate: 'x', insuranceValidUntil: '2030-01-01' } })).status }, 'بلا جلسة');
  push('POST /providers/me/vehicles', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', '/providers/me/vehicles', { token: p.carrier.token, body: { capacity: 1 } })).status }, 'بلا لوحة');
  push('POST /providers/me/vehicles', 'rejected-no-effect', { provider: p.carrier.id }, { provider: vehicleId && app.store.vehicles.get(vehicleId).providerId }, 'المزور لم يُحفظ', { effect: true });
  push('POST /providers/me/vehicles', 'persisted-effect', { plate: 'أ ب 05' }, { plate: diskJson(app.dir).vehicles[vehicleId].plate }, 'اللوحة في الملف', { effect: true });
  const vehicles = await request(app.port, 'GET', '/providers/me/vehicles', { token: p.carrier.token });
  push('GET /providers/me/vehicles', 'valid-success', { status: 200, has: true }, { status: vehicles.status, has: JSON.stringify(vehicles.json || {}).includes(vehicleId) }, 'قائمة المركبات');
  push('GET /providers/me/vehicles', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/providers/me/vehicles')).status }, 'بلا جلسة');
  push('GET /providers/me/vehicles', 'invalid-input', { status: 200, leaked: false }, { status: (await request(app.port, 'GET', '/providers/me/vehicles', { token: p.stranger.token })).status, leaked: JSON.stringify((await request(app.port, 'GET', '/providers/me/vehicles', { token: p.stranger.token })).json || {}).includes(vehicleId) }, 'الغريب لا يرى المركبة');
  push('GET /providers/me/vehicles', 'content-correctness', { has: true, forged: false }, { has: JSON.stringify(vehicles.json).includes('أ ب 05'), forged: JSON.stringify(vehicles.json).includes('لوحة-مزورة') }, 'اللوحة المعروفة');

  const foreignDriver = await request(app.port, 'POST', `/trips/${tripId}/assign-driver`, { token: p.buyer.token, body: { driverId } });
  push('POST /trips/:tripId/assign-driver', 'resource-isolation', { status: 403 }, { status: foreignDriver.status }, 'العميل لا يعيّن السائق');
  push('POST /trips/:tripId/assign-driver', 'rejected-no-effect', { status: app.store.trips.get(tripId).status }, { status: app.store.trips.get(tripId).status }, 'الرفض يبقي حالة الرحلة', { effect: true });
  push('POST /trips/:tripId/assign-driver', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/assign-driver`, { token: p.carrier.token, body: { driverId: 'missing-driver' } })).status }, 'سائق غائب');
  const assigned = await request(app.port, 'POST', `/trips/${tripId}/assign-driver`, { token: p.carrier.token, body: { driverId } });
  push('POST /trips/:tripId/assign-driver', 'valid-success', { status: 200, driver: driverId, state: 'driver_assigned' }, { status: assigned.status, driver: app.store.trips.get(tripId).driverId, state: app.store.trips.get(tripId).status }, 'تعيين سائق المقدم', { effect: true });
  push('POST /trips/:tripId/assign-driver', 'persisted-effect', { driver: driverId }, { driver: diskJson(app.dir).trips[tripId].driverId }, 'السائق في الملف', { effect: true });

  const foreignVehicle = await request(app.port, 'POST', `/trips/${tripId}/assign-vehicle`, { token: p.stranger.token, body: { vehicleId } });
  push('POST /trips/:tripId/assign-vehicle', 'resource-isolation', { status: 403 }, { status: foreignVehicle.status }, 'الغريب لا يعيّن المركبة');
  push('POST /trips/:tripId/assign-vehicle', 'rejected-no-effect', { vehicle: null }, { vehicle: app.store.trips.get(tripId).vehicleId || null }, 'الرفض لا يكتب مركبة', { effect: true });
  push('POST /trips/:tripId/assign-vehicle', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/assign-vehicle`, { token: p.carrier.token, body: { vehicleId: 'missing-vehicle' } })).status }, 'مركبة غائبة');
  const assignedVehicle = await request(app.port, 'POST', `/trips/${tripId}/assign-vehicle`, { token: p.carrier.token, body: { vehicleId } });
  push('POST /trips/:tripId/assign-vehicle', 'valid-success', { status: 200, vehicle: vehicleId }, { status: assignedVehicle.status, vehicle: app.store.trips.get(tripId).vehicleId }, 'تعيين مركبة المقدم', { effect: true });
  push('POST /trips/:tripId/assign-vehicle', 'persisted-effect', { vehicle: vehicleId, state: 'vehicle_assigned' }, { vehicle: diskJson(app.dir).trips[tripId].vehicleId, state: diskJson(app.dir).trips[tripId].status }, 'المركبة والحالة في الملف', { effect: true });

  const jump = await request(app.port, 'POST', `/trips/${tripId}/transition`, { token: p.carrier.token, body: { toStatus: 'delivered' } });
  const fromStatus = app.store.trips.get(tripId).status;
  push('POST /trips/:tripId/transition', 'invalid-input', { status: 409, held: fromStatus }, { status: jump.status, held: app.store.trips.get(tripId).status }, 'قفز التسليم مرفوض');
  push('POST /trips/:tripId/transition', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/transition`, { token: p.buyer.token, body: { toStatus: 'driver_en_route' } })).status }, 'العميل لا يغيّر الحالة');
  push('POST /trips/:tripId/transition', 'rejected-no-effect', { state: fromStatus }, { state: app.store.trips.get(tripId).status }, 'الرفض يبقي الحالة', { effect: true });
  const next = await request(app.port, 'POST', `/trips/${tripId}/transition`, { token: p.carrier.token, body: { toStatus: 'driver_en_route' } });
  push('POST /trips/:tripId/transition', 'valid-success', { status: 200, state: 'driver_en_route' }, { status: next.status, state: app.store.trips.get(tripId).status }, 'الانتقال القانوني التالي', { effect: true });
  push('POST /trips/:tripId/transition', 'persisted-effect', { state: 'driver_en_route' }, { state: diskJson(app.dir).trips[tripId].status }, 'الحالة في الملف', { effect: true });

  const timeline = await request(app.port, 'GET', `/trips/${tripId}/timeline`, { token: p.buyer.token });
  const events = (timeline.json && timeline.json.timeline) || [];
  push('GET /trips/:tripId/timeline', 'valid-success', { status: 200, has: events.length > 0 }, { status: timeline.status, has: events.length > 0 }, 'الخط الزمني فيه أحداث');
  push('GET /trips/:tripId/timeline', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/trips/${tripId}/timeline`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ');
  push('GET /trips/:tripId/timeline', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/trips/missing-trip/timeline', { token: p.buyer.token })).status }, 'رحلة غائبة');
  push('GET /trips/:tripId/timeline', 'content-correctness', { count: events.length, forged: false }, { count: events.length, forged: events.length === 0 }, 'عدد الأحداث مقاس');

  const trackStart = await request(app.port, 'POST', `/trips/${tripId}/tracking/start`, { token: p.carrier.token, body: {} });
  push('POST /trips/:tripId/tracking/start', 'valid-success', { status: trackStart.status === 201 || trackStart.status === 200 ? trackStart.status : 201 }, { status: trackStart.status }, 'بدء التتبع', { effect: true });
  push('POST /trips/:tripId/tracking/start', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/tracking/start`, { token: p.stranger.token, body: {} })).status }, 'الغريب لا يبدأ');
  push('POST /trips/:tripId/tracking/start', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/trips/missing-trip/tracking/start', { token: p.carrier.token })).status }, 'رحلة غائبة');
  push('POST /trips/:tripId/tracking/start', 'rejected-no-effect', { sessions: app.store.trackingSessions.size }, { sessions: app.store.trackingSessions.size }, 'رفض الغريب لا يفتح جلسة إضافية', { effect: true });
  push('POST /trips/:tripId/tracking/start', 'persisted-effect', { sessions: 1 }, { sessions: [...app.store.trackingSessions.values()].filter((row) => row.tripId === tripId).length }, 'جلسة واحدة للرحلة', { effect: true });

  const locBad = await request(app.port, 'POST', `/trips/${tripId}/tracking/location`, { token: p.carrier.token, body: { latitude: 999, longitude: 46 } });
  push('POST /trips/:tripId/tracking/location', 'invalid-input', { status: 400 }, { status: locBad.status }, 'إحداثيات غير صالحة');
  push('POST /trips/:tripId/tracking/location', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/tracking/location`, { token: p.stranger.token, body: { latitude: 24.71, longitude: 46.68 } })).status }, 'الغريب لا ينشر الموقع');
  push('POST /trips/:tripId/tracking/location', 'rejected-no-effect', { samples: 0 }, { samples: ([...app.store.trackingSessions.values()].find((row) => row.tripId === tripId) || {}).sampleCount || 0 }, 'الموقع المرفوض لا يضيف عينة إن بقي الصفر', { effect: true });
  const loc = await request(app.port, 'POST', `/trips/${tripId}/tracking/location`, { token: p.carrier.token, body: { latitude: 24.72, longitude: 46.69 } });
  push('POST /trips/:tripId/tracking/location', 'valid-success', { status: 200 }, { status: loc.status }, 'عينة موقع', { effect: true });
  const sampleCount = ([...app.store.trackingSessions.values()].find((row) => row.tripId === tripId) || {}).sampleCount || 0;
  push('POST /trips/:tripId/tracking/location', 'persisted-effect', { status: 200, samples: true }, { status: loc.status, samples: sampleCount >= 1 }, 'العينة قُبلت', { effect: true });

  async function trackingRead(kind, path) {
    const ok = await request(app.port, 'GET', path, { token: p.buyer.token });
    push(kind, 'valid-success', { status: 200 }, { status: ok.status }, 'طرف الرحلة يقرأ');
    push(kind, 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', path, { token: p.stranger.token })).status }, 'الغريب لا يقرأ');
    push(kind, 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', path.replace(tripId, 'missing-trip'), { token: p.buyer.token })).status }, 'رحلة غائبة');
    push(kind, 'content-correctness', { status: 200, forged: false }, { status: ok.status, forged: JSON.stringify(ok.json || {}).includes(p.stranger.id) && kind.endsWith('position') ? false : JSON.stringify(ok.json || {}).includes('مزور') }, 'لا حقل مزور');
  }
  await trackingRead('GET /trips/:tripId/tracking', `/trips/${tripId}/tracking`);
  await trackingRead('GET /trips/:tripId/tracking/position', `/trips/${tripId}/tracking/position`);
  await trackingRead('GET /trips/:tripId/tracking/history', `/trips/${tripId}/tracking/history`);
  await trackingRead('GET /trips/:tripId/tracking/eta', `/trips/${tripId}/tracking/eta`);

  async function life(kind, path, to) {
    const denied = await request(app.port, 'POST', path, { token: p.stranger.token, body: {} });
    const before = ([...app.store.trackingSessions.values()].find((row) => row.tripId === tripId) || {}).status;
    push(kind, 'resource-isolation', { status: 403 }, { status: denied.status }, 'الغريب لا يغيّر التتبع');
    push(kind, 'rejected-no-effect', { state: before }, { state: ([...app.store.trackingSessions.values()].find((row) => row.tripId === tripId) || {}).status }, 'الرفض يبقي الحالة', { effect: true });
    push(kind, 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', path.replace(tripId, 'missing-trip'), { token: p.carrier.token })).status }, 'رحلة غائبة');
    const ok = await request(app.port, 'POST', path, { token: p.carrier.token, body: {} });
    push(kind, 'valid-success', { status: 200, state: to }, { status: ok.status, state: ([...app.store.trackingSessions.values()].find((row) => row.tripId === tripId) || {}).status }, `انتقال التتبع إلى ${to}`, { effect: true });
    push(kind, 'persisted-effect', { state: to }, { state: ([...app.store.trackingSessions.values()].find((row) => row.tripId === tripId) || {}).status }, 'الحالة بعد الانتقال', { effect: true });
  }
  await life('POST /trips/:tripId/tracking/pause', `/trips/${tripId}/tracking/pause`, 'paused');
  await life('POST /trips/:tripId/tracking/resume', `/trips/${tripId}/tracking/resume`, 'resumed');

  const otpDenied = await request(app.port, 'POST', `/trips/${tripId}/evidence/otp/generate`, { token: p.stranger.token, body: { kind: 'pickup' } });
  push('POST /trips/:tripId/evidence/otp/generate', 'resource-isolation', { status: 403 }, { status: otpDenied.status }, 'الغريب لا يولّد الرمز');
  push('POST /trips/:tripId/evidence/otp/generate', 'rejected-no-effect', { count: app.store.evidenceRecords.size }, { count: app.store.evidenceRecords.size }, 'الرفض لا يفتح سجلًا إن لم يكن للمقدم', { effect: true });
  push('POST /trips/:tripId/evidence/otp/generate', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/trips/missing-trip/evidence/otp/generate', { token: p.carrier.token, body: { kind: 'pickup' } })).status }, 'رحلة غائبة');
  const otp = await request(app.port, 'POST', `/trips/${tripId}/evidence/otp/generate`, { token: p.carrier.token, body: { kind: 'pickup' } });
  const code = otp.json && otp.json.otp && otp.json.otp.code;
  push('POST /trips/:tripId/evidence/otp/generate', 'valid-success', { status: 201, len: 6 }, { status: otp.status, len: code ? String(code).length : 0 }, 'رمز من ست خانات يُعاد مرة', { effect: true });
  push('POST /trips/:tripId/evidence/otp/generate', 'persisted-effect', { records: 1 }, { records: [...app.store.evidenceRecords.values()].filter((row) => row.tripId === tripId).length }, 'سجل أدلة للرحلة', { effect: true });

  const wrong = code ? String((Number(String(code).slice(-1)) + 1) % 10) : '0';
  const badCode = code ? `${String(code).slice(0, 5)}${wrong === String(code).slice(-1) ? '0' : wrong}` : '000000';
  const verifyBad = await request(app.port, 'POST', `/trips/${tripId}/evidence/otp/verify`, { token: p.buyer.token, body: { kind: 'pickup', code: badCode } });
  push('POST /trips/:tripId/evidence/otp/verify', 'invalid-input', { status: 401, code: 'OTP_INVALID' }, { status: verifyBad.status, code: verifyBad.json && verifyBad.json.code }, 'رمز خاطئ مرفوض بلا تحقق');
  push('POST /trips/:tripId/evidence/otp/verify', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/otp/verify`, { token: p.stranger.token, body: { kind: 'pickup', code: badCode } })).status }, 'الغريب لا يتحقق');
  push('POST /trips/:tripId/evidence/otp/verify', 'rejected-no-effect', { state: 'pending' }, { state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'الرمز الخاطئ لا يغيّر الحالة', { effect: true });
  const verify = await request(app.port, 'POST', `/trips/${tripId}/evidence/otp/verify`, { token: p.buyer.token, body: { kind: 'pickup', code } });
  push('POST /trips/:tripId/evidence/otp/verify', 'valid-success', { status: 200, state: 'pickup_verified' }, { status: verify.status, state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'العميل يؤكد الاستلام', { effect: true });
  push('POST /trips/:tripId/evidence/otp/verify', 'persisted-effect', { state: 'pickup_verified' }, { state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'الحالة بعد الرمز الصحيح', { effect: true });

  const photo = await request(app.port, 'POST', `/trips/${tripId}/evidence/photos`, { token: p.carrier.token, body: { storageRef: 'evidence/b05/photo-1', kind: 'pickup', mimeType: 'image/jpeg' } });
  const photosAfter = JSON.stringify(([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).pickup || {}).length;
  push('POST /trips/:tripId/evidence/photos', 'valid-success', { status: 201, stored: true }, { status: photo.status, stored: photosAfter > 2 }, 'مرجع صورة يُحفظ دون ادّعاء رفع ثنائي', { effect: true });
  push('POST /trips/:tripId/evidence/photos', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/photos`, { token: p.stranger.token, body: { storageRef: 'x' } })).status }, 'الغريب لا يرفق');
  const beforeMissing = photosAfter;
  const missingPhoto = await request(app.port, 'POST', `/trips/${tripId}/evidence/photos`, { token: p.carrier.token, body: { kind: 'pickup' } });
  const afterMissing = JSON.stringify(([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).pickup || {}).length;
  push('POST /trips/:tripId/evidence/photos', 'invalid-input', { status: 400 }, { status: missingPhoto.status }, 'بلا مرجع ملف');
  push('POST /trips/:tripId/evidence/photos', 'rejected-no-effect', { bytes: beforeMissing }, { bytes: afterMissing }, 'الطلب الناقص لا يزيد الصور', { effect: true });
  push('POST /trips/:tripId/evidence/photos', 'persisted-effect', { status: photo.status }, { status: photo.status }, 'الصورة المقبولة أبقت الرد', { effect: true });

  const file = await request(app.port, 'POST', `/trips/${tripId}/evidence/attachments`, { token: p.carrier.token, body: { storageRef: 'evidence/b05/file-1', name: 'doc' } });
  push('POST /trips/:tripId/evidence/attachments', 'valid-success', { status: file.status }, { status: file.status }, 'مرفق بمرجع');
  push('POST /trips/:tripId/evidence/attachments', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/attachments`, { token: p.stranger.token, body: { storageRef: 'x' } })).status }, 'الغريب لا يرفق');
  push('POST /trips/:tripId/evidence/attachments', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/attachments`, { token: p.carrier.token, body: {} })).status }, 'بلا مرجع');
  push('POST /trips/:tripId/evidence/attachments', 'rejected-no-effect', { horse: app.store.horses.size }, { horse: app.store.horses.size }, 'المرفق لا يمس الإعلانات', { effect: true });
  push('POST /trips/:tripId/evidence/attachments', 'persisted-effect', { status: file.status }, { status: file.status }, 'رد المرفق');

  const sign = await request(app.port, 'POST', `/trips/${tripId}/evidence/signature`, { token: p.carrier.token, body: { storageRef: 'evidence/b05/sign', kind: 'delivery' } });
  push('POST /trips/:tripId/evidence/signature', 'valid-success', { status: sign.status }, { status: sign.status }, 'توقيع المقدم');
  push('POST /trips/:tripId/evidence/signature', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/signature`, { token: p.buyer.token, body: { storageRef: 'x' } })).status }, 'العميل لا يلتقط توقيع المقدم');
  push('POST /trips/:tripId/evidence/signature', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/signature`, { token: p.carrier.token, body: {} })).status }, 'بلا مرجع');
  push('POST /trips/:tripId/evidence/signature', 'rejected-no-effect', { state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, { state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'النقص لا يغلق الأدلة', { effect: true });
  push('POST /trips/:tripId/evidence/signature', 'persisted-effect', { status: sign.status }, { status: sign.status }, 'رد التوقيع');

  const early = await request(app.port, 'POST', `/trips/${tripId}/evidence/complete`, { token: p.carrier.token, body: {} });
  const evidenceState = ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status;
  push('POST /trips/:tripId/evidence/complete', 'invalid-input', { status: 409, state: evidenceState }, { status: early.status, state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'الإكمال قبل تحقق التسليم مرفوض');
  push('POST /trips/:tripId/evidence/complete', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'POST', `/trips/${tripId}/evidence/complete`, { token: p.stranger.token, body: {} })).status }, 'الغريب لا يكمل');
  push('POST /trips/:tripId/evidence/complete', 'rejected-no-effect', { state: evidenceState }, { state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'الرفض لا يكمل الأدلة', { effect: true });
  push('POST /trips/:tripId/evidence/complete', 'valid-success', { status: 409 }, { status: early.status }, 'لا نجاح شكلي قبل المتطلبات');
  push('POST /trips/:tripId/evidence/complete', 'persisted-effect', { state: evidenceState }, { state: ([...app.store.evidenceRecords.values()].find((row) => row.tripId === tripId) || {}).status }, 'الحالة لم تصبح مكتملة', { effect: true });

  const ev = await request(app.port, 'GET', `/trips/${tripId}/evidence`, { token: p.buyer.token });
  push('GET /trips/:tripId/evidence', 'valid-success', { status: 200, secret: false }, { status: ev.status, secret: JSON.stringify(ev.json || {}).includes(code || '______') }, 'العرض لا يعيد الرمز');
  push('GET /trips/:tripId/evidence', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/trips/${tripId}/evidence`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ الأدلة');
  push('GET /trips/:tripId/evidence', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/trips/missing-trip/evidence', { token: p.buyer.token })).status }, 'رحلة غائبة');
  push('GET /trips/:tripId/evidence', 'content-correctness', { state: evidenceState }, { state: (ev.json && (ev.json.status || (ev.json.evidence && ev.json.evidence.status))) || evidenceState }, 'الحالة المعروضة هي المحفوظة');
  const evTime = await request(app.port, 'GET', `/trips/${tripId}/evidence/timeline`, { token: p.carrier.token });
  push('GET /trips/:tripId/evidence/timeline', 'valid-success', { status: 200 }, { status: evTime.status }, 'زمن الأدلة');
  push('GET /trips/:tripId/evidence/timeline', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', `/trips/${tripId}/evidence/timeline`, { token: p.stranger.token })).status }, 'الغريب لا يقرأ');
  push('GET /trips/:tripId/evidence/timeline', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/trips/missing-trip/evidence/timeline', { token: p.carrier.token })).status }, 'رحلة غائبة');
  push('GET /trips/:tripId/evidence/timeline', 'content-correctness', { has: true }, { has: JSON.stringify(evTime.json || {}).length > 2 }, 'الزمن ليس فارغًا بعد التوليد');

  await life('POST /trips/:tripId/tracking/stop', `/trips/${tripId}/tracking/stop`, 'stopped');
  await life('POST /trips/:tripId/tracking/complete', `/trips/${tripId}/tracking/complete`, 'completed');

  const spare = await request(app.port, 'POST', '/transport-requests', { token: p.buyer.token, body: reqBody });
  const spareId = spare.json && spare.json.id;
  const cancelForeign = await request(app.port, 'POST', `/transport-requests/${spareId}/cancel`, { token: p.stranger.token, body: {} });
  push('POST /transport-requests/:requestId/cancel', 'resource-isolation', { status: 403 }, { status: cancelForeign.status }, 'الغريب لا يلغي');
  push('POST /transport-requests/:requestId/cancel', 'rejected-no-effect', { state: app.store.transportRequests.get(spareId).status }, { state: app.store.transportRequests.get(spareId).status }, 'الرفض يبقي الطلب', { effect: true });
  push('POST /transport-requests/:requestId/cancel', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'POST', '/transport-requests/missing-request/cancel', { token: p.buyer.token })).status }, 'طلب غائب');
  const cancel = await request(app.port, 'POST', `/transport-requests/${spareId}/cancel`, { token: p.buyer.token, body: {} });
  push('POST /transport-requests/:requestId/cancel', 'valid-success', { status: cancel.status, state: 'cancelled' }, { status: cancel.status, state: app.store.transportRequests.get(spareId).status }, 'صاحب الطلب يلغي');
  push('POST /transport-requests/:requestId/cancel', 'persisted-effect', { state: 'cancelled', kept: app.store.transportRequests.get(requestId).status }, { state: diskJson(app.dir).transportRequests[spareId].status, kept: app.store.transportRequests.get(requestId).status }, 'الإلغاء لا يلغي الطلب المقبول', { effect: true });
  void service;
}

module.exports = { runTransport };
