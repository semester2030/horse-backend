'use strict';

const { request, diskJson } = require('./harness');

const advertiser = { accountRole: 'heritage_advertiser', verificationStatus: 'approved', allowedSpecies: ['horse', 'camel', 'falcon'] };
const buyer = { accountRole: 'buyer', verificationStatus: 'approved' };
const carrier = { accountRole: 'transport_provider', verificationStatus: 'approved' };
const merchant = { accountRole: 'supplies_merchant', verificationStatus: 'approved' };
const feed = { accountRole: 'feed_merchant', verificationStatus: 'approved' };

function videoLocation() {
  return { lat: 24.71, lng: 46.67, city: 'الرياض', accuracyM: 12, capturedAt: new Date().toISOString(), source: 'gps_confirmed' };
}

function idsOf(list) {
  return (Array.isArray(list) ? list : []).map((row) => row && row.id).filter(Boolean).sort();
}

async function people(app, register) {
  return {
    ad: await register(app, 'ad', advertiser),
    buyer: await register(app, 'buyer', buyer),
    carrier: await register(app, 'carrier', carrier),
    stranger: await register(app, 'stranger', buyer),
    shop: await register(app, 'shop', merchant),
    feed: await register(app, 'feed', feed),
  };
}

async function runMessages(app, p, push) {
  const missing = await request(app.port, 'GET', '/messages');
  push('GET /messages', 'resource-isolation', { status: 401 }, { status: missing.status }, 'غياب الجلسة لا يقرأ الرسائل');
  const bad = await request(app.port, 'POST', '/messages', { token: p.buyer.token, body: { text: 'x' } });
  push('POST /messages', 'invalid-input', { status: 400 }, { status: bad.status }, 'مستلم فارغ مرفوض');
  const before = app.store.messages.length;
  const spoof = await request(app.port, 'POST', '/messages', {
    token: p.buyer.token,
    body: { toUserId: p.ad.id, text: 'انتحال', fromUserId: p.ad.id },
  });
  push('POST /messages', 'resource-isolation', { status: 403, count: before }, {
    status: spoof.status,
    count: app.store.messages.length,
  }, 'انتحال المرسل مرفوض بلا كتابة', { effect: true });
  push('POST /messages', 'rejected-no-effect', { count: before }, { count: app.store.messages.length }, 'الرفض لا يضيف رسالة', { effect: true });
  const sent = await request(app.port, 'POST', '/messages', {
    token: p.buyer.token,
    body: { toUserId: p.ad.id, text: 'سلام من المشتري', fromUserId: p.buyer.id },
  });
  const from = sent.json && sent.json.fromUserId;
  push('POST /messages', 'valid-success', { status: 201, from: p.buyer.id, to: p.ad.id }, {
    status: sent.status, from, to: sent.json && sent.json.toUserId,
  }, 'المرسل هو صاحب الجلسة', { effect: true });
  const disk = diskJson(app.dir);
  const diskHit = Array.isArray(disk.messages) && disk.messages.some((row) => row && row.text === 'سلام من المشتري' && row.fromUserId === p.buyer.id);
  push('POST /messages', 'persisted-effect', { disk: true, memory: true }, {
    disk: diskHit,
    memory: app.store.messages.some((row) => row.text === 'سلام من المشتري' && row.fromUserId === p.buyer.id),
  }, 'الرسالة في الذاكرة والملف', { effect: true });
  const third = await request(app.port, 'GET', '/messages', { token: p.stranger.token });
  const own = await request(app.port, 'GET', '/messages', { token: p.buyer.token });
  const thirdIds = idsOf(third.json);
  const ownIds = idsOf(own.json);
  push('GET /messages', 'valid-success', { status: 200, has: true }, {
    status: own.status, has: ownIds.includes(sent.json && sent.json.id),
  }, 'طرف الرسالة يراها');
  push('GET /messages', 'invalid-input', { status: 200, leaked: false }, {
    status: third.status, leaked: thirdIds.includes(sent.json && sent.json.id),
  }, 'حساب ثالث لا يجد الرسالة');
  push('GET /messages', 'content-correctness', { count: 1, forged: false }, {
    count: ownIds.length,
    forged: ownIds.length === 99,
  }, 'عدد الرسائل يطابق المرسل ولا يطابق عدادًا مزورًا');
}

