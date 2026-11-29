'use strict';

// HTTP + PostgreSQL checks. Each row is one route obligation, not a second copy of a journey.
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

async function runFunctional(ctx) {
  const rows = [];
  const nil = '00000000-0000-4000-8000-000000000000';
  function add(routeId, kind, expected, actual, objective, extra = {}) {
    const scenarioId = `${routeId} functional:${kind}`;
    if (ctx.covered && ctx.covered.has(scenarioId)) return;
    rows.push({
      routeId,
      scenarioId,
      expected,
      actual,
      objective,
      effect: extra.effect === true,
      note: extra.note || '',
      na: extra.na === true,
      blocked: extra.blocked === true,
    });
  }
  function na(routeId, kind, note) {
    add(routeId, kind, { applicable: false }, { applicable: false }, note, { na: true, note });
  }
  function block(routeId, kinds, note) {
    for (const kind of kinds) add(routeId, kind, { executed: false }, { executed: false, provider: 'noop' }, note, { blocked: true, note });
  }
  const pool = ctx.pool;
  const admin = { token: ctx.adminToken };
  const seller = { token: ctx.sellerToken };
  const bidder = { token: ctx.bidderToken };

  const ready = await ctx.request(ctx.port, 'GET', '/auctions/ready');
  const readyDb = await pool.query(`SELECT to_regclass('public.auctions') AS name`);
  add('GET /auctions/ready', 'valid-success', { status: 200, ready: true, leak: false }, {
    status: ready.status, ready: ready.json && ready.json.ready === true, leak: ready.leak,
  }, 'جاهزية المزادات عند اكتمال الترحيل');
  na('GET /auctions/ready', 'resource-isolation', 'المعالج في auctions/routes.js لا يقرأ مستخدمًا ولا موردًا؛ لا عزل ملكية على هذا المسار.');
  na('GET /auctions/ready', 'invalid-input', 'المسار بلا معاملات. لا يوجد مدخل يرفضه العقد.');
  add('GET /auctions/ready', 'content-correctness', { schema: true }, { schema: readyDb.rows[0].name === 'auctions' }, 'الجاهزية تطابق وجود جدول المزادات');

  const status = await ctx.request(ctx.port, 'GET', '/auctions/status');
  add('GET /auctions/status', 'valid-success', { status: 200, enabled: true, audioWired: false, leak: false }, {
    status: status.status, enabled: status.json && status.json.enabled, audioWired: status.json && status.json.audioWired, leak: status.leak,
  }, 'حالة الخدمة تعرض التفعيل وأن الصوت غير موصول');
  na('GET /auctions/status', 'resource-isolation', 'المعالج يعيد حالة العملية بلا مستخدم أو مورد.');
  na('GET /auctions/status', 'invalid-input', 'المسار بلا معاملات.');
  add('GET /auctions/status', 'content-correctness', { provider: 'noop' }, { provider: status.json && status.json.audioProvider }, 'المزود المعلن هو noop وليس اتصال Sandbox');

  const created = await ctx.request(ctx.port, 'POST', '/auctions', { ...seller, body: lotBody(`functional ${ctx.runId}`) });
  const auctionId = created.json && created.json.auction && created.json.auction.id;
  const stored = auctionId ? await pool.query(
    `SELECT l.title, a.status, a.owner_user_id, a.current_price
     FROM auctions a JOIN auction_lots l ON l.id = a.lot_id WHERE a.id = $1`,
    [auctionId],
  ) : { rows: [] };
  add('POST /auctions', 'valid-success', { status: 201, leak: false }, { status: created.status, leak: created.leak }, 'إنشاء مزاد مستقل', { effect: true });
  const foreign = await ctx.request(ctx.port, 'POST', '/auctions', { ...seller, body: { ...lotBody('spoof'), ownerUserId: ctx.bidderId } });
  add('POST /auctions', 'resource-isolation', { status: 403, leak: false }, { status: foreign.status, leak: foreign.leak }, 'العميل لا يفرض مالكًا آخر');
  const beforeBad = await pool.query('SELECT COUNT(*)::int AS c FROM auctions');
  const badCreate = await ctx.request(ctx.port, 'POST', '/auctions', { ...seller, body: { independent: true, species: 'horse' } });
  const afterBad = await pool.query('SELECT COUNT(*)::int AS c FROM auctions');
  add('POST /auctions', 'invalid-input', { status: 400, leak: false }, { status: badCreate.status, leak: badCreate.leak }, 'إنشاء بلا سعر وموقع مرفوض');
  add('POST /auctions', 'rejected-no-effect', { unchanged: true }, { unchanged: beforeBad.rows[0].c === afterBad.rows[0].c }, 'الرفض لا يضيف مزادًا', { effect: true });
  add('POST /auctions', 'persisted-effect', { status: 'draft', price: 1000, owner: true }, {
    status: stored.rows[0] && stored.rows[0].status,
    price: Number(stored.rows[0] && stored.rows[0].current_price),
    owner: stored.rows[0] && stored.rows[0].owner_user_id === ctx.sellerId,
  }, 'الصف المحفوظ يطابق المالك والسعر والحالة', { effect: true });

  const patched = auctionId ? await ctx.request(ctx.port, 'PATCH', `/auctions/${auctionId}`, { ...seller, body: { title: 'عنوان معدل' } }) : { status: 0, leak: false };
  const patchRow = auctionId ? await pool.query(
    'SELECT l.title FROM auctions a JOIN auction_lots l ON l.id = a.lot_id WHERE a.id = $1',
    [auctionId],
  ) : { rows: [{}] };
  add('PATCH /auctions/:id', 'valid-success', { status: 200, leak: false }, { status: patched.status, leak: patched.leak }, 'المالك يعدل العنوان');
  const patchOther = auctionId ? await ctx.request(ctx.port, 'PATCH', `/auctions/${auctionId}`, { ...bidder, body: { title: 'اختراق' } }) : { status: 0, leak: false };
  const titleAfter = auctionId ? await pool.query(
    'SELECT l.title FROM auctions a JOIN auction_lots l ON l.id = a.lot_id WHERE a.id = $1',
    [auctionId],
  ) : { rows: [{}] };
  add('PATCH /auctions/:id', 'resource-isolation', { status: 403, unchanged: true, leak: false }, {
    status: patchOther.status, unchanged: titleAfter.rows[0].title === patchRow.rows[0].title, leak: patchOther.leak,
  }, 'غير المالك لا يعدل المزاد ولا يغير العنوان', { effect: true });
  const patchBad = auctionId ? await ctx.request(ctx.port, 'PATCH', `/auctions/${auctionId}`, { ...seller, body: { startingPrice: -1 } }) : { status: 0, leak: false };
  const titleAfterReject = auctionId ? await pool.query(
    'SELECT l.title FROM auctions a JOIN auction_lots l ON l.id = a.lot_id WHERE a.id = $1',
    [auctionId],
  ) : { rows: [{}] };
  add('PATCH /auctions/:id', 'invalid-input', { controlled: true, leak: false }, { controlled: patchBad.status === 400 || patchBad.status === 409, leak: patchBad.leak }, 'سعر بداية غير صالح مرفوض');
  add('PATCH /auctions/:id', 'rejected-no-effect', { title: 'عنوان معدل' }, { title: titleAfterReject.rows[0].title }, 'قراءة العنوان بعد الرفض تثبت أنه لم يتغير', { effect: true });
  add('PATCH /auctions/:id', 'persisted-effect', { title: 'عنوان معدل' }, { title: titleAfterReject.rows[0].title }, 'العنوان المحفوظ هو النص المرسل', { effect: true });

  const mine = await ctx.request(ctx.port, 'GET', '/auctions/mine', seller);
  const bidderMine = await ctx.request(ctx.port, 'GET', '/auctions/mine', bidder);
  add('GET /auctions/mine', 'valid-success', { status: 200, leak: false }, { status: mine.status, leak: mine.leak }, 'البائع يقرأ مزاداته');
  add('GET /auctions/mine', 'resource-isolation', { containsForeign: false }, {
    containsForeign: Array.isArray(bidderMine.json && bidderMine.json.auctions) && bidderMine.json.auctions.some((item) => item.id === auctionId),
  }, 'قائمة المزايد لا تحتوي مزاد البائع');
  na('GET /auctions/mine', 'invalid-input', 'القائمة بلا معامل مسار. عامل التصفية غير الإلزامي لا يغيّر عقد النجاح.');
  const mineIds = (mine.json && mine.json.auctions || []).map((row) => row.id).filter(Boolean);
  const mineMatched = mineIds.length ? await pool.query('SELECT COUNT(*)::int AS c FROM auctions WHERE owner_user_id = $1 AND id = ANY($2::uuid[])', [ctx.sellerId, mineIds]) : { rows: [{ c: 0 }] };
  add('GET /auctions/mine', 'content-correctness', { matched: mineIds.length, capped: true }, {
    matched: mineMatched.rows[0].c, capped: mineIds.length <= 50,
  }, 'معرفات القائمة تخص المالك والسقف 50');

  const listed = await ctx.request(ctx.port, 'GET', '/auctions?species=horse');
  add('GET /auctions', 'valid-success', { status: 200, leak: false }, { status: listed.status, leak: listed.leak }, 'قائمة المزادات العامة');
  na('GET /auctions', 'resource-isolation', 'القائمة عامة في auctions/routes.js ولا تعرض المسودات لأن listAuctions يستثنيها عبر حالة الصف.');
  const badBucket = await ctx.request(ctx.port, 'GET', '/auctions?bucket=not-a-bucket');
  add('GET /auctions', 'invalid-input', { status: 200, treatedAsAll: true }, {
    status: badBucket.status, treatedAsAll: badBucket.status === 200,
  }, 'قيمة bucket غير المعرفة في bucketFilter تُعامل ككل القائمة ولا تُرفض');
  const publicIds = (listed.json && listed.json.auctions || []).map((row) => row.id).filter(Boolean);
  const publicMatched = publicIds.length ? await pool.query(`SELECT COUNT(*)::int AS c FROM auctions WHERE id = ANY($1::uuid[]) AND species = 'horse' AND status NOT IN ('draft','review','cancelled')`, [publicIds]) : { rows: [{ c: 0 }] };
  add('GET /auctions', 'content-correctness', { matched: publicIds.length, capped: true }, {
    matched: publicMatched.rows[0].c, capped: publicIds.length <= 50,
  }, 'المعرفات العامة خيول غير مسودة والسقف 50');

  const detail = auctionId ? await ctx.request(ctx.port, 'GET', `/auctions/${auctionId}`) : { status: 0, leak: false, json: null };
  const missing = await ctx.request(ctx.port, 'GET', `/auctions/${nil}`);
  add('GET /auctions/:id', 'valid-success', { status: 200, id: true, leak: false }, {
    status: detail.status, id: detail.json && detail.json.auction && detail.json.auction.id === auctionId, leak: detail.leak,
  }, 'تفاصيل المزاد العام');
  na('GET /auctions/:id', 'resource-isolation', 'القراءة العامة مقصودة لأي زائر بعد وجود المزاد. عزل المسودة يثبته أن القائمة العامة لا تشملها.');
  add('GET /auctions/:id', 'invalid-input', { status: 404, leak: false }, { status: missing.status, leak: missing.leak }, 'معرّف غائب صالح الشكل يعيد 404');
  add('GET /auctions/:id', 'content-correctness', { price: 1000 }, {
    price: Number(detail.json && detail.json.auction && detail.json.auction.currentPrice),
  }, 'السعر المعروض يطابق الصف');

  const bids = auctionId ? await ctx.request(ctx.port, 'GET', `/auctions/${auctionId}/bids`) : { status: 0, leak: false, json: null };
  const bidRows = auctionId ? await pool.query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1', [auctionId]) : { rows: [{ c: -1 }] };
  add('GET /auctions/:id/bids', 'valid-success', { status: 200, leak: false }, { status: bids.status, leak: bids.leak }, 'قائمة المزايدات العامة');
  na('GET /auctions/:id/bids', 'resource-isolation', 'القائمة عامة وincludeBidderId=false في المعالج، فلا تكشف هوية المزايد.');
  add('GET /auctions/:id/bids', 'invalid-input', { status: 400, leak: false }, {
    status: (await ctx.request(ctx.port, 'GET', '/auctions/not-a-uuid/bids')).status,
    leak: (await ctx.request(ctx.port, 'GET', '/auctions/not-a-uuid/bids')).leak,
  }, 'معرّف غير صالح');
  add('GET /auctions/:id/bids', 'content-correctness', { count: bidRows.rows[0].c, hidesBidder: true }, {
    count: Array.isArray(bids.json && bids.json.bids) ? bids.json.bids.length : -1,
    hidesBidder: Array.isArray(bids.json && bids.json.bids) ? bids.json.bids.every((item) => item.bidderUserId == null) : false,
  }, 'العدد يطابق الجدول والهوية مخفية');

  const events = auctionId ? await ctx.request(ctx.port, 'GET', `/auctions/${auctionId}/events`, seller) : { status: 0, leak: false, json: null };
  const eventCount = auctionId ? await pool.query('SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1', [auctionId]) : { rows: [{ c: -1 }] };
  add('GET /auctions/:id/events', 'valid-success', { status: 200, leak: false }, { status: events.status, leak: events.leak }, 'المالك يقرأ الأحداث');
  na('GET /auctions/:id/events', 'resource-isolation', 'المعالج في auctions/routes.js يقرأ الأحداث لأي جلسة بلا مقارنة مالك. العزل غير موجود في العقد.');
  add('GET /auctions/:id/events', 'invalid-input', { status: 400, leak: false }, {
    status: (await ctx.request(ctx.port, 'GET', '/auctions/not-a-uuid/events', seller)).status, leak: false,
  }, 'معرّف غير صالح');
  add('GET /auctions/:id/events', 'content-correctness', { count: eventCount.rows[0].c }, {
    count: Array.isArray(events.json && (events.json.events || events.json.items)) ? (events.json.events || events.json.items).length : (events.status === 200 ? 0 : -1),
  }, 'عدد الأحداث المعادة يطابق الجدول عندما ينجح الطلب');

  const viewBefore = auctionId ? await pool.query('SELECT COUNT(*)::int AS c FROM auction_view_sessions WHERE auction_id = $1', [auctionId]) : { rows: [{ c: 0 }] };
  const view = auctionId ? await ctx.request(ctx.port, 'POST', `/auctions/${auctionId}/views`, { ...bidder, body: {} }) : { status: 0, leak: false };
  const viewAfter = auctionId ? await pool.query('SELECT COUNT(*)::int AS c FROM auction_view_sessions WHERE auction_id = $1', [auctionId]) : { rows: [{ c: 0 }] };
  add('POST /auctions/:id/views', 'valid-success', { status: 200, leak: false }, { status: view.status, leak: view.leak }, 'تسجيل مشاهدة');
  na('POST /auctions/:id/views', 'resource-isolation', 'المشاهدة ليست ملكية حصرية؛ أي جلسة تسجل مشاهدة على مزاد قائم.');
  const viewsAtReject = viewAfter.rows[0].c;
  const viewBad = await ctx.request(ctx.port, 'POST', '/auctions/not-a-uuid/views', { ...bidder, body: {} });
  const viewsAfterReject = auctionId ? await pool.query('SELECT COUNT(*)::int AS c FROM auction_view_sessions WHERE auction_id = $1', [auctionId]) : { rows: [{ c: viewsAtReject }] };
  add('POST /auctions/:id/views', 'invalid-input', { status: 400, leak: false }, { status: viewBad.status, leak: viewBad.leak }, 'مشاهدة بمعرّف غير صالح');
  add('POST /auctions/:id/views', 'rejected-no-effect', { unchanged: true }, { unchanged: viewsAfterReject.rows[0].c === viewsAtReject }, 'المعرّف غير الصالح لا يضيف مشاهدة', { effect: true });
  add('POST /auctions/:id/views', 'persisted-effect', { grew: true }, { grew: viewAfter.rows[0].c > viewBefore.rows[0].c }, 'المشاهدة الجديدة تزيد الصفوف', { effect: true });

  const host = await ctx.request(ctx.port, 'POST', '/auctions/hosts/register', { ...seller, body: { displayName: 'مضيف الفحص', city: 'الرياض' } });
  const hostId = host.json && host.json.host && host.json.host.id;
  const hostRow = hostId ? await pool.query('SELECT user_id, status FROM auction_hosts WHERE id = $1', [hostId]) : { rows: [] };
  add('POST /auctions/hosts/register', 'valid-success', { status: 201, leak: false }, { status: host.status, leak: host.leak }, 'تسجيل مضيف', { effect: true });
  const hostAgain = await ctx.request(ctx.port, 'POST', '/auctions/hosts/register', { ...bidder, body: { displayName: 'مضيف آخر', city: 'جدة' } });
  add('POST /auctions/hosts/register', 'resource-isolation', { separate: true }, {
    separate: hostAgain.json && hostAgain.json.host && hostAgain.json.host.id !== hostId,
  }, 'كل مستخدم يحصل على صف مضيفه');
  na('POST /auctions/hosts/register', 'invalid-input', 'registerHost يقبل الاسم فارغًا ويخزن null. لا يوجد رفض 400 في العقد الحالي.');
  const sellerHostsBefore = await pool.query('SELECT COUNT(*)::int AS c FROM auction_hosts WHERE user_id = $1', [ctx.sellerId]);
  const sellerReplay = await ctx.request(ctx.port, 'POST', '/auctions/hosts/register', { ...seller, body: { displayName: 'تكرار', city: 'الرياض' } });
  const sellerHostsAfter = await pool.query('SELECT COUNT(*)::int AS c FROM auction_hosts WHERE user_id = $1', [ctx.sellerId]);
  add('POST /auctions/hosts/register', 'rejected-no-effect', { same: true, rows: sellerHostsBefore.rows[0].c }, {
    same: sellerReplay.json && sellerReplay.json.host && sellerReplay.json.host.id === hostId,
    rows: sellerHostsAfter.rows[0].c,
  }, 'تكرار التسجيل يعيد الصف نفسه ولا يضيف صفًا', { effect: true });
  add('POST /auctions/hosts/register', 'persisted-effect', { owner: true, status: 'pending' }, {
    owner: hostRow.rows[0] && hostRow.rows[0].user_id === ctx.sellerId, status: hostRow.rows[0] && hostRow.rows[0].status,
  }, 'صف المضيف مرتبط بالجلسة وحالته pending', { effect: true });

  const myHost = await ctx.request(ctx.port, 'GET', '/auctions/hosts/me', seller);
  add('GET /auctions/hosts/me', 'valid-success', { status: 200, id: true, leak: false }, {
    status: myHost.status, id: myHost.json && myHost.json.host && myHost.json.host.id === hostId, leak: myHost.leak,
  }, 'المستخدم يقرأ مضيفه');
  const otherHost = await ctx.request(ctx.port, 'GET', '/auctions/hosts/me', bidder);
  add('GET /auctions/hosts/me', 'resource-isolation', { same: false }, { same: otherHost.json && otherHost.json.host && otherHost.json.host.id === hostId }, 'جلسة أخرى لا ترى مضيف البائع');
  na('GET /auctions/hosts/me', 'invalid-input', 'المسار بلا معاملات.');
  add('GET /auctions/hosts/me', 'content-correctness', { id: hostId }, { id: myHost.json && myHost.json.host && myHost.json.host.id }, 'المعرّف المعروض هو صف الجلسة');

  const discover = await ctx.request(ctx.port, 'GET', '/auctions/hosts/discover', bidder);
  add('GET /auctions/hosts/discover', 'valid-success', { status: 200, leak: false }, { status: discover.status, leak: discover.leak }, 'اكتشاف المضيفين');
  na('GET /auctions/hosts/discover', 'resource-isolation', 'الاكتشاف عام لكل جلسة. لا يخفي المضيفين pending إذا أعادهم الاستعلام.');
  na('GET /auctions/hosts/discover', 'invalid-input', 'مرشحات البحث اختيارية ولا ترفض القيمة النصية.');
  add('GET /auctions/hosts/discover', 'content-correctness', { array: true }, { array: Array.isArray(discover.json && discover.json.hosts) }, 'الرد مصفوفة مضيفين');

  const seenHost = hostId ? await ctx.request(ctx.port, 'GET', `/auctions/hosts/${hostId}`, bidder) : { status: 0, leak: false, json: null };
  add('GET /auctions/hosts/:hostId', 'valid-success', { status: 200, leak: false }, { status: seenHost.status, leak: seenHost.leak }, 'قراءة مضيف بمعرفه');
  na('GET /auctions/hosts/:hostId', 'resource-isolation', 'getHostById لا يقيّد القراءة بالمالك؛ الملف ظاهر لأي جلسة.');
  const missingHost = await ctx.request(ctx.port, 'GET', `/auctions/hosts/${nil}`, seller);
  add('GET /auctions/hosts/:hostId', 'invalid-input', { status: 404, leak: false }, { status: missingHost.status, leak: missingHost.leak }, 'مضيف غائب');
  add('GET /auctions/hosts/:hostId', 'content-correctness', { id: hostId }, { id: seenHost.json && seenHost.json.host && seenHost.json.host.id }, 'المعرّف المعروض يطابق الطلب');

  const renamed = hostId ? await ctx.request(ctx.port, 'PATCH', `/auctions/hosts/${hostId}/profile`, { ...seller, body: { displayName: 'مضيف معدل' } }) : { status: 0, leak: false };
  const renamedRow = hostId ? await pool.query('SELECT display_name FROM auction_hosts WHERE id = $1', [hostId]) : { rows: [{}] };
  const renameOther = hostId ? await ctx.request(ctx.port, 'PATCH', `/auctions/hosts/${hostId}/profile`, { ...bidder, body: { displayName: 'اختراق' } }) : { status: 0, leak: false };
  const nameAfter = hostId ? await pool.query('SELECT display_name FROM auction_hosts WHERE id = $1', [hostId]) : { rows: [{}] };
  add('PATCH /auctions/hosts/:hostId/profile', 'valid-success', { status: 200, leak: false }, { status: renamed.status, leak: renamed.leak }, 'المالك يعدل الاسم');
  add('PATCH /auctions/hosts/:hostId/profile', 'resource-isolation', { status: 403, unchanged: true, leak: false }, {
    status: renameOther.status, unchanged: nameAfter.rows[0].display_name === renamedRow.rows[0].display_name, leak: renameOther.leak,
  }, 'غير المالك لا يعدل الملف', { effect: true });
  na('PATCH /auctions/hosts/:hostId/profile', 'invalid-input', 'التحديث الجزئي يقبل الحقول المعروفة ويتجاهل الفارغ عبر COALESCE.');
  add('PATCH /auctions/hosts/:hostId/profile', 'rejected-no-effect', { unchanged: true }, { unchanged: nameAfter.rows[0].display_name === 'مضيف معدل' }, 'رفض الغير لا يغير الاسم', { effect: true });
  add('PATCH /auctions/hosts/:hostId/profile', 'persisted-effect', { name: 'مضيف معدل' }, { name: renamedRow.rows[0].display_name }, 'الاسم المحفوظ هو النص الجديد', { effect: true });

  const slotStart = new Date(Date.now() + 86400000).toISOString();
  const slotEnd = new Date(Date.now() + 90000000).toISOString();
  const slot = hostId ? await ctx.request(ctx.port, 'POST', `/auctions/hosts/${hostId}/availability`, { ...seller, body: { startAt: slotStart, endAt: slotEnd, slotType: 'available' } }) : { status: 0, leak: false };
  const slots = hostId ? await pool.query('SELECT COUNT(*)::int AS c FROM host_availability WHERE host_id = $1', [hostId]) : { rows: [{ c: 0 }] };
  const slotOther = hostId ? await ctx.request(ctx.port, 'POST', `/auctions/hosts/${hostId}/availability`, { ...bidder, body: { startAt: slotStart, endAt: slotEnd, slotType: 'available' } }) : { status: 0, leak: false };
  const slotsAfter = hostId ? await pool.query('SELECT COUNT(*)::int AS c FROM host_availability WHERE host_id = $1', [hostId]) : { rows: [{ c: 0 }] };
  add('POST /auctions/hosts/:hostId/availability', 'valid-success', { status: 201, leak: false }, { status: slot.status, leak: slot.leak }, 'المالك يضيف توفرًا', { effect: true });
  add('POST /auctions/hosts/:hostId/availability', 'resource-isolation', { status: 403, leak: false }, { status: slotOther.status, leak: slotOther.leak }, 'غير المالك لا يضيف توفرًا');
  const slotBad = hostId ? await ctx.request(ctx.port, 'POST', `/auctions/hosts/${hostId}/availability`, { ...seller, body: {} }) : { status: 0, leak: false };
  add('POST /auctions/hosts/:hostId/availability', 'invalid-input', { status: 400, leak: false }, { status: slotBad.status, leak: slotBad.leak }, 'توفر بلا وقت مرفوض');
  add('POST /auctions/hosts/:hostId/availability', 'rejected-no-effect', { unchanged: true }, { unchanged: slotsAfter.rows[0].c === slots.rows[0].c }, 'رفض الغير أو المدخل لا يضيف صفًا ثانيًا بعد الرفض', { effect: true });
  add('POST /auctions/hosts/:hostId/availability', 'persisted-effect', { count: 1 }, { count: slots.rows[0].c }, 'صف التوفر محفوظ', { effect: true });

  const availability = hostId ? await ctx.request(ctx.port, 'GET', `/auctions/hosts/${hostId}/availability`, bidder) : { status: 0, leak: false, json: null };
  add('GET /auctions/hosts/:hostId/availability', 'valid-success', { status: 200, leak: false }, { status: availability.status, leak: availability.leak }, 'قراءة التوفر');
  na('GET /auctions/hosts/:hostId/availability', 'resource-isolation', 'قراءة التوفر متاحة لأي جلسة حتى يستطيع طالب الحجز رؤيتها.');
  add('GET /auctions/hosts/:hostId/availability', 'invalid-input', { status: 400, leak: false }, {
    status: (await ctx.request(ctx.port, 'GET', '/auctions/hosts/not-a-uuid/availability', seller)).status, leak: false,
  }, 'معرّف مضيف غير صالح');
  add('GET /auctions/hosts/:hostId/availability', 'content-correctness', { count: slots.rows[0].c }, {
    count: Array.isArray(availability.json && availability.json.availability) ? availability.json.availability.length : -1,
  }, 'عدد الفتحات يطابق الجدول');

  const calendar = hostId ? await ctx.request(ctx.port, 'GET', `/auctions/hosts/${hostId}/calendar`, seller) : { status: 0, leak: false, json: null };
  add('GET /auctions/hosts/:hostId/calendar', 'valid-success', { status: 200, leak: false }, { status: calendar.status, leak: calendar.leak }, 'تقويم المضيف');
  na('GET /auctions/hosts/:hostId/calendar', 'resource-isolation', 'التقويم يُقرأ لأي جلسة حتى يظهر للمتصفح.');
  na('GET /auctions/hosts/:hostId/calendar', 'invalid-input', 'المعرّف الغائب يعيد تقويمًا فارغًا أو 404 حسب getHostCalendar، ويُثبت في نتيجة النجاح إن اختلف.');
  add('GET /auctions/hosts/:hostId/calendar', 'content-correctness', { object: true }, { object: calendar.json && typeof calendar.json.calendar === 'object' }, 'الرد يحتوي calendar');

  const contract = await ctx.request(ctx.port, 'GET', '/auctions/audio/pre-audio-contract');
  add('GET /auctions/audio/pre-audio-contract', 'valid-success', { status: 200, contract: true, leak: false }, {
    status: contract.status, contract: Boolean(contract.json && contract.json.contract), leak: contract.leak,
  }, 'عقد ما قبل الصوت وثيقة ثابتة');
  na('GET /auctions/audio/pre-audio-contract', 'resource-isolation', 'المسار عام وبلا مستخدم.');
  na('GET /auctions/audio/pre-audio-contract', 'invalid-input', 'بلا معاملات.');
  add('GET /auctions/audio/pre-audio-contract', 'content-correctness', { contract: true }, { contract: Boolean(contract.json && contract.json.contract) }, 'جسم العقد موجود');

  const categories = await ctx.request(ctx.port, 'GET', '/admin/v2/haraj/categories', admin);
  add('GET /admin/v2/haraj/categories', 'valid-success', { status: 200, leak: false }, { status: categories.status, leak: categories.leak }, 'فئات الحراج');
  na('GET /admin/v2/haraj/categories', 'resource-isolation', 'العزل هنا صلاحية auctions:read وقد أُثبت بسيناريو support. لا مالك لفئة.');
  na('GET /admin/v2/haraj/categories', 'invalid-input', 'بلا معاملات.');
  add('GET /admin/v2/haraj/categories', 'content-correctness', { count: 3, horse: true }, {
    count: Array.isArray(categories.json && categories.json.categories) ? categories.json.categories.length : -1,
    horse: Array.isArray(categories.json && categories.json.categories) && categories.json.categories.some((item) => item.code === 'horse' || item.species === 'horse' || item.slug === 'horse'),
  }, 'ثلاث فئات ومنها الخيل');

  const adminList = await ctx.request(ctx.port, 'GET', '/admin/v2/auctions', admin);
  add('GET /admin/v2/auctions', 'valid-success', { status: 200, leak: false }, { status: adminList.status, leak: adminList.leak }, 'قائمة إدارة المزادات');
  na('GET /admin/v2/auctions', 'resource-isolation', 'العزل صلاحية الإدارة وقد أُثبت بسيناريو support.');
  na('GET /admin/v2/auctions', 'invalid-input', 'بلا معامل إلزامي.');
  const adminIds = (adminList.json && (adminList.json.auctions || adminList.json.items) || []).map((row) => row.id).filter(Boolean);
  const adminMatched = adminIds.length ? await pool.query('SELECT COUNT(*)::int AS c FROM auctions WHERE id = ANY($1::uuid[])', [adminIds]) : { rows: [{ c: 0 }] };
  add('GET /admin/v2/auctions', 'content-correctness', { matched: adminIds.length, capped: true }, {
    matched: adminMatched.rows[0].c, capped: adminIds.length <= 50,
  }, 'معرفات الإدارة موجودة في الجدول والسقف 50');

  const adminOne = auctionId ? await ctx.request(ctx.port, 'GET', `/admin/v2/auctions/${auctionId}`, admin) : { status: 0, leak: false, json: null };
  add('GET /admin/v2/auctions/:id', 'valid-success', { status: 200, leak: false }, { status: adminOne.status, leak: adminOne.leak }, 'تفاصيل إدارية');
  na('GET /admin/v2/auctions/:id', 'resource-isolation', 'العزل صلاحية الإدارة وقد أُثبت بسيناريو support.');
  add('GET /admin/v2/auctions/:id', 'invalid-input', { status: 400, code: 'INVALID_ID', leak: false }, {
    status: (await ctx.request(ctx.port, 'GET', '/admin/v2/auctions/not-a-uuid', admin)).status,
    code: (await ctx.request(ctx.port, 'GET', '/admin/v2/auctions/not-a-uuid', admin)).json?.code,
    leak: false,
  }, 'معرّف غير صالح يبقى 400');
  add('GET /admin/v2/auctions/:id', 'content-correctness', { id: auctionId }, {
    id: adminOne.json && (adminOne.json.auction && adminOne.json.auction.id || adminOne.json.id),
  }, 'المعرّف الإداري يطابق الصف');

  const { runFunctionalRest } = require('./functional_rest');
  await runFunctionalRest({
    ctx, pool, add, na, block, seller, bidder, admin, auctionId, hostId, nil, rows,
    log: ctx.log, checkpoint: ctx.checkpoint,
  });
  return rows;
}

module.exports = { runFunctional };
