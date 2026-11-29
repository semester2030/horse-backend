'use strict';

const AUDIO_BLOCK = 'لا يوجد مزود Sandbox. auctions/audio/index.js يوفّر noop أو livekit أو agora فقط، والتشغيل المعزول على noop. إثبات start وpause وresume وtoken الذي يفتح المزود يبقى BLOCKED. LIVEKIT غير مهيأ.';
const { idsEqual, hostListMatches, sessionsUnchanged, listsExcludeForeign, bookingFieldsMatch } = require('./assertion_controls');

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

async function runFunctionalRest(tools) {
  const { ctx, pool, add, na, block, seller, bidder, admin, nil } = tools;
  const req = (method, path, options = {}) => ctx.request(ctx.port, method, path, options);
  async function denyAdmin(routeId) {
    const space = routeId.indexOf(' ');
    const method = routeId.slice(0, space);
    const filled = routeId.slice(space + 1).replace(/:[A-Za-z0-9_]+/g, '00000000-0000-4000-8000-000000000000');
    const response = await req(method, filled, seller);
    add(routeId, 'resource-isolation', { status: 401, leak: false }, { status: response.status, leak: response.leak }, 'جلسة مستخدم على هذا المسار الإداري تُرفض 401');
  }
  async function section(name, fn) {
    const start = Array.isArray(tools.rows) ? tools.rows.length : 0;
    try {
      await fn();
      const produced = Array.isArray(tools.rows) ? tools.rows.slice(start) : [];
      if (tools.checkpoint) tools.checkpoint(name, null, produced);
    } catch (error) {
      const detail = String(error.message || '').replace(/\s+/g, ' ').slice(0, 180);
      if (tools.log) tools.log(`functional-rest group=${name} code=${error.code || 'REST_SECTION'} detail=${detail}`);
      else process.stdout.write(`functional-rest group=${name} code=${error.code || 'REST_SECTION'} detail=${detail}\n`);
      const produced = Array.isArray(tools.rows) ? tools.rows.slice(start) : [];
      if (tools.checkpoint) tools.checkpoint(name, error, produced);
    }
  }
  tools.denyAdmin = denyAdmin;

  await section('lifecycle', () => lifecycle(tools, req));
  await section('haraj-reads', () => harajReads(tools, req));
  await section('schedule-rooms', () => scheduleAndRooms(tools, req));
  await section('admin-reads', () => adminReads(tools, req));
  await section('disputes-ops', () => disputesAndOps(tools, req));
  await section('host-audio', () => hostAndAudio(tools, req, nil));
  await section('remaining', () => require('./functional_gap').runFunctionalGap(tools, req));
  await section('rc5', () => require('./functional_rc5').runFunctionalRc5(tools, req));
}

async function statusOf(pool, auctionId) {
  const row = await pool.query('SELECT status, current_price, version FROM auctions WHERE id = $1', [auctionId]);
  return row.rows[0] || {};
}

async function lifecycle(tools, req) {
  const { pool, add, na, seller, bidder, admin } = tools;
  const created = await req('POST', '/auctions', { ...seller, body: lotBody(`lifecycle ${tools.ctx.runId}`) });
  const id = created.json && created.json.auction && created.json.auction.id;
  if (!id) {
    add('POST /auctions/:id/submit-review', 'valid-success', { created: 201, id: true }, {
      created: created.status, id: false, code: created.json && created.json.code || null,
    }, 'إنشاء مزاد الرحلة الوظيفية');
    return;
  }
  const submitted = await req('POST', `/auctions/${id}/submit-review`, { ...seller, body: {} });
  const afterSubmit = await statusOf(pool, id);
  add('POST /auctions/:id/submit-review', 'valid-success', { status: 200, leak: false }, { status: submitted.status, leak: submitted.leak }, 'المالك يرسل المسودة للمراجعة', { effect: true });
  const stranger = await req('POST', `/auctions/${id}/submit-review`, { ...bidder, body: {} });
  const afterStranger = await statusOf(pool, id);
  add('POST /auctions/:id/submit-review', 'resource-isolation', { status: 403, leak: false }, { status: stranger.status, leak: stranger.leak }, 'غير المالك لا يرسل المراجعة');
  const badSubmit = await req('POST', '/auctions/not-a-uuid/submit-review', { ...seller, body: {} });
  add('POST /auctions/:id/submit-review', 'invalid-input', { status: 400, leak: false }, { status: badSubmit.status, leak: badSubmit.leak }, 'معرّف غير صالح');
  add('POST /auctions/:id/submit-review', 'rejected-no-effect', { status: afterSubmit.status }, { status: afterStranger.status }, 'رفض الغير لا يغيّر الحالة', { effect: true });
  add('POST /auctions/:id/submit-review', 'persisted-effect', { status: 'review' }, { status: afterSubmit.status }, 'الحالة المحفوظة review', { effect: true });

  const approved = await req('POST', `/admin/v2/auctions/${id}/review`, { ...admin, body: { approve: true } });
  const afterApprove = await statusOf(pool, id);
  add('POST /admin/v2/auctions/:id/review', 'valid-success', { status: 200, leak: false }, { status: approved.status, leak: approved.leak }, 'الإدارة توافق', { effect: true });
  await tools.denyAdmin('POST /admin/v2/auctions/:id/review');
  const badReview = await req('POST', '/admin/v2/auctions/not-a-uuid/review', { ...admin, body: { approve: true } });
  const afterBadReview = await statusOf(pool, id);
  add('POST /admin/v2/auctions/:id/review', 'invalid-input', { status: 400, leak: false }, { status: badReview.status, leak: badReview.leak }, 'مراجعة بمعرّف غير صالح');
  add('POST /admin/v2/auctions/:id/review', 'rejected-no-effect', { status: afterApprove.status }, { status: afterBadReview.status }, 'المعرّف غير الصالح لا يغيّر الحالة', { effect: true });
  add('POST /admin/v2/auctions/:id/review', 'persisted-effect', { leftReview: true }, { leftReview: afterApprove.status !== 'review' && afterApprove.status !== 'draft' }, 'الموافقة تخرج المزاد من المراجعة', { effect: true });

  const live = await req('POST', `/auctions/${id}/go-live`, { ...seller, body: {} });
  const afterLive = await statusOf(pool, id);
  add('POST /auctions/:id/go-live', 'valid-success', { status: 200, leak: false }, { status: live.status, leak: live.leak }, 'المالك يبدأ المزاد', { effect: true });
  const liveOther = await req('POST', `/auctions/${id}/go-live`, { ...bidder, body: {} });
  add('POST /auctions/:id/go-live', 'resource-isolation', { status: 403, leak: false }, { status: liveOther.status, leak: liveOther.leak }, 'غير المالك لا يبدأ المزاد');
  const liveBad = await req('POST', '/auctions/not-a-uuid/go-live', { ...seller, body: {} });
  add('POST /auctions/:id/go-live', 'invalid-input', { status: 400, leak: false }, { status: liveBad.status, leak: liveBad.leak }, 'بدء بمعرّف غير صالح');
  add('POST /auctions/:id/go-live', 'rejected-no-effect', { status: afterLive.status }, { status: (await statusOf(pool, id)).status }, 'رفض الغير لا يغيّر الحالة بعد النجاح', { effect: true });
  add('POST /auctions/:id/go-live', 'persisted-effect', { status: 'live' }, { status: afterLive.status }, 'الحالة المحفوظة live', { effect: true });

  const beforeBid = await statusOf(pool, id);
  const bid = await req('POST', `/auctions/${id}/bids`, { ...bidder, body: { amount: 1050, idempotencyKey: `${tools.ctx.runId}-fn-bid` } });
  const afterBid = await statusOf(pool, id);
  const bidCount = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  add('POST /auctions/:id/bids', 'valid-success', { status: 201, leak: false }, { status: bid.status, leak: bid.leak }, 'مزايدة صحيحة', { effect: true });
  const ownBid = await req('POST', `/auctions/${id}/bids`, { ...seller, body: { amount: 1100, idempotencyKey: `${tools.ctx.runId}-fn-own` } });
  const afterOwn = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  add('POST /auctions/:id/bids', 'resource-isolation', { rejected: true, leak: false }, { rejected: ownBid.status >= 400, leak: ownBid.leak }, 'البائع لا يزايد على مزاده');
  const badBid = await req('POST', `/auctions/${id}/bids`, { ...bidder, body: { amount: -1, idempotencyKey: `${tools.ctx.runId}-fn-bad` } });
  const afterBadBid = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  add('POST /auctions/:id/bids', 'invalid-input', { status: 400, leak: false }, { status: badBid.status, leak: badBid.leak }, 'مبلغ غير صالح');
  add('POST /auctions/:id/bids', 'rejected-no-effect', { count: afterOwn.rows[0].c }, { count: afterBadBid.rows[0].c }, 'المبلغ غير الصالح لا يضيف مزايدة', { effect: true });
  add('POST /auctions/:id/bids', 'persisted-effect', { price: 1050, grew: true }, { price: Number(afterBid.current_price), grew: bidCount.rows[0].c > 0 && Number(afterBid.version) > Number(beforeBid.version) }, 'السعر والإصدار تغيّرا مع المزايدة', { effect: true });

  const frozen = await req('POST', `/admin/v2/auctions/${id}/freeze`, { ...admin, body: { reason: 'functional' } });
  add('POST /admin/v2/auctions/:id/freeze', 'valid-success', { status: 200, leak: false }, { status: frozen.status, leak: frozen.leak }, 'تجميد المزاد', { effect: true });
  await tools.denyAdmin('POST /admin/v2/auctions/:id/freeze');
  const freezeBad = await req('POST', '/admin/v2/auctions/not-a-uuid/freeze', { ...admin, body: { reason: 'x' } });
  const afterFreeze = await statusOf(pool, id);
  add('POST /admin/v2/auctions/:id/freeze', 'invalid-input', { status: 400, leak: false }, { status: freezeBad.status, leak: freezeBad.leak }, 'تجميد بمعرّف غير صالح');
  add('POST /admin/v2/auctions/:id/freeze', 'rejected-no-effect', { status: 'frozen' }, { status: afterFreeze.status }, 'المعرّف غير الصالح لا يلغي التجميد', { effect: true });
  add('POST /admin/v2/auctions/:id/freeze', 'persisted-effect', { status: 'frozen' }, { status: afterFreeze.status }, 'الحالة المحفوظة frozen', { effect: true });

  const bidsAtFreeze = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  const frozenBid = await req('POST', `/auctions/${id}/bids`, { ...bidder, body: { amount: 1100, idempotencyKey: `${tools.ctx.runId}-fn-frozen` } });
  const bidsAfterFrozen = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  tools.frozenBidBlocked = frozenBid.status >= 400 && bidsAfterFrozen.rows[0].c === bidsAtFreeze.rows[0].c;

  const resumed = await req('POST', `/admin/v2/auctions/${id}/resume`, { ...admin, body: { reason: 'functional' } });
  const afterResume = await statusOf(pool, id);
  add('POST /admin/v2/auctions/:id/resume', 'valid-success', { status: 200, leak: false }, { status: resumed.status, leak: resumed.leak }, 'استئناف المزاد', { effect: true });
  await tools.denyAdmin('POST /admin/v2/auctions/:id/resume');
  const resumeBad = await req('POST', '/admin/v2/auctions/not-a-uuid/resume', { ...admin, body: { reason: 'x' } });
  add('POST /admin/v2/auctions/:id/resume', 'invalid-input', { status: 400, leak: false }, { status: resumeBad.status, leak: resumeBad.leak }, 'استئناف بمعرّف غير صالح');
  add('POST /admin/v2/auctions/:id/resume', 'rejected-no-effect', { status: afterResume.status }, { status: (await statusOf(pool, id)).status }, 'المعرّف غير الصالح لا يغيّر الحالة', { effect: true });
  add('POST /admin/v2/auctions/:id/resume', 'persisted-effect', { status: 'live' }, { status: afterResume.status }, 'الاستئناف يعيد live', { effect: true });

  await pool.query(`UPDATE auctions SET end_at = NOW() - INTERVAL '1 minute', extended_until = NULL WHERE id = $1`, [id]);
  const bidsBeforeClose = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  const closed = await req('POST', `/auctions/${id}/close`, { ...seller, body: {} });
  const afterClose = await statusOf(pool, id);
  const closeEvents = await pool.query(`SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'auction.closed'`, [id]);
  add('POST /auctions/:id/close', 'valid-success', { status: 200, leak: false }, { status: closed.status, leak: closed.leak }, 'إغلاق بعد نهاية الوقت', { effect: true });
  const closeOther = await req('POST', `/auctions/${id}/close`, { ...bidder, body: {} });
  add('POST /auctions/:id/close', 'resource-isolation', { status: 403, leak: false }, { status: closeOther.status, leak: closeOther.leak }, 'غير المالك لا يغلق');
  const closeBad = await req('POST', '/auctions/not-a-uuid/close', { ...seller, body: {} });
  add('POST /auctions/:id/close', 'invalid-input', { status: 400, leak: false }, { status: closeBad.status, leak: closeBad.leak }, 'إغلاق بمعرّف غير صالح');
  const bidsAfterClose = await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [id]);
  add('POST /auctions/:id/close', 'rejected-no-effect', { bids: bidsBeforeClose.rows[0].c }, { bids: bidsAfterClose.rows[0].c }, 'رفض الغير لا يضيف مزايدة', { effect: true });
  add('POST /auctions/:id/close', 'persisted-effect', { closed: true, events: 1 }, { closed: ['sold', 'unsold', 'ended'].includes(afterClose.status), events: closeEvents.rows[0].c }, 'الإغلاق محفوظ وحدث واحد', { effect: true });

  const timeline = await req('GET', `/admin/v2/auctions/${id}/timeline`, admin);
  add('GET /admin/v2/auctions/:id/timeline', 'valid-success', { status: 200, leak: false }, { status: timeline.status, leak: timeline.leak }, 'الخط الزمني');
  await tools.denyAdmin('GET /admin/v2/auctions/:id/timeline');
  const timelineBad = await req('GET', '/admin/v2/auctions/not-a-uuid/timeline', admin);
  add('GET /admin/v2/auctions/:id/timeline', 'invalid-input', { status: 400, leak: false }, { status: timelineBad.status, leak: timelineBad.leak }, 'خط زمني بمعرّف غير صالح');
  const eventCount = await pool.query('SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1', [id]);
  const timelineItems = timeline.json && (timeline.json.events || timeline.json.timeline || timeline.json.items);
  add('GET /admin/v2/auctions/:id/timeline', 'content-correctness', { hasEvents: eventCount.rows[0].c > 0 }, { hasEvents: Array.isArray(timelineItems) && timelineItems.length > 0 }, 'الخط الزمني يعيد أحداث المزاد');

  tools.closedAuctionId = id;
}