async function runReports(app, p, push) {
  const anon = await request(app.port, 'POST', '/content-reports', { body: { targetType: 'video', targetId: 'v' } });
  push('POST /content-reports', 'resource-isolation', { status: 401 }, { status: anon.status }, 'بلاغ بلا جلسة مرفوض');
  const bad = await request(app.port, 'POST', '/content-reports', { token: p.buyer.token, body: { targetType: 'secret', targetId: 'x' } });
  const before = app.store.contentReports.length;
  push('POST /content-reports', 'invalid-input', { status: 400, count: before }, {
    status: bad.status, count: app.store.contentReports.length,
  }, 'نوع هدف غير مدعوم لا يُحفظ', { effect: true });
  push('POST /content-reports', 'rejected-no-effect', { count: before }, { count: app.store.contentReports.length }, 'الرفض لا يضيف بلاغًا', { effect: true });
  const made = await request(app.port, 'POST', '/content-reports', {
    token: p.buyer.token,
    body: { targetType: 'listing', targetId: 'horse-1', reason: 'spam', details: 'وصف', role: 'super_admin' },
  });
  const row = app.store.contentReports.find((item) => item.id === (made.json && made.json.id));
  push('POST /content-reports', 'valid-success', { status: 201, reporter: p.buyer.id, statusName: 'open' }, {
    status: made.status, reporter: made.json && made.json.reporterId, statusName: made.json && made.json.status,
  }, 'البلاغ يُنسب إلى الجلسة ويبقى مفتوحًا', { effect: true });
  const disk = diskJson(app.dir);
  const diskReports = Array.isArray(disk.contentReports)
    ? disk.contentReports
    : Object.values(disk.contentReports || {});
  const diskRow = diskReports.find((item) => item && item.id === (made.json && made.json.id));
  push('POST /content-reports', 'persisted-effect', { reporter: p.buyer.id, role: null, memory: p.buyer.id }, {
    reporter: diskRow && diskRow.reporterId,
    role: diskRow && diskRow.role != null ? diskRow.role : null,
    memory: row && row.reporterId,
  }, 'البلاغ في الملف بلا دور مرفوع', { effect: true });

  const modAnon = await request(app.port, 'POST', '/users/me/moderation', { body: { action: 'block_user', targetUserId: p.ad.id } });
  push('POST /users/me/moderation', 'resource-isolation', { status: 401 }, { status: modAnon.status }, 'تعديل الإشراف بلا جلسة مرفوض');
  const self = await request(app.port, 'POST', '/users/me/moderation', { token: p.buyer.token, body: { action: 'block_user', targetUserId: p.buyer.id } });
  const blocked = (app.store.users.get(p.buyer.id).moderation || {}).blockedUserIds || [];
  push('POST /users/me/moderation', 'invalid-input', { status: 400, self: false }, {
    status: self.status, self: blocked.includes(p.buyer.id),
  }, 'حظر النفس مرفوض', { effect: true });
  push('POST /users/me/moderation', 'rejected-no-effect', { role: 'buyer', blocked: 0 }, {
    role: app.store.users.get(p.buyer.id).accountRole,
    blocked: blocked.length,
  }, 'الرفض لا يغيّر الدور ولا قائمة الحظر', { effect: true });
  const hide = await request(app.port, 'POST', '/users/me/moderation', {
    token: p.buyer.token,
    body: { action: 'hide', targetType: 'listing', targetId: 'horse-1', accountRole: 'super_admin' },
  });
  const prefs = app.store.users.get(p.buyer.id).moderation;
  push('POST /users/me/moderation', 'valid-success', { status: 200, hidden: 1 }, {
    status: hide.status, hidden: prefs.hiddenTargets.length,
  }, 'الإخفاء يخص الجلسة فقط', { effect: true });
  push('POST /users/me/moderation', 'persisted-effect', { role: 'buyer', hidden: 'horse-1' }, {
    role: app.store.users.get(p.buyer.id).accountRole,
    hidden: prefs.hiddenTargets[0] && prefs.hiddenTargets[0].id,
  }, 'الدور لم يصبح مديرًا والهدف مخفي', { effect: true });
  const readAnon = await request(app.port, 'GET', '/users/me/moderation');
  push('GET /users/me/moderation', 'resource-isolation', { status: 401 }, { status: readAnon.status }, 'قراءة تفضيلات الغير بلا جلسة مرفوضة');
  const other = await request(app.port, 'GET', '/users/me/moderation', { token: p.stranger.token });
  const mine = await request(app.port, 'GET', '/users/me/moderation', { token: p.buyer.token });
  push('GET /users/me/moderation', 'valid-success', { status: 200, hidden: 1 }, {
    status: mine.status, hidden: mine.json && mine.json.hiddenTargets && mine.json.hiddenTargets.length,
  }, 'صاحب الجلسة يقرأ تفضيلاته');
  push('GET /users/me/moderation', 'invalid-input', { status: 200, hidden: 0 }, {
    status: other.status, hidden: other.json && other.json.hiddenTargets ? other.json.hiddenTargets.length : -1,
  }, 'حساب آخر يبدأ بلا أهداف مخفية');
  push('GET /users/me/moderation', 'content-correctness', { id: 'horse-1', forged: false }, {
    id: mine.json.hiddenTargets[0].id,
    forged: mine.json.hiddenTargets.length === 5,
  }, 'الهدف المخفي هو الذي أُرسل لا قائمة مزورة');
}

module.exports = { runMessages, runReports, people, videoLocation, idsOf };
