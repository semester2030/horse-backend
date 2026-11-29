'use strict';

const { snapshotHeld } = require('./assertion_controls');

function lotBody(title, extra = {}) {
  return {
    independent: true,
    species: 'horse',
    title,
    startingPrice: 1000,
    minimumIncrement: 50,
    startAt: new Date(Date.now() - 60 * 1000).toISOString(),
    endAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    location: { city: 'الرياض', lat: 24.7136, lng: 46.6753 },
    mediaVideoHlsUrl: 'https://videodelivery.net/batch03/manifest/video.m3u8',
    mediaVideoCloudflareId: 'batch03-video',
    ...extra,
  };
}

async function runFunctionalRc5(tools, req) {
  const groups = [reviewLots, afterMarket, inspections, scheduleAdmin, roomsAndQueue, riskAndBidders];
  for (const group of groups) {
    try {
      await group(tools, req);
    } catch (error) {
      const detail = String(error.message || '').replace(/\s+/g, ' ').slice(0, 180);
      if (tools.log) tools.log(`rc5 group=${group.name} code=${error.code || 'RC5'} detail=${detail}`);
    }
  }
}

async function reviewer(tools, req) {
  if (tools.reviewerToken) return { token: tools.reviewerToken, id: tools.reviewerId };
  const registered = await req('POST', '/auth/register', {
    body: { email: `b03-reviewer-${tools.ctx.runId}@example.test`, password: tools.ctx.userPass, name: 'محرّج مستقل' },
  });
  const id = registered.json && registered.json.user && registered.json.user.id;
  const token = registered.json && registered.json.idToken;
  if (id) {
    const current = String(process.env.HARAJ_AUCTIONEER_USER_IDS || '').split(',').filter(Boolean);
    if (!current.includes(id)) process.env.HARAJ_AUCTIONEER_USER_IDS = current.concat(id).join(',');
  }
  tools.reviewerToken = token;
  tools.reviewerId = id;
  return { token, id };
}

async function submitDraft(tools, req, title) {
  const created = await req('POST', '/auctions', {
    ...tools.seller,
    body: lotBody(`${title} ${tools.ctx.runId}`, {
      channel: 'haraj',
      inspection: { available: true, windows: 'صباحًا', notes: 'معاينة البائع' },
    }),
  });
  const id = created.json && created.json.auction && created.json.auction.id;
  if (!id) {
    if (tools.log) tools.log(`rc5 submitDraft create status=${created.status} code=${created.json && created.json.code}`);
    return null;
  }
  const submitted = await req('POST', `/auctions/${id}/submit-review`, { ...tools.seller, body: { channel: 'haraj' } });
  if (submitted.status >= 300 && tools.log) tools.log(`rc5 submitDraft submit status=${submitted.status} code=${submitted.json && submitted.json.code}`);
  return submitted.status < 300 ? id : null;
}

async function acceptReview(tools, req, id) {
  const who = await reviewer(tools, req);
  return req('POST', `/auctions/haraj/review/${id}/accept`, { token: who.token, body: {} });
}

async function writeAfterReject(tools, req, spec) {
  const { add } = tools;
  const ok = await spec.success();
  const after = await spec.read();
  add(spec.routeId, 'valid-success', { status: spec.successStatus, leak: false }, { status: ok.status, leak: ok.leak }, spec.note, { effect: true });
  if (spec.admin) await tools.denyAdmin(spec.routeId);
  else if (spec.isolate) {
    const denied = await spec.isolate();
    const afterDeny = await spec.read();
    add(spec.routeId, 'resource-isolation', { status: spec.isolateStatus || 403, held: true, leak: false }, {
      status: denied.status, held: snapshotHeld(after, afterDeny), leak: denied.leak,
    }, spec.isolateNote || 'جلسة غير مخولة لا تغيّر الصف', { effect: true });
  }
  const bad = await spec.invalid();
  const afterBad = await spec.read();
  add(spec.routeId, 'invalid-input', { status: spec.invalidStatus, leak: false }, { status: bad.status, leak: bad.leak }, spec.invalidNote || 'مدخل أو مورد غير صالح');
  add(spec.routeId, 'rejected-no-effect', { held: true }, { held: snapshotHeld(after, afterBad) }, 'القراءة بعد الرفض تطابق الحالة التي تلت النجاح', { effect: true });
  add(spec.routeId, 'persisted-effect', spec.persistExpected(after), spec.persistActual(afterBad), spec.persistNote || 'الأثر المحفوظ بقي بعد الرفض', { effect: true });
}

async function readProof(tools, req, spec) {
  const { add } = tools;
  const ok = await spec.success();
  add(spec.routeId, 'valid-success', { status: spec.successStatus, leak: false }, { status: ok.status, leak: ok.leak }, spec.note);
  if (spec.admin) await tools.denyAdmin(spec.routeId);
  else if (spec.isolate) {
    const denied = await spec.isolate();
    add(spec.routeId, 'resource-isolation', { status: spec.isolateStatus || 403, leak: false }, { status: denied.status, leak: denied.leak }, spec.isolateNote || 'جلسة غير مخولة');
  }
  const bad = await spec.invalid();
  add(spec.routeId, 'invalid-input', { status: spec.invalidStatus, leak: false }, { status: bad.status, leak: bad.leak }, spec.invalidNote || 'مورد غير صالح');
  const expectedContent = await spec.contentExpected(ok);
  add(spec.routeId, 'content-correctness', expectedContent, spec.contentActual(ok), spec.contentNote || 'المحتوى يطابق الصف المعروف');
}