async function harajReads(tools, req) {
  const { pool, add, na, seller, bidder, admin } = tools;
  const summary = await req('GET', '/auctions/haraj/review/summary', seller);
  add('GET /auctions/haraj/review/summary', 'valid-success', { status: 200, leak: false }, { status: summary.status, leak: summary.leak }, 'ملخص المراجع لأن البائع معيّن محرّجًا');
  const summaryDenied = await req('GET', '/auctions/haraj/review/summary', bidder);
  add('GET /auctions/haraj/review/summary', 'resource-isolation', { status: 403, leak: false }, { status: summaryDenied.status, leak: summaryDenied.leak }, 'غير المحرّج لا يقرأ الملخص');
  na('GET /auctions/haraj/review/summary', 'invalid-input', 'المسار بلا معامل.');
  add('GET /auctions/haraj/review/summary', 'content-correctness', { counts: true }, { counts: Boolean(summary.json && summary.json.counts) }, 'الرد يحتوي counts');

  const queue = await req('GET', '/auctions/haraj/review/queue', seller);
  add('GET /auctions/haraj/review/queue', 'valid-success', { status: 200, leak: false }, { status: queue.status, leak: queue.leak }, 'طابور المراجعة');
  const queueDenied = await req('GET', '/auctions/haraj/review/queue', bidder);
  add('GET /auctions/haraj/review/queue', 'resource-isolation', { status: 403, leak: false }, { status: queueDenied.status, leak: queueDenied.leak }, 'غير المحرّج لا يرى الطابور');
  na('GET /auctions/haraj/review/queue', 'invalid-input', 'bucket غير المعروف لا يُرفض في هذا المعالج؛ النجاح يغطي العقد.');
  const reviewCount = await pool.query(`SELECT COUNT(*)::int AS c FROM auctions WHERE status = 'review'`);
  const queueItems = queue.json && queue.json.auctions;
  add('GET /auctions/haraj/review/queue', 'content-correctness', { array: true, within: true }, {
    array: Array.isArray(queueItems),
    within: Array.isArray(queueItems) && queueItems.length <= reviewCount.rows[0].c,
  }, 'الطابور مصفوفة ولا يتجاوز صفوف المراجعة');

  const history = await req('GET', '/auctions/haraj/history', bidder);
  add('GET /auctions/haraj/history', 'valid-success', { status: 200, leak: false }, { status: history.status, leak: history.leak }, 'سجل المستخدم');
  na('GET /auctions/haraj/history', 'resource-isolation', 'loadHistoryList يقيّد المستخدم بدوره داخل الاستعلام، والقائمة لا تأخذ معرّف مستخدم من العميل.');
  na('GET /auctions/haraj/history', 'invalid-input', 'مرشحات الاستعلام اختيارية.');
  add('GET /auctions/haraj/history', 'content-correctness', { history: true }, { history: Boolean(history.json && history.json.history) }, 'الرد يحتوي history');

  const analytics = await req('GET', '/auctions/haraj/analytics', bidder);
  const analyticsDenied = await req('GET', '/auctions/haraj/analytics', seller);
  add('GET /auctions/haraj/analytics', 'valid-success', { status: 200, leak: false }, { status: analytics.status, leak: analytics.leak }, 'تحليلات المستخدم غير المحرّج');
  add('GET /auctions/haraj/analytics', 'resource-isolation', { status: 403, code: 'ANALYTICS_FORBIDDEN', leak: false }, {
    status: analyticsDenied.status, code: analyticsDenied.json && analyticsDenied.json.code, leak: analyticsDenied.leak,
  }, 'المحرّج ممنوع من تحليلات البائع');
  na('GET /auctions/haraj/analytics', 'invalid-input', 'بلا معامل مسار.');
  add('GET /auctions/haraj/analytics', 'content-correctness', { object: true }, { object: Boolean(analytics.json && analytics.json.analytics) }, 'الرد يحتوي analytics');

  const market = await req('GET', '/auctions/haraj/after-market');
  add('GET /auctions/haraj/after-market', 'valid-success', { status: 200, leak: false }, { status: market.status, leak: market.leak }, 'سوق ما بعد الحراج عام');
  na('GET /auctions/haraj/after-market', 'resource-isolation', 'القائمة عامة في المعالج ولا تأخذ مستخدمًا.');
  na('GET /auctions/haraj/after-market', 'invalid-input', 'species اختياري.');
  const marketIds = (market.json && market.json.listings || []).map((row) => row.auctionId || row.id).filter(Boolean);
  const marketMatched = marketIds.length ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_after_listings WHERE auction_id = ANY($1::uuid[])', [marketIds]) : { rows: [{ c: 0 }] };
  add('GET /auctions/haraj/after-market', 'content-correctness', { matched: marketIds.length }, { matched: marketMatched.rows[0].c }, 'معرفات السوق موجودة في الجدول');

  const eligibility = await req('GET', '/auctions/haraj/me/eligibility', bidder);
  add('GET /auctions/haraj/me/eligibility', 'valid-success', { status: 200, schemaReady: false, leak: false }, {
    status: eligibility.status,
    schemaReady: eligibility.json && eligibility.json.eligibility && eligibility.json.eligibility.schemaReady,
    leak: eligibility.leak,
  }, 'على القاعدة بلا 011 الأهلية تعلن schemaReady=false');
  na('GET /auctions/haraj/me/eligibility', 'resource-isolation', 'المسار يقرأ req.authUserId فقط ولا يقبل معرّف مستخدم من العميل.');
  na('GET /auctions/haraj/me/eligibility', 'invalid-input', 'بلا معاملات.');
  add('GET /auctions/haraj/me/eligibility', 'content-correctness', { profile: null }, {
    profile: eligibility.json && eligibility.json.eligibility ? eligibility.json.eligibility.profile : 'missing',
  }, 'لا ملف أهلية على القاعدة الرئيسية');

  const mine = await req('GET', '/auctions/haraj/inspections/mine', bidder);
  add('GET /auctions/haraj/inspections/mine', 'valid-success', { status: 200, leak: false }, { status: mine.status, leak: mine.leak }, 'معاينات المستخدم');
  na('GET /auctions/haraj/inspections/mine', 'resource-isolation', 'الاستعلام مقيّد بجلسة الطالب داخل الخدمة.');
  na('GET /auctions/haraj/inspections/mine', 'invalid-input', 'بلا معامل مسار.');
  add('GET /auctions/haraj/inspections/mine', 'content-correctness', { array: true }, {
    array: Array.isArray(mine.json && mine.json.cases),
  }, 'الرد مصفوفة');

  const adminHistory = await req('GET', '/admin/v2/haraj/history', admin);
  add('GET /admin/v2/haraj/history', 'valid-success', { status: 200, leak: false }, { status: adminHistory.status, leak: adminHistory.leak }, 'سجل الإدارة');
  await tools.denyAdmin('GET /admin/v2/haraj/history');
  na('GET /admin/v2/haraj/history', 'invalid-input', 'المرشحات اختيارية.');
  add('GET /admin/v2/haraj/history', 'content-correctness', { history: true }, { history: Boolean(adminHistory.json && (adminHistory.json.history || adminHistory.json.items)) }, 'الرد يحتوي السجل');

  const adminAnalytics = await req('GET', '/admin/v2/haraj/analytics', admin);
  add('GET /admin/v2/haraj/analytics', 'valid-success', { status: 200, leak: false }, { status: adminAnalytics.status, leak: adminAnalytics.leak }, 'تحليلات الإدارة');
  await tools.denyAdmin('GET /admin/v2/haraj/analytics');
  na('GET /admin/v2/haraj/analytics', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/analytics', 'content-correctness', { object: true }, { object: Boolean(adminAnalytics.json && adminAnalytics.json.analytics) }, 'الرد يحتوي analytics');
}

async function scheduleAndRooms(tools, req) {
  const { ctx, pool, add, na, seller, bidder, admin } = tools;
  const policies = await req('GET', '/admin/v2/haraj/schedule/policies', admin);
  add('GET /admin/v2/haraj/schedule/policies', 'valid-success', { status: 200, leak: false }, { status: policies.status, leak: policies.leak }, 'قائمة السياسات');
  await tools.denyAdmin('GET /admin/v2/haraj/schedule/policies');
  na('GET /admin/v2/haraj/schedule/policies', 'invalid-input', 'roomId اختياري.');
  const policyIds = (policies.json && policies.json.policies || []).map((row) => row.id).filter(Boolean);
  const policyMatched = policyIds.length ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_schedule_policies WHERE id = ANY($1::uuid[])', [policyIds]) : { rows: [{ c: 0 }] };
  add('GET /admin/v2/haraj/schedule/policies', 'content-correctness', { matched: policyIds.length, authority: 'backend' }, {
    matched: policyMatched.rows[0].c, authority: policies.json && policies.json.schedulerAuthority,
  }, 'السياسات المعادة موجودة والسلطة للخادم');

  const policyId = policyIds[0];
  if (policyId) {
    const one = await req('GET', `/admin/v2/haraj/schedule/policies/${policyId}`, admin);
    add('GET /admin/v2/haraj/schedule/policies/:id', 'valid-success', { status: 200, id: policyId, leak: false }, {
      status: one.status, id: one.json && one.json.policy && one.json.policy.id, leak: one.leak,
    }, 'قراءة سياسة');
    await tools.denyAdmin('GET /admin/v2/haraj/schedule/policies/:id');
    const missingPolicy = await req('GET', '/admin/v2/haraj/schedule/policies/not-a-uuid', admin);
    add('GET /admin/v2/haraj/schedule/policies/:id', 'invalid-input', { status: 404, leak: false }, { status: missingPolicy.status, leak: missingPolicy.leak }, 'معرّف سياسة غير موجود يعيد 404 بلا تسريب');
    add('GET /admin/v2/haraj/schedule/policies/:id', 'content-correctness', { id: policyId }, { id: one.json && one.json.policy && one.json.policy.id }, 'المعرّف يطابق الصف');

    const disabled = await req('POST', `/admin/v2/haraj/schedule/policies/${policyId}/disable`, { ...admin, body: {} });
    const afterDisable = await pool.query('SELECT enabled FROM haraj_room_schedule_policies WHERE id = $1', [policyId]);
    add('POST /admin/v2/haraj/schedule/policies/:id/disable', 'valid-success', { status: 200, leak: false }, { status: disabled.status, leak: disabled.leak }, 'إيقاف السياسة', { effect: true });
    await tools.denyAdmin('POST /admin/v2/haraj/schedule/policies/:id/disable');
    const disableBad = await req('POST', '/admin/v2/haraj/schedule/policies/not-a-uuid/disable', { ...admin, body: {} });
    const afterDisableReject = await pool.query('SELECT enabled FROM haraj_room_schedule_policies WHERE id = $1', [policyId]);
    add('POST /admin/v2/haraj/schedule/policies/:id/disable', 'invalid-input', { status: 404, leak: false }, { status: disableBad.status, leak: disableBad.leak }, 'إيقاف سياسة غير موجودة يعيد 404');
    add('POST /admin/v2/haraj/schedule/policies/:id/disable', 'rejected-no-effect', { enabled: false }, { enabled: afterDisableReject.rows[0] && afterDisableReject.rows[0].enabled }, 'قراءة enabled بعد رفض المعرّف تثبت بقاء الإيقاف', { effect: true });
    add('POST /admin/v2/haraj/schedule/policies/:id/disable', 'persisted-effect', { enabled: false }, { enabled: afterDisable.rows[0] && afterDisable.rows[0].enabled }, 'enabled أصبح false', { effect: true });

    const enabled = await req('POST', `/admin/v2/haraj/schedule/policies/${policyId}/enable`, { ...admin, body: {} });
    const afterEnable = await pool.query('SELECT enabled FROM haraj_room_schedule_policies WHERE id = $1', [policyId]);
    add('POST /admin/v2/haraj/schedule/policies/:id/enable', 'valid-success', { status: 200, leak: false }, { status: enabled.status, leak: enabled.leak }, 'تفعيل السياسة', { effect: true });
    await tools.denyAdmin('POST /admin/v2/haraj/schedule/policies/:id/enable');
    const enableBad = await req('POST', '/admin/v2/haraj/schedule/policies/not-a-uuid/enable', { ...admin, body: {} });
    const afterEnableReject = await pool.query('SELECT enabled FROM haraj_room_schedule_policies WHERE id = $1', [policyId]);
    add('POST /admin/v2/haraj/schedule/policies/:id/enable', 'invalid-input', { status: 404, leak: false }, { status: enableBad.status, leak: enableBad.leak }, 'تفعيل سياسة غير موجودة يعيد 404');
    add('POST /admin/v2/haraj/schedule/policies/:id/enable', 'rejected-no-effect', { enabled: true }, { enabled: afterEnableReject.rows[0] && afterEnableReject.rows[0].enabled }, 'قراءة enabled بعد رفض المعرّف تثبت بقاء التفعيل', { effect: true });
    add('POST /admin/v2/haraj/schedule/policies/:id/enable', 'persisted-effect', { enabled: true }, { enabled: afterEnable.rows[0] && afterEnable.rows[0].enabled }, 'enabled عاد true', { effect: true });
  }

  const occurrences = await req('GET', '/admin/v2/haraj/schedule/occurrences', admin);
  add('GET /admin/v2/haraj/schedule/occurrences', 'valid-success', { status: 200, leak: false }, { status: occurrences.status, leak: occurrences.leak }, 'التكرارات المحسوبة');
  await tools.denyAdmin('GET /admin/v2/haraj/schedule/occurrences');
  na('GET /admin/v2/haraj/schedule/occurrences', 'invalid-input', 'المعاملات اختيارية.');
  add('GET /admin/v2/haraj/schedule/occurrences', 'content-correctness', { object: true }, { object: occurrences.json && typeof occurrences.json === 'object' }, 'الرد كائن');

  const rooms = await req('GET', '/admin/v2/haraj/rooms', admin);
  add('GET /admin/v2/haraj/rooms', 'valid-success', { status: 200, leak: false }, { status: rooms.status, leak: rooms.leak }, 'غرف الحراج');
  await tools.denyAdmin('GET /admin/v2/haraj/rooms');
  na('GET /admin/v2/haraj/rooms', 'invalid-input', 'بلا معامل إلزامي.');
  const roomIds = (rooms.json && rooms.json.rooms || []).map((row) => row.id).filter(Boolean);
  const roomMatched = roomIds.length ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_rooms WHERE id = ANY($1::uuid[])', [roomIds]) : { rows: [{ c: 0 }] };
  add('GET /admin/v2/haraj/rooms', 'content-correctness', { matched: roomIds.length }, { matched: roomMatched.rows[0].c }, 'الغرف المعادة موجودة');

  const ownRoom = await req('POST', '/admin/v2/haraj/rooms', {
    ...admin, body: { category: 'horse', code: `fn-${ctx.runId}`, nameAr: 'غرفة الربط' },
  });
  const ownRoomId = ownRoom.json && ownRoom.json.room && ownRoom.json.room.id;
  const start = new Date(Date.now() + 400 * 24 * 3600 * 1000);
  const end = new Date(start.getTime() + 3600 * 1000);
  const session = await req('POST', '/admin/v2/haraj/sessions', {
    ...admin,
    body: { category: 'horse', scheduledStartAt: start.toISOString(), scheduledEndAt: end.toISOString(), timezone: 'Asia/Riyadh', idempotencyKey: `${ctx.runId}-fn-session` },
  });
  const sessionId = session.json && session.json.session && session.json.session.id;
  const sessionRow = sessionId ? await pool.query('SELECT status FROM haraj_sessions WHERE id = $1', [sessionId]) : { rows: [] };
  add('POST /admin/v2/haraj/sessions', 'valid-success', { status: 201, leak: false }, { status: session.status, leak: session.leak }, 'إنشاء جلسة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/sessions');
  const sessionBad = await req('POST', '/admin/v2/haraj/sessions', { ...admin, body: { createdBy: 'client' } });
  add('POST /admin/v2/haraj/sessions', 'invalid-input', { status: 403, leak: false }, { status: sessionBad.status, leak: sessionBad.leak }, 'تمرير المنفّذ من العميل مرفوض');
  const sessionsAfterBad = sessionId ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_sessions WHERE id = $1', [sessionId]) : { rows: [{ c: 0 }] };
  add('POST /admin/v2/haraj/sessions', 'rejected-no-effect', { exists: 1 }, { exists: sessionsAfterBad.rows[0].c }, 'الرفض لا يحذف الجلسة الصحيحة', { effect: true });
  add('POST /admin/v2/haraj/sessions', 'persisted-effect', { status: 'planned' }, { status: sessionRow.rows[0] && sessionRow.rows[0].status }, 'الجلسة محفوظة planned', { effect: true });

  if (!sessionId || !ownRoomId) return;
  const attached = await req('POST', `/admin/v2/haraj/sessions/${sessionId}/rooms`, {
    ...admin,
    body: { roomId: ownRoomId, auctioneerUserId: ctx.sellerId, idempotencyKey: `${ctx.runId}-fn-attach` },
  });
  const roomSessionId = attached.json && (attached.json.roomSession && attached.json.roomSession.id || attached.json.id);
  add('POST /admin/v2/haraj/sessions/:id/rooms', 'valid-success', { status: 201, leak: false }, { status: attached.status, leak: attached.leak }, 'ربط غرفة بالجلسة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/sessions/:id/rooms');
  const beforeBadAttach = roomSessionId ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE haraj_session_id = $1', [sessionId]) : { rows: [{ c: 0 }] };
  const attachBad = await req('POST', '/admin/v2/haraj/sessions/not-a-uuid/rooms', { ...admin, body: {} });
  const afterBadAttach = await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE haraj_session_id = $1', [sessionId]);
  add('POST /admin/v2/haraj/sessions/:id/rooms', 'invalid-input', { status: 404, leak: false }, { status: attachBad.status, leak: attachBad.leak }, 'ربط بجلسة غير موجودة يعيد 404');
  const attachCount = roomSessionId ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_room_sessions WHERE id = $1', [roomSessionId]) : { rows: [{ c: 0 }] };
  add('POST /admin/v2/haraj/sessions/:id/rooms', 'rejected-no-effect', { count: beforeBadAttach.rows[0].c }, { count: afterBadAttach.rows[0].c }, 'المعرّف غير الصالح لا يضيف ربطًا', { effect: true });
  add('POST /admin/v2/haraj/sessions/:id/rooms', 'persisted-effect', { count: 1 }, { count: attachCount.rows[0].c }, 'صف الغرفة محفوظ', { effect: true });

  if (!roomSessionId) return;
  const ready = await req('POST', `/auctions/haraj/rooms/${roomSessionId}/ready`, { ...seller, body: {} });
  const readyStatus = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /auctions/haraj/rooms/:roomSessionId/ready', 'valid-success', { status: 200, leak: false }, { status: ready.status, leak: ready.leak }, 'المحرّج يجهّز الغرفة', { effect: true });
  const readyDenied = await req('POST', `/auctions/haraj/rooms/${roomSessionId}/ready`, { ...bidder, body: {} });
  add('POST /auctions/haraj/rooms/:roomSessionId/ready', 'resource-isolation', { status: 403, leak: false }, { status: readyDenied.status, leak: readyDenied.leak }, 'غير المحرّج لا يجهّز الغرفة');
  const readyBad = await req('POST', '/auctions/haraj/rooms/not-a-uuid/ready', { ...seller, body: {} });
  const readyAfterReject = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /auctions/haraj/rooms/:roomSessionId/ready', 'invalid-input', { status: 404, leak: false }, { status: readyBad.status, leak: readyBad.leak }, 'تجهيز غرفة غير موجودة يعيد 404');
  add('POST /auctions/haraj/rooms/:roomSessionId/ready', 'rejected-no-effect', { status: readyStatus.rows[0] && readyStatus.rows[0].status }, { status: readyAfterReject.rows[0] && readyAfterReject.rows[0].status }, 'قراءة الحالة بعد الرفض تثبت بقاء التجهيز', { effect: true });
  add('POST /auctions/haraj/rooms/:roomSessionId/ready', 'persisted-effect', { status: 'pre_live' }, { status: readyAfterReject.rows[0] && readyAfterReject.rows[0].status }, 'الحالة pre_live', { effect: true });

  const started = await req('POST', `/auctions/haraj/rooms/${roomSessionId}/start`, { ...seller, body: {} });
  const liveStatus = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /auctions/haraj/rooms/:roomSessionId/start', 'valid-success', { status: 200, leak: false }, { status: started.status, leak: started.leak }, 'بدء الغرفة', { effect: true });
  const startDenied = await req('POST', `/auctions/haraj/rooms/${roomSessionId}/start`, { ...bidder, body: {} });
  const afterStartDenied = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /auctions/haraj/rooms/:roomSessionId/start', 'resource-isolation', { status: 403, stayed: 'live', leak: false }, {
    status: startDenied.status, stayed: afterStartDenied.rows[0] && afterStartDenied.rows[0].status, leak: startDenied.leak,
  }, 'غير المحرّج يُرفض على هذا المسار والحالة تبقى live');
  const startBad = await req('POST', '/auctions/haraj/rooms/not-a-uuid/start', { ...seller, body: {} });
  const afterStartBad = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /auctions/haraj/rooms/:roomSessionId/start', 'invalid-input', { status: 404, leak: false }, { status: startBad.status, leak: startBad.leak }, 'بدء غرفة غير موجودة يعيد 404');
  add('POST /auctions/haraj/rooms/:roomSessionId/start', 'rejected-no-effect', { status: afterStartDenied.rows[0].status }, { status: afterStartBad.rows[0].status }, 'المعرّف غير الصالح لا يغيّر الغرفة الحية', { effect: true });
  add('POST /auctions/haraj/rooms/:roomSessionId/start', 'persisted-effect', { status: 'live' }, { status: afterStartBad.rows[0].status }, 'الحالة live', { effect: true });

  const snapshot = await req('GET', `/auctions/haraj/rooms/${roomSessionId}`, seller);
  add('GET /auctions/haraj/rooms/:roomSessionId', 'valid-success', { status: 200, leak: false }, { status: snapshot.status, leak: snapshot.leak }, 'لقطة الغرفة');
  na('GET /auctions/haraj/rooms/:roomSessionId', 'resource-isolation', 'القراءة لأي جلسة حتى يتابع المزايد الغرفة. الكتابة وحدها مقيّدة بالمحرّج.');
  const snapBad = await req('GET', '/auctions/haraj/rooms/not-a-uuid', seller);
  add('GET /auctions/haraj/rooms/:roomSessionId', 'invalid-input', { status: 404, leak: false }, { status: snapBad.status, leak: snapBad.leak }, 'لقطة غرفة غير موجودة تعيد 404');
  add('GET /auctions/haraj/rooms/:roomSessionId', 'content-correctness', { status: 'live' }, {
    status: snapshot.json && snapshot.json.snapshot && (snapshot.json.snapshot.status || snapshot.json.snapshot.roomSession && snapshot.json.snapshot.roomSession.status),
  }, 'اللقطة تعرض الغرفة الحية');

  const paused = await req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/pause`, { ...admin, body: { reason: 'functional' } });
  const pausedRow = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /admin/v2/haraj/room-sessions/:id/pause', 'valid-success', { status: 200, leak: false }, { status: paused.status, leak: paused.leak }, 'إيقاف إداري', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/room-sessions/:id/pause');
  const pauseBad = await req('POST', '/admin/v2/haraj/room-sessions/not-a-uuid/pause', { ...admin, body: {} });
  const pausedAfterReject = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /admin/v2/haraj/room-sessions/:id/pause', 'invalid-input', { status: 404, leak: false }, { status: pauseBad.status, leak: pauseBad.leak }, 'إيقاف غرفة غير موجودة يعيد 404');
  add('POST /admin/v2/haraj/room-sessions/:id/pause', 'rejected-no-effect', { status: pausedRow.rows[0].status }, { status: pausedAfterReject.rows[0].status }, 'قراءة الحالة بعد الرفض تثبت بقاء الإيقاف', { effect: true });
  add('POST /admin/v2/haraj/room-sessions/:id/pause', 'persisted-effect', { status: 'paused' }, { status: pausedAfterReject.rows[0].status }, 'الحالة paused', { effect: true });

  const resumed = await req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/resume`, { ...admin, body: {} });
  const resumedRow = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /admin/v2/haraj/room-sessions/:id/resume', 'valid-success', { status: 200, leak: false }, { status: resumed.status, leak: resumed.leak }, 'استئناف إداري', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/room-sessions/:id/resume');
  const resumeBad = await req('POST', '/admin/v2/haraj/room-sessions/not-a-uuid/resume', { ...admin, body: {} });
  const resumedAfterReject = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /admin/v2/haraj/room-sessions/:id/resume', 'invalid-input', { status: 404, leak: false }, { status: resumeBad.status, leak: resumeBad.leak }, 'استئناف غرفة غير موجودة يعيد 404');
  add('POST /admin/v2/haraj/room-sessions/:id/resume', 'rejected-no-effect', { status: resumedRow.rows[0].status }, { status: resumedAfterReject.rows[0].status }, 'قراءة الحالة بعد الرفض تثبت بقاء الاستئناف', { effect: true });
  add('POST /admin/v2/haraj/room-sessions/:id/resume', 'persisted-effect', { status: 'live' }, { status: resumedAfterReject.rows[0].status }, 'الحالة عادت live', { effect: true });

  const completed = await req('POST', `/admin/v2/haraj/room-sessions/${roomSessionId}/complete`, { ...admin, body: {} });
  const completedRow = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /admin/v2/haraj/room-sessions/:id/complete', 'valid-success', { status: 200, leak: false }, { status: completed.status, leak: completed.leak }, 'إكمال الغرفة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/room-sessions/:id/complete');
  const completeBad = await req('POST', '/admin/v2/haraj/room-sessions/not-a-uuid/complete', { ...admin, body: {} });
  const completedAfterReject = await pool.query('SELECT status FROM haraj_room_sessions WHERE id = $1', [roomSessionId]);
  add('POST /admin/v2/haraj/room-sessions/:id/complete', 'invalid-input', { status: 404, leak: false }, { status: completeBad.status, leak: completeBad.leak }, 'إكمال غرفة غير موجودة يعيد 404');
  add('POST /admin/v2/haraj/room-sessions/:id/complete', 'rejected-no-effect', { status: completedRow.rows[0].status }, { status: completedAfterReject.rows[0].status }, 'قراءة الحالة بعد الرفض تثبت بقاء الإكمال', { effect: true });
  add('POST /admin/v2/haraj/room-sessions/:id/complete', 'persisted-effect', { status: 'closed' }, { status: completedAfterReject.rows[0].status }, 'الحالة closed', { effect: true });

  const sessions = await req('GET', '/admin/v2/haraj/sessions', admin);
  add('GET /admin/v2/haraj/sessions', 'valid-success', { status: 200, leak: false }, { status: sessions.status, leak: sessions.leak }, 'قائمة الجلسات');
  await tools.denyAdmin('GET /admin/v2/haraj/sessions');
  na('GET /admin/v2/haraj/sessions', 'invalid-input', 'المرشحات اختيارية.');
  const sessionIds = (sessions.json && sessions.json.sessions || []).map((row) => row.id).filter(Boolean);
  const sessionMatched = sessionIds.length ? await pool.query('SELECT COUNT(*)::int AS c FROM haraj_sessions WHERE id = ANY($1::uuid[])', [sessionIds]) : { rows: [{ c: 0 }] };
  add('GET /admin/v2/haraj/sessions', 'content-correctness', { matched: sessionIds.length, contains: true }, {
    matched: sessionMatched.rows[0].c, contains: sessionIds.includes(sessionId),
  }, 'القائمة تطابق الجدول وتشمل الجلسة المنشأة');

  const oneSession = await req('GET', `/admin/v2/haraj/sessions/${sessionId}`, admin);
  add('GET /admin/v2/haraj/sessions/:id', 'valid-success', { status: 200, leak: false }, { status: oneSession.status, leak: oneSession.leak }, 'تفاصيل جلسة');
  await tools.denyAdmin('GET /admin/v2/haraj/sessions/:id');
  const sessionMissing = await req('GET', '/admin/v2/haraj/sessions/not-a-uuid', admin);
  add('GET /admin/v2/haraj/sessions/:id', 'invalid-input', { status: 404, leak: false }, { status: sessionMissing.status, leak: sessionMissing.leak }, 'جلسة غير موجودة تعيد 404');
  add('GET /admin/v2/haraj/sessions/:id', 'content-correctness', { id: sessionId }, { id: oneSession.json && oneSession.json.session && oneSession.json.session.id }, 'المعرّف يطابق الصف');
}

