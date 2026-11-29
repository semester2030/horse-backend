'use strict';

const { sessionsUnchanged } = require('./assertion_controls');

function lotBody(title) {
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
  };
}

async function runFunctionalGap(tools, req) {
  await cancelAuction(tools, req);
  await hostModeration(tools, req);
  await disputeClose(tools, req);
  await riskAndPreview(tools, req);
  await detailReads(tools, req);
}

async function cancelAuction(tools, req) {
  const { ctx, pool, add, admin, seller } = tools;
  const created = await req('POST', '/auctions', { ...seller, body: lotBody(`cancel ${ctx.runId}`) });
  const id = created.json && created.json.auction && created.json.auction.id;
  if (!id) return;
  const cancelled = await req('POST', `/admin/v2/auctions/${id}/cancel`, { ...admin, body: { reason: 'functional' } });
  await tools.denyAdmin('POST /admin/v2/auctions/:id/cancel');
  const bad = await req('POST', '/admin/v2/auctions/not-a-uuid/cancel', { ...admin, body: { reason: 'x' } });
  const row = await pool.query('SELECT status FROM auctions WHERE id = $1', [id]);
  add('POST /admin/v2/auctions/:id/cancel', 'valid-success', { status: 200, leak: false }, { status: cancelled.status, leak: cancelled.leak }, 'الإدارة تلغي مسودة', { effect: true });
  add('POST /admin/v2/auctions/:id/cancel', 'invalid-input', { status: 400, leak: false }, { status: bad.status, leak: bad.leak }, 'إلغاء بمعرّف غير صالح');
  add('POST /admin/v2/auctions/:id/cancel', 'rejected-no-effect', { status: 'cancelled' }, { status: row.rows[0] && row.rows[0].status }, 'المعرّف غير الصالح لا يعيد المزاد', { effect: true });
  add('POST /admin/v2/auctions/:id/cancel', 'persisted-effect', { status: 'cancelled' }, { status: row.rows[0] && row.rows[0].status }, 'الحالة المحفوظة cancelled', { effect: true });
}