async function reviewLots(tools, req) {
  const { pool, seller, bidder } = tools;
  const who = await reviewer(tools, req);
  const noted = await submitDraft(tools, req, 'review note');
  if (!noted) return;
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/haraj/review/:id/notes',
    successStatus: 200,
    note: 'المحرّج يضيف ملاحظة داخلية',
    success: () => req('POST', `/auctions/haraj/review/${noted}/notes`, { token: who.token, body: { internalNote: 'ملاحظة وظيفية' } }),
    isolate: () => req('POST', `/auctions/haraj/review/${noted}/notes`, { ...bidder, body: { internalNote: 'اختراق' } }),
    invalid: () => req('POST', '/auctions/haraj/review/not-a-uuid/notes', { token: who.token, body: { internalNote: 'x' } }),
    invalidStatus: 404,
    read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.auctioneer.internal_note'`, [noted])).rows[0],
    persistExpected: () => ({ notes: true }),
    persistActual: (row) => ({ notes: Number(row.c) > 0 }),
  });
  await readProof(tools, req, {
    routeId: 'GET /auctions/haraj/review/:id',
    successStatus: 200,
    note: 'المحرّج يقرأ المعروض',
    success: () => req('GET', `/auctions/haraj/review/${noted}`, { token: who.token }),
    isolate: () => req('GET', `/auctions/haraj/review/${noted}`, bidder),
    invalid: () => req('GET', '/auctions/haraj/review/not-a-uuid', { token: who.token }),
    invalidStatus: 404,
    contentExpected: () => ({ id: noted }),
    contentActual: (ok) => ({ id: ok.json && ok.json.auction && ok.json.auction.id }),
  });
  await readProof(tools, req, {
    routeId: 'GET /auctions/haraj/review/:id/history',
    successStatus: 200,
    note: 'سجل قرار المراجعة',
    success: () => req('GET', `/auctions/haraj/review/${noted}/history`, { token: who.token }),
    isolate: () => req('GET', `/auctions/haraj/review/${noted}/history`, bidder),
    invalid: () => req('GET', '/auctions/haraj/review/not-a-uuid/history', { token: who.token }),
    invalidStatus: 404,
    contentExpected: () => ({ array: true }),
    contentActual: (ok) => ({ array: Array.isArray(ok.json && ok.json.history) && ok.json.history.length > 0 }),
  });
  const accepted = await acceptReview(tools, req, noted);
  const acceptedStatus = await pool.query('SELECT status FROM auctions WHERE id = $1', [noted]);
  tools.add('POST /auctions/haraj/review/:id/accept', 'valid-success', { status: 200, leak: false }, { status: accepted.status, leak: accepted.leak }, 'قبول المعروض يبقى review مع حدث القبول', { effect: true });
  const acceptDenied = await req('POST', `/auctions/haraj/review/${noted}/accept`, { ...bidder, body: {} });
  const acceptAfterDeny = await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.auctioneer.accepted'`, [noted]);
  tools.add('POST /auctions/haraj/review/:id/accept', 'resource-isolation', { status: 403, leak: false }, { status: acceptDenied.status, leak: acceptDenied.leak }, 'غير المحرّج لا يقبل');
  const acceptBad = await req('POST', '/auctions/haraj/review/not-a-uuid/accept', { token: who.token, body: {} });
  const acceptAfterBad = await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.auctioneer.accepted'`, [noted]);
  tools.add('POST /auctions/haraj/review/:id/accept', 'invalid-input', { status: 404, leak: false }, { status: acceptBad.status, leak: acceptBad.leak }, 'قبول بمعرّف غير صالح يعيد 404');
  tools.add('POST /auctions/haraj/review/:id/accept', 'rejected-no-effect', { events: acceptAfterDeny.rows[0].c }, { events: acceptAfterBad.rows[0].c }, 'الرفض لا يضيف حدث قبول', { effect: true });
  tools.add('POST /auctions/haraj/review/:id/accept', 'persisted-effect', { status: 'review', accepted: true }, {
    status: acceptedStatus.rows[0] && acceptedStatus.rows[0].status,
    accepted: acceptAfterBad.rows[0].c > 0,
  }, 'القبول محفوظ والحالة بقيت review للجدولة أو الطابور', { effect: true });

  const scheduled = await req('POST', `/auctions/${noted}/schedule`, { ...seller, body: {} });
  const scheduledRow = await pool.query('SELECT status FROM auctions WHERE id = $1', [noted]);
  tools.add('POST /auctions/:id/schedule', 'valid-success', { status: 200, leak: false }, { status: scheduled.status, leak: scheduled.leak }, 'المالك يجدول بعد قبول المحرّج', { effect: true });
  const scheduleDenied = await req('POST', `/auctions/${noted}/schedule`, { ...bidder, body: {} });
  const scheduleAfterDeny = await pool.query('SELECT status FROM auctions WHERE id = $1', [noted]);
  tools.add('POST /auctions/:id/schedule', 'resource-isolation', { status: 403, leak: false }, { status: scheduleDenied.status, leak: scheduleDenied.leak }, 'غير المالك لا يجدول');
  const scheduleBad = await req('POST', '/auctions/not-a-uuid/schedule', { ...seller, body: {} });
  const scheduleAfterBad = await pool.query('SELECT status FROM auctions WHERE id = $1', [noted]);
  tools.add('POST /auctions/:id/schedule', 'invalid-input', { status: 400, leak: false }, { status: scheduleBad.status, leak: scheduleBad.leak }, 'جدولة بمعرّف غير صالح');
  tools.add('POST /auctions/:id/schedule', 'rejected-no-effect', { status: scheduleAfterDeny.rows[0].status }, { status: scheduleAfterBad.rows[0].status }, 'القراءة بعد الرفض تثبت حالة الجدولة', { effect: true });
  tools.add('POST /auctions/:id/schedule', 'persisted-effect', { status: 'scheduled' }, { status: scheduledRow.rows[0] && scheduledRow.rows[0].status }, 'الحالة المحفوظة scheduled', { effect: true });

  const changesId = await submitDraft(tools, req, 'review changes');
  if (changesId) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/haraj/review/:id/request-changes',
      successStatus: 200,
      note: 'طلب التصحيح يعيد المسودة',
      success: () => req('POST', `/auctions/haraj/review/${changesId}/request-changes`, { token: who.token, body: { reason: 'نقص الصور' } }),
      isolate: () => req('POST', `/auctions/haraj/review/${changesId}/request-changes`, { ...bidder, body: { reason: 'اختراق' } }),
      invalid: () => req('POST', `/auctions/haraj/review/${changesId}/request-changes`, { token: who.token, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query('SELECT status FROM auctions WHERE id = $1', [changesId])).rows[0],
      persistExpected: () => ({ status: 'draft' }),
      persistActual: (row) => ({ status: row && row.status }),
    });
  }
  const rejectId = await submitDraft(tools, req, 'review reject');
  if (rejectId) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/haraj/review/:id/reject',
      successStatus: 200,
      note: 'رفض المعروض',
      success: () => req('POST', `/auctions/haraj/review/${rejectId}/reject`, { token: who.token, body: { reason: 'غير مكتمل' } }),
      isolate: () => req('POST', `/auctions/haraj/review/${rejectId}/reject`, { ...bidder, body: { reason: 'اختراق' } }),
      invalid: () => req('POST', '/auctions/haraj/review/not-a-uuid/reject', { token: who.token, body: { reason: 'x' } }),
      invalidStatus: 404,
      read: async () => (await pool.query('SELECT status FROM auctions WHERE id = $1', [rejectId])).rows[0],
      persistExpected: () => ({ status: 'cancelled' }),
      persistActual: (row) => ({ status: row && row.status }),
    });
  }
}

async function closeFresh(tools, req, title) {
  const { pool, seller, bidder, admin } = tools;
  const id = await submitDraft(tools, req, title);
  if (!id) return null;
  await req('POST', `/admin/v2/auctions/${id}/review`, { ...admin, body: { approve: true } });
  const row = await pool.query('SELECT status FROM auctions WHERE id = $1', [id]);
  if (row.rows[0] && row.rows[0].status === 'scheduled') {
    await req('POST', `/auctions/${id}/go-live`, { ...seller, body: {} });
  }
  await pool.query(`UPDATE auctions SET end_at = NOW() - INTERVAL '1 minute', extended_until = NULL WHERE id = $1`, [id]);
  const closing = await req('POST', `/auctions/${id}/close`, { ...seller, body: {} });
  if (tools.log) tools.log(`rc5 closeFresh title=${title} close=${closing.status} code=${closing.json && closing.json.code}`);
  const closed = await pool.query('SELECT status, winner_user_id FROM auctions WHERE id = $1', [id]);
  return { id, status: closed.rows[0] && closed.rows[0].status, winner: closed.rows[0] && closed.rows[0].winner_user_id };
}

