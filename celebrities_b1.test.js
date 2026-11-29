'use strict';

/**
 * B1.1 — مشاهير: رفع وسائط + اعتماد إداري فعلي + دليل منشور فقط + ثبات بعد إعادة التشغيل
 * لا مسار نجاح بديل يغيّر الحالة في الذاكرة بعد 401/403.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('./index.js');

/** بيانات اختبار مؤقتة — لا كلمة مرور احتياطية مكتوبة كافتراض منتج */
const TEST_ADMIN_EMAIL = 'celeb-b11-admin@test.local';
const TEST_ADMIN_PASSWORD = `TmpCelebB11-${Date.now()}`;
const TEST_ADMIN_JWT = `celeb-b11-jwt-${Date.now()}-secret`;

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-celeb-b11-'));
}

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, port });
    });
  });
}

function request(port, method, urlPath, { token, adminToken, body, form } = {}) {
  return new Promise((resolve, reject) => {
    let payload = null;
    const headers = {};
    if (form) {
      payload = form.body;
      Object.assign(headers, form.headers);
    } else if (body != null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(payload);
    }
    if (token) headers.Authorization = `Bearer ${token}`;
    if (adminToken) headers.Authorization = `Bearer ${adminToken}`;

    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          const text = buf.toString('utf8');
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch (_) {
            json = { raw: text, bytes: buf.length };
          }
          resolve({ status: res.statusCode, json, headers: res.headers, buf });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

/** JPEG 1×1 أصغر صالح */
function tinyJpeg() {
  return Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAn/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAAX/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIQAxAAAAGfAP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAQUCf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQMBAT8Bf//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQIBAT8Bf//Z',
    'base64',
  );
}

function multipart(fields, fileField, filename, buffer, contentType) {
  const boundary = `----celeb${Date.now()}`;
  const parts = [];
  for (const [k, v] of Object.entries(fields || {})) {
    parts.push(
      `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`,
    );
  }
  parts.push(
    `--${boundary}\r\nContent-Disposition: form-data; name="${fileField}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
  );
  const head = Buffer.from(parts.join(''), 'utf8');
  const mid = buffer;
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
  const body = Buffer.concat([head, mid, tail]);
  return {
    body,
    headers: {
      'Content-Type': `multipart/form-data; boundary=${boundary}`,
      'Content-Length': body.length,
    },
  };
}

function withTestAdminEnv(fn) {
  const prev = {
    ADMIN_JWT_SECRET: process.env.ADMIN_JWT_SECRET,
    ADMIN_SECRET: process.env.ADMIN_SECRET,
    ADMIN_EMAIL: process.env.ADMIN_EMAIL,
    ADMIN_PASSWORD: process.env.ADMIN_PASSWORD,
  };
  process.env.ADMIN_JWT_SECRET = TEST_ADMIN_JWT;
  process.env.ADMIN_SECRET = TEST_ADMIN_JWT;
  process.env.ADMIN_EMAIL = TEST_ADMIN_EMAIL;
  process.env.ADMIN_PASSWORD = TEST_ADMIN_PASSWORD;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [k, v] of Object.entries(prev)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
}

async function adminLogin(port) {
  const login = await request(port, 'POST', '/admin/v2/auth/login', {
    body: { email: TEST_ADMIN_EMAIL, password: TEST_ADMIN_PASSWORD },
  });
  assert.equal(login.status, 200, `admin login failed: ${JSON.stringify(login.json)}`);
  const token = login.json.token || login.json.accessToken;
  assert.ok(token, 'admin token missing');
  return token;
}

function seedMarketer(runtime, { userId, slug, withPage }) {
  runtime.store.users.set(userId, {
    id: userId,
    name: 'سعد اختبار',
    accountRole: 'supplies_merchant',
    verificationStatus: 'approved',
    phone: '+966500000001',
  });
  runtime.store.videos.set('vid_published', {
    id: 'vid_published',
    userId,
    title: 'عرض منشور',
    thumbnailUrl: 'https://example.com/pub.jpg',
    videoUrl: 'https://example.com/pub.mp4',
    status: 'active',
    hidden: false,
    createdAt: '2026-11-02T00:00:00.000Z',
  });
  runtime.store.videos.set('vid_hidden', {
    id: 'vid_hidden',
    userId,
    title: 'عرض مخفي',
    thumbnailUrl: 'https://example.com/hid.jpg',
    status: 'active',
    hidden: true,
    createdAt: '2026-11-03T00:00:00.000Z',
  });
  runtime.store.videos.set('vid_removed', {
    id: 'vid_removed',
    userId,
    title: 'عرض محذوف',
    status: 'removed',
    hidden: false,
    createdAt: '2026-11-04T00:00:00.000Z',
  });
  runtime.store.professionalEntities = runtime.store.professionalEntities || new Map();
  if (withPage) {
    runtime.store.professionalEntities.set(`pe_${userId}`, {
      id: `pe_${userId}`,
      ownerUserId: userId,
      publicSlug: slug,
      publicationStatus: 'active',
      displayName: 'سعد اختبار',
    });
  }
  const nowIso = new Date().toISOString();
  runtime.store.accessTokens.set(`tok_${userId}`, {
    userId,
    issuedAt: nowIso,
    expiresAt: new Date(Date.now() + 24 * 3600 * 1000).toISOString(),
    createdAt: nowIso,
  });
}

test('B1.1 admin login requires JWT secret and rejects wrong password', async () => {
  await withTestAdminEnv(async () => {
    const dataDir = tmpDir();
    const runtime = createApp({
      dataDir,
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: true,
      enableMdns: false,
    });
    const { server, port } = await listen(runtime.app);
    try {
      const bad = await request(port, 'POST', '/admin/v2/auth/login', {
        body: { email: TEST_ADMIN_EMAIL, password: 'wrong-password' },
      });
      assert.equal(bad.status, 401);

      const ok = await adminLogin(port);
      assert.ok(ok.length > 20);

      const unauth = await request(port, 'POST', '/admin/v2/users/x/celebrity', {
        body: { action: 'approve' },
      });
      assert.equal(unauth.status, 401);

      // توكن مستخدم عادي ليس إدارة
      const userTok = await request(port, 'POST', '/admin/v2/users/x/celebrity', {
        token: 'tok_marketer_a',
        body: { action: 'approve' },
      });
      assert.ok(userTok.status === 401 || userTok.status === 403);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('B1.1 upload → apply → admin actions → published covers → persist restart', async () => {
  await withTestAdminEnv(async () => {
    const dataDir = tmpDir();
    const userId = 'marketer_b11';
    const slug = 'saad-b11';

    // لا تنسخ store.json الإنتاجي — ابدأ فارغًا ثم احفظ إلى dataDir لإثبات إعادة التشغيل
    let runtime = createApp({
      dataDir,
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: true,
      enableMdns: false,
    });
    let { server, port } = await listen(runtime.app);

    try {
      seedMarketer(runtime, { userId, slug, withPage: true });
      runtime.saveStore();

      // قبل الاعتماد: صفحة عامة نشطة
      const beforePe = await request(
        port,
        'GET',
        `/professional-entities/public/${slug}`,
      );
      assert.equal(beforePe.status, 200, JSON.stringify(beforePe.json));
      assert.equal(beforePe.json.publicSlug || beforePe.json.slug || slug, slug);
      const beforeIds = {
        userId,
        publicSlug: slug,
        publishedOfferId: 'vid_published',
        hiddenOfferId: 'vid_hidden',
      };

      const jpeg = tinyJpeg();
      const pageForm = multipart({ kind: 'page_image' }, 'file', 'page.jpg', jpeg, 'image/jpeg');
      const pageUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: pageForm,
      });
      assert.equal(pageUp.status, 201, JSON.stringify(pageUp.json));
      assert.equal(pageUp.json.public, true);
      assert.ok(pageUp.json.url.startsWith('/celebrities/media/'));

      const pageGet = await request(port, 'GET', pageUp.json.url);
      assert.equal(pageGet.status, 200);
      assert.ok(pageGet.buf.length > 20);

      const proofForm = multipart(
        { kind: 'proof_snapshot' },
        'file',
        'snap.jpg',
        jpeg,
        'image/jpeg',
      );
      const proofUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: proofForm,
      });
      assert.equal(proofUp.status, 201, JSON.stringify(proofUp.json));
      assert.equal(proofUp.json.public, false);
      assert.ok(proofUp.json.proofSnapshotRef);
      assert.equal(proofUp.json.url, undefined);

      // الخصوصية: لا يُفتح الإثبات علنًا
      const leak = await request(
        port,
        'GET',
        `/celebrities/media/${userId}/${path.basename(proofUp.json.proofSnapshotRef)}`,
      );
      assert.ok(leak.status === 404 || leak.status === 400);

      const applyBody = {
        displayName: 'سعد اختبار',
        pageImageUrl: pageUp.json.url,
        specialties: ['camel', 'horse'],
        socialPlatform: 'snapchat',
        socialHandle: 'saad_nomas',
        socialSelfVerified: true,
        proofSnapshotRef: proofUp.json.proofSnapshotRef,
        proofSnapshotId: proofUp.json.proofSnapshotId,
        proofSnapshotMimeType: proofUp.json.mimeType,
      };

      const applied = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: applyBody,
      });
      assert.equal(applied.status, 201, JSON.stringify(applied.json));
      assert.equal(applied.json.celebrityStatus, 'pending');
      assert.equal(applied.json.application.proofSnapshotRef, undefined);

      const again = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: applyBody,
      });
      assert.equal(again.status, 200);
      assert.equal(again.json.reused, true);

      const adminToken = await adminLogin(port);

      // needs_info ثم يظهر للمستخدم
      const needs = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'needs_info', note: 'أرفق لقطة أوضح للحساب' },
      });
      assert.equal(needs.status, 200, JSON.stringify(needs.json));
      assert.equal(needs.json.celebrityStatus, 'needs_info');

      const meNeeds = await request(port, 'GET', '/celebrities/me', {
        token: `tok_${userId}`,
      });
      assert.equal(meNeeds.status, 200);
      assert.equal(meNeeds.json.celebrityStatus, 'needs_info');
      assert.equal(meNeeds.json.application.adminNote, 'أرفق لقطة أوضح للحساب');
      assert.equal(meNeeds.json.application.displayName, 'سعد اختبار');
      assert.equal(meNeeds.json.application.proofSnapshotRef, undefined);

      // إعادة إرسال بعد الاستكمال
      const resub = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: applyBody,
      });
      assert.equal(resub.status, 200);
      assert.equal(resub.json.celebrityStatus, 'pending');

      const rejectUnauth = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        body: { action: 'approve' },
      });
      assert.equal(rejectUnauth.status, 401);

      const approve = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'approve', note: 'B1.1 ok' },
      });
      assert.equal(approve.status, 200, JSON.stringify(approve.json));
      assert.equal(approve.json.celebrityStatus, 'approved');
      assert.equal(approve.json.verificationStatus, 'approved');
      assert.equal(approve.json.accountRole, 'supplies_merchant');
      assert.ok(approve.json.celebrityApplication.proofSnapshotRef);

      // الإدارة تفتح الإثبات
      const proofGet = await request(
        port,
        'GET',
        `/admin/v2/users/${userId}/celebrity/proof`,
        { adminToken },
      );
      assert.equal(proofGet.status, 200, JSON.stringify(proofGet.json));
      assert.ok(proofGet.buf.length > 20);
      assert.match(String(proofGet.headers['content-type'] || ''), /image\//);

      const proofPublic = await request(
        port,
        'GET',
        `/admin/v2/users/${userId}/celebrity/proof`,
      );
      assert.equal(proofPublic.status, 401);

      const dir = await request(port, 'GET', '/celebrities?limit=6');
      assert.equal(dir.status, 200);
      assert.equal(dir.json.total, 1);
      assert.equal(dir.json.items[0].userId, beforeIds.userId);
      assert.equal(dir.json.items[0].publicSlug, beforeIds.publicSlug);
      assert.deepEqual(dir.json.items[0].offerIds, [beforeIds.publishedOfferId]);
      assert.ok(!dir.json.items[0].offerIds.includes('vid_hidden'));
      assert.ok(!dir.json.items[0].offerIds.includes('vid_removed'));

      const card = await request(port, 'GET', `/celebrities/${userId}`);
      assert.equal(card.status, 200);
      assert.equal(card.json.publicSlug, slug);
      assert.equal(card.json.hasActivePublicPage, true);

      const afterPe = await request(
        port,
        'GET',
        `/professional-entities/public/${slug}`,
      );
      assert.equal(afterPe.status, 200);
      assert.equal(afterPe.json.publicSlug || afterPe.json.slug || slug, slug);

      // صفحة منشورة عبر slug في بطاقة المشاهير
      const bySlug = await request(port, 'GET', `/celebrities/${slug}`);
      assert.equal(bySlug.status, 200);
      assert.equal(bySlug.json.userId, userId);

      // pagination: seed 6 more approved then request limit=6 offset=6
      for (let i = 0; i < 6; i += 1) {
        const uid = `extra_${i}`;
        runtime.store.users.set(uid, {
          id: uid,
          name: `إضافي ${i}`,
          accountRole: 'supplies_merchant',
          verificationStatus: 'approved',
          celebrityStatus: 'approved',
          celebrityApplication: {
            displayName: `إضافي ${i}`,
            pageImageUrl: pageUp.json.url,
            specialties: ['horse'],
            socialPlatform: 'tiktok',
            socialHandle: `x${i}`,
            socialSelfVerified: false,
            proofSnapshotRef: 'celebrity-private:x/dummy.jpg',
          },
        });
      }
      runtime.saveStore();
      const page1 = await request(port, 'GET', '/celebrities?limit=6&offset=0');
      assert.equal(page1.json.items.length, 6);
      assert.equal(page1.json.hasMore, true);
      const page2 = await request(port, 'GET', '/celebrities?limit=6&offset=6');
      assert.ok(page2.json.items.length >= 1);

      const suspend = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'suspend', note: 'مراجعة' },
      });
      assert.equal(suspend.status, 200);
      assert.equal(suspend.json.celebrityStatus, 'suspended');
      assert.equal(suspend.json.verificationStatus, 'approved');
      assert.equal(suspend.json.accountRole, 'supplies_merchant');

      const dirAfter = await request(port, 'GET', '/celebrities');
      assert.equal(
        (dirAfter.json.items || []).filter((c) => c.userId === userId).length,
        0,
      );

      const peStill = await request(
        port,
        'GET',
        `/professional-entities/public/${slug}`,
      );
      assert.equal(peStill.status, 200);
      assert.ok(runtime.store.videos.get('vid_published'));
    } finally {
      await new Promise((r) => server.close(r));
    }

    // إعادة التشغيل — الحالة محفوظة من القرص
    runtime = createApp({
      dataDir,
      loadFromDisk: true,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: true,
      enableMdns: false,
    });
    ({ server, port } = await listen(runtime.app));
    try {
      const u = runtime.store.users.get(userId);
      assert.ok(u);
      assert.equal(u.celebrityStatus, 'suspended');
      assert.equal(u.verificationStatus, 'approved');
      assert.equal(u.accountRole, 'supplies_merchant');
      assert.ok(u.celebrityApplication?.proofSnapshotRef);

      const adminToken = await adminLogin(port);
      const reApprove = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'approve' },
      });
      assert.equal(reApprove.status, 200);
      assert.equal(reApprove.json.celebrityStatus, 'approved');

      assert.equal(runtime.store.users.get(userId).celebrityStatus, 'approved');
      const dir = await request(port, 'GET', '/celebrities?limit=50');
      const hit = (dir.json.items || []).find((c) => c.userId === userId);
      assert.ok(hit, `missing from directory: ${JSON.stringify(dir.json)}`);
      assert.equal(hit.publicSlug, slug);
      assert.deepEqual(hit.offerIds, ['vid_published']);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('B1.1 celebrity without active professional page still shows published covers', async () => {
  await withTestAdminEnv(async () => {
    const dataDir = tmpDir();
    const userId = 'marketer_nopage';
    const runtime = createApp({
      dataDir,
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: true,
      enableMdns: false,
    });
    const { server, port } = await listen(runtime.app);
    try {
      seedMarketer(runtime, { userId, slug: 'unused', withPage: false });
      const jpeg = tinyJpeg();
      const pageForm = multipart({ kind: 'page_image' }, 'file', 'page.jpg', jpeg, 'image/jpeg');
      const pageUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: pageForm,
      });
      const proofForm = multipart(
        { kind: 'proof_snapshot' },
        'file',
        'snap.jpg',
        jpeg,
        'image/jpeg',
      );
      const proofUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: proofForm,
      });
      await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: {
          displayName: 'بلا صفحة',
          pageImageUrl: pageUp.json.url,
          specialties: ['falcon'],
          socialPlatform: 'tiktok',
          socialHandle: 'nopage',
          socialSelfVerified: false,
          proofSnapshotRef: proofUp.json.proofSnapshotRef,
        },
      });
      const adminToken = await adminLogin(port);
      const approve = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'approve' },
      });
      assert.equal(approve.status, 200);
      const card = await request(port, 'GET', `/celebrities/${userId}`);
      assert.equal(card.status, 200);
      assert.equal(card.json.hasActivePublicPage, false);
      assert.ok(card.json.pathWithoutActivePage);
      assert.deepEqual(card.json.offerIds, ['vid_published']);
      assert.equal(card.json.offerCovers[0].id, 'vid_published');
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('B1 closure: relative page image absolute in directory + proof retain + reject + support 403', async () => {
  await withTestAdminEnv(async () => {
    const { hashPassword, signToken, permissionsForRole, ADMIN_ROLES } = require('./admin/auth');
    const { permissionsForRole: pfr, ADMIN_ROLES: roles } = require('./admin/permissions');
    const dataDir = tmpDir();
    const userId = 'marketer_close';
    const otherId = 'marketer_other';
    const runtime = createApp({
      dataDir,
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: true,
      enableMdns: false,
    });
    const { server, port } = await listen(runtime.app);
    try {
      seedMarketer(runtime, { userId, slug: 'close-slug', withPage: true });
      seedMarketer(runtime, { userId: otherId, slug: 'other-slug', withPage: false });

      const jpeg = tinyJpeg();
      const pageUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: multipart({ kind: 'page_image' }, 'file', 'page.jpg', jpeg, 'image/jpeg'),
      });
      assert.equal(pageUp.status, 201);
      assert.ok(pageUp.json.url.startsWith('/celebrities/media/'));
      assert.ok(String(pageUp.json.absoluteUrl || '').startsWith('http'));

      const proofUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: multipart({ kind: 'proof_snapshot' }, 'file', 'snap.jpg', jpeg, 'image/jpeg'),
      });
      assert.equal(proofUp.status, 201);

      // سرقة إثبات مستخدم آخر
      const steal = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${otherId}`,
        body: {
          displayName: 'سارق',
          pageImageUrl: pageUp.json.url,
          specialties: ['horse'],
          socialPlatform: 'snapchat',
          socialHandle: 'steal',
          socialSelfVerified: false,
          proofSnapshotRef: proofUp.json.proofSnapshotRef,
        },
      });
      assert.equal(steal.status, 403);

      const applied = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: {
          displayName: 'إقفال',
          pageImageUrl: pageUp.json.url,
          specialties: ['camel'],
          socialPlatform: 'snapchat',
          socialHandle: 'close_handle',
          socialSelfVerified: true,
          proofSnapshotRef: proofUp.json.proofSnapshotRef,
          proofSnapshotId: proofUp.json.proofSnapshotId,
          proofSnapshotMimeType: proofUp.json.mimeType,
        },
      });
      assert.equal(applied.status, 201);
      assert.equal(applied.json.application.proofSnapshotRef, undefined);
      assert.equal(applied.json.application.hasProofSnapshot, true);
      assert.ok(String(applied.json.application.pageImageUrl).startsWith('http'));

      const adminToken = await adminLogin(port);
      const needs = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'needs_info', note: 'صحّح المعرّف فقط' },
      });
      assert.equal(needs.status, 200);

      // إعادة فتح الطلب (محاكاة إغلاق التطبيق) — بدون proof جديد
      const me = await request(port, 'GET', '/celebrities/me', { token: `tok_${userId}` });
      assert.equal(me.json.celebrityStatus, 'needs_info');
      assert.equal(me.json.application.hasProofSnapshot, true);
      assert.equal(me.json.application.proofSnapshotRef, undefined);
      assert.equal(me.json.application.adminNote, 'صحّح المعرّف فقط');

      const resub = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: {
          displayName: 'إقفال',
          pageImageUrl: pageUp.json.url,
          specialties: ['camel'],
          socialPlatform: 'snapchat',
          socialHandle: 'close_handle_fixed',
          socialSelfVerified: true,
          // لا proofSnapshotRef — احتفظ بالسابق
        },
      });
      assert.equal(resub.status, 200, JSON.stringify(resub.json));
      assert.equal(resub.json.celebrityStatus, 'pending');
      assert.equal(resub.json.application.hasProofSnapshot, true);
      assert.equal(resub.json.application.socialHandle, 'close_handle_fixed');

      const stillProof = runtime.store.users.get(userId).celebrityApplication.proofSnapshotRef;
      assert.equal(stillProof, proofUp.json.proofSnapshotRef);

      // مدير دعم بلا users:verify
      const { salt, hash } = hashPassword('SupportTmp-1');
      const supportId = 'admin_support_1';
      runtime.store.adminUsers.set(supportId, {
        id: supportId,
        email: 'support-celeb@test.local',
        name: 'دعم',
        role: roles.support,
        permissions: pfr(roles.support),
        passwordSalt: salt,
        passwordHash: hash,
        active: true,
      });
      const supportTok = signToken(
        { sub: supportId, role: roles.support },
        process.env.ADMIN_JWT_SECRET,
      );
      const forbiddenProof = await request(
        port,
        'GET',
        `/admin/v2/users/${userId}/celebrity/proof`,
        { adminToken: supportTok },
      );
      assert.equal(forbiddenProof.status, 403);
      const forbiddenAct = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken: supportTok,
        body: { action: 'approve' },
      });
      assert.equal(forbiddenAct.status, 403);

      const reject = await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'reject', note: 'غير مكتمل' },
      });
      assert.equal(reject.status, 200);
      assert.equal(reject.json.celebrityStatus, 'rejected');
      const meRejected = await request(port, 'GET', '/celebrities/me', {
        token: `tok_${userId}`,
      });
      assert.equal(meRejected.json.celebrityStatus, 'rejected');

      // أعِد تقديمًا ثم اعتمد للتحقق من الصورة المطلقة في الدليل
      const proof2 = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: multipart({ kind: 'proof_snapshot' }, 'file', 'snap2.jpg', jpeg, 'image/jpeg'),
      });
      await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: {
          displayName: 'إقفال ظاهر',
          pageImageUrl: pageUp.json.url,
          specialties: ['camel'],
          socialPlatform: 'snapchat',
          socialHandle: 'close_ok',
          socialSelfVerified: true,
          proofSnapshotRef: proof2.json.proofSnapshotRef,
        },
      });
      await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'approve' },
      });
      const dir = await request(port, 'GET', '/celebrities?limit=20');
      const hit = (dir.json.items || []).find((c) => c.userId === userId);
      assert.ok(hit);
      assert.ok(String(hit.pageImageUrl).startsWith('http'), hit.pageImageUrl);
      assert.ok(String(hit.pageImageUrl).includes('/celebrities/media/'));
      // جلسة أخرى (بدون توكن) ترى الصورة
      const imgPath = hit.pageImageUrl.replace(/^https?:\/\/[^/]+/, '');
      const img = await request(port, 'GET', imgPath);
      assert.equal(img.status, 200);
      assert.ok(img.buf.length > 20);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});