async function hostModeration(tools, req) {
  const { ctx, pool, add, admin } = tools;
  const registered = await ctx.request(ctx.port, 'POST', '/auth/register', {
    body: { email: `b03-host-${ctx.runId}@example.test`, password: ctx.userPass, name: 'مضيف إضافي' },
  });
  const token = registered.json && registered.json.idToken;
  if (!token) return;
  const host = await req('POST', '/auctions/hosts/register', { token, body: { displayName: 'مضيف الرفض', city: 'جدة' } });
  const hostId = host.json && host.json.host && host.json.host.id;
  if (!hostId) return;
  const rejected = await req('POST', `/admin/v2/auctions/hosts/${hostId}/reject`, { ...admin, body: { reason: 'functional-reject' } });
  await tools.denyAdmin('POST /admin/v2/auctions/hosts/:hostId/reject');
  const rejectBad = await req('POST', '/admin/v2/auctions/hosts/not-a-uuid/reject', { ...admin, body: { reason: 'x' } });
  const rejectedRow = await pool.query('SELECT status, rejection_reason FROM auction_hosts WHERE id = $1', [hostId]);
  add('POST /admin/v2/auctions/hosts/:hostId/reject', 'valid-success', { status: 200, leak: false }, { status: rejected.status, leak: rejected.leak }, 'رفض مضيف معلّق', { effect: true });
  add('POST /admin/v2/auctions/hosts/:hostId/reject', 'invalid-input', { status: 400, leak: false }, { status: rejectBad.status, leak: rejectBad.leak }, 'رفض بمعرّف غير صالح');
  add('POST /admin/v2/auctions/hosts/:hostId/reject', 'rejected-no-effect', { status: 'suspended', reason: 'functional-reject' }, {
    status: rejectedRow.rows[0] && rejectedRow.rows[0].status,
    reason: rejectedRow.rows[0] && rejectedRow.rows[0].rejection_reason,
  }, 'الرفض الخاطئ لا يمسح السبب', { effect: true });
  add('POST /admin/v2/auctions/hosts/:hostId/reject', 'persisted-effect', { status: 'suspended' }, { status: rejectedRow.rows[0] && rejectedRow.rows[0].status }, 'المضيف المرفوض موقوف', { effect: true });

  const reactivated = await req('POST', `/admin/v2/auctions/hosts/${hostId}/reactivate`, { ...admin, body: {} });
  await tools.denyAdmin('POST /admin/v2/auctions/hosts/:hostId/reactivate');
  const reactivateBad = await req('POST', '/admin/v2/auctions/hosts/not-a-uuid/reactivate', { ...admin, body: {} });
  const pendingRow = await pool.query('SELECT status FROM auction_hosts WHERE id = $1', [hostId]);
  add('POST /admin/v2/auctions/hosts/:hostId/reactivate', 'valid-success', { status: 200, leak: false }, { status: reactivated.status, leak: reactivated.leak }, 'إعادة تفعيل مضيف موقوف', { effect: true });
  add('POST /admin/v2/auctions/hosts/:hostId/reactivate', 'invalid-input', { status: 400, leak: false }, { status: reactivateBad.status, leak: reactivateBad.leak }, 'إعادة تفعيل بمعرّف غير صالح');
  add('POST /admin/v2/auctions/hosts/:hostId/reactivate', 'rejected-no-effect', { status: 'pending' }, { status: pendingRow.rows[0] && pendingRow.rows[0].status }, 'المعرّف غير الصالح لا يبقي الإيقاف', { effect: true });
  add('POST /admin/v2/auctions/hosts/:hostId/reactivate', 'persisted-effect', { status: 'pending' }, { status: pendingRow.rows[0] && pendingRow.rows[0].status }, 'غير الموثق يعود pending', { effect: true });

  await req('POST', `/admin/v2/auctions/hosts/${hostId}/verify`, { ...admin, body: {} });
  const beforeSuspend = await pool.query('SELECT status FROM auction_hosts WHERE id = $1', [hostId]);
  const suspended = await req('POST', `/admin/v2/auctions/hosts/${hostId}/suspend`, { ...admin, body: { reason: 'functional-suspend' } });
  await tools.denyAdmin('POST /admin/v2/auctions/hosts/:hostId/suspend');
  const suspendBad = await req('POST', '/admin/v2/auctions/hosts/not-a-uuid/suspend', { ...admin, body: { reason: 'x' } });
  const suspendedRow = await pool.query('SELECT status, suspended_reason FROM auction_hosts WHERE id = $1', [hostId]);
  add('POST /admin/v2/auctions/hosts/:hostId/suspend', 'valid-success', { status: 200, leak: false }, { status: suspended.status, leak: suspended.leak }, 'إيقاف مضيف نشط', { effect: true });
  add('POST /admin/v2/auctions/hosts/:hostId/suspend', 'invalid-input', { status: 400, leak: false }, { status: suspendBad.status, leak: suspendBad.leak }, 'إيقاف بمعرّف غير صالح');
  add('POST /admin/v2/auctions/hosts/:hostId/suspend', 'rejected-no-effect', { status: 'suspended', reason: 'functional-suspend' }, {
    status: suspendedRow.rows[0] && suspendedRow.rows[0].status,
    reason: suspendedRow.rows[0] && suspendedRow.rows[0].suspended_reason,
  }, 'المعرّف غير الصالح لا يعيد الحالة السابقة', { effect: true, note: `before=${beforeSuspend.rows[0] && beforeSuspend.rows[0].status}` });
  add('POST /admin/v2/auctions/hosts/:hostId/suspend', 'persisted-effect', { status: 'suspended' }, { status: suspendedRow.rows[0] && suspendedRow.rows[0].status }, 'الإيقاف محفوظ', { effect: true });
}