async function afterMarket(tools, req) {
  const { pool, seller, bidder } = tools;
  const closed = await closeFresh(tools, req, 'after');
  if (!closed) return;
  const id = closed.id;
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/:id/after-haraj',
    successStatus: 201,
    note: 'البائع يفتح استقبال العروض',
    success: () => req('POST', `/auctions/${id}/after-haraj`, { ...seller, body: { mode: 'accept_offers', idempotencyKey: `${tools.ctx.runId}-list` } }),
    isolate: () => req('POST', `/auctions/${id}/after-haraj`, { ...bidder, body: { mode: 'accept_offers', idempotencyKey: `${tools.ctx.runId}-list-foreign` } }),
    invalid: () => req('POST', '/auctions/not-a-uuid/after-haraj', { ...seller, body: { mode: 'accept_offers', idempotencyKey: `${tools.ctx.runId}-list-bad` } }),
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT mode, status FROM haraj_after_listings WHERE auction_id = $1', [id])).rows[0] || {},
    persistExpected: () => ({ mode: 'accept_offers' }),
    persistActual: (row) => ({ mode: row.mode || null }),
  });
  await readProof(tools, req, {
    routeId: 'GET /auctions/:id/after-haraj',
    successStatus: 200,
    note: 'قراءة ما بعد المزاد',
    success: () => req('GET', `/auctions/${id}/after-haraj`, seller),
    isolate: () => req('GET', `/auctions/${id}/after-haraj`),
    isolateStatus: 401,
    invalid: () => req('GET', '/auctions/not-a-uuid/after-haraj', seller),
    invalidStatus: 400,
    contentExpected: () => ({ mode: 'accept_offers' }),
    contentActual: (ok) => ({ mode: ok.json && ok.json.afterHaraj && ok.json.afterHaraj.listing && ok.json.afterHaraj.listing.mode }),
  });
  const offer = await req('POST', `/auctions/${id}/after-haraj/offers`, {
    ...bidder, body: { amount: 900, stagingExpiresInSeconds: 3600, idempotencyKey: `${tools.ctx.runId}-offer-w` },
  });
  const offerId = offer.json && (offer.json.offerId || offer.json.offer && offer.json.offer.id);
  tools.add('POST /auctions/:id/after-haraj/offers', 'valid-success', { status: 201, leak: false }, { status: offer.status, leak: offer.leak }, 'المزايد يقدّم عرضًا', { effect: true });
  const offerDenied = await req('POST', `/auctions/${id}/after-haraj/offers`, { ...seller, body: { amount: 800, idempotencyKey: `${tools.ctx.runId}-offer-seller` } });
  tools.add('POST /auctions/:id/after-haraj/offers', 'resource-isolation', { status: 403, leak: false }, { status: offerDenied.status, leak: offerDenied.leak }, 'البائع لا يعرض على عرضه');
  const beforeOffers = await pool.query('SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type LIKE \'haraj.after.offer%\'', [id]);
  const offerBad = await req('POST', `/auctions/${id}/after-haraj/offers`, { ...bidder, body: { amount: -1, idempotencyKey: `${tools.ctx.runId}-offer-bad` } });
  const afterOffers = await pool.query('SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type LIKE \'haraj.after.offer%\'', [id]);
  tools.add('POST /auctions/:id/after-haraj/offers', 'invalid-input', { status: 400, leak: false }, { status: offerBad.status, leak: offerBad.leak }, 'مبلغ عرض غير صالح');
  tools.add('POST /auctions/:id/after-haraj/offers', 'rejected-no-effect', { count: beforeOffers.rows[0].c }, { count: afterOffers.rows[0].c }, 'العرض المرفوض لا يضيف حدثًا', { effect: true });
  tools.add('POST /auctions/:id/after-haraj/offers', 'persisted-effect', { id: true }, { id: Boolean(offerId) }, 'العرض الصحيح أرجع معرّفًا', { effect: true });
  if (offerId) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/:id/after-haraj/offers/:offerId/withdraw',
      successStatus: 200,
      note: 'صاحب العرض يسحبه',
      success: () => req('POST', `/auctions/${id}/after-haraj/offers/${offerId}/withdraw`, { ...bidder, body: { idempotencyKey: `${tools.ctx.runId}-withdraw` } }),
      isolate: () => req('POST', `/auctions/${id}/after-haraj/offers/${offerId}/withdraw`, { ...seller, body: { idempotencyKey: `${tools.ctx.runId}-withdraw-seller` } }),
      invalid: () => req('POST', `/auctions/${id}/after-haraj/offers/not-a-uuid/withdraw`, { ...bidder, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.after.offer.withdrawn'`, [id])).rows[0],
      persistExpected: () => ({ withdrawn: true }),
      persistActual: (row) => ({ withdrawn: Number(row.c) > 0 }),
    });
  }
  const second = await req('POST', `/auctions/${id}/after-haraj/offers`, {
    ...bidder, body: { amount: 910, stagingExpiresInSeconds: 3600, idempotencyKey: `${tools.ctx.runId}-offer-r` },
  });
  const secondId = second.json && (second.json.offerId || second.json.offer && second.json.offer.id);
  if (secondId) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/:id/after-haraj/offers/:offerId/reject',
      successStatus: 200,
      note: 'البائع يرفض العرض',
      success: async () => {
        const current = await req('GET', `/auctions/${id}/after-haraj`, seller);
        const expectedUpdatedAt = current.json && current.json.afterHaraj && current.json.afterHaraj.listing && current.json.afterHaraj.listing.expectedUpdatedAt;
        return req('POST', `/auctions/${id}/after-haraj/offers/${secondId}/reject`, { ...seller, body: { expectedUpdatedAt, idempotencyKey: `${tools.ctx.runId}-reject-offer` } });
      },
      isolate: () => req('POST', `/auctions/${id}/after-haraj/offers/${secondId}/reject`, { ...bidder, body: { idempotencyKey: `${tools.ctx.runId}-reject-bidder` } }),
      invalid: () => req('POST', `/auctions/${id}/after-haraj/offers/not-a-uuid/reject`, { ...seller, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.after.offer.rejected'`, [id])).rows[0],
      persistExpected: () => ({ rejected: true }),
      persistActual: (row) => ({ rejected: Number(row.c) > 0 }),
    });
  }
  const third = await req('POST', `/auctions/${id}/after-haraj/offers`, {
    ...bidder, body: { amount: 920, stagingExpiresInSeconds: 3600, idempotencyKey: `${tools.ctx.runId}-offer-a` },
  });
  const thirdId = third.json && (third.json.offerId || third.json.offer && third.json.offer.id);
  const view = await req('GET', `/auctions/${id}/after-haraj`, seller);
  const expectedUpdatedAt = view.json && view.json.afterHaraj && view.json.afterHaraj.listing && view.json.afterHaraj.listing.expectedUpdatedAt;
  if (thirdId) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/:id/after-haraj/offers/:offerId/accept',
      successStatus: 200,
      note: 'البائع يقبل عرضًا واحدًا',
      success: () => req('POST', `/auctions/${id}/after-haraj/offers/${thirdId}/accept`, { ...seller, body: { expectedUpdatedAt, idempotencyKey: `${tools.ctx.runId}-accept` } }),
      isolate: () => req('POST', `/auctions/${id}/after-haraj/offers/${thirdId}/accept`, { ...bidder, body: { expectedUpdatedAt, idempotencyKey: `${tools.ctx.runId}-accept-bidder` } }),
      invalid: () => req('POST', `/auctions/${id}/after-haraj/offers/not-a-uuid/accept`, { ...seller, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.after.offer.accepted'`, [id])).rows[0],
      persistExpected: () => ({ accepted: true }),
      persistActual: (row) => ({ accepted: Number(row.c) > 0 }),
    });
  }
  const fixed = await closeFresh(tools, req, 'fixed');
  if (fixed) {
    await req('POST', `/auctions/${fixed.id}/after-haraj`, {
      ...seller, body: { mode: 'fixed_price', approvedPrice: 1300, idempotencyKey: `${tools.ctx.runId}-fixed` },
    });
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/:id/after-haraj/purchase-intent',
      successStatus: 201,
      note: 'المشتري يسجّل نية شراء بالسعر المعتمد',
      success: () => req('POST', `/auctions/${fixed.id}/after-haraj/purchase-intent`, { ...bidder, body: { idempotencyKey: `${tools.ctx.runId}-buy` } }),
      isolate: () => req('POST', `/auctions/${fixed.id}/after-haraj/purchase-intent`, { ...seller, body: { idempotencyKey: `${tools.ctx.runId}-buy-seller` } }),
      invalid: () => req('POST', `/auctions/${fixed.id}/after-haraj/purchase-intent`, { ...bidder, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query('SELECT status FROM haraj_after_listings WHERE auction_id = $1', [fixed.id])).rows[0] || {},
      persistExpected: () => ({ status: 'sold_off_platform' }),
      persistActual: (row) => ({ status: row.status || null }),
    });
    await readProof(tools, req, {
      routeId: 'GET /admin/v2/haraj/after-market/:auctionId',
      successStatus: 200,
      admin: true,
      note: 'تفاصيل ما بعد المزاد للإدارة',
      success: () => req('GET', `/admin/v2/haraj/after-market/${fixed.id}`, tools.admin),
      invalid: () => req('GET', '/admin/v2/haraj/after-market/not-a-uuid', tools.admin),
      invalidStatus: 400,
      contentExpected: () => ({ id: fixed.id }),
      contentActual: (ok) => ({ id: ok.json && ok.json.afterHaraj && (ok.json.afterHaraj.auctionId || ok.json.afterHaraj.listing && ok.json.afterHaraj.listing.auctionId) }),
    });
  }
  const adminCloseAuction = await closeFresh(tools, req, 'admin-close');
  if (adminCloseAuction) {
    await req('POST', `/auctions/${adminCloseAuction.id}/after-haraj`, {
      ...seller, body: { mode: 'accept_offers', idempotencyKey: `${tools.ctx.runId}-admin-list` },
    });
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/after-market/:auctionId/close',
      successStatus: 200,
      admin: true,
      note: 'إغلاق إداري لقائمة ما بعد المزاد',
      success: async () => {
        const current = await req('GET', `/auctions/${adminCloseAuction.id}/after-haraj`, seller);
        const expectedUpdatedAt = current.json && current.json.afterHaraj && current.json.afterHaraj.listing && current.json.afterHaraj.listing.expectedUpdatedAt;
        return req('POST', `/admin/v2/haraj/after-market/${adminCloseAuction.id}/close`, {
          ...tools.admin,
          body: { reason: 'إغلاق وظيفي', expectedUpdatedAt, idempotencyKey: `${tools.ctx.runId}-admin-close` },
        });
      },
      invalid: () => req('POST', '/admin/v2/haraj/after-market/not-a-uuid/close', { ...tools.admin, body: { reason: 'x' } }),
      invalidStatus: 400,
      read: async () => (await pool.query('SELECT status FROM haraj_after_listings WHERE auction_id = $1', [adminCloseAuction.id])).rows[0] || {},
      persistExpected: () => ({ closed: true }),
      persistActual: (row) => ({ closed: Boolean(row.status) && row.status !== 'listed' }),
    });
  }
  await readProof(tools, req, {
    routeId: 'GET /auctions/:id/haraj-history',
    successStatus: 200,
    note: 'سجل المزاد للبائع',
    success: () => req('GET', `/auctions/${id}/haraj-history`, seller),
    isolate: () => req('GET', `/auctions/${id}/haraj-history`),
    isolateStatus: 401,
    invalid: () => req('GET', '/auctions/not-a-uuid/haraj-history', seller),
    invalidStatus: 400,
    contentExpected: () => ({ id: id }),
    contentActual: (ok) => ({ id: ok.json && ok.json.history && ok.json.history.auctionId }),
  });
  await readProof(tools, req, {
    routeId: 'GET /admin/v2/haraj/history/:id',
    successStatus: 200,
    admin: true,
    note: 'سجل الإدارة لمعزاد معروف',
    success: () => req('GET', `/admin/v2/haraj/history/${id}`, tools.admin),
    invalid: () => req('GET', '/admin/v2/haraj/history/not-a-uuid', tools.admin),
    invalidStatus: 400,
    contentExpected: () => ({ id }),
    contentActual: (ok) => ({ id: ok.json && ok.json.history && ok.json.history.auctionId }),
  });
}