async function adminReads(tools, req) {
  const { add, na, admin, pool, seller } = tools;
  const markers = ['haraj.seller.submitted', 'haraj.seller.draft_created', 'haraj.seller.draft_updated'];
  const eligibleSql = await pool.query(
    `SELECT a.id FROM auctions a
     WHERE a.status = 'review'
       AND EXISTS (SELECT 1 FROM auction_events e WHERE e.auction_id = a.id AND e.event_type = ANY($1::text[]))
       AND EXISTS (SELECT 1 FROM auction_events x WHERE x.auction_id = a.id AND x.event_type = 'haraj.auctioneer.accepted')
     ORDER BY a.created_at DESC LIMIT 50`,
    [markers],
  );
  const eligible = await req('GET', '/admin/v2/haraj/lots/eligible', admin);
  const eligibleItems = eligible.json && eligible.json.auctions;
  add('GET /admin/v2/haraj/lots/eligible', 'valid-success', { status: 200, leak: false }, { status: eligible.status, leak: eligible.leak }, 'اللوتات المؤهلة');
  await tools.denyAdmin('GET /admin/v2/haraj/lots/eligible');
  na('GET /admin/v2/haraj/lots/eligible', 'invalid-input', 'species اختياري ولا يوجد معامل مسار.');
  add('GET /admin/v2/haraj/lots/eligible', 'content-correctness', { ids: true, lotIdIsAuctionId: true, flags: true }, {
    ids: idsEqual(eligibleItems, eligibleSql.rows),
    lotIdIsAuctionId: eligible.json && eligible.json.lotIdIsAuctionId === true,
    flags: Array.isArray(eligibleItems) && eligibleItems.every((row) => typeof row.queueAssigned === 'boolean'),
  }, 'المعرفات تطابق لوتات المراجعة المقبولة وqueueAssigned منطقي');

  const health = await req('GET', '/admin/v2/haraj/ops-health', admin);
  const readiness = health.json && health.json.readiness;
  const checks = health.json && health.json.invariants && health.json.invariants.checks;
  add('GET /admin/v2/haraj/ops-health', 'valid-success', { status: 200, leak: false }, { status: health.status, leak: health.leak }, 'صحة التشغيل');
  await tools.denyAdmin('GET /admin/v2/haraj/ops-health');
  na('GET /admin/v2/haraj/ops-health', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/ops-health', 'content-correctness', {
    alive: true, ready: true, authority: true, secrets: true, readOnly: true, knownCheck: true,
  }, {
    alive: readiness && readiness.alive === true,
    ready: readiness && readiness.ready === true,
    authority: health.json && health.json.adminIsNotAuthority === true,
    secrets: health.json && health.json.secretsOmitted === true,
    readOnly: health.json && health.json.invariants && health.json.invariants.readOnly === true,
    knownCheck: Array.isArray(checks) && checks.some((row) => row.id === 'INV_DISPUTE_STATUS_CANONICAL' && typeof row.violations === 'number'),
  }, 'الجاهزية والمتغيرات المعروفة تطابق عقد الصحة');

  const logs = await req('GET', '/admin/v2/haraj/ops-logs', admin);
  const logItems = logs.json && logs.json.logs;
  add('GET /admin/v2/haraj/ops-logs', 'valid-success', { status: 200, leak: false }, { status: logs.status, leak: logs.leak }, 'سجل التشغيل');
  await tools.denyAdmin('GET /admin/v2/haraj/ops-logs');
  na('GET /admin/v2/haraj/ops-logs', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/ops-logs', 'content-correctness', { httpEvent: true, shaped: true }, {
    httpEvent: Array.isArray(logItems) && logItems.some((row) => row && row.event === 'http.request' && row.level === 'info'),
    shaped: Array.isArray(logItems) && logItems.every((row) => row && typeof row.event === 'string' && typeof row.level === 'string'),
  }, 'السجل يحتوي حدث http.request بحقوله');

  const listingSql = await pool.query('SELECT auction_id FROM haraj_after_listings ORDER BY updated_at DESC LIMIT 50');
  const after = await req('GET', '/admin/v2/haraj/after-market', admin);
  const listingItems = after.json && after.json.listings;
  add('GET /admin/v2/haraj/after-market', 'valid-success', { status: 200, leak: false }, { status: after.status, leak: after.leak }, 'سوق الإدارة');
  await tools.denyAdmin('GET /admin/v2/haraj/after-market');
  na('GET /admin/v2/haraj/after-market', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/after-market', 'content-correctness', { ids: true, settlement: false }, {
    ids: idsEqual((listingItems || []).map((row) => ({ id: row.auctionId })), listingSql.rows.map((row) => ({ id: row.auction_id }))),
    settlement: after.json && after.json.settlementImplemented,
  }, 'معرفات العروض تطابق haraj_after_listings والتسوية غير منفذة');

  if (tools.closedAuctionId) {
    await req('POST', '/admin/v2/auctions/disputes', {
      ...admin,
      body: { auctionId: tools.closedAuctionId, category: 'payment', description: 'known list row' },
    });
  }
  const disputeSql = await pool.query('SELECT id, status FROM auction_disputes ORDER BY created_at DESC LIMIT 50');
  const disputes = await req('GET', '/admin/v2/auctions/disputes', admin);
  const disputeItems = disputes.json && disputes.json.disputes;
  add('GET /admin/v2/auctions/disputes', 'valid-success', { status: 200, leak: false }, { status: disputes.status, leak: disputes.leak }, 'قائمة النزاعات');
  await tools.denyAdmin('GET /admin/v2/auctions/disputes');
  na('GET /admin/v2/auctions/disputes', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/auctions/disputes', 'content-correctness', { ids: true, statuses: true }, {
    ids: idsEqual(disputeItems, disputeSql.rows),
    statuses: Array.isArray(disputeItems) && disputeItems.every((row) => {
      const sql = disputeSql.rows.find((item) => item.id === row.id);
      return sql && sql.status === row.status;
    }),
  }, 'معرفات النزاعات وحالاتها تطابق الجدول');

  const inspectionSql = await pool.query(
    `SELECT p.auction_id AS id FROM haraj_provisional_awards p
     JOIN auctions a ON a.id = p.auction_id
     ORDER BY p.updated_at DESC LIMIT 50`,
  );
  const inspections = await req('GET', '/admin/v2/haraj/inspections', admin);
  const inspectionItems = inspections.json && inspections.json.cases;
  add('GET /admin/v2/haraj/inspections', 'valid-success', { status: 200, leak: false }, { status: inspections.status, leak: inspections.leak }, 'قضايا المعاينة');
  await tools.denyAdmin('GET /admin/v2/haraj/inspections');
  na('GET /admin/v2/haraj/inspections', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/inspections', 'content-correctness', { ids: true, settlement: false }, {
    ids: idsEqual((inspectionItems || []).map((row) => ({ id: row.auctionId })), inspectionSql.rows),
    settlement: inspections.json && inspections.json.settlementImplemented,
  }, 'قضايا المعاينة تطابق أحكام الترسية والتسوية غير منفذة');

  const cases = await req('GET', '/admin/v2/haraj/cases', admin);
  const caseItems = cases.json && cases.json.cases;
  add('GET /admin/v2/haraj/cases', 'valid-success', { status: 200, leak: false }, { status: cases.status, leak: cases.leak }, 'قضايا المخاطر');
  await tools.denyAdmin('GET /admin/v2/haraj/cases');
  na('GET /admin/v2/haraj/cases', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/cases', 'content-correctness', { ids: true, signal: true }, {
    ids: idsEqual(caseItems, disputeSql.rows),
    signal: cases.json && cases.json.signalIsNotGuilt === true,
  }, 'قضايا الإدارة هي نزاعات الجدول وتعلن أن الإشارة ليست إدانة');

  const roomForOverride = await pool.query('SELECT id FROM haraj_rooms ORDER BY created_at DESC LIMIT 1');
  if (roomForOverride.rows[0]) {
    await req('POST', '/admin/v2/haraj/schedule/overrides', {
      ...admin,
      body: {
        overrideType: 'cancel',
        reason: 'functional-known',
        roomId: roomForOverride.rows[0].id,
        originalStartAt: new Date(Date.now() + 48 * 3600 * 1000).toISOString(),
      },
    });
  }
  const overrideSql = await pool.query('SELECT id FROM haraj_schedule_overrides ORDER BY created_at DESC LIMIT 200');
  const overrides = await req('GET', '/admin/v2/haraj/schedule/overrides', admin);
  add('GET /admin/v2/haraj/schedule/overrides', 'valid-success', { status: 200, leak: false }, { status: overrides.status, leak: overrides.leak }, 'استثناءات الجدولة');
  await tools.denyAdmin('GET /admin/v2/haraj/schedule/overrides');
  na('GET /admin/v2/haraj/schedule/overrides', 'invalid-input', 'policyId وroomId اختياريان.');
  add('GET /admin/v2/haraj/schedule/overrides', 'content-correctness', { ids: true }, {
    ids: idsEqual(overrides.json && overrides.json.overrides, overrideSql.rows),
  }, 'معرفات الاستثناءات تطابق الجدول');

  const hostSql = await pool.query('SELECT id, status, city FROM auction_hosts ORDER BY created_at DESC LIMIT 50');
  const hosts = await req('GET', '/admin/v2/auctions/hosts', admin);
  const pending = await req('GET', '/admin/v2/auctions/hosts?status=pending', admin);
  const active = await req('GET', '/admin/v2/auctions/hosts?status=active', admin);
  const known = hostSql.rows[0];
  const knownItem = known && (hosts.json.hosts || []).find((row) => row.id === known.id);
  add('GET /admin/v2/auctions/hosts', 'valid-success', { status: 200, leak: false }, { status: hosts.status, leak: hosts.leak }, 'قائمة المضيفين');
  const strangerHosts = await req('GET', '/admin/v2/auctions/hosts', seller);
  add('GET /admin/v2/auctions/hosts', 'resource-isolation', { status: 401, leak: false }, { status: strangerHosts.status, leak: strangerHosts.leak }, 'جلسة مستخدم لا تقرأ مضيفين الإدارة');
  na('GET /admin/v2/auctions/hosts', 'invalid-input', 'بلا معامل مسار. مرشح status يُفحص في صحة المحتوى.');
  add('GET /admin/v2/auctions/hosts', 'content-correctness', { all: true, pending: true, active: true, city: true }, {
    all: hostListMatches({ returned: hosts.json && hosts.json.hosts, sqlRows: hostSql.rows, status: null }),
    pending: hostListMatches({ returned: pending.json && pending.json.hosts, sqlRows: hostSql.rows, status: 'pending' }),
    active: hostListMatches({ returned: active.json && active.json.hosts, sqlRows: hostSql.rows, status: 'active' }),
    city: Boolean(knownItem && knownItem.status === known.status && knownItem.city === known.city),
  }, 'المضيفون والمرشحات يطابقون الجدول ولا تُقبل قائمة فارغة إن وُجدت صفوف');
}