async function disputeClose(tools, req) {
  const { pool, add, admin } = tools;
  const id = tools.closedAuctionId;
  if (!id) return;
  const opened = await req('POST', '/admin/v2/auctions/disputes', {
    ...admin, body: { auctionId: id, category: 'payment', description: 'gap resolve' },
  });
  const disputeId = opened.json && opened.json.dispute && opened.json.dispute.id;
  if (!disputeId) return;
  const resolved = await req('POST', `/admin/v2/auctions/disputes/${disputeId}/resolve`, { ...admin, body: { resolution: 'no_action', note: 'functional' } });
  await tools.denyAdmin('POST /admin/v2/auctions/disputes/:id/resolve');
  const resolveBad = await req('POST', '/admin/v2/auctions/disputes/not-a-uuid/resolve', { ...admin, body: { resolution: 'no_action' } });
  const resolvedRow = await pool.query('SELECT status, resolution FROM auction_disputes WHERE id = $1', [disputeId]);
  add('POST /admin/v2/auctions/disputes/:id/resolve', 'valid-success', { status: 200, leak: false }, { status: resolved.status, leak: resolved.leak }, 'حل النزاع', { effect: true });
  add('POST /admin/v2/auctions/disputes/:id/resolve', 'invalid-input', { status: 400, leak: false }, { status: resolveBad.status, leak: resolveBad.leak }, 'حل بمعرّف غير صالح');
  add('POST /admin/v2/auctions/disputes/:id/resolve', 'rejected-no-effect', { status: 'resolved', resolution: 'no_action' }, {
    status: resolvedRow.rows[0] && resolvedRow.rows[0].status,
    resolution: resolvedRow.rows[0] && resolvedRow.rows[0].resolution,
  }, 'المعرّف غير الصالح لا يعيد فتح النزاع', { effect: true });
  add('POST /admin/v2/auctions/disputes/:id/resolve', 'persisted-effect', { status: 'resolved' }, { status: resolvedRow.rows[0] && resolvedRow.rows[0].status }, 'الحل محفوظ', { effect: true });

  const second = await req('POST', '/admin/v2/auctions/disputes', {
    ...admin, body: { auctionId: id, category: 'payment', description: 'gap reject' },
  });
  const rejectId = second.json && second.json.dispute && second.json.dispute.id;
  if (!rejectId) return;
  const rejected = await req('POST', `/admin/v2/auctions/disputes/${rejectId}/reject`, { ...admin, body: { note: 'functional-reject' } });
  await tools.denyAdmin('POST /admin/v2/auctions/disputes/:id/reject');
  const rejectBad = await req('POST', '/admin/v2/auctions/disputes/not-a-uuid/reject', { ...admin, body: {} });
  const rejectedRow = await pool.query('SELECT status FROM auction_disputes WHERE id = $1', [rejectId]);
  add('POST /admin/v2/auctions/disputes/:id/reject', 'valid-success', { status: 200, leak: false }, { status: rejected.status, leak: rejected.leak }, 'رفض النزاع', { effect: true });
  add('POST /admin/v2/auctions/disputes/:id/reject', 'invalid-input', { status: 400, leak: false }, { status: rejectBad.status, leak: rejectBad.leak }, 'رفض بمعرّف غير صالح');
  add('POST /admin/v2/auctions/disputes/:id/reject', 'rejected-no-effect', { status: 'rejected' }, { status: rejectedRow.rows[0] && rejectedRow.rows[0].status }, 'المعرّف غير الصالح لا يغيّر الرفض', { effect: true });
  add('POST /admin/v2/auctions/disputes/:id/reject', 'persisted-effect', { status: 'rejected' }, { status: rejectedRow.rows[0] && rejectedRow.rows[0].status }, 'الرفض محفوظ', { effect: true });
}

async function riskAndPreview(tools, req) {
  const { pool, add, admin } = tools;
  const id = tools.closedAuctionId;
  if (id) {
    const before = await pool.query('SELECT COUNT(*)::int AS c FROM auction_risk_signals WHERE auction_id = $1', [id]);
    const evaluated = await req('POST', `/admin/v2/auctions/${id}/risk-signals/evaluate`, { ...admin, body: {} });
    const afterEvalRow = await pool.query('SELECT COUNT(*)::int AS c FROM auction_risk_signals WHERE auction_id = $1', [id]);
    await tools.denyAdmin('POST /admin/v2/auctions/:id/risk-signals/evaluate');
    const bad = await req('POST', '/admin/v2/auctions/not-a-uuid/risk-signals/evaluate', { ...admin, body: {} });
    const afterBad = await pool.query('SELECT COUNT(*)::int AS c FROM auction_risk_signals WHERE auction_id = $1', [id]);
    const afterEval = Number(afterEvalRow.rows[0].c);
    add('POST /admin/v2/auctions/:id/risk-signals/evaluate', 'valid-success', { status: 200, leak: false }, { status: evaluated.status, leak: evaluated.leak }, 'تقييم إشارات المخاطر', { effect: true });
    add('POST /admin/v2/auctions/:id/risk-signals/evaluate', 'invalid-input', { status: 400, leak: false }, { status: bad.status, leak: bad.leak }, 'تقييم بمعرّف غير صالح');
    add('POST /admin/v2/auctions/:id/risk-signals/evaluate', 'rejected-no-effect', { count: afterEval }, { count: afterBad.rows[0].c }, 'المعرّف غير الصالح لا يضيف إشارة', { effect: true });
    add('POST /admin/v2/auctions/:id/risk-signals/evaluate', 'persisted-effect', { grewOrStable: true }, { grewOrStable: afterEval >= before.rows[0].c }, 'عدد الإشارات لا ينقص', { effect: true });
    const listed = await req('GET', `/admin/v2/auctions/${id}/risk-signals`, admin);
    const sql = await pool.query('SELECT id FROM auction_risk_signals WHERE auction_id = $1 ORDER BY created_at DESC LIMIT 50', [id]);
    const items = listed.json && listed.json.signals;
    add('GET /admin/v2/auctions/:id/risk-signals', 'valid-success', { status: 200, leak: false }, { status: listed.status, leak: listed.leak }, 'قراءة إشارات المزاد');
    await tools.denyAdmin('GET /admin/v2/auctions/:id/risk-signals');
    const missing = await req('GET', '/admin/v2/auctions/not-a-uuid/risk-signals', admin);
    add('GET /admin/v2/auctions/:id/risk-signals', 'invalid-input', { status: 400, leak: false }, { status: missing.status, leak: missing.leak }, 'إشارات بمعرّف غير صالح');
    add('GET /admin/v2/auctions/:id/risk-signals', 'content-correctness', { count: sql.rows.length }, {
      count: Array.isArray(items) ? items.length : -1,
    }, 'عدد الإشارات يطابق الجدول');
  }
  const policy = await pool.query('SELECT id FROM haraj_room_schedule_policies ORDER BY created_at DESC LIMIT 1');
  if (!policy.rows[0]) return;
  const sessionsBefore = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_sessions');
  const preview = await req('POST', '/admin/v2/haraj/schedule/preview', { ...admin, body: { policyId: policy.rows[0].id, horizonDays: 1 } });
  await tools.denyAdmin('POST /admin/v2/haraj/schedule/preview');
  const previewBad = await req('POST', '/admin/v2/haraj/schedule/preview', { ...admin, body: {} });
  const sessionsAfter = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_sessions');
  add('POST /admin/v2/haraj/schedule/preview', 'valid-success', { status: 200, leak: false }, { status: preview.status, leak: preview.leak }, 'معاينة الجدولة', { effect: true });
  add('POST /admin/v2/haraj/schedule/preview', 'invalid-input', { status: 400, leak: false }, { status: previewBad.status, leak: previewBad.leak }, 'معاينة بلا سياسة مرفوضة');
  add('POST /admin/v2/haraj/schedule/preview', 'rejected-no-effect', { count: sessionsBefore.rows[0].c }, { count: sessionsAfter.rows[0].c }, 'المعاينة والرفض لا ينشئان جلسة', { effect: true });
  add('POST /admin/v2/haraj/schedule/preview', 'persisted-effect', { unchanged: true }, {
    unchanged: sessionsUnchanged({ count: sessionsBefore.rows[0].c, ids: 'x' }, { count: sessionsAfter.rows[0].c, ids: 'x' }),
  }, 'عدد الجلسات ثابت', { effect: true });
}