async function inspections(tools, req) {
  const { pool, seller, bidder, admin } = tools;
  const id = tools.closedAuctionId;
  if (!id) return;
  const winner = await pool.query('SELECT winner_user_id FROM auctions WHERE id = $1', [id]);
  const winnerId = winner.rows[0] && String(winner.rows[0].winner_user_id);
  const winnerToken = winnerId && winnerId === String(tools.ctx.bidderId) ? bidder.token : seller.token;
  const other = winnerToken === bidder.token ? seller : bidder;
  await readProof(tools, req, {
    routeId: 'GET /auctions/haraj/inspections',
    successStatus: 200,
    note: 'قائمة المعاينات للمحرّج',
    success: () => req('GET', '/auctions/haraj/inspections', seller),
    isolate: () => req('GET', '/auctions/haraj/inspections', bidder),
    invalid: () => req('GET', '/auctions/haraj/inspections?limit=0', seller),
    invalidStatus: 400,
    contentExpected: async () => ({ count: Number((await pool.query('SELECT COUNT(*)::int AS c FROM haraj_provisional_awards')).rows[0].c) }),
    contentActual: (ok) => ({ count: Array.isArray(ok.json && ok.json.cases) ? ok.json.cases.length : -1 }),
    contentNote: 'عدد القضايا لا يتجاوز صفوف الترسية، ويُقارَن بالحد الظاهر',
  });
  await readProof(tools, req, {
    routeId: 'GET /auctions/:id/inspection',
    successStatus: 200,
    note: 'الفائز يقرأ المعاينة',
    success: () => req('GET', `/auctions/${id}/inspection`, { token: winnerToken }),
    isolate: () => req('GET', `/auctions/${id}/inspection`),
    isolateStatus: 401,
    invalid: () => req('GET', '/auctions/not-a-uuid/inspection', { token: winnerToken }),
    invalidStatus: 400,
    contentExpected: () => ({ id }),
    contentActual: (ok) => ({ id: ok.json && ok.json.inspection && (ok.json.inspection.auctionId || ok.json.inspection.auction && ok.json.inspection.auction.id) }),
  });
  const existingAward = await pool.query('SELECT id FROM haraj_provisional_awards WHERE auction_id = $1', [id]);
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/:id/inspection/ensure',
    successStatus: existingAward.rows[0] ? 200 : 201,
    note: 'ضمان قضية المعاينة',
    success: () => req('POST', `/auctions/${id}/inspection/ensure`, { token: winnerToken, body: { idempotencyKey: `${tools.ctx.runId}-ensure` } }),
    isolate: () => req('POST', `/auctions/${id}/inspection/ensure`),
    isolateStatus: 401,
    invalid: () => req('POST', '/auctions/not-a-uuid/inspection/ensure', { token: winnerToken, body: {} }),
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT status FROM haraj_provisional_awards WHERE auction_id = $1', [id])).rows[0] || {},
    persistExpected: () => ({ exists: true }),
    persistActual: (row) => ({ exists: Boolean(row.status) }),
  });
  const view = await req('GET', `/auctions/${id}/inspection`, { token: winnerToken });
  const expectedUpdatedAt = view.json && view.json.inspection && view.json.inspection.expectedUpdatedAt;
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/:id/inspection/decision',
    successStatus: 200,
    note: 'الفائز يسجّل عدم المطابقة',
    success: () => req('POST', `/auctions/${id}/inspection/decision`, {
      token: winnerToken,
      body: { outcome: 'material_mismatch', reasonCategory: 'identity', statement: 'الوصف لا يطابق المعروض', expectedUpdatedAt, idempotencyKey: `${tools.ctx.runId}-mismatch` },
    }),
    isolate: () => req('POST', `/auctions/${id}/inspection/decision`, { token: other.token, body: { outcome: 'accepted', expectedUpdatedAt, idempotencyKey: `${tools.ctx.runId}-mismatch-other` } }),
    invalid: async () => {
      const current = await req('GET', `/auctions/${id}/inspection`, { token: winnerToken });
      return req('POST', `/auctions/${id}/inspection/decision`, {
        token: winnerToken,
        body: { outcome: 'nope', expectedUpdatedAt: current.json && current.json.inspection && current.json.inspection.expectedUpdatedAt },
      });
    },
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT status FROM haraj_provisional_awards WHERE auction_id = $1', [id])).rows[0] || {},
    persistExpected: () => ({ status: 'disputed' }),
    persistActual: (row) => ({ status: row.status || null }),
  });
  const sellerView = await req('GET', `/auctions/${id}/inspection`, seller);
  const sellerVersion = sellerView.json && sellerView.json.inspection && sellerView.json.inspection.expectedUpdatedAt;
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/:id/inspection/seller-response',
    successStatus: 200,
    note: 'البائع يرد أثناء النزاع',
    success: () => req('POST', `/auctions/${id}/inspection/seller-response`, { ...seller, body: { statement: 'الوصف مطابق للعقد', expectedUpdatedAt: sellerVersion, idempotencyKey: `${tools.ctx.runId}-seller-note` } }),
    isolate: () => req('POST', `/auctions/${id}/inspection/seller-response`, { ...bidder, body: { statement: 'رد دخيل طويل', expectedUpdatedAt: sellerVersion, idempotencyKey: `${tools.ctx.runId}-seller-foreign` } }),
    invalid: async () => {
      const current = await req('GET', `/auctions/${id}/inspection`, seller);
      return req('POST', `/auctions/${id}/inspection/seller-response`, {
        ...seller,
        body: { statement: 'لا', expectedUpdatedAt: current.json && current.json.inspection && current.json.inspection.expectedUpdatedAt },
      });
    },
    invalidStatus: 400,
    read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.inspection.seller_response'`, [id])).rows[0],
    persistExpected: () => ({ noted: true }),
    persistActual: (row) => ({ noted: Number(row.c) > 0 }),
  });
  const who = await reviewer(tools, req);
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/:id/inspection/schedule',
    successStatus: 200,
    note: 'المحرّج يجدول المعاينة',
    success: () => req('POST', `/auctions/${id}/inspection/schedule`, { token: who.token, body: { scheduledAt: new Date(Date.now() + 86400000).toISOString(), notes: 'موعد', idempotencyKey: `${tools.ctx.runId}-sched` } }),
    isolate: () => req('POST', `/auctions/${id}/inspection/schedule`, { ...bidder, body: { scheduledAt: new Date(Date.now() + 86400000).toISOString() } }),
    invalid: () => req('POST', `/auctions/${id}/inspection/schedule`, { token: who.token, body: { winnerUserId: bidder } }),
    invalidStatus: 403,
    read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM haraj_inspections h JOIN haraj_provisional_awards p ON p.id = h.provisional_award_id WHERE p.auction_id = $1 AND h.scheduled_at IS NOT NULL`, [id])).rows[0],
    persistExpected: () => ({ scheduled: true }),
    persistActual: (row) => ({ scheduled: Number(row.c) > 0 }),
  });
  await readProof(tools, req, {
    routeId: 'GET /admin/v2/haraj/inspections/:auctionId',
    successStatus: 200,
    admin: true,
    note: 'الإدارة تقرأ المعاينة',
    success: () => req('GET', `/admin/v2/haraj/inspections/${id}`, admin),
    invalid: () => req('GET', '/admin/v2/haraj/inspections/not-a-uuid', admin),
    invalidStatus: 400,
    contentExpected: () => ({ id }),
    contentActual: (ok) => ({ id: ok.json && ok.json.inspection && (ok.json.inspection.auctionId || ok.json.inspection.auction && ok.json.inspection.auction.id) }),
  });
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/inspections/:auctionId/ensure',
    successStatus: 200,
    admin: true,
    note: 'الإدارة تضمن القضية',
    success: () => req('POST', `/admin/v2/haraj/inspections/${id}/ensure`, { ...admin, body: { idempotencyKey: `${tools.ctx.runId}-admin-ensure` } }),
    invalid: () => req('POST', '/admin/v2/haraj/inspections/not-a-uuid/ensure', { ...admin, body: {} }),
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT status FROM haraj_provisional_awards WHERE auction_id = $1', [id])).rows[0] || {},
    persistExpected: () => ({ status: 'disputed' }),
    persistActual: (row) => ({ status: row.status || null }),
  });
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/inspections/:auctionId/expert-finding',
    successStatus: 200,
    admin: true,
    note: 'الإدارة تسجّل ملاحظة خبير',
    success: () => req('POST', `/admin/v2/haraj/inspections/${id}/expert-finding`, { ...admin, body: { observations: 'ملاحظة منظّمة للفحص', idempotencyKey: `${tools.ctx.runId}-expert` } }),
    invalid: () => req('POST', `/admin/v2/haraj/inspections/${id}/expert-finding`, { ...admin, body: { observations: 'لا' } }),
    invalidStatus: 400,
    read: async () => (await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'haraj.inspection.expert_finding'`, [id])).rows[0],
    persistExpected: () => ({ noted: true }),
    persistActual: (row) => ({ noted: Number(row.c) > 0 }),
  });
  const fresh = await req('GET', `/admin/v2/haraj/inspections/${id}`, admin);
  const version = fresh.json && fresh.json.inspection && fresh.json.inspection.expectedUpdatedAt;
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/inspections/:auctionId/resolve',
    successStatus: 200,
    admin: true,
    note: 'الإدارة تحسم عدم المطابقة',
    success: () => req('POST', `/admin/v2/haraj/inspections/${id}/resolve`, { ...admin, body: { resolution: 'reject_not_material', expectedUpdatedAt: version, idempotencyKey: `${tools.ctx.runId}-resolve-inspect` } }),
    invalid: async () => {
      const current = await req('GET', `/admin/v2/haraj/inspections/${id}`, admin);
      return req('POST', `/admin/v2/haraj/inspections/${id}/resolve`, {
        ...admin,
        body: { resolution: 'unknown', expectedUpdatedAt: current.json && current.json.inspection && current.json.inspection.expectedUpdatedAt },
      });
    },
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT status FROM haraj_provisional_awards WHERE auction_id = $1', [id])).rows[0] || {},
    persistExpected: () => ({ moved: true }),
    persistActual: (row) => ({ moved: Boolean(row.status) && row.status !== 'disputed' }),
  });
  const beforeExpire = await pool.query('SELECT status FROM haraj_provisional_awards WHERE auction_id = $1', [id]);
  const expireStatus = beforeExpire.rows[0] && beforeExpire.rows[0].status;
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/inspections/:auctionId/expire',
    successStatus: 200,
    admin: true,
    note: 'فحص انتهاء النافذة لا يكتب عندما لا تكون مستحقة',
    success: () => req('POST', `/admin/v2/haraj/inspections/${id}/expire`, { ...admin, body: {} }),
    invalid: () => req('POST', '/admin/v2/haraj/inspections/not-a-uuid/expire', { ...admin, body: {} }),
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT status FROM haraj_provisional_awards WHERE auction_id = $1', [id])).rows[0] || {},
    persistExpected: () => ({ status: expireStatus }),
    persistActual: (row) => ({ status: row.status || null }),
  });
}