async function disputesAndOps(tools, req) {
  const { ctx, pool, add, na, admin, seller } = tools;
  const id = tools.closedAuctionId;
  if (!id) return;
  const before = await pool.query('SELECT COUNT(*)::int AS c FROM auction_disputes');
  const invalid = await req('POST', '/admin/v2/auctions/disputes', { ...admin, body: {} });
  const afterInvalid = await pool.query('SELECT COUNT(*)::int AS c FROM auction_disputes');
  add('POST /admin/v2/auctions/disputes', 'invalid-input', { status: 400, leak: false }, { status: invalid.status, leak: invalid.leak }, 'نزاع بلا وصف مرفوض');
  add('POST /admin/v2/auctions/disputes', 'rejected-no-effect', { count: before.rows[0].c }, { count: afterInvalid.rows[0].c }, 'الرفض لا يضيف نزاعًا', { effect: true });
  const created = await req('POST', '/admin/v2/auctions/disputes', {
    ...admin, body: { auctionId: id, category: 'payment', description: 'functional dispute' },
  });
  const disputeId = created.json && created.json.dispute && created.json.dispute.id;
  const stored = disputeId ? await pool.query('SELECT status FROM auction_disputes WHERE id = $1', [disputeId]) : { rows: [] };
  add('POST /admin/v2/auctions/disputes', 'valid-success', { status: 201, leak: false }, { status: created.status, leak: created.leak }, 'فتح نزاع', { effect: true });
  await tools.denyAdmin('POST /admin/v2/auctions/disputes');
  add('POST /admin/v2/auctions/disputes', 'persisted-effect', { status: 'open' }, { status: stored.rows[0] && stored.rows[0].status }, 'النزاع محفوظ open', { effect: true });

  if (disputeId) {
    const assigned = await req('POST', `/admin/v2/auctions/disputes/${disputeId}/assign`, { ...admin, body: {} });
    const assignedRow = await pool.query('SELECT assigned_admin_id FROM auction_disputes WHERE id = $1', [disputeId]);
    add('POST /admin/v2/auctions/disputes/:id/assign', 'valid-success', { status: 200, leak: false }, { status: assigned.status, leak: assigned.leak }, 'إسناد النزاع', { effect: true });
    await tools.denyAdmin('POST /admin/v2/auctions/disputes/:id/assign');
    const assignBad = await req('POST', '/admin/v2/auctions/disputes/not-a-uuid/assign', { ...admin, body: {} });
    const assignedAfterReject = await pool.query('SELECT assigned_admin_id FROM auction_disputes WHERE id = $1', [disputeId]);
    add('POST /admin/v2/auctions/disputes/:id/assign', 'invalid-input', { status: 400, leak: false }, { status: assignBad.status, leak: assignBad.leak }, 'إسناد بمعرّف غير صالح');
    add('POST /admin/v2/auctions/disputes/:id/assign', 'rejected-no-effect', { assigned: assignedRow.rows[0] && assignedRow.rows[0].assigned_admin_id }, { assigned: assignedAfterReject.rows[0] && assignedAfterReject.rows[0].assigned_admin_id }, 'قراءة الإسناد بعد الرفض تثبت أنه لم يُمسح', { effect: true });
    add('POST /admin/v2/auctions/disputes/:id/assign', 'persisted-effect', { assigned: true }, { assigned: Boolean(assignedAfterReject.rows[0] && assignedAfterReject.rows[0].assigned_admin_id) }, 'المسند محفوظ', { effect: true });
  }

  const probeBefore = await pool.query('SELECT current_price, updated_at FROM auctions WHERE id = $1', [id]);
  const probe = await req('POST', '/admin/v2/haraj/ops/probe', { ...admin, body: { auctionId: id, readOnly: true } });
  const probeAfter = await pool.query('SELECT current_price, updated_at FROM auctions WHERE id = $1', [id]);
  add('POST /admin/v2/haraj/ops/probe', 'valid-success', { status: 200, ok: true, leak: false }, { status: probe.status, ok: probe.json && probe.json.ok === true, leak: probe.leak }, 'مسبار قراءة فقط', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/ops/probe');
  const probeBad = await req('POST', '/admin/v2/haraj/ops/probe', { ...admin, body: { createdBy: 'client', readOnly: true } });
  const probeAfterReject = await pool.query('SELECT current_price, updated_at FROM auctions WHERE id = $1', [id]);
  add('POST /admin/v2/haraj/ops/probe', 'invalid-input', { status: 403, leak: false }, { status: probeBad.status, leak: probeBad.leak }, 'تمرير المنفّذ مرفوض');
  add('POST /admin/v2/haraj/ops/probe', 'rejected-no-effect', {
    price: Number(probeAfter.rows[0].current_price),
    updatedAt: String(probeAfter.rows[0].updated_at),
  }, {
    price: Number(probeAfterReject.rows[0].current_price),
    updatedAt: String(probeAfterReject.rows[0].updated_at),
  }, 'قراءة السعر وupdated_at بعد الرفض تثبت عدم الكتابة', { effect: true });
  add('POST /admin/v2/haraj/ops/probe', 'persisted-effect', {
    price: Number(probeBefore.rows[0].current_price),
  }, { price: Number(probeAfter.rows[0].current_price) }, 'القراءة فقط لم تغيّر السعر', { effect: true });

  const priceBeforeInject = await pool.query('SELECT current_price, updated_at FROM auctions WHERE id = $1', [id]);
  const inject = await req('POST', '/admin/v2/haraj/ops/inject', { ...admin, body: { mode: null } });
  add('POST /admin/v2/haraj/ops/inject', 'valid-success', { status: 200, cleared: true, leak: false }, {
    status: inject.status, cleared: inject.json ? inject.json.inject == null : false, leak: inject.leak,
  }, 'مسح وضع الحقن', { effect: true });
  await tools.denyAdmin('POST /admin/v2/haraj/ops/inject');
  const injectBad = await req('POST', '/admin/v2/haraj/ops/inject', { ...admin, body: { createdBy: 'client', mode: 'db_unavailable' } });
  const priceAfterInjectReject = await pool.query('SELECT current_price, updated_at FROM auctions WHERE id = $1', [id]);
  const injectStillClear = await req('POST', '/admin/v2/haraj/ops/probe', { ...admin, body: { auctionId: id, readOnly: true } });
  add('POST /admin/v2/haraj/ops/inject', 'invalid-input', { status: 403, leak: false }, { status: injectBad.status, leak: injectBad.leak }, 'حقن بهوية عميل مرفوض');
  add('POST /admin/v2/haraj/ops/inject', 'rejected-no-effect', {
    price: Number(priceBeforeInject.rows[0].current_price),
    updatedAt: String(priceBeforeInject.rows[0].updated_at),
    probe: 200,
  }, {
    price: Number(priceAfterInjectReject.rows[0].current_price),
    updatedAt: String(priceAfterInjectReject.rows[0].updated_at),
    probe: injectStillClear.status,
  }, 'رفض الحقن لا يغيّر المزاد والمسبار بعده يبقى قراءة', { effect: true });
  add('POST /admin/v2/haraj/ops/inject', 'persisted-effect', { cleared: true }, { cleared: inject.json ? inject.json.inject == null : false }, 'مسح الوضع يعيد inject فارغًا', { effect: true });

  const center = await req('GET', '/admin/v2/haraj/command-center', admin);
  add('GET /admin/v2/haraj/command-center', 'valid-success', { status: 200, leak: false }, { status: center.status, leak: center.leak }, 'مركز القيادة');
  await tools.denyAdmin('GET /admin/v2/haraj/command-center');
  na('GET /admin/v2/haraj/command-center', 'invalid-input', 'بلا معامل مسار.');
  add('GET /admin/v2/haraj/command-center', 'content-correctness', { authority: true }, {
    authority: center.json && center.json.adminIsNotAuthority === true,
  }, 'مركز القيادة يصرّح أن الإدارة ليست سلطة مالية');

  const audioState = await req('GET', `/auctions/${id}/audio`, seller);
  add('GET /auctions/:id/audio', 'valid-success', { status: 200, inactive: true, leak: false }, {
    status: audioState.status,
    inactive: audioState.json && audioState.json.audio && audioState.json.audio.status === 'inactive',
    leak: audioState.leak,
  }, 'حالة الصوت بلا جلسة');
  na('GET /auctions/:id/audio', 'resource-isolation', 'القراءة لأي جلسة. التحكم الصوتي وحده مقيّد بالمضيف.');
  const audioBad = await req('GET', '/auctions/not-a-uuid/audio', seller);
  add('GET /auctions/:id/audio', 'invalid-input', { status: 400, leak: false }, { status: audioBad.status, leak: audioBad.leak }, 'صوت بمعرّف غير صالح');
  add('GET /auctions/:id/audio', 'content-correctness', { providerConfigured: true, inactive: true }, {
    providerConfigured: audioState.json && audioState.json.audio && audioState.json.audio.providerConfigured,
    inactive: audioState.json && audioState.json.audio && audioState.json.audio.status === 'inactive',
  }, 'noop يعلن isConfigured بلا جلسة صوت؛ هذا ليس اتصال مزود');
}

async function hostAndAudio(tools, req, nil) {
  const { ctx, pool, add, na, block, seller, bidder, admin } = tools;
  const mine = await req('GET', '/auctions/hosts/me', seller);
  const hostId = mine.json && mine.json.host && mine.json.host.id;
  if (!hostId) return;
  const verified = await req('POST', `/admin/v2/auctions/hosts/${hostId}/verify`, { ...admin, body: {} });
  add('POST /admin/v2/auctions/hosts/:hostId/verify', 'valid-success', { status: 200, leak: false }, { status: verified.status, leak: verified.leak }, 'توثيق المضيف وتفعيله', { effect: true });
  await tools.denyAdmin('POST /admin/v2/auctions/hosts/:hostId/verify');
  const verifyBad = await req('POST', '/admin/v2/auctions/hosts/not-a-uuid/verify', { ...admin, body: {} });
  const hostRow = await pool.query('SELECT status FROM auction_hosts WHERE id = $1', [hostId]);
  add('POST /admin/v2/auctions/hosts/:hostId/verify', 'invalid-input', { status: 400, leak: false }, { status: verifyBad.status, leak: verifyBad.leak }, 'توثيق بمعرّف غير صالح');
  add('POST /admin/v2/auctions/hosts/:hostId/verify', 'rejected-no-effect', { status: 'active' }, { status: hostRow.rows[0] && hostRow.rows[0].status }, 'المعرّف غير الصالح لا يلغي التفعيل', { effect: true });
  add('POST /admin/v2/auctions/hosts/:hostId/verify', 'persisted-effect', { status: 'active' }, { status: hostRow.rows[0] && hostRow.rows[0].status }, 'المضيف أصبح active', { effect: true });

  const created = await req('POST', '/auctions', { ...seller, body: lotBody(`host ${ctx.runId}`, { requiresHost: true }) });
  const auctionId = created.json && created.json.auction && created.json.auction.id;
  if (!auctionId) return;
  await req('POST', `/auctions/${auctionId}/submit-review`, { ...seller, body: {} });
  await req('POST', `/admin/v2/auctions/${auctionId}/review`, { ...admin, body: { approve: true } });
  const bookingStart = new Date(Date.now() + 5 * 60 * 1000).toISOString();
  const bookingEnd = new Date(Date.now() + 30 * 60 * 1000).toISOString();
  await req('POST', `/auctions/hosts/${hostId}/availability`, { ...seller, body: { startAt: bookingStart, endAt: bookingEnd, slotType: 'available' } });
  const booking = await req('POST', `/auctions/${auctionId}/host-bookings`, {
    ...seller,
    body: { hostId, scheduledStartAt: bookingStart, scheduledEndAt: bookingEnd },
  });
  const bookingId = booking.json && booking.json.booking && booking.json.booking.id;
  const bookingRow = bookingId ? await pool.query('SELECT status, requested_by_user_id FROM host_bookings WHERE id = $1', [bookingId]) : { rows: [] };
  add('POST /auctions/:auctionId/host-bookings', 'valid-success', { status: 201, leak: false }, { status: booking.status, code: booking.json && booking.json.code || null, leak: booking.leak }, 'المالك يطلب مضيفًا', { effect: true });
  const bookingOther = await req('POST', `/auctions/${auctionId}/host-bookings`, { ...bidder, body: { hostId } });
  add('POST /auctions/:auctionId/host-bookings', 'resource-isolation', { status: 403, leak: false }, { status: bookingOther.status, leak: bookingOther.leak }, 'غير المالك لا يطلب الحجز');
  const bookingBad = await req('POST', `/auctions/${nil}/host-bookings`, { ...seller, body: {} });
  add('POST /auctions/:auctionId/host-bookings', 'invalid-input', { status: 409, leak: false }, { status: bookingBad.status, leak: bookingBad.leak }, 'طلب بلا مضيف نشط يُرفض قبل المزاد');
  const bookingCount = await pool.query('SELECT COUNT(*)::int AS c FROM host_bookings WHERE auction_id = $1', [auctionId]);
  add('POST /auctions/:auctionId/host-bookings', 'rejected-no-effect', { count: bookingId ? 1 : 0 }, { count: bookingCount.rows[0].c }, 'رفض الغير لا يضيف حجزًا', { effect: true });
  add('POST /auctions/:auctionId/host-bookings', 'persisted-effect', { owner: true }, { owner: bookingRow.rows[0] && bookingRow.rows[0].requested_by_user_id === ctx.sellerId }, 'الحجز مرتبط بالمالك', { effect: true });

  const bidderHost = await req('GET', '/auctions/hosts/me', bidder);
  const bidderHostId = bidderHost.json && bidderHost.json.host && bidderHost.json.host.id;
  let bidderBookingId = null;
  if (bidderHostId) {
    await req('POST', `/admin/v2/auctions/hosts/${bidderHostId}/verify`, { ...admin, body: {} });
    const bidderAuction = await req('POST', '/auctions', { ...bidder, body: lotBody(`bidder host ${ctx.runId}`, { requiresHost: true }) });
    const bidderAuctionId = bidderAuction.json && bidderAuction.json.auction && bidderAuction.json.auction.id;
    const bidderStart = new Date(Date.now() + 6 * 60 * 1000).toISOString();
    const bidderEnd = new Date(Date.now() + 25 * 60 * 1000).toISOString();
    if (bidderAuctionId) {
      await req('POST', `/auctions/${bidderAuctionId}/submit-review`, { ...bidder, body: {} });
      await req('POST', `/admin/v2/auctions/${bidderAuctionId}/review`, { ...admin, body: { approve: true } });
      await req('POST', `/auctions/hosts/${bidderHostId}/availability`, { ...bidder, body: { startAt: bidderStart, endAt: bidderEnd, slotType: 'available' } });
      const bidderBooking = await req('POST', `/auctions/${bidderAuctionId}/host-bookings`, {
        ...bidder,
        body: { hostId: bidderHostId, scheduledStartAt: bidderStart, scheduledEndAt: bidderEnd },
      });
      bidderBookingId = bidderBooking.json && bidderBooking.json.booking && bidderBooking.json.booking.id;
    }
  }
  const sellerHostList = await req('GET', '/auctions/hosts/me/bookings', seller);
  const bidderHostList = await req('GET', '/auctions/hosts/me/bookings', bidder);
  const sellerMine = await req('GET', '/auctions/host-bookings/mine', seller);
  const bidderMine = await req('GET', '/auctions/host-bookings/mine', bidder);
  const sellerHostRows = (sellerHostList.json && sellerHostList.json.bookings) || [];
  const bidderHostRows = (bidderHostList.json && bidderHostList.json.bookings) || [];
  const sellerMineRows = (sellerMine.json && sellerMine.json.bookings) || [];
  const bidderMineRows = (bidderMine.json && bidderMine.json.bookings) || [];
  add('GET /auctions/hosts/me/bookings', 'valid-success', { status: 200, leak: false }, { status: sellerHostList.status, leak: sellerHostList.leak }, 'حجوزات مضيف البائع');
  add('GET /auctions/hosts/me/bookings', 'resource-isolation', { separated: true }, {
    separated: listsExcludeForeign({ ownIds: [bookingId], foreignIds: [bidderBookingId], ownList: sellerHostRows, foreignList: bidderHostRows }),
  }, 'كل مضيف يرى حجزه فقط');
  na('GET /auctions/hosts/me/bookings', 'invalid-input', 'بلا معامل مسار.');
  add('GET /auctions/hosts/me/bookings', 'content-correctness', { fields: true }, {
    fields: bookingFieldsMatch(sellerHostRows, bookingId, { auctionId, hostId, status: 'requested', requestedByUserId: ctx.sellerId }),
  }, 'الحجز الظاهر يطابق المزاد والمضيف والطالب والحالة');
  add('GET /auctions/host-bookings/mine', 'valid-success', { status: 200, leak: false }, { status: sellerMine.status, leak: sellerMine.leak }, 'حجوزات الطالب');
  add('GET /auctions/host-bookings/mine', 'resource-isolation', { separated: true }, {
    separated: listsExcludeForeign({ ownIds: [bookingId], foreignIds: [bidderBookingId], ownList: sellerMineRows, foreignList: bidderMineRows }),
  }, 'كل طالب يرى حجوزاته فقط');
  na('GET /auctions/host-bookings/mine', 'invalid-input', 'بلا معامل مسار.');
  add('GET /auctions/host-bookings/mine', 'content-correctness', { fields: true }, {
    fields: bookingFieldsMatch(sellerMineRows, bookingId, { auctionId, hostId, status: 'requested', requestedByUserId: ctx.sellerId }),
  }, 'حجز الطالب يطابق الصف المحفوظ');

  if (!bookingId) return;
  const respondOther = await req('POST', `/auctions/host-bookings/${bookingId}/respond`, { ...bidder, body: { accept: false } });
  const afterStranger = await pool.query('SELECT status FROM host_bookings WHERE id = $1', [bookingId]);
  add('POST /auctions/host-bookings/:id/respond', 'resource-isolation', { status: 403, stayed: 'requested', leak: false }, {
    status: respondOther.status, stayed: afterStranger.rows[0] && afterStranger.rows[0].status, leak: respondOther.leak,
  }, 'غير المضيف يُرفض والحجز يبقى requested');
  const responded = await req('POST', `/auctions/host-bookings/${bookingId}/respond`, { ...seller, body: { accept: true } });
  const respondedRow = await pool.query('SELECT status FROM host_bookings WHERE id = $1', [bookingId]);
  add('POST /auctions/host-bookings/:id/respond', 'valid-success', { status: 200, leak: false }, { status: responded.status, leak: responded.leak }, 'المضيف يقبل الحجز', { effect: true });
  const respondBad = await req('POST', '/auctions/host-bookings/not-a-uuid/respond', { ...seller, body: { accept: true } });
  add('POST /auctions/host-bookings/:id/respond', 'invalid-input', { status: 400, leak: false }, { status: respondBad.status, leak: respondBad.leak }, 'رد بمعرّف غير صالح');
  add('POST /auctions/host-bookings/:id/respond', 'rejected-no-effect', { status: 'requested' }, { status: afterStranger.rows[0] && afterStranger.rows[0].status }, 'رفض الغير أُعيدت قراءته قبل القبول وبقي requested', { effect: true });
  add('POST /auctions/host-bookings/:id/respond', 'persisted-effect', { accepted: true }, { accepted: ['accepted', 'scheduled'].includes(respondedRow.rows[0] && respondedRow.rows[0].status) }, 'القبول محفوظ', { effect: true });

  async function audioSnapshot() {
    const rows = await pool.query('SELECT id, status FROM audio_sessions WHERE auction_id = $1 ORDER BY id', [auctionId]);
    return { count: rows.rows.length, ids: rows.rows.map((row) => `${row.id}:${row.status}`).join(',') };
  }
  const prepared = await req('POST', `/auctions/${auctionId}/audio/prepare`, { ...seller, body: {} });
  const audioBeforeReject = await audioSnapshot();
  add('POST /auctions/:id/audio/prepare', 'valid-success', { status: 201, leak: false }, { status: prepared.status, leak: prepared.leak }, 'تحضير جلسة صوت بلا اتصال مزود', { effect: true });
  const prepareOther = await req('POST', `/auctions/${auctionId}/audio/prepare`, { ...bidder, body: {} });
  add('POST /auctions/:id/audio/prepare', 'resource-isolation', { status: 403, leak: false }, { status: prepareOther.status, leak: prepareOther.leak }, 'غير المضيف لا يحضّر الصوت');
  const prepareBad = await req('POST', '/auctions/not-a-uuid/audio/prepare', { ...seller, body: {} });
  const audioAfterReject = await audioSnapshot();
  add('POST /auctions/:id/audio/prepare', 'invalid-input', { status: 400, leak: false }, { status: prepareBad.status, leak: prepareBad.leak }, 'تحضير بمعرّف غير صالح');
  add('POST /auctions/:id/audio/prepare', 'rejected-no-effect', { unchanged: true }, { unchanged: sessionsUnchanged(audioBeforeReject, audioAfterReject) }, 'رفض الغير لا يضيف جلسة ولا يغيّر الحالة', { effect: true });
  const audioRow = await pool.query('SELECT status, provider FROM audio_sessions WHERE auction_id = $1 ORDER BY created_at DESC LIMIT 1', [auctionId]);
  add('POST /auctions/:id/audio/prepare', 'persisted-effect', { status: 'ready', provider: 'noop' }, { status: audioRow.rows[0] && audioRow.rows[0].status, provider: audioRow.rows[0] && audioRow.rows[0].provider }, 'الجلسة ready والمزود noop بلا اتصال', { effect: true });

  const beforeEndReject = await audioSnapshot();
  const endOther = await req('POST', `/auctions/${auctionId}/audio/end`, { ...bidder, body: { reason: 'stranger' } });
  const afterEndReject = await audioSnapshot();
  const ended = await req('POST', `/auctions/${auctionId}/audio/end`, { ...seller, body: { reason: 'functional' } });
  add('POST /auctions/:id/audio/end', 'valid-success', { status: 200, leak: false }, { status: ended.status, leak: ended.leak }, 'إنهاء الجلسة الجاهزة', { effect: true });
  add('POST /auctions/:id/audio/end', 'resource-isolation', { status: 403, unchanged: true, leak: false }, {
    status: endOther.status, unchanged: sessionsUnchanged(beforeEndReject, afterEndReject), leak: endOther.leak,
  }, 'غير المضيف لا ينهي الجلسة ولا يغيّر صفوفها');
  const beforeEndBad = await audioSnapshot();
  const endBad = await req('POST', '/auctions/not-a-uuid/audio/end', { ...seller, body: {} });
  const afterEndBad = await audioSnapshot();
  add('POST /auctions/:id/audio/end', 'invalid-input', { status: 400, leak: false }, { status: endBad.status, leak: endBad.leak }, 'إنهاء بمعرّف غير صالح');
  add('POST /auctions/:id/audio/end', 'rejected-no-effect', { unchanged: true }, { unchanged: sessionsUnchanged(beforeEndBad, afterEndBad) }, 'المعرّف غير الصالح لا يغيّر الجلسة بعد إعادة القراءة', { effect: true });
  const endedRow = await pool.query('SELECT status FROM audio_sessions WHERE auction_id = $1 ORDER BY created_at DESC LIMIT 1', [auctionId]);
  add('POST /auctions/:id/audio/end', 'persisted-effect', { status: 'ended' }, { status: endedRow.rows[0] && endedRow.rows[0].status }, 'الجلسة انتهت', { effect: true });

  async function audioDenied(routeId, suffix) {
    const before = await audioSnapshot();
    const other = await req('POST', `/auctions/${auctionId}/audio/${suffix}`, { ...bidder, body: {} });
    const bad = await req('POST', `/auctions/not-a-uuid/audio/${suffix}`, { ...seller, body: {} });
    const after = await audioSnapshot();
    add(routeId, 'resource-isolation', { status: 403, leak: false }, { status: other.status, leak: other.leak }, 'غير المضيف يُرفض قبل المزود');
    add(routeId, 'invalid-input', { status: 400, leak: false }, { status: bad.status, leak: bad.leak }, 'معرّف غير صالح');
    add(routeId, 'rejected-no-effect', { unchanged: true }, { unchanged: sessionsUnchanged(before, after) }, 'الرفض لا يكتب جلسة', { effect: true });
    block(routeId, ['valid-success', 'persisted-effect'], AUDIO_BLOCK);
  }
  await audioDenied('POST /auctions/:id/audio/start', 'start');
  await audioDenied('POST /auctions/:id/audio/pause', 'pause');
  await audioDenied('POST /auctions/:id/audio/resume', 'resume');
  const tokenBefore = await audioSnapshot();
  const tokenOther = await req('POST', `/auctions/${auctionId}/audio/token`, { ...bidder, body: {} });
  const tokenBad = await req('POST', '/auctions/not-a-uuid/audio/token', { ...seller, body: {} });
  const tokenAfter = await audioSnapshot();
  add('POST /auctions/:id/audio/token', 'resource-isolation', { status: 409, leak: false }, { status: tokenOther.status, leak: tokenOther.leak }, 'لا رمز استماع بعد انتهاء الجلسة');
  add('POST /auctions/:id/audio/token', 'invalid-input', { status: 400, leak: false }, { status: tokenBad.status, leak: tokenBad.leak }, 'رمز بمعرّف غير صالح');
  add('POST /auctions/:id/audio/token', 'rejected-no-effect', { unchanged: true }, { unchanged: sessionsUnchanged(tokenBefore, tokenAfter) }, 'رفض الرمز لا يكتب جلسة', { effect: true });
  block('POST /auctions/:id/audio/token', ['valid-success', 'persisted-effect'], AUDIO_BLOCK);

  const forced = await req('POST', `/admin/v2/auctions/${auctionId}/audio/force-end`, { ...admin, body: { reason: 'functional' } });
  add('POST /admin/v2/auctions/:id/audio/force-end', 'valid-success', { status: 200, leak: false }, { status: forced.status, leak: forced.leak }, 'إنهاء إجباري بلا جلسة نشطة', { effect: true });
  await tools.denyAdmin('POST /admin/v2/auctions/:id/audio/force-end');
  const forceBad = await req('POST', '/admin/v2/auctions/not-a-uuid/audio/force-end', { ...admin, body: {} });
  add('POST /admin/v2/auctions/:id/audio/force-end', 'invalid-input', { status: 400, leak: false }, { status: forceBad.status, leak: forceBad.leak }, 'إنهاء إجباري بمعرّف غير صالح');
  const stillEnded = await pool.query(`SELECT COUNT(*)::int AS c FROM audio_sessions WHERE auction_id = $1 AND status = 'ended'`, [auctionId]);
  add('POST /admin/v2/auctions/:id/audio/force-end', 'rejected-no-effect', { ended: 1 }, { ended: stillEnded.rows[0].c }, 'المعرّف غير الصالح لا يفتح جلسة', { effect: true });
  add('POST /admin/v2/auctions/:id/audio/force-end', 'persisted-effect', { ended: 1 }, { ended: stillEnded.rows[0].c }, 'الجلسة تبقى منتهية', { effect: true });
}

module.exports = { runFunctionalRest };