async function detailReads(tools, req) {
  const { pool, add, admin, seller } = tools;
  const room = await pool.query('SELECT id FROM haraj_rooms ORDER BY created_at DESC LIMIT 1');
  if (room.rows[0]) {
    const response = await req('GET', `/admin/v2/haraj/rooms/${room.rows[0].id}`, admin);
    await tools.denyAdmin('GET /admin/v2/haraj/rooms/:id');
    const bad = await req('GET', '/admin/v2/haraj/rooms/not-a-uuid', admin);
    add('GET /admin/v2/haraj/rooms/:id', 'valid-success', { status: 200, leak: false }, { status: response.status, leak: response.leak }, 'تفاصيل غرفة');
    add('GET /admin/v2/haraj/rooms/:id', 'invalid-input', { status: 404, leak: false }, { status: bad.status, leak: bad.leak }, 'غرفة غير موجودة تعيد 404');
    add('GET /admin/v2/haraj/rooms/:id', 'content-correctness', { id: room.rows[0].id }, {
      id: response.json && response.json.room && response.json.room.id,
    }, 'معرف الغرفة يطابق الصف');
  }
  const session = await pool.query('SELECT id FROM haraj_sessions ORDER BY created_at DESC LIMIT 1');
  if (session.rows[0]) {
    const response = await req('GET', `/admin/v2/haraj/sessions/${session.rows[0].id}/rooms`, admin);
    const stranger = await req('GET', `/admin/v2/haraj/sessions/${session.rows[0].id}/rooms`, seller);
    const bad = await req('GET', '/admin/v2/haraj/sessions/not-a-uuid/rooms', admin);
    const sql = await pool.query('SELECT id FROM haraj_room_sessions WHERE haraj_session_id = $1', [session.rows[0].id]);
    const items = response.json && (response.json.rooms || response.json.roomSessions || response.json.sessions);
    add('GET /admin/v2/haraj/sessions/:id/rooms', 'valid-success', { status: 200, leak: false }, { status: response.status, leak: response.leak }, 'غرف الجلسة');
    add('GET /admin/v2/haraj/sessions/:id/rooms', 'resource-isolation', { status: 401, leak: false }, { status: stranger.status, leak: stranger.leak }, 'جلسة مستخدم لا تقرأ غرف الجلسة');
    add('GET /admin/v2/haraj/sessions/:id/rooms', 'invalid-input', { status: 404, leak: false }, { status: bad.status, leak: bad.leak }, 'جلسة غير موجودة تعيد 404');
    add('GET /admin/v2/haraj/sessions/:id/rooms', 'content-correctness', { count: sql.rows.length }, {
      count: Array.isArray(items) ? items.length : -1,
    }, 'عدد الغرف يطابق الجدول');
  }
}

module.exports = { runFunctionalGap };