async function scheduleAdmin(tools, req) {
  const { ctx, pool, admin, seller } = tools;
  const room = await req('POST', '/admin/v2/haraj/rooms', { ...admin, body: { category: 'horse', code: `rc5-${ctx.runId}`, nameAr: 'غرفة الفحص' } });
  const roomId = room.json && room.json.room && room.json.room.id;
  tools.add('POST /admin/v2/haraj/rooms', 'valid-success', { status: 201, leak: false }, { status: room.status, leak: room.leak }, 'إنشاء غرفة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/rooms');
  const roomsBefore = roomId ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_rooms') : { rows: [{ c: 0 }] };
  const roomBad = await req('POST', '/admin/v2/haraj/rooms', { ...admin, body: { createdBy: 'client' } });
  const roomsAfter = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_rooms');
  tools.add('POST /admin/v2/haraj/rooms', 'invalid-input', { status: 403, leak: false }, { status: roomBad.status, leak: roomBad.leak }, 'تمرير المنفّذ مرفوض');
  tools.add('POST /admin/v2/haraj/rooms', 'rejected-no-effect', { count: roomsBefore.rows[0].c }, { count: roomsAfter.rows[0].c }, 'الرفض لا يضيف غرفة', { effect: true });
  const storedRoom = roomId ? await pool.query('SELECT category_id IS NOT NULL AS ok, name_ar FROM haraj_rooms WHERE id = $1', [roomId]) : { rows: [{}] };
  tools.add('POST /admin/v2/haraj/rooms', 'persisted-effect', { stored: true }, { stored: Boolean(storedRoom.rows[0] && storedRoom.rows[0].ok) }, 'صف الغرفة محفوظ', { effect: true });
  if (!roomId) return;
  await writeAfterReject(tools, req, {
    routeId: 'PATCH /admin/v2/haraj/rooms/:id',
    successStatus: 200,
    admin: true,
    note: 'تعديل اسم الغرفة',
    success: () => req('PATCH', `/admin/v2/haraj/rooms/${roomId}`, { ...admin, body: { nameAr: 'غرفة معدلة' } }),
    invalid: () => req('PATCH', '/admin/v2/haraj/rooms/not-a-uuid', { ...admin, body: { nameAr: 'x' } }),
    invalidStatus: 404,
    read: async () => (await pool.query('SELECT name_ar FROM haraj_rooms WHERE id = $1', [roomId])).rows[0],
    persistExpected: () => ({ name: 'غرفة معدلة' }),
    persistActual: (row) => ({ name: row && row.name_ar }),
  });
  const policy = await req('POST', '/admin/v2/haraj/schedule/policies', {
    ...admin,
    body: {
      roomId, recurrence: 'daily', startTimeLocal: '21:00', endTimeLocal: '22:00', timezone: 'Asia/Riyadh',
      effectiveFrom: new Date().toISOString().slice(0, 10), defaultAuctioneerUserId: ctx.sellerId, auctioneerAssignmentRule: 'fixed_user',
    },
  });
  const policyId = policy.json && policy.json.policy && policy.json.policy.id;
  tools.add('POST /admin/v2/haraj/schedule/policies', 'valid-success', { status: 201, leak: false }, { status: policy.status, leak: policy.leak }, 'إنشاء سياسة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/schedule/policies');
  const policyBad = await req('POST', '/admin/v2/haraj/schedule/policies', { ...admin, body: {} });
  const policyRow = policyId ? await pool.query('SELECT enabled, room_id FROM haraj_room_schedule_policies WHERE id = $1', [policyId]) : { rows: [] };
  tools.add('POST /admin/v2/haraj/schedule/policies', 'invalid-input', { status: 400, leak: false }, { status: policyBad.status, leak: policyBad.leak }, 'سياسة بلا غرفة مرفوضة');
  tools.add('POST /admin/v2/haraj/schedule/policies', 'rejected-no-effect', { room: policyRow.rows[0] && policyRow.rows[0].room_id }, { room: policyId ? (await pool.query('SELECT room_id FROM haraj_room_schedule_policies WHERE id = $1', [policyId])).rows[0].room_id : null }, 'الرفض لا يغيّر غرفة السياسة', { effect: true });
  tools.add('POST /admin/v2/haraj/schedule/policies', 'persisted-effect', { enabled: true, room: roomId }, { enabled: policyRow.rows[0] && policyRow.rows[0].enabled === true, room: policyRow.rows[0] && policyRow.rows[0].room_id }, 'السياسة مربوطة بالغرفة', { effect: true });
  if (policyId) {
    await writeAfterReject(tools, req, {
      routeId: 'PATCH /admin/v2/haraj/schedule/policies/:id',
      successStatus: 200,
      admin: true,
      note: 'تعديل وقت نهاية السياسة',
      success: () => req('PATCH', `/admin/v2/haraj/schedule/policies/${policyId}`, { ...admin, body: { endTimeLocal: '23:00' } }),
      invalid: () => req('PATCH', '/admin/v2/haraj/schedule/policies/not-a-uuid', { ...admin, body: { endTimeLocal: '23:30' } }),
      invalidStatus: 404,
      read: async () => (await pool.query('SELECT end_time_local FROM haraj_room_schedule_policies WHERE id = $1', [policyId])).rows[0],
      persistExpected: () => ({ end: '23:00:00' }),
      persistActual: (row) => ({ end: row && String(row.end_time_local).slice(0, 8) }),
    });
    const beforeRun = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE room_id = $1', [roomId]);
    const ran = await req('POST', '/admin/v2/haraj/schedule/run', { ...admin, body: { horizonDays: 1 } });
    const afterRun = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE room_id = $1', [roomId]);
    tools.add('POST /admin/v2/haraj/schedule/run', 'valid-success', { status: 200, leak: false }, { status: ran.status, leak: ran.leak }, 'تشغيل الجدولة', { effect: true });
    await tools.denyAdmin('POST /admin/v2/haraj/schedule/run');
    const runBad = await req('POST', '/admin/v2/haraj/schedule/run', { ...admin, body: { createdBy: 'client' } });
    const afterBadRun = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE room_id = $1', [roomId]);
    tools.add('POST /admin/v2/haraj/schedule/run', 'invalid-input', { status: 403, leak: false }, { status: runBad.status, leak: runBad.leak }, 'تمرير المنفّذ مرفوض');
    tools.add('POST /admin/v2/haraj/schedule/run', 'rejected-no-effect', { count: afterRun.rows[0].c }, { count: afterBadRun.rows[0].c }, 'الرفض لا يضيف جلسة', { effect: true });
    tools.add('POST /admin/v2/haraj/schedule/run', 'persisted-effect', { status: 200, shrank: false }, { status: ran.status, shrank: afterRun.rows[0].c < beforeRun.rows[0].c }, 'التشغيل نجح ولم ينقص جلسات الغرفة', { effect: true });
    const startAt = new Date(Date.now() + 72 * 3600 * 1000).toISOString();
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/schedule/overrides',
      successStatus: 201,
      admin: true,
      note: 'استثناء إلغاء على السياسة',
      success: () => req('POST', '/admin/v2/haraj/schedule/overrides', { ...admin, body: { policyId, overrideType: 'cancel', reason: 'إجازة', originalStartAt: startAt } }),
      invalid: () => req('POST', '/admin/v2/haraj/schedule/overrides', { ...admin, body: { policyId } }),
      invalidStatus: 400,
      read: async () => (await pool.query('SELECT COUNT(*)::int AS c FROM haraj_schedule_overrides WHERE policy_id = $1', [policyId])).rows[0],
      persistExpected: () => ({ count: true }),
      persistActual: (row) => ({ count: Number(row.c) > 0 }),
    });
  }
  const start = new Date(Date.now() + 96 * 3600 * 1000);
  const end = new Date(start.getTime() + 3600 * 1000);
  const session = await req('POST', '/admin/v2/haraj/sessions', {
    ...admin, body: { category: 'horse', scheduledStartAt: start.toISOString(), scheduledEndAt: end.toISOString(), timezone: 'Asia/Riyadh', idempotencyKey: `${ctx.runId}-rc5-session` },
  });
  const sessionId = session.json && session.json.session && session.json.session.id;
  if (!sessionId) return;
  const later = new Date(start.getTime() + 7200 * 1000);
  await writeAfterReject(tools, req, {
    routeId: 'PATCH /admin/v2/haraj/sessions/:id',
    successStatus: 200,
    admin: true,
    note: 'تعديل نهاية الجلسة المخططة',
    success: () => req('PATCH', `/admin/v2/haraj/sessions/${sessionId}`, { ...admin, body: { scheduledEndAt: later.toISOString() } }),
    invalid: () => req('PATCH', '/admin/v2/haraj/sessions/not-a-uuid', { ...admin, body: { scheduledEndAt: later.toISOString() } }),
    invalidStatus: 404,
    read: async () => (await pool.query('SELECT scheduled_end_at FROM haraj_sessions WHERE id = $1', [sessionId])).rows[0],
    persistExpected: () => ({ moved: true }),
    persistActual: (row) => ({ moved: Boolean(row && new Date(row.scheduled_end_at).getTime() === later.getTime()) }),
  });
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/sessions/:id/cancel',
    successStatus: 200,
    admin: true,
    note: 'إلغاء الجلسة المخططة',
    success: () => req('POST', `/admin/v2/haraj/sessions/${sessionId}/cancel`, { ...admin, body: { reason: 'functional' } }),
    invalid: () => req('POST', '/admin/v2/haraj/sessions/not-a-uuid/cancel', { ...admin, body: { reason: 'x' } }),
    invalidStatus: 404,
    read: async () => (await pool.query('SELECT status FROM haraj_sessions WHERE id = $1', [sessionId])).rows[0],
    persistExpected: () => ({ status: 'cancelled' }),
    persistActual: (row) => ({ status: row && row.status }),
  });
  tools.rc5RoomId = roomId;
}