test('B1 final: unregistered proof rejected + proof after restart + offer by id', async () => {
  await withTestAdminEnv(async () => {
    const dataDir = tmpDir();
    const userId = 'marketer_b1f';
    const slug = 'saad-b1f';
    let runtime = createApp({
      dataDir,
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: true,
      enableMdns: false,
    });
    let { server, port } = await listen(runtime.app);

    try {
      seedMarketer(runtime, { userId, slug, withPage: true });
      // أغلفة متعددة: أحدث 5 في البطاقة؛ العرض البعيد خارج الصفحة الأولى
      const speciesOffers = [
        { id: 'vid_camel_far', type: 'camel', createdAt: '2026-10-01T00:00:00.000Z', title: 'بعير بعيد' },
        { id: 'vid_horse_far', type: 'horse', createdAt: '2026-10-02T00:00:00.000Z', title: 'فرس بعيدة' },
        { id: 'vid_falcon_far', type: 'falcon', createdAt: '2026-10-03T00:00:00.000Z', title: 'صقر بعيد' },
        { id: 'vid_cover_a', type: 'horse', createdAt: '2026-11-10T00:00:00.000Z', title: 'غلاف 1' },
        { id: 'vid_cover_b', type: 'horse', createdAt: '2026-11-11T00:00:00.000Z', title: 'غلاف 2' },
        { id: 'vid_cover_c', type: 'camel', createdAt: '2026-11-12T00:00:00.000Z', title: 'غلاف 3' },
        { id: 'vid_cover_d', type: 'falcon', createdAt: '2026-11-13T00:00:00.000Z', title: 'غلاف 4' },
      ];
      for (const o of speciesOffers) {
        runtime.store.videos.set(o.id, {
          id: o.id,
          userId,
          type: o.type,
          title: o.title,
          thumbnailUrl: `https://example.com/${o.id}.jpg`,
          videoUrl: `https://example.com/${o.id}.mp4`,
          hlsUrl: `https://example.com/${o.id}.m3u8`,
          status: 'active',
          hidden: false,
          createdAt: o.createdAt,
        });
      }
      runtime.saveStore();

      const jpeg = tinyJpeg();
      const pageUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: multipart({ kind: 'page_image' }, 'file', 'page.jpg', jpeg, 'image/jpeg'),
      });
      assert.equal(pageUp.status, 201);

      // مرجع غير مسجّل في celebrityProofAssets — يُرفض
      const fakeRef = `celebrity-private:${userId}/not-uploaded-asset.jpg`;
      const badApply = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: {
          displayName: 'سعد نهائي',
          pageImageUrl: pageUp.json.url,
          specialties: ['horse', 'camel', 'falcon'],
          socialPlatform: 'snapchat',
          socialHandle: 'saad_b1f',
          socialSelfVerified: true,
          proofSnapshotRef: fakeRef,
        },
      });
      assert.equal(badApply.status, 400, JSON.stringify(badApply.json));
      assert.equal(badApply.json.code, 'PROOF_NOT_REGISTERED');

      const proofUp = await request(port, 'POST', '/celebrities/applications/assets', {
        token: `tok_${userId}`,
        form: multipart({ kind: 'proof_snapshot' }, 'file', 'snap.jpg', jpeg, 'image/jpeg'),
      });
      assert.equal(proofUp.status, 201);
      assert.ok(runtime.store.celebrityProofAssets.get(proofUp.json.proofSnapshotRef));

      const applied = await request(port, 'POST', '/celebrities/applications', {
        token: `tok_${userId}`,
        body: {
          displayName: 'سعد نهائي',
          pageImageUrl: pageUp.json.url,
          specialties: ['horse', 'camel', 'falcon'],
          socialPlatform: 'snapchat',
          socialHandle: 'saad_b1f',
          socialSelfVerified: true,
          proofSnapshotRef: proofUp.json.proofSnapshotRef,
        },
      });
      assert.equal(applied.status, 201, JSON.stringify(applied.json));

      const adminToken = await adminLogin(port);
      await request(port, 'POST', `/admin/v2/users/${userId}/celebrity`, {
        adminToken,
        body: { action: 'approve' },
      });

      // فتح عرض بعيد بالمعرّف — نفس النوع والمعرّف (ليس أول غلاف)
      for (const target of ['vid_horse_far', 'vid_camel_far', 'vid_falcon_far']) {
        const offer = await request(port, 'GET', `/celebrities/${userId}/offers/${target}`);
        assert.equal(offer.status, 200, JSON.stringify(offer.json));
        assert.equal(offer.json.available, true);
        assert.equal(offer.json.offerId, target);
        assert.equal(offer.json.video.id, target);
        const expectedType = target.includes('camel')
          ? 'camel'
          : target.includes('falcon')
            ? 'falcon'
            : 'horse';
        assert.equal(offer.json.listingType, expectedType);
        assert.equal(offer.json.playKind, 'listing');
      }

      // عرض مخفي → حالة وليس استبدالًا
      const hidden = await request(port, 'GET', `/celebrities/${userId}/offers/vid_hidden`);
      assert.equal(hidden.status, 404);
      assert.equal(hidden.json.available, false);
      assert.ok(['hidden', 'unavailable'].includes(hidden.json.reason));

      // البطاقة تعرض أحدث 5 فقط — البعيد خارجها لكن المسار بالمعرّف يعمل
      const card = await request(port, 'GET', `/celebrities/${userId}`);
      assert.equal(card.status, 200);
      const coverIds = (card.json.offerCovers || []).map((c) => c.id);
      assert.equal(coverIds.length, 5);
      assert.ok(!coverIds.includes('vid_horse_far'));

      // إعادة تشغيل الخادم من القرص — الإثبات يبقى ويفتح من الإدارة
      await new Promise((r) => server.close(r));
      runtime = createApp({
        dataDir,
        loadFromDisk: true,
        rebuildGeo: false,
        persistGeo: false,
        seedAdmin: true,
        enableMdns: false,
      });
      ({ server, port } = await listen(runtime.app));

      const u = runtime.store.users.get(userId);
      assert.equal(u.celebrityStatus, 'approved');
      assert.ok(u.celebrityApplication?.proofSnapshotRef);
      assert.ok(
        runtime.store.celebrityProofAssets.get(u.celebrityApplication.proofSnapshotRef),
        'سجل الرفع يجب أن يبقى بعد إعادة التشغيل',
      );

      const adminToken2 = await adminLogin(port);
      const proofGet = await request(
        port,
        'GET',
        `/admin/v2/users/${userId}/celebrity/proof`,
        { adminToken: adminToken2 },
      );
      assert.equal(proofGet.status, 200, JSON.stringify(proofGet.json));
      assert.ok(proofGet.buf.length > 20);
      assert.match(String(proofGet.headers['content-type'] || ''), /image\//);

      // slug العام بعد الاعتماد
      const pe = await request(port, 'GET', `/professional-entities/public/${slug}`);
      assert.equal(pe.status, 200);
    } finally {
      await new Promise((r) => server.close(r));
    }
  });
});