async function roomsAndQueue(tools, req) {
  const { ctx, pool, admin, seller, bidder } = tools;
  const roomId = tools.rc5RoomId;
  if (!roomId) return;
  const who = await reviewer(tools, req);
  const lots = [];
  for (let i = 0; i < 5; i += 1) {
    const id = await submitDraft(tools, req, `queue ${i}`);
    if (!id) continue;
    await acceptReview(tools, req, id);
    lots.push(id);
  }
  if (!lots.length) return;
  const fit = await req('POST', `/admin/v2/haraj/rooms/${roomId}/lot-eligibility`, { ...admin, body: { auctionId: lots[0] } });
  tools.add('POST /admin/v2/haraj/rooms/:id/lot-eligibility', 'valid-success', { status: 200, eligible: true, leak: false }, {
    status: fit.status, eligible: fit.json && fit.json.eligible === true, leak: fit.leak,
  }, 'لوت مقبول يلائم الغرفة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/rooms/:id/lot-eligibility');
  const fitBad = await req('POST', `/admin/v2/haraj/rooms/${roomId}/lot-eligibility`, { ...admin, body: {} });
  const fitAfter = await req('POST', `/admin/v2/haraj/rooms/${roomId}/lot-eligibility`, { ...admin, body: { auctionId: lots[0] } });
  tools.add('POST /admin/v2/haraj/rooms/:id/lot-eligibility', 'invalid-input', { status: 404, leak: false }, { status: fitBad.status, leak: fitBad.leak }, 'فحص بلا مزاد يعيد عدم العثور');
  tools.add('POST /admin/v2/haraj/rooms/:id/lot-eligibility', 'rejected-no-effect', { eligible: true }, { eligible: fitAfter.json && fitAfter.json.eligible === true }, 'الرفض لا يغيّر أهلية اللوت', { effect: true });
  tools.add('POST /admin/v2/haraj/rooms/:id/lot-eligibility', 'persisted-effect', { auctionId: lots[0] }, { auctionId: fit.json && fit.json.auctionId }, 'النتيجة تذكر المزاد نفسه', { effect: true });
  const start = new Date(Date.now() + 120 * 3600 * 1000);
  const end = new Date(start.getTime() + 3600 * 1000);
  const session = await req('POST', '/admin/v2/haraj/sessions', {
    ...admin, body: { category: 'horse', scheduledStartAt: start.toISOString(), scheduledEndAt: end.toISOString(), timezone: 'Asia/Riyadh', idempotencyKey: `${ctx.runId}-queue-session` },
  });
  const sessionId = session.json && session.json.session && session.json.session.id;
  if (!sessionId) return;
  const attached = await req('POST', `/admin/v2/haraj/sessions/${sessionId}/rooms`, {
    ...admin, body: { roomId, auctioneerUserId: ctx.sellerId, idempotencyKey: `${ctx.runId}-queue-attach` },
  });
  const roomSessionId = attached.json && (attached.json.roomSession && attached.json.roomSession.id || attached.json.id);
  if (!roomSessionId) return;
  await writeAfterReject(tools, req, {
    routeId: 'PATCH /admin/v2/haraj/room-sessions/:id',
    successStatus: 200,
    admin: true,
    note: 'تثبيت المحرّج على الجلسة',
    success: () => req('PATCH', `/admin/v2/haraj/room-sessions/${roomSessionId}`, { ...admin, body: { auctioneerUserId: ctx.sellerId } }),
    invalid: () => req('PATCH', '/admin/v2/haraj/room-sessions/not-a-uuid', { ...admin, body: { auctioneerUserId: ctx.sellerId } }),
    invalidStatus: 400,
    read: async () => (await pool.query('SELECT auctioneer_user_id FROM haraj_room_sessions WHERE id = $1', [roomSessionId])).rows[0],
    persistExpected: () => ({ auctioneer: ctx.sellerId }),
    persistActual: (row) => ({ auctioneer: row && row.auctioneer_user_id }),
  });
  const entryIds = [];
  for (const auctionId of lots) {
    const queued = await req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/queue`, {
      ...admin, body: { auctionId, idempotencyKey: `${ctx.runId}-q-${auctionId}` },
    });
    const entryId = queued.json && queued.json.entry && queued.json.entry.id;
    if (entryId) entryIds.push(entryId);
    if (auctionId === lots[0]) {
      tools.add('POST /admin/v2/haraj/room-sessions/:id/queue', 'valid-success', { status: 201, leak: false }, { status: queued.status, leak: queued.leak }, 'إسناد لوت للطابور', { effect: true });
    }
  }
  await tools.denyAdmin('POST /admin/v2/haraj/room-sessions/:id/queue');
  const queuedCount = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_queue_entries WHERE room_session_id = $1', [roomSessionId]);
  const queueBad = await req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/queue`, { ...admin, body: {} });
  const queuedAfter = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_queue_entries WHERE room_session_id = $1', [roomSessionId]);
  tools.add('POST /admin/v2/haraj/room-sessions/:id/queue', 'invalid-input', { status: 400, leak: false }, { status: queueBad.status, leak: queueBad.leak }, 'إسناد بلا مزاد مرفوض');
  tools.add('POST /admin/v2/haraj/room-sessions/:id/queue', 'rejected-no-effect', { count: queuedCount.rows[0].c }, { count: queuedAfter.rows[0].c }, 'الرفض لا يضيف مدخلًا', { effect: true });
  tools.add('POST /admin/v2/haraj/room-sessions/:id/queue', 'persisted-effect', { count: entryIds.length }, { count: queuedAfter.rows[0].c }, 'المداخل المحفوظة بعدد اللوتات', { effect: true });
  if (entryIds.length >= 2) {
    const reversed = entryIds.slice().reverse();
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/room-sessions/:id/queue/reorder',
      successStatus: 200,
      admin: true,
      note: 'إعادة ترتيب الطابور',
      success: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/queue/reorder`, { ...admin, body: { entryIds: reversed } }),
      invalid: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/queue/reorder`, { ...admin, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query(`SELECT id FROM haraj_queue_entries WHERE room_session_id = $1 AND status = 'queued' ORDER BY position ASC`, [roomSessionId])).rows.map((row) => row.id),
      persistExpected: () => ({ first: reversed[0] }),
      persistActual: (ids) => ({ first: ids[0] || null }),
    });
    const withdrawId = reversed[reversed.length - 1];
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/queue-entries/:id/withdraw',
      successStatus: 200,
      admin: true,
      note: 'سحب لوت قبل البث',
      success: () => req('POST', `/admin/v2/haraj/queue-entries/${withdrawId}/withdraw`, { ...admin, body: { reason: 'سحب وظيفي' } }),
      invalid: () => req('POST', '/admin/v2/haraj/queue-entries/not-a-uuid/withdraw', { ...admin, body: { reason: 'x' } }),
      invalidStatus: 404,
      read: async () => (await pool.query('SELECT status FROM haraj_queue_entries WHERE id = $1', [withdrawId])).rows[0],
      persistExpected: () => ({ status: 'withdrawn' }),
      persistActual: (row) => ({ status: row && row.status }),
    });
  }
  await readProof(tools, req, {
    routeId: 'GET /admin/v2/haraj/room-sessions/:id/queue',
    successStatus: 200,
    admin: true,
    note: 'قراءة الطابور',
    success: () => req('GET', `/admin/v2/haraj/room-sessions/${roomSessionId}/queue`, admin),
    invalid: () => req('GET', '/admin/v2/haraj/room-sessions/not-a-uuid/queue', admin),
    invalidStatus: 404,
    contentExpected: async () => ({ count: Number((await pool.query('SELECT COUNT(*)::int AS c FROM haraj_queue_entries WHERE room_session_id = $1', [roomSessionId])).rows[0].c) }),
    contentActual: (ok) => ({ count: Array.isArray(ok.json && ok.json.entries) ? ok.json.entries.length : -1 }),
  });
  const activeLots = (await pool.query(`SELECT auction_id FROM haraj_queue_entries WHERE room_session_id = $1 AND status = 'queued' ORDER BY position ASC`, [roomSessionId])).rows.map((row) => row.auction_id);
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/room-sessions/:id/ready',
    successStatus: 200,
    admin: true,
    note: 'تجهيز إداري',
    success: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/ready`, { ...admin, body: {} }),
    invalid: () => req('POST', '/admin/v2/haraj/room-sessions/not-a-uuid/ready', { ...admin, body: {} }),
    invalidStatus: 404,
    read: async () => (await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId])).rows[0],
    persistExpected: () => ({ status: 'pre_live' }),
    persistActual: (row) => ({ status: row && row.status }),
  });
  await writeAfterReject(tools, req, {
    routeId: 'POST /admin/v2/haraj/room-sessions/:id/start',
    successStatus: 200,
    admin: true,
    note: 'بدء إداري',
    success: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/start`, { ...admin, body: {} }),
    invalid: () => req('POST', '/admin/v2/haraj/room-sessions/not-a-uuid/start', { ...admin, body: {} }),
    invalidStatus: 404,
    read: async () => (await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId])).rows[0],
    persistExpected: () => ({ status: 'live' }),
    persistActual: (row) => ({ status: row && row.status }),
  });
  await readProof(tools, req, {
    routeId: 'GET /admin/v2/haraj/room-sessions/:id/live',
    successStatus: 200,
    admin: true,
    note: 'لقطة البث',
    success: () => req('GET', `/admin/v2/haraj/room-sessions/${roomSessionId}/live`, admin),
    invalid: () => req('GET', '/admin/v2/haraj/room-sessions/not-a-uuid/live', admin),
    invalidStatus: 404,
    contentExpected: () => ({ status: 'live' }),
    contentActual: (ok) => ({ status: ok.json && ok.json.snapshot && (ok.json.snapshot.status || ok.json.snapshot.roomSession && ok.json.snapshot.roomSession.status) }),
  });
  async function roomStatus() {
    return (await pool.query('SELECT status, active_lot_id FROM haraj_room_sessions WHERE id = $1', [roomSessionId])).rows[0] || {};
  }
  if (activeLots[0]) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/room-sessions/:id/lots/:auctionId/activate',
      successStatus: 200,
      admin: true,
      note: 'تنشيط لوت إداريًا',
      success: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/lots/${activeLots[0]}/activate`, { ...admin, body: {} }),
      invalid: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/lots/not-a-uuid/activate`, { ...admin, body: {} }),
      invalidStatus: 409,
      read: roomStatus,
      persistExpected: () => ({ active: activeLots[0] }),
      persistActual: (row) => ({ active: row.active_lot_id }),
    });
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/room-sessions/:id/advance',
      successStatus: 200,
      admin: true,
      note: 'تقديم اللوت إداريًا',
      success: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/advance`, { ...admin, body: {} }),
      invalid: () => req('POST', '/admin/v2/haraj/room-sessions/not-a-uuid/advance', { ...admin, body: {} }),
      invalidStatus: 404,
      read: roomStatus,
      persistExpected: () => ({ active: null }),
      persistActual: (row) => ({ active: row.active_lot_id || null }),
    });
  }
  if (activeLots[1]) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/haraj/rooms/:roomSessionId/lots/:auctionId/activate',
      successStatus: 200,
      note: 'المحرّج ينشّط لوتًا',
      success: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/${activeLots[1]}/activate`, { ...seller, body: {} }),
      isolate: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/${activeLots[1]}/activate`, { ...bidder, body: {} }),
      invalid: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/not-a-uuid/activate`, { ...seller, body: {} }),
      invalidStatus: 409,
      read: roomStatus,
      persistExpected: () => ({ active: activeLots[1] }),
      persistActual: (row) => ({ active: row.active_lot_id }),
    });
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/haraj/rooms/:roomSessionId/advance',
      successStatus: 200,
      note: 'المحرّج يقدّم اللوت',
      success: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/advance`, { ...seller, body: {} }),
      isolate: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/advance`, { ...bidder, body: {} }),
      invalid: () => req('POST', '/auctions/haraj/rooms/not-a-uuid/advance', { ...seller, body: {} }),
      invalidStatus: 404,
      read: roomStatus,
      persistExpected: () => ({ active: null }),
      persistActual: (row) => ({ active: row.active_lot_id || null }),
    });
  }
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/haraj/rooms/:roomSessionId/pause',
    successStatus: 200,
    note: 'المحرّج يوقف الغرفة',
    success: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/pause`, { ...seller, body: { reason: 'functional' } }),
    isolate: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/pause`, { ...bidder, body: { reason: 'اختراق' } }),
    invalid: () => req('POST', '/auctions/haraj/rooms/not-a-uuid/pause', { ...seller, body: {} }),
    invalidStatus: 404,
    read: roomStatus,
    persistExpected: () => ({ status: 'paused' }),
    persistActual: (row) => ({ status: row.status }),
  });
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/haraj/rooms/:roomSessionId/resume',
    successStatus: 200,
    note: 'المحرّج يستأنف الغرفة',
    success: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/resume`, { ...seller, body: {} }),
    isolate: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/resume`, { ...bidder, body: {} }),
    invalid: () => req('POST', '/auctions/haraj/rooms/not-a-uuid/resume', { ...seller, body: {} }),
    invalidStatus: 404,
    read: roomStatus,
    persistExpected: () => ({ status: 'live' }),
    persistActual: (row) => ({ status: row.status }),
  });
  if (activeLots[2]) {
    await req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/lots/${activeLots[2]}/activate`, { ...admin, body: {} });
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/room-sessions/:id/lots/:auctionId/skip',
      successStatus: 200,
      admin: true,
      note: 'تخطي إداري بسبب',
      success: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/lots/${activeLots[2]}/skip`, { ...admin, body: { reason: 'تخطي وظيفي' } }),
      invalid: () => req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/lots/${activeLots[2]}/skip`, { ...admin, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query(`SELECT status FROM haraj_queue_entries WHERE room_session_id = $1 AND auction_id = $2`, [roomSessionId, activeLots[2]])).rows[0] || {},
      persistExpected: () => ({ status: 'skipped' }),
      persistActual: (row) => ({ status: row.status || null }),
    });
  }
  if (activeLots[3]) {
    await req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/${activeLots[3]}/activate`, { ...seller, body: {} });
    await writeAfterReject(tools, req, {
      routeId: 'POST /auctions/haraj/rooms/:roomSessionId/lots/:auctionId/skip',
      successStatus: 200,
      note: 'المحرّج يتخطى لوتًا',
      success: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/${activeLots[3]}/skip`, { ...seller, body: { reason: 'تخطي المحرّج' } }),
      isolate: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/${activeLots[3]}/skip`, { ...bidder, body: { reason: 'اختراق' } }),
      invalid: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/lots/${activeLots[3]}/skip`, { ...seller, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query(`SELECT status FROM haraj_queue_entries WHERE room_session_id = $1 AND auction_id = $2`, [roomSessionId, activeLots[3]])).rows[0] || {},
      persistExpected: () => ({ status: 'skipped' }),
      persistActual: (row) => ({ status: row.status || null }),
    });
  }
  await writeAfterReject(tools, req, {
    routeId: 'POST /auctions/haraj/rooms/:roomSessionId/complete',
    successStatus: 200,
    note: 'المحرّج يكمل الغرفة',
    success: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/complete`, { ...seller, body: {} }),
    isolate: () => req('POST', `/auctions/haraj/rooms/${roomSessionId}/complete`, { ...bidder, body: {} }),
    invalid: () => req('POST', '/auctions/haraj/rooms/not-a-uuid/complete', { ...seller, body: {} }),
    invalidStatus: 404,
    read: roomStatus,
    persistExpected: () => ({ status: 'closed' }),
    persistActual: (row) => ({ status: row.status }),
  });
  void who;
}

async function riskAndBidders(tools, req) {
  const { pool, admin, seller } = tools;
  const id = tools.closedAuctionId;
  if (id) {
    await writeAfterReject(tools, req, {
      routeId: 'POST /admin/v2/haraj/risk/evaluate/:auctionId',
      successStatus: 200,
      admin: true,
      note: 'تقييم مخاطر الحراج',
      success: () => req('POST', `/admin/v2/haraj/risk/evaluate/${id}`, { ...admin, body: {} }),
      invalid: () => req('POST', '/admin/v2/haraj/risk/evaluate/not-a-uuid', { ...admin, body: {} }),
      invalidStatus: 400,
      read: async () => (await pool.query('SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1', [id])).rows[0],
      persistExpected: () => ({ events: true }),
      persistActual: (row) => ({ events: Number(row.c) > 0 }),
    });
    const opened = await req('POST', '/admin/v2/auctions/disputes', {
      ...admin, body: { auctionId: id, reporterUserId: tools.ctx.sellerId, category: 'payment', description: 'بلاغ البائع' },
    });
    const caseId = opened.json && opened.json.dispute && opened.json.dispute.id;
    if (caseId) {
      await readProof(tools, req, {
        routeId: 'GET /auctions/haraj/cases/:id',
        successStatus: 200,
        note: 'المبلّغ يقرأ قضيته',
        success: () => req('GET', `/auctions/haraj/cases/${caseId}`, seller),
        isolate: () => req('GET', `/auctions/haraj/cases/${caseId}`, tools.bidder),
        invalid: () => req('GET', '/auctions/haraj/cases/not-a-uuid', seller),
        invalidStatus: 400,
        contentExpected: () => ({ id: caseId }),
        contentActual: (ok) => ({ id: ok.json && ok.json.caseId }),
      });
      await readProof(tools, req, {
        routeId: 'GET /admin/v2/haraj/cases/:id',
        successStatus: 200,
        admin: true,
        note: 'الإدارة تقرأ القضية',
        success: () => req('GET', `/admin/v2/haraj/cases/${caseId}`, admin),
        invalid: () => req('GET', '/admin/v2/haraj/cases/not-a-uuid', admin),
        invalidStatus: 400,
        contentExpected: () => ({ id: caseId }),
        contentActual: (ok) => ({ id: ok.json && ok.json.case && ok.json.case.id }),
      });
      await writeAfterReject(tools, req, {
        routeId: 'POST /admin/v2/haraj/cases/:id/resolve',
        successStatus: 200,
        admin: true,
        note: 'حسم القضية',
        success: () => req('POST', `/admin/v2/haraj/cases/${caseId}/resolve`, { ...admin, body: { resolution: 'no_action', note: 'functional' } }),
        invalid: () => req('POST', '/admin/v2/haraj/cases/not-a-uuid/resolve', { ...admin, body: { resolution: 'no_action' } }),
        invalidStatus: 400,
        read: async () => (await pool.query('SELECT status FROM auction_disputes WHERE id = $1', [caseId])).rows[0] || {},
        persistExpected: () => ({ status: 'resolved' }),
        persistActual: (row) => ({ status: row.status || null }),
      });
    }
    let signal = await pool.query('SELECT id, acknowledged FROM auction_risk_signals WHERE auction_id = $1 ORDER BY created_at DESC LIMIT 1', [id]);
    if (!signal.rows[0]) {
      await req('POST', `/admin/v2/auctions/${id}/risk-signals/evaluate`, { ...admin, body: {} });
      signal = await pool.query('SELECT id, acknowledged FROM auction_risk_signals WHERE auction_id = $1 ORDER BY created_at DESC LIMIT 1', [id]);
    }
    if (!signal.rows[0]) {
      await pool.query(
        `INSERT INTO auction_risk_signals (auction_id, rule_code, severity, summary) VALUES ($1, 'functional_probe', 'low', 'إشارة فحص وظيفي')`,
        [id],
      );
    }
    const signalId = (await pool.query('SELECT id FROM auction_risk_signals WHERE auction_id = $1 ORDER BY created_at DESC LIMIT 1', [id])).rows[0];
    if (signalId) {
      await writeAfterReject(tools, req, {
        routeId: 'POST /admin/v2/auctions/risk-signals/:signalId/acknowledge',
        successStatus: 200,
        admin: true,
        note: 'الإقرار بإشارة خطر',
        success: () => req('POST', `/admin/v2/auctions/risk-signals/${signalId.id}/acknowledge`, { ...admin, body: {} }),
        invalid: () => req('POST', '/admin/v2/auctions/risk-signals/not-a-uuid/acknowledge', { ...admin, body: {} }),
        invalidStatus: 400,
        read: async () => (await pool.query('SELECT acknowledged FROM auction_risk_signals WHERE id = $1', [signalId.id])).rows[0],
        persistExpected: () => ({ acknowledged: true }),
        persistActual: (row) => ({ acknowledged: row && row.acknowledged === true }),
      });
    }
  }
  const schema = await pool.query(`SELECT to_regclass('public.haraj_bidder_profiles') AS name`);
  const absent = schema.rows[0].name == null;
  await tools.denyAdmin('GET /admin/v2/haraj/bidders/:userId');
  const bidderView = await req('GET', `/admin/v2/haraj/bidders/${tools.ctx.bidderId}`, admin);
  tools.add('GET /admin/v2/haraj/bidders/:userId', 'content-correctness', { code: 'HARAJ_G10_SCHEMA_MISSING' }, {
    code: bidderView.json && bidderView.json.code,
  }, 'غياب مخطط 011 يبقي الرد مضبوطًا بلا ملف');
  const bidderBad = await req('GET', '/admin/v2/haraj/bidders/not-a-uuid', admin);
  tools.add('GET /admin/v2/haraj/bidders/:userId', 'invalid-input', { status: 503, code: 'HARAJ_G10_SCHEMA_MISSING', leak: false }, {
    status: bidderBad.status, code: bidderBad.json && bidderBad.json.code, leak: bidderBad.leak,
  }, 'أي معرّف على القاعدة الرئيسية يعيد غياب المخطط ولا ينشئ جدولًا');
  const securityBad = await req('POST', '/admin/v2/haraj/bidders/not-a-uuid/security', { ...admin, body: { authorizedLimit: 1 } });
  const schemaAfter = await pool.query(`SELECT to_regclass('public.haraj_bidder_profiles') AS name`);
  tools.add('POST /admin/v2/haraj/bidders/:userId/security', 'invalid-input', { status: 503, code: 'HARAJ_G10_SCHEMA_MISSING', leak: false }, {
    status: securityBad.status, code: securityBad.json && securityBad.json.code, leak: securityBad.leak,
  }, 'الضمان على القاعدة الرئيسية يعيد غياب المخطط');
  tools.add('POST /admin/v2/haraj/bidders/:userId/security', 'rejected-no-effect', { absent }, { absent: schemaAfter.rows[0].name == null }, 'الرفض لا ينشئ جدول الأهلية على القاعدة الرئيسية', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/bidders/:userId/suspend');
  const suspendBad = await req('POST', '/admin/v2/haraj/bidders/not-a-uuid/suspend', { ...admin, body: { reason: 'x' } });
  const schemaSuspend = await pool.query(`SELECT to_regclass('public.haraj_bidder_profiles') AS name`);
  tools.add('POST /admin/v2/haraj/bidders/:userId/suspend', 'invalid-input', { status: 503, code: 'HARAJ_G10_SCHEMA_MISSING', leak: false }, {
    status: suspendBad.status, code: suspendBad.json && suspendBad.json.code, leak: suspendBad.leak,
  }, 'الإيقاف على القاعدة الرئيسية يعيد غياب المخطط');
  tools.add('POST /admin/v2/haraj/bidders/:userId/suspend', 'rejected-no-effect', { absent }, { absent: schemaSuspend.rows[0].name == null }, 'الرفض لا ينشئ ملف أهلية', { effect: true });
}

module.exports = { runFunctionalRc5 };
