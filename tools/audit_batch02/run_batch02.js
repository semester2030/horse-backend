'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { hashPassword } = require('../../admin/auth');
const { sourceStamp } = require('../phase3/rc13_source_stamp');
const { scoreBatch, SCHEMA } = require('../audit_batch01/score_batch');
const { evaluateBatch } = require('../audit_batch01/evidence_gate');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_batch02');
const PG_URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
/** قائمة اختبارات PostgreSQL تُثبَّت قبل التنفيذ. التعذر يسجّلها كلها ولا يسقطها. */
const REQUIRED_PG_SCENARIOS = [
  ['POST /catalog/items', 'create-ok-pg', 'إنشاء المنتج على PostgreSQL'],
  ['POST /catalog/items', 'create-price-overflow-pg', 'سعر 1e308 مرفوض على PostgreSQL قبل الإدراج'],
  ['POST /catalog/items', 'create-price-precision-pg', 'سعر 0.004 مرفوض على PostgreSQL قبل الإدراج'],
  ['POST /catalog/items', 'create-currency-pg', 'عملة غير الريال مرفوضة على PostgreSQL'],
  ['PATCH /admin/v2/catalog/:id/moderate', 'moderate-bad-status-pg', 'حالة الإشراف غير المعروفة مرفوضة على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-total-pg', 'الإجمالي على PostgreSQL من سعر الكتالوج'],
  ['PATCH /admin/v2/orders/:id', 'admin-order-note-pg', 'ملاحظة الإدارة تُكتب في PostgreSQL'],
  ['PATCH /admin/v2/orders/:id', 'admin-order-note-edit-pg', 'تعديل الملاحظة على PostgreSQL'],
  ['PATCH /admin/v2/orders/:id', 'admin-order-note-clear-pg', 'مسح الملاحظة بنص فارغ على PostgreSQL'],
  ['GET /orders/:id', 'order-restart-pg', 'الطلب والملاحظة الفارغة يبقيان بعد إعادة التشغيل'],
  ['POST /orders/checkout', 'checkout-fault-pg', 'فشل حفظ الطلب على PostgreSQL يرجع المخزون'],
  ['GET /cart', 'cart-isolation-pg', 'سلة المستخدم لا تظهر لمستخدم آخر'],
  ['PATCH /cart/items/:catalogItemId', 'cart-qty-pg', 'تعديل كمية السلة على PostgreSQL'],
  ['DELETE /cart', 'cart-clear-pg', 'تفريغ السلة على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-idempotent-pg', 'تكرار الشراء بنفس المفتاح يعيد الطلب نفسه دون خصم ثان'],
  ['POST /orders/checkout', 'checkout-idempotent-mismatch-pg', 'تعارض محتوى المفتاح لا ينشئ طلبًا ولا يخصم'],
  ['PATCH /orders/:id', 'order-cancel-restore-pg', 'إلغاء الطلب من المشتري يستعيد المخزون'],
  ['POST /orders/checkout', 'checkout-last-unit-pg', 'شراءان متزامنان لآخر قطعة من سلتين: طلب واحد وخصم واحد'],
  ['POST /orders/checkout', 'checkout-stale-currency-pg', 'عملة قديمة غير مدعومة تُرفض عند الشراء دون تحويلها إلى ريال'],
  ['POST /orders/checkout', 'checkout-total-qty-pg', 'سعر 6000000000 بكمية 2 يُرفض على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-total-sum-pg', 'صنفان بسعر 6000000000 للبائع نفسه يُرفض مجموعهما على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-total-stale-qty-pg', 'كمية قديمة هائلة مع سقف السعر تُرفض على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-total-retry-pg', 'إعادة المحاولة بعد رفض الإجمالي تنجح على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-total-limit-pg', 'إجمالي سقف العمود مقبول على PostgreSQL'],
  ['POST /orders/checkout', 'checkout-total-cents-pg', '0.10 مضروبًا في 3 يساوي 0.30 على PostgreSQL'],
];
const USER_PASS = 'Batch02-User-Pass';
const ADMIN_PASS = 'Batch02-Admin-Pass';

process.env.ADMIN_JWT_SECRET = 'batch02-admin-jwt';
process.env.ADMIN_SECRET = 'batch02-admin-key';
process.env.ENABLE_AUCTIONS = 'false';
delete process.env.COMMERCE_DATABASE_URL;
delete process.env.COMMERCE_TEST_DATABASE_URL;
delete process.env.AUCTIONS_DATABASE_URL;

const lines = [];
function log(line) {
  lines.push(line);
  process.stdout.write(`${line}\n`);
}

function request(port, method, urlPath, { token, body } = {}) {
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function adminRow(id, role) {
  const hashed = hashPassword(ADMIN_PASS);
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role,
    active: true,
    passwordSalt: hashed.salt,
    passwordHash: hashed.hash,
  };
}

function seedStore() {
  return {
    users: {},
    adminUsers: {
      'b02-super': adminRow('b02-super', 'super_admin'),
      'b02-support': adminRow('b02-support', 'support'),
      'b02-mod': adminRow('b02-mod', 'moderator'),
    },
    messages: [],
    auditEvents: [],
    horses: {},
    bookings: {},
    orders: {},
    videos: {},
    catalogItems: {},
  };
}

async function boot(extra = {}) {
  const dir = extra.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b02-'));
  if (!extra.dataDir) fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify(seedStore()));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    ...extra.options,
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    dir,
    runtime,
    port: server.address().port,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (runtime.closeCommerce) await runtime.closeCommerce().catch(() => {});
    },
  };
}

function lineOf(rel, snippet) {
  const text = fs.readFileSync(path.join(ROOT, rel), 'utf8').split('\n');
  const index = text.findIndex((row) => row.includes(snippet));
  return index + 1;
}

function catalog() {
  const rows = [
    ['GET', '/catalog/items', 'عرض المنتجات النشطة، ومنتجات البائع نفسه بما فيها الموقوفة', 'index.js', "app.get('/catalog/items'", 'Bearer. جلسة صالحة لرؤية منتجات البائع نفسه'],
    ['GET', '/catalog/items/:id', 'قراءة منتج. الزائر يرى النشط فقط، والمالك يرى منتجه الموقوف', 'index.js', "app.get('/catalog/items/:id'", 'عام للمنتج النشط. المالك بجلسة'],
    ['POST', '/catalog/items', 'إنشاء منتج من تاجر موثّق وبالفئة المسموحة لدوره', 'index.js', "app.post('/catalog/items'", 'جلسة + دور التاجر + تحقق موافق'],
    ['PATCH', '/catalog/items/:id', 'تعديل منتج المالك. سعر الطلب لا يُؤخذ من جسم غريب', 'index.js', "app.patch('/catalog/items/:id'", 'مالك المنتج'],
    ['DELETE', '/catalog/items/:id', 'حذف منتج المالك', 'index.js', "app.delete('/catalog/items/:id'", 'مالك المنتج'],
    ['GET', '/cart', 'قراءة سلة المستخدم', 'src/modules/cart/registerCartRoutes.js', "app.get('/cart'", 'جلسة'],
    ['POST', '/cart/items', 'إضافة منتج أدوات بالسعر الحالي للمخزون', 'src/modules/cart/registerCartRoutes.js', "app.post('/cart/items'", 'جلسة'],
    ['PATCH', '/cart/items/:catalogItemId', 'تغيير الكمية أو إزالة السطر', 'src/modules/cart/registerCartRoutes.js', "app.patch('/cart/items/:catalogItemId'", 'جلسة، والسطر في سلته'],
    ['DELETE', '/cart/items/:catalogItemId', 'حذف سطر من السلة', 'src/modules/cart/registerCartRoutes.js', "app.delete('/cart/items/:catalogItemId'", 'جلسة'],
    ['DELETE', '/cart', 'تفريغ السلة', 'src/modules/cart/registerCartRoutes.js', "app.delete('/cart'", 'جلسة'],
    ['GET', '/orders', 'طلبات المستخدم بائعًا أو مشتريًا', 'index.js', "app.get('/orders'", 'جلسة. تصفية الغير مرفوضة'],
    ['GET', '/orders/:id', 'قراءة طلب طرفيه فقط', 'index.js', "app.get('/orders/:id'", 'المشتري أو البائع'],
    ['POST', '/orders/checkout', 'إنشاء الطلب من السلة بسعر الكتالوج الحالي', 'index.js', "app.post('/orders/checkout'", 'جلسة'],
    ['PATCH', '/orders/:id', 'انتقال حالة الطلب أو التحصيل حسب الدور', 'index.js', "app.patch('/orders/:id'", 'المشتري أو البائع، كلٌّ بحدوده'],
    ['GET', '/admin/v2/catalog', 'قائمة المنتجات للإدارة', 'admin/routes.js', "router.get('/catalog'", 'catalog:read'],
    ['PATCH', '/admin/v2/catalog/:id/moderate', 'إيقاف المنتج أو إعادته بحالة معروفة فقط', 'admin/routes.js', "router.patch('/catalog/:id/moderate'", 'catalog:moderate'],
    ['DELETE', '/admin/v2/catalog/:id', 'حذف منتج من الإدارة', 'admin/routes.js', "router.delete('/catalog/:id'", 'catalog:moderate'],
    ['GET', '/admin/v2/orders', 'قائمة الطلبات للإدارة', 'admin/routes.js', "router.get('/orders'", 'orders:read'],
    ['PATCH', '/admin/v2/orders/:id', 'ملاحظة الإدارة أو انتقال مسموح', 'admin/routes.js', "router.patch('/orders/:id'", 'orders:write'],
  ];
  return rows.map(([method, routePath, purpose, file, snippet, permission]) => ({
    id: `${method} ${routePath}`,
    method,
    path: routePath,
    purpose,
    registrationFile: `backend/${file}`,
    registrationLine: lineOf(file, snippet),
    permission,
    review: `${method} ${routePath}: ${purpose}. الصلاحية: ${permission}.`,
    scenarios: [],
  }));
}

function evidenceLine(scenarioId, expected, actual) {
  const keys = expected && typeof expected === 'object' && !Array.isArray(expected) ? Object.keys(expected) : [];
  const values = keys.map((key) => `${key}=${JSON.stringify(actual && Object.prototype.hasOwnProperty.call(actual, key) ? actual[key] : null)}`);
  return `runId=${process.env.BATCH_RUN_ID} stamp=${process.env.BATCH_STAMP} scenario=${scenarioId} ${values.join(' ')}`.trim();
}

function comparisons(expected, actual) {
  const got = actual && typeof actual === 'object' ? actual : {};
  return Object.keys(expected).map((name) => ({
    name,
    expected: expected[name],
    actual: Object.prototype.hasOwnProperty.call(got, name) ? got[name] : null,
    pass: Object.prototype.hasOwnProperty.call(got, name) && JSON.stringify(got[name]) === JSON.stringify(expected[name]),
  }));
}

async function main() {
  const started = new Date();
  const runId = `batch02-${started.getTime()}`;
  const stamp = sourceStamp(ROOT).stamp;
  process.env.BATCH_RUN_ID = runId;
  process.env.BATCH_STAMP = stamp;
  fs.mkdirSync(OUT, { recursive: true });
  const routes = catalog();
  const byId = new Map(routes.map((row) => [row.id, row]));
  const results = [];
  const ids = [];

  function push(routeId, scenarioId, expected, actual, extra = {}) {
    byId.get(routeId).scenarios.push({ scenarioId, objective: extra.objective || scenarioId });
    const assertions = comparisons(expected, actual);
    const pass = assertions.every((item) => item.pass);
    const row = {
      schema: SCHEMA,
      runId,
      testId: 'batch02-commerce',
      routeId,
      scenarioId,
      objective: extra.objective || scenarioId,
      storage: extra.storage || 'JSON',
      result: extra.blocked ? 'blocked' : (pass ? 'pass' : 'fail'),
      classification: pass || extra.blocked ? '' : 'product_defect',
      expected,
      actual,
      assertions,
      checks: { content: true },
      evidence: 'evidence/audit_batch02/run.stdout.log',
      stamp,
      note: extra.note || '',
    };
    results.push(row);
    log(evidenceLine(scenarioId, expected, actual));
    return row;
  }

  async function session(app) {
    const adminLogin = await request(app.port, 'POST', '/admin/v2/auth/login', { body: { email: 'b02-super@example.test', password: ADMIN_PASS } });
    const supportLogin = await request(app.port, 'POST', '/admin/v2/auth/login', { body: { email: 'b02-support@example.test', password: ADMIN_PASS } });
    const modLogin = await request(app.port, 'POST', '/admin/v2/auth/login', { body: { email: 'b02-mod@example.test', password: ADMIN_PASS } });
    const merchant = await request(app.port, 'POST', '/auth/register', { body: { email: `b02-merchant-${runId}@example.test`, password: USER_PASS, name: 'تاجر' } });
    const buyer = await request(app.port, 'POST', '/auth/register', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS, name: 'مشتري' } });
    const other = await request(app.port, 'POST', '/auth/register', { body: { email: `b02-other-${runId}@example.test`, password: USER_PASS, name: 'آخر' } });
    const merchantId = merchant.json && merchant.json.user && merchant.json.user.id;
    const buyerId = buyer.json && buyer.json.user && buyer.json.user.id;
    const otherId = other.json && other.json.user && other.json.user.id;
    for (const id of [merchantId, buyerId, otherId]) if (id) ids.push(id);
    const role = await request(app.port, 'POST', '/auth/account-role/set', {
      token: merchant.json && merchant.json.idToken,
      body: { accountRole: 'supplies_merchant' },
    });
    const merchantToken = (role.json && role.json.idToken) || (merchant.json && merchant.json.idToken);
    return {
      admin: adminLogin.json && adminLogin.json.token,
      support: supportLogin.json && supportLogin.json.token,
      mod: modLogin.json && modLogin.json.token,
      merchant: merchantToken,
      buyer: buyer.json && buyer.json.idToken,
      buyerId,
      other: other.json && other.json.idToken,
      merchantId,
      adminStatus: adminLogin.status,
      merchantStatus: merchant.status,
    };
  }

  const jsonApp = await boot();
  try {
    const s = await session(jsonApp);
    const port = jsonApp.port;
    push('POST /catalog/items', 'create-buyer', { status: 403 }, { status: (await request(port, 'POST', '/catalog/items', { token: s.buyer, body: { category: 'supplies', name: 'لا', price: 10 } })).status }, { objective: 'المشتري لا ينشئ منتجًا' });
    const unverified = await request(port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'قبل', price: 10, stockQuantity: 4 } });
    push('POST /catalog/items', 'create-unverified', { status: 403 }, { status: unverified.status }, { objective: 'تاجر غير موثّق لا ينشر' });
    const badCategory = await request(port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'horse', name: 'فئة', price: 10 } });
    push('POST /catalog/items', 'create-category', { status: 400 }, { status: badCategory.status }, { objective: 'فئة غير مدعومة مرفوضة' });
    await request(port, 'POST', `/admin/v2/users/${s.merchantId}/verify`, { token: s.admin, body: { action: 'approve' } });
    const created = await request(port, 'POST', '/catalog/items', {
      token: s.merchant,
      body: { category: 'supplies', name: 'حبل', price: 10, stockQuantity: 4, sellerId: 'intruder' },
    });
    push('POST /catalog/items', 'create-ok', { status: 201, price: 10, ownSeller: true }, {
      status: created.status,
      price: created.json && created.json.price,
      ownSeller: Boolean(created.json && created.json.sellerId === s.merchantId),
    }, { objective: 'المنتج يُنشأ بسعره وعلى هوية التاجر' });
    const itemId = created.json && created.json.id;

    const anonList = await request(port, 'GET', '/catalog/items');
    push('GET /catalog/items', 'list-anon', { status: 401 }, { status: anonList.status }, { objective: 'قائمة المنتجات بلا Bearer مرفوضة' });
    const hidden = await request(port, 'PATCH', `/admin/v2/catalog/${itemId}/moderate`, { token: s.mod, body: { status: 'paused' } });
    push('PATCH /admin/v2/catalog/:id/moderate', 'moderate-bad-status', { status: 400, remains: 'active' }, {
      status: hidden.status,
      remains: (await request(port, 'GET', `/catalog/items/${itemId}`, { token: s.merchant })).json && (await request(port, 'GET', `/catalog/items/${itemId}`, { token: s.merchant })).json.status,
    }, { objective: 'حالة إشراف غير معروفة لا تُحفظ' });
    const ownerRead = await request(port, 'GET', `/catalog/items/${itemId}`, { token: s.merchant });
    push('GET /catalog/items/:id', 'read-owner-active', { status: 200, statusName: 'active' }, { status: ownerRead.status, statusName: ownerRead.json && ownerRead.json.status }, { objective: 'المالك يقرأ منتجه النشط' });
    const publicRead = await request(port, 'GET', `/catalog/items/${itemId}`);
    push('GET /catalog/items/:id', 'read-public', { status: 200, price: 10 }, { status: publicRead.status, price: publicRead.json && publicRead.json.price }, { objective: 'المنتج النشط يُقرأ بلا جلسة' });
    await request(port, 'PATCH', `/admin/v2/catalog/${itemId}/moderate`, { token: s.mod, body: { status: 'inactive' } });
    const strangerHidden = await request(port, 'GET', `/catalog/items/${itemId}`);
    const ownerHidden = await request(port, 'GET', `/catalog/items/${itemId}`, { token: s.merchant });
    push('GET /catalog/items/:id', 'read-hidden', { status: 404 }, { status: strangerHidden.status }, { objective: 'المنتج الموقوف لا يظهر للغير' });
    push('GET /catalog/items/:id', 'read-owner-hidden', { status: 200 }, { status: ownerHidden.status }, { objective: 'المالك يرى منتجه الموقوف' });
    const buyerList = await request(port, 'GET', '/catalog/items', { token: s.buyer });
    const ownerList = await request(port, 'GET', `/catalog/items?sellerId=${encodeURIComponent(s.merchantId)}`, { token: s.merchant });
    const buyerSees = Array.isArray(buyerList.json) && buyerList.json.some((row) => row.id === itemId);
    const ownerSees = Array.isArray(ownerList.json) && ownerList.json.some((row) => row.id === itemId);
    push('GET /catalog/items', 'list-hides-inactive', { status: 200, visible: false }, { status: buyerList.status, visible: buyerSees }, { objective: 'القائمة العامة تخفي الموقوف' });
    push('GET /catalog/items', 'list-owner-inactive', { status: 200, visible: true }, { status: ownerList.status, visible: ownerSees }, { objective: 'البائع يرى منتجه الموقوف' });
    await request(port, 'PATCH', `/admin/v2/catalog/${itemId}/moderate`, { token: s.mod, body: { status: 'active' } });
    const supportModerate = await request(port, 'PATCH', `/admin/v2/catalog/${itemId}/moderate`, { token: s.support, body: { status: 'inactive' } });
    push('PATCH /admin/v2/catalog/:id/moderate', 'moderate-support', { status: 403 }, { status: supportModerate.status }, { objective: 'الدعم بلا صلاحية إشراف المنتجات' });
    const supportList = await request(port, 'GET', '/admin/v2/catalog', { token: s.support });
    const anonAdmin = await request(port, 'GET', '/admin/v2/catalog');
    push('GET /admin/v2/catalog', 'admin-catalog-support', { status: 200 }, { status: supportList.status }, { objective: 'الدعم يقرأ كتالوج الإدارة' });
    push('GET /admin/v2/catalog', 'admin-catalog-anon', { status: 401 }, { status: anonAdmin.status }, { objective: 'كتالوج الإدارة بلا جلسة إدارة مرفوض' });

    const strangerPatch = await request(port, 'PATCH', `/catalog/items/${itemId}`, { token: s.buyer, body: { price: 1, sellerId: s.buyer } });
    push('PATCH /catalog/items/:id', 'patch-stranger', { status: 403 }, { status: strangerPatch.status }, { objective: 'غير المالك لا يعدّل المنتج' });
    const priced = await request(port, 'PATCH', `/catalog/items/${itemId}`, { token: s.merchant, body: { price: 12, sellerId: 'intruder' } });
    push('PATCH /catalog/items/:id', 'patch-price', { status: 200, price: 12, sellerStays: true }, {
      status: priced.status,
      price: priced.json && priced.json.price,
      sellerStays: Boolean(priced.json && priced.json.sellerId === s.merchantId),
    }, { objective: 'المالك يغيّر السعر ولا يغيّر هوية البائع' });

    const cartAnon = await request(port, 'GET', '/cart');
    push('GET /cart', 'cart-anon', { status: 401 }, { status: cartAnon.status }, { objective: 'السلة بلا جلسة مرفوضة' });
    const added = await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 2, price: 1, unitPrice: 1 } });
    const line = added.json && added.json.items && added.json.items[0];
    push('POST /cart/items', 'add-ignores-price', { status: 200, qty: 2, price: 12 }, {
      status: added.status,
      qty: line && line.quantity,
      price: line && line.snapshot && line.snapshot.price,
    }, { objective: 'سعر السلة من الكتالوج لا من العميل' });
    const over = await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 20 } });
    push('POST /cart/items', 'add-over-stock', { status: 409 }, { status: over.status }, { objective: 'كمية أعلى من المتاح مرفوضة' });
    const replayAdd = await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 1, clientMutationId: 'b02-mut' } });
    const replayAgain = await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 1, clientMutationId: 'b02-mut' } });
    const mismatch = await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 2, clientMutationId: 'b02-mut' } });
    const afterReplay = replayAgain.json && replayAgain.json.items && replayAgain.json.items[0];
    push('POST /cart/items', 'add-replay', { status: 200, qty: (replayAdd.json && replayAdd.json.items && replayAdd.json.items[0] && replayAdd.json.items[0].quantity) }, {
      status: replayAgain.status,
      qty: afterReplay && afterReplay.quantity,
    }, { objective: 'إعادة مفتاح الإضافة لا تضاعف الكمية' });
    push('POST /cart/items', 'add-mismatch', { status: 409 }, { status: mismatch.status }, { objective: 'مفتاح الإضافة بمحتوى مختلف مرفوض' });
    const ownCart = await request(port, 'GET', '/cart', { token: s.buyer });
    push('GET /cart', 'cart-own', { status: 200, hasLine: true }, { status: ownCart.status, hasLine: Boolean(ownCart.json && ownCart.json.items && ownCart.json.items.length) }, { objective: 'المستخدم يقرأ سلته' });
    const qty = await request(port, 'PATCH', `/cart/items/${itemId}`, { token: s.buyer, body: { quantity: 1 } });
    push('PATCH /cart/items/:catalogItemId', 'cart-qty', { status: 200, qty: 1 }, { status: qty.status, qty: qty.json && qty.json.items && qty.json.items[0] && qty.json.items[0].quantity }, { objective: 'تحديث الكمية' });
    const qtyOver = await request(port, 'PATCH', `/cart/items/${itemId}`, { token: s.buyer, body: { quantity: 99 } });
    push('PATCH /cart/items/:catalogItemId', 'cart-qty-over', { status: 409 }, { status: qtyOver.status }, { objective: 'رفع الكمية فوق المخزون مرفوض' });
    const removed = await request(port, 'DELETE', `/cart/items/${itemId}`, { token: s.buyer });
    push('DELETE /cart/items/:catalogItemId', 'cart-remove-line', { status: 200, empty: true }, { status: removed.status, empty: Boolean(removed.json && Array.isArray(removed.json.items) && removed.json.items.length === 0) }, { objective: 'حذف سطر السلة' });
    await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 1 } });
    const cleared = await request(port, 'DELETE', '/cart', { token: s.buyer });
    push('DELETE /cart', 'cart-clear', { status: 200, empty: true }, { status: cleared.status, empty: Boolean(cleared.json && Array.isArray(cleared.json.items) && cleared.json.items.length === 0) }, { objective: 'تفريغ السلة' });
    const emptyCheckout = await request(port, 'POST', '/orders/checkout', { token: s.buyer, body: { paymentMethod: 'cash' } });
    push('POST /orders/checkout', 'checkout-empty', { status: 400 }, { status: emptyCheckout.status }, { objective: 'سلة فارغة لا تنشئ طلبًا' });
    await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 2 } });
    const card = await request(port, 'POST', '/orders/checkout', { token: s.buyer, body: { paymentMethod: 'card', total: 1 } });
    push('POST /orders/checkout', 'checkout-card', { status: 400 }, { status: card.status }, { objective: 'الدفع بالبطاقة غير متاح' });
    const bought = await request(port, 'POST', '/orders/checkout', {
      token: s.buyer,
      body: { paymentMethod: 'cash', total: 1, lines: [{ unitPrice: 1, quantity: 2 }], idempotencyKey: 'b02-json-once', shippingAddress: { city: 'الرياض' } },
    });
    const order = bought.json && bought.json.orders && bought.json.orders[0];
    push('POST /orders/checkout', 'checkout-total', { status: 201, total: 24, unit: 12 }, {
      status: bought.status,
      total: order && order.total,
      unit: order && order.lines && order.lines[0] && order.lines[0].unitPrice,
    }, { objective: 'الإجمالي من سعر الكتالوج والكمية' });
    const replayOrder = await request(port, 'POST', '/orders/checkout', { token: s.buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-json-once', shippingAddress: { city: 'الرياض' } } });
    const stockOnce = await request(port, 'GET', `/catalog/items/${itemId}`, { token: s.merchant });
    push('POST /orders/checkout', 'checkout-replay', { status: 200, same: true, stock: 2 }, {
      status: replayOrder.status,
      same: Boolean(replayOrder.json && replayOrder.json.replay && replayOrder.json.orders && replayOrder.json.orders[0] && replayOrder.json.orders[0].id === order.id),
      stock: stockOnce.json && stockOnce.json.stockQuantity,
    }, { objective: 'إعادة مفتاح الدفع لا تخصم المخزون مرة ثانية' });
    const mismatchKey = await request(port, 'POST', '/orders/checkout', { token: s.buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-json-once', shippingAddress: { city: 'جدة' } } });
    push('POST /orders/checkout', 'checkout-mismatch', { status: 409 }, { status: mismatchKey.status }, { objective: 'مفتاح الدفع بمحتوى مختلف مرفوض' });

    const party = await request(port, 'GET', `/orders/${order.id}`, { token: s.buyer });
    const strangerOrder = await request(port, 'GET', `/orders/${order.id}`, { token: s.other });
    push('GET /orders/:id', 'order-party', { status: 200, total: 24 }, { status: party.status, total: party.json && party.json.total }, { objective: 'طرف الطلب يقرأه' });
    push('GET /orders/:id', 'order-stranger', { status: 403 }, { status: strangerOrder.status }, { objective: 'غير الطرف لا يقرأ الطلب' });
    const ownOrders = await request(port, 'GET', '/orders', { token: s.buyer });
    const otherOrders = await request(port, 'GET', '/orders', { token: s.other });
    const otherFilter = await request(port, 'GET', `/orders?providerId=${encodeURIComponent(s.merchantId)}`, { token: s.buyer });
    push('GET /orders', 'orders-own', { status: 200, seen: true }, { status: ownOrders.status, seen: Array.isArray(ownOrders.json) && ownOrders.json.some((row) => row.id === order.id) }, { objective: 'المشتري يرى طلبه' });
    push('GET /orders', 'orders-stranger-empty', { status: 200, seen: false }, { status: otherOrders.status, seen: Array.isArray(otherOrders.json) && otherOrders.json.some((row) => row.id === order.id) }, { objective: 'قائمة الغير لا تحتوي الطلب' });
    push('GET /orders', 'orders-other-filter', { status: 403 }, { status: otherFilter.status }, { objective: 'تصفية طلبات بائع آخر مرفوضة' });

    const deliver = await request(port, 'PATCH', `/orders/${order.id}`, { token: s.buyer, body: { status: 'delivered', total: 1 } });
    const afterDeliver = await request(port, 'GET', `/orders/${order.id}`, { token: s.buyer });
    push('PATCH /orders/:id', 'order-buyer-deliver', { status: 400, total: 24, state: 'placed' }, { status: deliver.status, total: afterDeliver.json && afterDeliver.json.total, state: afterDeliver.json && afterDeliver.json.status }, { objective: 'المشتري لا يسلّم الطلب ولا يغيّر الإجمالي' });
    const strangerPatchOrder = await request(port, 'PATCH', `/orders/${order.id}`, { token: s.other, body: { status: 'cancelled' } });
    push('PATCH /orders/:id', 'order-stranger-patch', { status: 403 }, { status: strangerPatchOrder.status }, { objective: 'غير الطرف لا يعدّل الطلب' });
    const early = await request(port, 'PATCH', `/orders/${order.id}`, { token: s.merchant, body: { confirmCollection: true } });
    push('PATCH /orders/:id', 'order-collect-early', { status: 400 }, { status: early.status }, { objective: 'التحصيل قبل التسليم مرفوض' });
    const preparing = await request(port, 'PATCH', `/orders/${order.id}`, { token: s.merchant, body: { status: 'preparing' } });
    push('PATCH /orders/:id', 'order-seller-prepare', { status: 200, state: 'preparing' }, { status: preparing.status, state: preparing.json && preparing.json.status }, { objective: 'البائع ينقل الطلب إلى التجهيز' });
    const modOrders = await request(port, 'GET', '/admin/v2/orders', { token: s.mod });
    const supportOrders = await request(port, 'GET', '/admin/v2/orders', { token: s.support });
    push('GET /admin/v2/orders', 'admin-orders-moderator', { status: 403 }, { status: modOrders.status }, { objective: 'مشرف المحتوى بلا قراءة الطلبات' });
    push('GET /admin/v2/orders', 'admin-orders-support', { status: 200 }, { status: supportOrders.status }, { objective: 'الدعم يقرأ الطلبات' });
    const modWrite = await request(port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.mod, body: { status: 'cancelled' } });
    push('PATCH /admin/v2/orders/:id', 'admin-order-moderator', { status: 403 }, { status: modWrite.status }, { objective: 'مشرف المحتوى لا يعدّل الطلب' });
    const jump = await request(port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { status: 'delivered' } });
    push('PATCH /admin/v2/orders/:id', 'admin-order-jump', { status: 400 }, { status: jump.status }, { objective: 'قفز الحالة إلى التسليم مرفوض' });
    const noted = await request(port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { adminNote: 'ملاحظة فحص' } });
    push('PATCH /admin/v2/orders/:id', 'admin-order-note', { status: 200, note: 'ملاحظة فحص' }, { status: noted.status, note: noted.json && noted.json.adminNote }, { objective: 'ملاحظة الإدارة تُحفظ' });
    const editedNote = await request(port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { adminNote: 'ملاحظة معدّلة' } });
    push('PATCH /admin/v2/orders/:id', 'admin-order-note-edit', { status: 200, note: 'ملاحظة معدّلة' }, { status: editedNote.status, note: editedNote.json && editedNote.json.adminNote }, { objective: 'ملاحظة الإدارة تُعدَّل' });
    const clearedNote = await request(port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { adminNote: '' } });
    push('PATCH /admin/v2/orders/:id', 'admin-order-note-clear', { status: 200, note: '' }, { status: clearedNote.status, note: clearedNote.json ? clearedNote.json.adminNote : null }, { objective: 'مسح الملاحظة بنص فارغ يُحفظ' });

    const spare = await request(port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'احتياط', price: 5, stockQuantity: 1 } });
    const strangerDelete = await request(port, 'DELETE', `/catalog/items/${spare.json.id}`, { token: s.buyer });
    push('DELETE /catalog/items/:id', 'delete-stranger', { status: 403 }, { status: strangerDelete.status }, { objective: 'غير المالك لا يحذف المنتج' });
    const ownerDelete = await request(port, 'DELETE', `/catalog/items/${spare.json.id}`, { token: s.merchant });
    const afterDelete = await request(port, 'GET', `/catalog/items/${spare.json.id}`);
    push('DELETE /catalog/items/:id', 'delete-owner', { status: 200, gone: 404 }, { status: ownerDelete.status, gone: afterDelete.status }, { objective: 'المالك يحذف منتجه' });
    const supportDelete = await request(port, 'DELETE', `/admin/v2/catalog/${itemId}`, { token: s.support });
    push('DELETE /admin/v2/catalog/:id', 'admin-delete-support', { status: 403 }, { status: supportDelete.status }, { objective: 'الدعم لا يحذف منتجًا' });

    const scarce = await request(port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'قطعة واحدة', price: 7, stockQuantity: 1 } });
    const addA = await request(port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: scarce.json.id, quantity: 1 } });
    const addB = await request(port, 'POST', '/cart/items', { token: s.other, body: { catalogItemId: scarce.json.id, quantity: 1 } });
    const race = await Promise.all([
      request(port, 'POST', '/orders/checkout', { token: s.buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-race-a' } }),
      request(port, 'POST', '/orders/checkout', { token: s.other, body: { paymentMethod: 'cash', idempotencyKey: 'b02-race-b' } }),
    ]);
    const wins = race.filter((row) => row.status === 201).length;
    const scarceLeft = await request(port, 'GET', `/catalog/items/${scarce.json.id}`, { token: s.merchant });
    push('POST /orders/checkout', 'checkout-race', { added: 1, orders: 1, stock: 0 }, {
      added: [addA.status, addB.status].filter((code) => code === 200).length,
      orders: wins,
      stock: scarceLeft.json && scarceLeft.json.stockQuantity,
    }, { objective: 'قطعة واحدة لا تُباع لشخصين' });

    let fail = false;
    const fault = await boot({
      options: {
        beforePersist() {
          if (!fail) return;
          const err = new Error('forced');
          err.code = 'STORE_PERSIST_FAILED';
          throw err;
        },
      },
    });
    try {
      const faultSession = await session(fault);
      const faultItem = await request(fault.port, 'POST', '/catalog/items', { token: faultSession.merchant, body: { category: 'supplies', name: 'عطل', price: 9, stockQuantity: 3 } });
      await request(fault.port, 'POST', `/admin/v2/users/${faultSession.merchantId}/verify`, { token: faultSession.admin, body: { action: 'approve' } });
      const faultItem2 = faultItem.status === 201 ? faultItem : await request(fault.port, 'POST', '/catalog/items', { token: faultSession.merchant, body: { category: 'supplies', name: 'عطل', price: 9, stockQuantity: 3 } });
      await request(fault.port, 'POST', '/cart/items', { token: faultSession.buyer, body: { catalogItemId: faultItem2.json.id, quantity: 1 } });
      fail = true;
      const faultCheckout = await request(fault.port, 'POST', '/orders/checkout', { token: faultSession.buyer, body: { paymentMethod: 'cash' } });
      const faultOrders = await request(fault.port, 'GET', '/orders', { token: faultSession.buyer });
      const faultStock = await request(fault.port, 'GET', `/catalog/items/${faultItem2.json.id}`, { token: faultSession.merchant });
      push('POST /orders/checkout', 'checkout-fault', { status: 503, orders: 0, stock: 3 }, {
        status: faultCheckout.status,
        orders: Array.isArray(faultOrders.json) ? faultOrders.json.length : -1,
        stock: faultStock.json && faultStock.json.stockQuantity,
      }, { objective: 'فشل الحفظ لا يُبقي طلبًا ولا يخصم المخزون' });
    } finally {
      await fault.close();
      fs.rmSync(fault.dir, { recursive: true, force: true });
    }

    const money = await boot();
    try {
      const m = await session(money);
      await request(money.port, 'POST', `/admin/v2/users/${m.merchantId}/verify`, { token: m.admin, body: { action: 'approve' } });
      const huge = await request(money.port, 'POST', '/catalog/items', { token: m.merchant, body: { category: 'supplies', name: 'سعر هائل', price: 1e308, stockQuantity: 2 } });
      const tiny = await request(money.port, 'POST', '/catalog/items', { token: m.merchant, body: { category: 'supplies', name: 'سعر كسري', price: 0.004, stockQuantity: 2 } });
      const foreign = await request(money.port, 'POST', '/catalog/items', { token: m.merchant, body: { category: 'supplies', name: 'سعر أجنبي', price: 10, currency: 'USD', stockQuantity: 2 } });
      push('POST /catalog/items', 'create-price-overflow', { status: 400, code: 'PRICE_INVALID' }, { status: huge.status, code: huge.json && huge.json.code }, { objective: 'سعر 1e308 مرفوض قبل إنشاء المنتج' });
      push('POST /catalog/items', 'create-price-precision', { status: 400, code: 'PRICE_INVALID' }, { status: tiny.status, code: tiny.json && tiny.json.code }, { objective: 'سعر 0.004 مرفوض قبل إنشاء المنتج' });
      push('POST /catalog/items', 'create-currency', { status: 400, code: 'CURRENCY_UNSUPPORTED' }, { status: foreign.status, code: foreign.json && foreign.json.code }, { objective: 'عملة غير الريال مرفوضة عند الإنشاء' });
      const priced = await request(money.port, 'POST', '/catalog/items', { token: m.merchant, body: { category: 'supplies', name: 'سعر سليم', price: 10, stockQuantity: 2 } });
      const badPatch = await request(money.port, 'PATCH', `/catalog/items/${priced.json.id}`, { token: m.merchant, body: { price: 1e308 } });
      const tinyPatch = await request(money.port, 'PATCH', `/catalog/items/${priced.json.id}`, { token: m.merchant, body: { price: 0.004 } });
      const usdPatch = await request(money.port, 'PATCH', `/catalog/items/${priced.json.id}`, { token: m.merchant, body: { currency: 'USD' } });
      const keptPrice = await request(money.port, 'GET', `/catalog/items/${priced.json.id}`);
      push('PATCH /catalog/items/:id', 'patch-price-invalid', { overflow: 400, precision: 400, currency: 400, price: 10, currencyCode: 'SAR' }, {
        overflow: badPatch.status,
        precision: tinyPatch.status,
        currency: usdPatch.status,
        price: keptPrice.json && keptPrice.json.price,
        currencyCode: keptPrice.json && keptPrice.json.currency,
      }, { objective: 'تعديل السعر أو العملة غير الصالح لا يغيّر المنتج' });
      await request(money.port, 'POST', '/cart/items', { token: m.buyer, body: { catalogItemId: priced.json.id, quantity: 1 } });
      await money.close();
      const file = path.join(money.dir, 'store.json');
      const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
      stored.catalogItems[priced.json.id].price = 1e308;
      fs.writeFileSync(file, JSON.stringify(stored));
      const stale = await boot({ dataDir: money.dir });
      try {
        const buyer = await request(stale.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
        const merchant = await request(stale.port, 'POST', '/auth/login', { body: { email: `b02-merchant-${runId}@example.test`, password: USER_PASS } });
        const rejected = await request(stale.port, 'POST', '/orders/checkout', { token: buyer.json && buyer.json.idToken, body: { paymentMethod: 'cash' } });
        const orders = await request(stale.port, 'GET', '/orders', { token: buyer.json && buyer.json.idToken });
        const stock = await request(stale.port, 'GET', `/catalog/items/${priced.json.id}`, { token: merchant.json && merchant.json.idToken });
        push('POST /orders/checkout', 'checkout-stale-price', { status: 409, orders: 0, stock: 2 }, {
          status: rejected.status,
          orders: Array.isArray(orders.json) ? orders.json.length : -1,
          stock: stock.json && stock.json.stockQuantity,
        }, { objective: 'سعر قديم غير صالح يُرفض عند الشراء دون طلب ودون خصم' });
      } finally {
        await stale.close();
      }
      const disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      disk.catalogItems[priced.json.id].price = 10;
      disk.catalogItems[priced.json.id].currency = 'USD';
      fs.writeFileSync(file, JSON.stringify(disk));
      const relabel = await boot({ dataDir: money.dir });
      try {
        const buyer = await request(relabel.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
        const merchant = await request(relabel.port, 'POST', '/auth/login', { body: { email: `b02-merchant-${runId}@example.test`, password: USER_PASS } });
        const rejected = await request(relabel.port, 'POST', '/orders/checkout', { token: buyer.json && buyer.json.idToken, body: { paymentMethod: 'cash', currency: 'SAR' } });
        const orders = await request(relabel.port, 'GET', '/orders', { token: buyer.json && buyer.json.idToken });
        const stock = await request(relabel.port, 'GET', `/catalog/items/${priced.json.id}`, { token: merchant.json && merchant.json.idToken });
        push('POST /orders/checkout', 'checkout-stale-currency', { status: 409, orders: 0, stock: 2, currency: 'USD' }, {
          status: rejected.status,
          orders: Array.isArray(orders.json) ? orders.json.length : -1,
          stock: stock.json && stock.json.stockQuantity,
          currency: stock.json && stock.json.currency,
        }, { objective: 'منتج بالدولار لا يتحول إلى طلب بالريال بتغيير الرمز' });
      } finally {
        await relabel.close();
      }
    } finally {
      try { await money.close(); } catch (_) { /* already closed */ }
      fs.rmSync(money.dir, { recursive: true, force: true });
    }

    const totals = await boot();
    try {
      const t = await session(totals);
      await request(totals.port, 'POST', `/admin/v2/users/${t.merchantId}/verify`, { token: t.admin, body: { action: 'approve' } });
      const big = await request(totals.port, 'POST', '/catalog/items', { token: t.merchant, body: { category: 'supplies', name: 'كمية كبيرة', price: 6000000000, stockQuantity: 4 } });
      await request(totals.port, 'POST', '/cart/items', { token: t.buyer, body: { catalogItemId: big.json.id, quantity: 2 } });
      const qtyKey = 'b02-total-qty';
      const qtyFirst = await request(totals.port, 'POST', '/orders/checkout', { token: t.buyer, body: { paymentMethod: 'cash', idempotencyKey: qtyKey } });
      const qtyRetry = await request(totals.port, 'POST', '/orders/checkout', { token: t.buyer, body: { paymentMethod: 'cash', idempotencyKey: qtyKey } });
      const qtyCart = await request(totals.port, 'GET', '/cart', { token: t.buyer });
      const qtyOrders = await request(totals.port, 'GET', '/orders', { token: t.buyer });
      const qtyStock = await request(totals.port, 'GET', `/catalog/items/${big.json.id}`, { token: t.merchant });
      const qtyNotes = await request(totals.port, 'GET', '/messages', { token: t.merchant });
      const qtyLine = qtyCart.json && Array.isArray(qtyCart.json.items) ? qtyCart.json.items.find((line) => line.catalogItemId === big.json.id) : null;
      const qtyNoticeCount = Array.isArray(qtyNotes.json) ? qtyNotes.json.filter((row) => row.meta && row.meta.type === 'order').length : -1;
      push('POST /orders/checkout', 'checkout-total-qty', {
        status: 400, code: 'ORDER_TOTAL_INVALID', retry: 400, orders: 0, stock: 4, cart: 1, qty: 2, notices: 0,
      }, {
        status: qtyFirst.status,
        code: qtyFirst.json && qtyFirst.json.code,
        retry: qtyRetry.status,
        orders: Array.isArray(qtyOrders.json) ? qtyOrders.json.length : -1,
        stock: qtyStock.json && qtyStock.json.stockQuantity,
        cart: qtyCart.json && Array.isArray(qtyCart.json.items) ? qtyCart.json.items.length : -1,
        qty: qtyLine && qtyLine.quantity,
        notices: qtyNoticeCount,
      }, { objective: 'سعر 6000000000 بكمية 2 يُرفض دون طلب أو خصم أو تفريغ أو إشعار أو استهلاك المفتاح' });

      const twinA = await request(totals.port, 'POST', '/catalog/items', { token: t.merchant, body: { category: 'supplies', name: 'مجموع أ', price: 6000000000, stockQuantity: 2 } });
      const twinB = await request(totals.port, 'POST', '/catalog/items', { token: t.merchant, body: { category: 'supplies', name: 'مجموع ب', price: 6000000000, stockQuantity: 2 } });
      await request(totals.port, 'POST', '/cart/items', { token: t.other, body: { catalogItemId: twinA.json.id, quantity: 1 } });
      await request(totals.port, 'POST', '/cart/items', { token: t.other, body: { catalogItemId: twinB.json.id, quantity: 1 } });
      const summed = await request(totals.port, 'POST', '/orders/checkout', { token: t.other, body: { paymentMethod: 'cash', idempotencyKey: 'b02-total-sum' } });
      const sumCart = await request(totals.port, 'GET', '/cart', { token: t.other });
      const sumOrders = await request(totals.port, 'GET', '/orders', { token: t.other });
      const sumStockA = await request(totals.port, 'GET', `/catalog/items/${twinA.json.id}`, { token: t.merchant });
      const sumStockB = await request(totals.port, 'GET', `/catalog/items/${twinB.json.id}`, { token: t.merchant });
      const sumNotes = await request(totals.port, 'GET', '/messages', { token: t.merchant });
      push('POST /orders/checkout', 'checkout-total-sum', {
        status: 400, code: 'ORDER_TOTAL_INVALID', orders: 0, stockA: 2, stockB: 2, cart: 2, notices: 0,
      }, {
        status: summed.status,
        code: summed.json && summed.json.code,
        orders: Array.isArray(sumOrders.json) ? sumOrders.json.length : -1,
        stockA: sumStockA.json && sumStockA.json.stockQuantity,
        stockB: sumStockB.json && sumStockB.json.stockQuantity,
        cart: sumCart.json && Array.isArray(sumCart.json.items) ? sumCart.json.items.length : -1,
        notices: Array.isArray(sumNotes.json) ? sumNotes.json.filter((row) => row.meta && row.meta.type === 'order').length : -1,
      }, { objective: 'صنفان بسعر 6000000000 للبائع نفسه يُرفض مجموعهما دون تغيير البيانات' });

      const repaired = await request(totals.port, 'PATCH', `/catalog/items/${big.json.id}`, { token: t.merchant, body: { price: 10 } });
      const retried = await request(totals.port, 'POST', '/orders/checkout', { token: t.buyer, body: { paymentMethod: 'cash', idempotencyKey: qtyKey } });
      const retryOrder = retried.json && retried.json.orders && retried.json.orders[0];
      const retryCart = await request(totals.port, 'GET', '/cart', { token: t.buyer });
      const retryStock = await request(totals.port, 'GET', `/catalog/items/${big.json.id}`, { token: t.merchant });
      push('POST /orders/checkout', 'checkout-total-retry', {
        patched: 200, status: 201, total: 20, orders: 1, stock: 2, cart: 0,
      }, {
        patched: repaired.status,
        status: retried.status,
        total: retryOrder && retryOrder.total,
        orders: retried.json && Array.isArray(retried.json.orders) ? retried.json.orders.length : -1,
        stock: retryStock.json && retryStock.json.stockQuantity,
        cart: retryCart.json && Array.isArray(retryCart.json.items) ? retryCart.json.items.length : -1,
      }, { objective: 'إعادة المحاولة بالمفتاح نفسه بعد تصحيح السعر تنشئ الطلب' });

      const centsItem = await request(totals.port, 'POST', '/catalog/items', { token: t.merchant, body: { category: 'supplies', name: 'هللات', price: 0.1, stockQuantity: 4 } });
      await request(totals.port, 'POST', '/cart/items', { token: t.buyer, body: { catalogItemId: centsItem.json.id, quantity: 3 } });
      const cents = await request(totals.port, 'POST', '/orders/checkout', { token: t.buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-total-cents' } });
      const centsOrder = cents.json && cents.json.orders && cents.json.orders[0];
      const centsStock = await request(totals.port, 'GET', `/catalog/items/${centsItem.json.id}`, { token: t.merchant });
      push('POST /orders/checkout', 'checkout-total-cents', { status: 201, total: 0.3, exact: true, stock: 1 }, {
        status: cents.status,
        total: centsOrder && centsOrder.total,
        exact: Boolean(centsOrder && centsOrder.total === 0.3),
        stock: centsStock.json && centsStock.json.stockQuantity,
      }, { objective: '0.10 مضروبًا في 3 يساوي 0.30 بحساب الوحدات الصغرى' });

      const capItem = await request(totals.port, 'POST', '/catalog/items', { token: t.merchant, body: { category: 'supplies', name: 'سقف', price: 9999999999.99, stockQuantity: 1 } });
      await request(totals.port, 'POST', '/cart/items', { token: t.buyer, body: { catalogItemId: capItem.json.id, quantity: 1 } });
      const capped = await request(totals.port, 'POST', '/orders/checkout', { token: t.buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-total-limit' } });
      const capOrder = capped.json && capped.json.orders && capped.json.orders[0];
      const capStock = await request(totals.port, 'GET', `/catalog/items/${capItem.json.id}`, { token: t.merchant });
      push('POST /orders/checkout', 'checkout-total-limit', { status: 201, total: 9999999999.99, stock: 0 }, {
        status: capped.status,
        total: capOrder && capOrder.total,
        stock: capStock.json && capStock.json.stockQuantity,
      }, { objective: 'إجمالي يساوي سقف NUMERIC(12,2) يُقبل' });
    } finally {
      try { await totals.close(); } catch (_) { /* already closed */ }
      fs.rmSync(totals.dir, { recursive: true, force: true });
    }

    const staleQty = await boot();
    try {
      const q = await session(staleQty);
      await request(staleQty.port, 'POST', `/admin/v2/users/${q.merchantId}/verify`, { token: q.admin, body: { action: 'approve' } });
      const capped = await request(staleQty.port, 'POST', '/catalog/items', { token: q.merchant, body: { category: 'supplies', name: 'كمية قديمة', price: 9999999999.99, stockQuantity: 2 } });
      await request(staleQty.port, 'POST', '/cart/items', { token: q.buyer, body: { catalogItemId: capped.json.id, quantity: 1 } });
      await staleQty.close();
      const staleFile = path.join(staleQty.dir, 'store.json');
      const staleData = JSON.parse(fs.readFileSync(staleFile, 'utf8'));
      staleData.carts[q.buyerId].items[0].quantity = 1000000000000;
      fs.writeFileSync(staleFile, JSON.stringify(staleData));
      const reloaded = await boot({ dataDir: staleQty.dir });
      try {
        const buyer = await request(reloaded.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
        const merchant = await request(reloaded.port, 'POST', '/auth/login', { body: { email: `b02-merchant-${runId}@example.test`, password: USER_PASS } });
        const buyerToken = buyer.json && buyer.json.idToken;
        const merchantToken = merchant.json && merchant.json.idToken;
        const rejected = await request(reloaded.port, 'POST', '/orders/checkout', { token: buyerToken, body: { paymentMethod: 'cash', idempotencyKey: 'b02-total-stale-qty' } });
        const second = await request(reloaded.port, 'POST', '/orders/checkout', { token: buyerToken, body: { paymentMethod: 'cash', idempotencyKey: 'b02-total-stale-qty' } });
        const orders = await request(reloaded.port, 'GET', '/orders', { token: buyerToken });
        const stock = await request(reloaded.port, 'GET', `/catalog/items/${capped.json.id}`, { token: merchantToken });
        const cart = await request(reloaded.port, 'GET', '/cart', { token: buyerToken });
        const notes = await request(reloaded.port, 'GET', '/messages', { token: merchantToken });
        const line = cart.json && Array.isArray(cart.json.items) ? cart.json.items[0] : null;
        push('POST /orders/checkout', 'checkout-total-stale-qty', {
          status: 400, code: 'ORDER_TOTAL_INVALID', retry: 400, orders: 0, stock: 2, qty: 1000000000000, notices: 0,
        }, {
          status: rejected.status,
          code: rejected.json && rejected.json.code,
          retry: second.status,
          orders: Array.isArray(orders.json) ? orders.json.length : -1,
          stock: stock.json && stock.json.stockQuantity,
          qty: line && line.quantity,
          notices: Array.isArray(notes.json) ? notes.json.filter((row) => row.meta && row.meta.type === 'order').length : -1,
        }, { objective: 'سلة قديمة بكمية 1000000000000 وسعر السقف تُرفض دون تغيير' });
      } finally {
        await reloaded.close();
      }
    } finally {
      try { await staleQty.close(); } catch (_) { /* already closed */ }
      fs.rmSync(staleQty.dir, { recursive: true, force: true });
    }

    await jsonApp.close();
    const restarted = await boot({ dataDir: jsonApp.dir });
    try {
      const again = await request(restarted.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
      const token = again.json && again.json.idToken;
      const kept = await request(restarted.port, 'GET', `/orders/${order.id}`, { token });
      const keptNote = await request(restarted.port, 'POST', '/admin/v2/auth/login', { body: { email: 'b02-support@example.test', password: ADMIN_PASS } });
      const noteRead = await request(restarted.port, 'GET', '/admin/v2/orders', { token: keptNote.json && keptNote.json.token });
      const found = noteRead.json && noteRead.json.items ? noteRead.json.items.find((row) => row.id === order.id) : (Array.isArray(noteRead.json) ? noteRead.json.find((row) => row.id === order.id) : null);
      push('GET /orders/:id', 'order-restart', { status: 200, total: 24 }, { status: kept.status, total: kept.json && kept.json.total }, { objective: 'الطلب يبقى بعد إعادة التشغيل' });
      push('PATCH /admin/v2/orders/:id', 'admin-order-note-restart', { note: '' }, { note: found ? found.adminNote : null }, { objective: 'الملاحظة الفارغة تبقى بعد إعادة التشغيل' });
    } finally {
      await restarted.close();
    }
  } finally {
    fs.rmSync(jsonApp.dir, { recursive: true, force: true });
  }

  let pgBlocked = '';
  try {
    const { Client } = require('pg');
    const probe = new Client({ connectionString: PG_URL });
    await probe.connect();
    await probe.end();
  } catch (err) {
    pgBlocked = err && err.code ? err.code : 'pg-unavailable';
  }

  if (pgBlocked) {
    for (const [routeId, scenarioId, objective] of REQUIRED_PG_SCENARIOS) {
      push(routeId, scenarioId, { ran: false }, { ran: false }, {
        storage: 'PostgreSQL',
        blocked: true,
        note: `متعذر: الاتصال بقاعدة الاختبار المعزولة لم ينجح (${pgBlocked}). هذا نقص بيئة وليس نجاحًا.`,
        objective,
      });
    }
  } else {
    const pgApp = await boot({ options: { commerceDatabaseUrl: PG_URL } });
    const pgDir = pgApp.dir;
    try {
      const s = await session(pgApp);
      await request(pgApp.port, 'POST', `/admin/v2/users/${s.merchantId}/verify`, { token: s.admin, body: { action: 'approve' } });
      const created = await request(pgApp.port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'حبل قاعدة', price: 11, stockQuantity: 5, sellerId: 'intruder' } });
      push('POST /catalog/items', 'create-ok-pg', { status: 201, ownSeller: true }, { status: created.status, ownSeller: Boolean(created.json && created.json.sellerId === s.merchantId) }, { storage: 'PostgreSQL', objective: 'إنشاء المنتج على PostgreSQL' });
      const hugePg = await request(pgApp.port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'هائل', price: 1e308, stockQuantity: 2 } });
      const tinyPg = await request(pgApp.port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'كسري', price: 0.004, stockQuantity: 2 } });
      const usdPg = await request(pgApp.port, 'POST', '/catalog/items', { token: s.merchant, body: { category: 'supplies', name: 'دولار', price: 11, currency: 'USD', stockQuantity: 2 } });
      push('POST /catalog/items', 'create-price-overflow-pg', { status: 400, code: 'PRICE_INVALID' }, { status: hugePg.status, code: hugePg.json && hugePg.json.code }, { storage: 'PostgreSQL', objective: 'سعر 1e308 مرفوض على PostgreSQL قبل الإدراج' });
      push('POST /catalog/items', 'create-price-precision-pg', { status: 400, code: 'PRICE_INVALID' }, { status: tinyPg.status, code: tinyPg.json && tinyPg.json.code }, { storage: 'PostgreSQL', objective: 'سعر 0.004 مرفوض على PostgreSQL قبل الإدراج' });
      push('POST /catalog/items', 'create-currency-pg', { status: 400, code: 'CURRENCY_UNSUPPORTED' }, { status: usdPg.status, code: usdPg.json && usdPg.json.code }, { storage: 'PostgreSQL', objective: 'عملة غير الريال مرفوضة على PostgreSQL' });
      const itemId = created.json.id;
      const bad = await request(pgApp.port, 'PATCH', `/admin/v2/catalog/${itemId}/moderate`, { token: s.mod, body: { status: 'paused' } });
      const still = await request(pgApp.port, 'GET', `/catalog/items/${itemId}`);
      push('PATCH /admin/v2/catalog/:id/moderate', 'moderate-bad-status-pg', { status: 400, remains: 'active' }, { status: bad.status, remains: still.json && still.json.status }, { storage: 'PostgreSQL', objective: 'حالة الإشراف غير المعروفة مرفوضة على PostgreSQL' });
      await request(pgApp.port, 'POST', '/cart/items', { token: s.buyer, body: { catalogItemId: itemId, quantity: 2, price: 1 } });
      const bought = await request(pgApp.port, 'POST', '/orders/checkout', { token: s.buyer, body: { paymentMethod: 'cash', total: 1, idempotencyKey: 'b02-pg-once', shippingAddress: { city: 'الرياض' } } });
      const order = bought.json && bought.json.orders && bought.json.orders[0];
      push('POST /orders/checkout', 'checkout-total-pg', { status: 201, total: 22 }, { status: bought.status, total: order && order.total }, { storage: 'PostgreSQL', objective: 'الإجمالي على PostgreSQL من سعر الكتالوج' });
      const noted = await request(pgApp.port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { adminNote: 'ملاحظة قاعدة' } });
      const editedPg = await request(pgApp.port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { adminNote: 'ملاحظة قاعدة معدّلة' } });
      const clearedPg = await request(pgApp.port, 'PATCH', `/admin/v2/orders/${order.id}`, { token: s.support, body: { adminNote: '' } });
      push('PATCH /admin/v2/orders/:id', 'admin-order-note-pg', { status: 200, note: 'ملاحظة قاعدة' }, { status: noted.status, note: noted.json && noted.json.adminNote }, { storage: 'PostgreSQL', objective: 'ملاحظة الإدارة تُكتب في PostgreSQL' });
      push('PATCH /admin/v2/orders/:id', 'admin-order-note-edit-pg', { status: 200, note: 'ملاحظة قاعدة معدّلة' }, { status: editedPg.status, note: editedPg.json && editedPg.json.adminNote }, { storage: 'PostgreSQL', objective: 'تعديل الملاحظة على PostgreSQL' });
      push('PATCH /admin/v2/orders/:id', 'admin-order-note-clear-pg', { status: 200, note: '' }, { status: clearedPg.status, note: clearedPg.json ? clearedPg.json.adminNote : null }, { storage: 'PostgreSQL', objective: 'مسح الملاحظة بنص فارغ على PostgreSQL' });
      await pgApp.close();
      const again = await boot({ dataDir: pgDir, options: { commerceDatabaseUrl: PG_URL } });
      try {
        const login = await request(again.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
        const kept = await request(again.port, 'GET', `/orders/${order.id}`, { token: login.json && login.json.idToken });
        push('GET /orders/:id', 'order-restart-pg', { status: 200, total: 22, note: '' }, { status: kept.status, total: kept.json && kept.json.total, note: kept.json ? kept.json.adminNote : null }, { storage: 'PostgreSQL', objective: 'الطلب والملاحظة الفارغة يبقيان بعد إعادة التشغيل' });
      } finally {
        await again.close();
      }
      const fault = await boot({ dataDir: pgDir, options: { commerceDatabaseUrl: PG_URL, commerceFault: 'checkout-before-commit' } });
      try {
        const login = await request(fault.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
        const merchantLogin = await request(fault.port, 'POST', '/auth/login', { body: { email: `b02-merchant-${runId}@example.test`, password: USER_PASS } });
        const merchantToken = merchantLogin.json && merchantLogin.json.idToken;
        const buyerToken = login.json && login.json.idToken;
        const extraItem = await request(fault.port, 'POST', '/catalog/items', { token: merchantToken, body: { category: 'supplies', name: 'عطل قاعدة', price: 4, stockQuantity: 3 } });
        await request(fault.port, 'POST', '/cart/items', { token: buyerToken, body: { catalogItemId: extraItem.json.id, quantity: 1 } });
        const failed = await request(fault.port, 'POST', '/orders/checkout', { token: buyerToken, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-fault' } });
        const stock = await request(fault.port, 'GET', `/catalog/items/${extraItem.json.id}`, { token: merchantToken });
        push('POST /orders/checkout', 'checkout-fault-pg', { status: 503, stock: 3 }, { status: failed.status, stock: stock.json && stock.json.stockQuantity }, { storage: 'PostgreSQL', objective: 'فشل حفظ الطلب على PostgreSQL يرجع المخزون' });
      } finally {
        await fault.close();
      }
      const extra = await boot({ dataDir: pgDir, options: { commerceDatabaseUrl: PG_URL } });
      try {
        const buyerLogin = await request(extra.port, 'POST', '/auth/login', { body: { email: `b02-buyer-${runId}@example.test`, password: USER_PASS } });
        const otherLogin = await request(extra.port, 'POST', '/auth/login', { body: { email: `b02-other-${runId}@example.test`, password: USER_PASS } });
        const merchantLogin = await request(extra.port, 'POST', '/auth/login', { body: { email: `b02-merchant-${runId}@example.test`, password: USER_PASS } });
        const buyer = buyerLogin.json && buyerLogin.json.idToken;
        const other = otherLogin.json && otherLogin.json.idToken;
        const merchant = merchantLogin.json && merchantLogin.json.idToken;
        const isolated = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'عزل سلة', price: 6, stockQuantity: 4 } });
        const added = await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: isolated.json.id, quantity: 1 } });
        const foreignCart = await request(extra.port, 'GET', '/cart', { token: other });
        const ownCart = await request(extra.port, 'GET', '/cart', { token: buyer });
        const ownHas = Array.isArray(ownCart.json && ownCart.json.items) && ownCart.json.items.some((line) => line.catalogItemId === isolated.json.id);
        const otherHas = Array.isArray(foreignCart.json && foreignCart.json.items) && foreignCart.json.items.some((line) => line.catalogItemId === isolated.json.id);
        push('GET /cart', 'cart-isolation-pg', { status: 200, own: true, other: false }, { status: foreignCart.status, own: ownHas, other: otherHas, add: added.status }, { storage: 'PostgreSQL', objective: 'سلة المستخدم لا تظهر لمستخدم آخر' });
        const qty = await request(extra.port, 'PATCH', `/cart/items/${isolated.json.id}`, { token: buyer, body: { quantity: 2 } });
        const qtyNow = qty.json && Array.isArray(qty.json.items) ? qty.json.items.find((line) => line.catalogItemId === isolated.json.id) : null;
        push('PATCH /cart/items/:catalogItemId', 'cart-qty-pg', { status: 200, quantity: 2 }, { status: qty.status, quantity: qtyNow && qtyNow.quantity }, { storage: 'PostgreSQL', objective: 'تعديل كمية السلة على PostgreSQL' });
        const cleared = await request(extra.port, 'DELETE', '/cart', { token: buyer });
        const empty = await request(extra.port, 'GET', '/cart', { token: buyer });
        push('DELETE /cart', 'cart-clear-pg', { status: 200, items: 0 }, { status: cleared.status, items: empty.json && Array.isArray(empty.json.items) ? empty.json.items.length : -1 }, { storage: 'PostgreSQL', objective: 'تفريغ السلة على PostgreSQL' });

        const cycleItem = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'دورة طلب', price: 8, stockQuantity: 3 } });
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: cycleItem.json.id, quantity: 1 } });
        const firstBuy = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-replay', shippingAddress: { city: 'جدة' } } });
        const replay = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-replay', shippingAddress: { city: 'جدة' } } });
        const firstId = firstBuy.json && firstBuy.json.orders && firstBuy.json.orders[0] && firstBuy.json.orders[0].id;
        const replayId = replay.json && replay.json.orders && replay.json.orders[0] && replay.json.orders[0].id;
        const afterReplay = await request(extra.port, 'GET', `/catalog/items/${cycleItem.json.id}`, { token: merchant });
        push('POST /orders/checkout', 'checkout-idempotent-pg', { first: 201, replay: 200, same: true, stock: 2 }, {
          first: firstBuy.status,
          replay: replay.status,
          same: Boolean(firstId && firstId === replayId),
          stock: afterReplay.json && afterReplay.json.stockQuantity,
        }, { storage: 'PostgreSQL', objective: 'تكرار الشراء بنفس المفتاح يعيد الطلب نفسه دون خصم ثان' });
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: cycleItem.json.id, quantity: 1 } });
        const mismatch = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-replay', shippingAddress: { city: 'الدمام' } } });
        const afterMismatch = await request(extra.port, 'GET', `/catalog/items/${cycleItem.json.id}`, { token: merchant });
        push('POST /orders/checkout', 'checkout-idempotent-mismatch-pg', { status: 409, stock: 2 }, { status: mismatch.status, stock: afterMismatch.json && afterMismatch.json.stockQuantity }, { storage: 'PostgreSQL', objective: 'تعارض محتوى المفتاح لا ينشئ طلبًا ولا يخصم' });
        const fresh = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-cancel', shippingAddress: { city: 'جدة' } } });
        const cancelOrder = fresh.json && fresh.json.orders && fresh.json.orders[0];
        const cancelled = await request(extra.port, 'PATCH', `/orders/${cancelOrder && cancelOrder.id}`, { token: buyer, body: { status: 'cancelled' } });
        const restored = await request(extra.port, 'GET', `/catalog/items/${cycleItem.json.id}`, { token: merchant });
        push('PATCH /orders/:id', 'order-cancel-restore-pg', { status: 200, state: 'cancelled', stock: 2 }, { status: cancelled.status, state: cancelled.json && cancelled.json.status, stock: restored.json && restored.json.stockQuantity }, { storage: 'PostgreSQL', objective: 'إلغاء الطلب من المشتري يستعيد المخزون' });

        const last = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'آخر قطعة', price: 9, stockQuantity: 2 } });
        const addLeft = await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: last.json.id, quantity: 1 } });
        const addRight = await request(extra.port, 'POST', '/cart/items', { token: other, body: { catalogItemId: last.json.id, quantity: 1 } });
        const { Client } = require('pg');
        const client = new Client({ connectionString: PG_URL });
        await client.connect();
        await client.query(
          `UPDATE commerce_catalog_items
             SET stock_quantity = 1,
                 payload = jsonb_set(jsonb_set(payload, '{stockQuantity}', '1'), '{stockHolds}', '{}'::jsonb)
           WHERE id = $1`,
          [last.json.id],
        );
        await client.end();
        const [left, right] = await Promise.all([
          request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-race-left' } }),
          request(extra.port, 'POST', '/orders/checkout', { token: other, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-race-right' } }),
        ]);
        const statuses = [left.status, right.status].sort((a, b) => a - b);
        const leftOrders = await request(extra.port, 'GET', '/orders', { token: buyer });
        const rightOrders = await request(extra.port, 'GET', '/orders', { token: other });
        const won = [...(Array.isArray(leftOrders.json) ? leftOrders.json : []), ...(Array.isArray(rightOrders.json) ? rightOrders.json : [])]
          .filter((row) => Array.isArray(row.lines) && row.lines.some((line) => line.catalogItemId === last.json.id) && row.status !== 'cancelled');
        const endStock = await request(extra.port, 'GET', `/catalog/items/${last.json.id}`, { token: merchant });
        const { Client: StockClient } = require('pg');
        const stockClient = new StockClient({ connectionString: PG_URL });
        await stockClient.connect();
        const stockRow = await stockClient.query('SELECT stock_quantity FROM commerce_catalog_items WHERE id = $1', [last.json.id]);
        await stockClient.end();
        const dbStock = stockRow.rows[0] ? Number(stockRow.rows[0].stock_quantity) : null;
        push('POST /orders/checkout', 'checkout-last-unit-pg', {
          adds: [200, 200],
          statuses: [201, 409],
          orders: 1,
          stock: 0,
          negative: false,
        }, {
          adds: [addLeft.status, addRight.status],
          statuses,
          orders: won.length,
          stock: dbStock,
          negative: dbStock != null && dbStock < 0,
          visible: endStock.json && endStock.json.stockQuantity,
        }, { storage: 'PostgreSQL', objective: 'شراءان متزامنان لآخر قطعة من سلتين: طلب واحد وخصم واحد' });

        const usdItem = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'عملة قديمة', price: 12, stockQuantity: 2 } });
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: usdItem.json.id, quantity: 1 } });
        const usdClient = new Client({ connectionString: PG_URL });
        await usdClient.connect();
        await usdClient.query(
          `UPDATE commerce_catalog_items SET payload = jsonb_set(payload, '{currency}', '"USD"') WHERE id = $1`,
          [usdItem.json.id],
        );
        await usdClient.end();
        const usdBuy = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', currency: 'SAR', idempotencyKey: 'b02-pg-usd' } });
        const usdOrders = await request(extra.port, 'GET', '/orders', { token: buyer });
        const usdWon = (Array.isArray(usdOrders.json) ? usdOrders.json : []).filter((row) => Array.isArray(row.lines) && row.lines.some((line) => line.catalogItemId === usdItem.json.id));
        const usdStock = await request(extra.port, 'GET', `/catalog/items/${usdItem.json.id}`, { token: merchant });
        push('POST /orders/checkout', 'checkout-stale-currency-pg', { status: 409, orders: 0, stock: 2, currency: 'USD' }, {
          status: usdBuy.status,
          orders: usdWon.length,
          stock: usdStock.json && usdStock.json.stockQuantity,
          currency: usdStock.json && usdStock.json.currency,
        }, { storage: 'PostgreSQL', objective: 'عملة قديمة غير مدعومة تُرفض عند الشراء دون تحويلها إلى ريال' });

        async function pgCount(sql, params) {
          const counter = new Client({ connectionString: PG_URL });
          await counter.connect();
          try {
            const found = await counter.query(sql, params);
            return found.rows[0];
          } finally {
            await counter.end();
          }
        }
        await request(extra.port, 'DELETE', '/cart', { token: buyer });
        await request(extra.port, 'DELETE', '/cart', { token: other });
        const bigPg = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'كمية قاعدة', price: 6000000000, stockQuantity: 4 } });
        const sellerId = bigPg.json && bigPg.json.sellerId;
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: bigPg.json.id, quantity: 2 } });
        const qtyKey = 'b02-pg-total-qty';
        const beforeNotes = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE payload->>\'userId\' = $1', [sellerId]);
        const qtyFirst = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: qtyKey } });
        const qtyRetry = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: qtyKey } });
        const qtyCart = await request(extra.port, 'GET', '/cart', { token: buyer });
        const qtyOrders = await request(extra.port, 'GET', '/orders', { token: buyer });
        const qtyStock = await request(extra.port, 'GET', `/catalog/items/${bigPg.json.id}`, { token: merchant });
        const afterNotes = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE payload->>\'userId\' = $1', [sellerId]);
        const qtyAttempts = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_checkout_attempts WHERE idempotency_key = $1', [qtyKey]);
        const qtyLine = qtyCart.json && Array.isArray(qtyCart.json.items) ? qtyCart.json.items.find((line) => line.catalogItemId === bigPg.json.id) : null;
        const qtyOrderHits = (Array.isArray(qtyOrders.json) ? qtyOrders.json : []).filter((row) => Array.isArray(row.lines) && row.lines.some((line) => line.catalogItemId === bigPg.json.id));
        push('POST /orders/checkout', 'checkout-total-qty-pg', {
          status: 400, code: 'ORDER_TOTAL_INVALID', retry: 400, orders: 0, stock: 4, cart: 1, qty: 2, notices: 0, attempts: 0,
        }, {
          status: qtyFirst.status,
          code: qtyFirst.json && qtyFirst.json.code,
          retry: qtyRetry.status,
          orders: qtyOrderHits.length,
          stock: qtyStock.json && qtyStock.json.stockQuantity,
          cart: qtyCart.json && Array.isArray(qtyCart.json.items) ? qtyCart.json.items.length : -1,
          qty: qtyLine && qtyLine.quantity,
          notices: Number(afterNotes.n) - Number(beforeNotes.n),
          attempts: Number(qtyAttempts.n),
        }, { storage: 'PostgreSQL', objective: 'سعر 6000000000 بكمية 2 يُرفض على PostgreSQL دون أثر' });

        const twinA = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'مجموع أ', price: 6000000000, stockQuantity: 2 } });
        const twinB = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'مجموع ب', price: 6000000000, stockQuantity: 2 } });
        await request(extra.port, 'POST', '/cart/items', { token: other, body: { catalogItemId: twinA.json.id, quantity: 1 } });
        await request(extra.port, 'POST', '/cart/items', { token: other, body: { catalogItemId: twinB.json.id, quantity: 1 } });
        const beforeSum = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE payload->>\'userId\' = $1', [sellerId]);
        const summed = await request(extra.port, 'POST', '/orders/checkout', { token: other, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-total-sum' } });
        const sumCart = await request(extra.port, 'GET', '/cart', { token: other });
        const sumOrders = await request(extra.port, 'GET', '/orders', { token: other });
        const sumStockA = await request(extra.port, 'GET', `/catalog/items/${twinA.json.id}`, { token: merchant });
        const sumStockB = await request(extra.port, 'GET', `/catalog/items/${twinB.json.id}`, { token: merchant });
        const afterSum = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE payload->>\'userId\' = $1', [sellerId]);
        const sumAttempts = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_checkout_attempts WHERE idempotency_key = $1', ['b02-pg-total-sum']);
        const sumHits = (Array.isArray(sumOrders.json) ? sumOrders.json : []).filter((row) => Array.isArray(row.lines) && row.lines.some((line) => line.catalogItemId === twinA.json.id || line.catalogItemId === twinB.json.id));
        push('POST /orders/checkout', 'checkout-total-sum-pg', {
          status: 400, code: 'ORDER_TOTAL_INVALID', orders: 0, stockA: 2, stockB: 2, cart: 2, notices: 0, attempts: 0,
        }, {
          status: summed.status,
          code: summed.json && summed.json.code,
          orders: sumHits.length,
          stockA: sumStockA.json && sumStockA.json.stockQuantity,
          stockB: sumStockB.json && sumStockB.json.stockQuantity,
          cart: sumCart.json && Array.isArray(sumCart.json.items) ? sumCart.json.items.length : -1,
          notices: Number(afterSum.n) - Number(beforeSum.n),
          attempts: Number(sumAttempts.n),
        }, { storage: 'PostgreSQL', objective: 'صنفان بسعر 6000000000 للبائع نفسه يُرفض مجموعهما على PostgreSQL' });

        const repaired = await request(extra.port, 'PATCH', `/catalog/items/${bigPg.json.id}`, { token: merchant, body: { price: 10 } });
        const retried = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: qtyKey } });
        const retryOrder = retried.json && retried.json.orders && retried.json.orders[0];
        const retryCart = await request(extra.port, 'GET', '/cart', { token: buyer });
        const retryStock = await request(extra.port, 'GET', `/catalog/items/${bigPg.json.id}`, { token: merchant });
        push('POST /orders/checkout', 'checkout-total-retry-pg', {
          patched: 200, status: 201, total: 20, orders: 1, stock: 2, cart: 0,
        }, {
          patched: repaired.status,
          status: retried.status,
          total: retryOrder && retryOrder.total,
          orders: retried.json && Array.isArray(retried.json.orders) ? retried.json.orders.length : 0,
          stock: retryStock.json && retryStock.json.stockQuantity,
          cart: retryCart.json && Array.isArray(retryCart.json.items) ? retryCart.json.items.length : -1,
        }, { storage: 'PostgreSQL', objective: 'إعادة المحاولة بعد رفض الإجمالي تنجح على PostgreSQL' });

        const centsItem = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'هللات', price: 0.1, stockQuantity: 4 } });
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: centsItem.json.id, quantity: 3 } });
        const cents = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-total-cents' } });
        const centsOrder = cents.json && cents.json.orders && cents.json.orders[0];
        const centsStock = await request(extra.port, 'GET', `/catalog/items/${centsItem.json.id}`, { token: merchant });
        const centsRow = await pgCount('SELECT total::text AS total FROM commerce_orders WHERE id = $1', [centsOrder && centsOrder.id]);
        push('POST /orders/checkout', 'checkout-total-cents-pg', { status: 201, total: 0.3, exact: true, stored: '0.30', stock: 1 }, {
          status: cents.status,
          total: centsOrder && centsOrder.total,
          exact: Boolean(centsOrder && centsOrder.total === 0.3),
          stored: centsRow && centsRow.total,
          stock: centsStock.json && centsStock.json.stockQuantity,
        }, { storage: 'PostgreSQL', objective: '0.10 مضروبًا في 3 يساوي 0.30 على PostgreSQL' });

        const capItem = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'سقف', price: 9999999999.99, stockQuantity: 1 } });
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: capItem.json.id, quantity: 1 } });
        const capped = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: 'b02-pg-total-limit' } });
        const capOrder = capped.json && capped.json.orders && capped.json.orders[0];
        const capStock = await request(extra.port, 'GET', `/catalog/items/${capItem.json.id}`, { token: merchant });
        const capRow = await pgCount('SELECT total::text AS total FROM commerce_orders WHERE id = $1', [capOrder && capOrder.id]);
        push('POST /orders/checkout', 'checkout-total-limit-pg', { status: 201, total: 9999999999.99, stored: '9999999999.99', stock: 0 }, {
          status: capped.status,
          total: capOrder && capOrder.total,
          stored: capRow && capRow.total,
          stock: capStock.json && capStock.json.stockQuantity,
        }, { storage: 'PostgreSQL', objective: 'إجمالي سقف العمود مقبول على PostgreSQL' });

        const staleItem = await request(extra.port, 'POST', '/catalog/items', { token: merchant, body: { category: 'supplies', name: 'كمية قديمة', price: 9999999999.99, stockQuantity: 2 } });
        await request(extra.port, 'POST', '/cart/items', { token: buyer, body: { catalogItemId: staleItem.json.id, quantity: 1 } });
        await pgCount(
          `UPDATE commerce_carts
             SET items = (
               SELECT jsonb_agg(
                 CASE WHEN item->>'catalogItemId' = $1
                   THEN jsonb_set(item, '{quantity}', '1000000000000')
                   ELSE item END
               )
               FROM jsonb_array_elements(items) item
             )
           WHERE items::text LIKE '%' || $1 || '%'`,
          [staleItem.json.id],
        );
        const staleKey = 'b02-pg-total-stale-qty';
        const beforeStale = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE payload->>\'userId\' = $1', [sellerId]);
        const staleBuy = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: staleKey } });
        const staleAgain = await request(extra.port, 'POST', '/orders/checkout', { token: buyer, body: { paymentMethod: 'cash', idempotencyKey: staleKey } });
        const staleCart = await request(extra.port, 'GET', '/cart', { token: buyer });
        const staleOrders = await request(extra.port, 'GET', '/orders', { token: buyer });
        const staleStock = await request(extra.port, 'GET', `/catalog/items/${staleItem.json.id}`, { token: merchant });
        const afterStale = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_outbox WHERE payload->>\'userId\' = $1', [sellerId]);
        const staleAttempts = await pgCount('SELECT COUNT(*)::int AS n FROM commerce_checkout_attempts WHERE idempotency_key = $1', [staleKey]);
        const staleLine = staleCart.json && Array.isArray(staleCart.json.items) ? staleCart.json.items.find((line) => line.catalogItemId === staleItem.json.id) : null;
        const staleHits = (Array.isArray(staleOrders.json) ? staleOrders.json : []).filter((row) => Array.isArray(row.lines) && row.lines.some((line) => line.catalogItemId === staleItem.json.id));
        push('POST /orders/checkout', 'checkout-total-stale-qty-pg', {
          status: 400, code: 'ORDER_TOTAL_INVALID', retry: 400, orders: 0, stock: 2, qty: 1000000000000, notices: 0, attempts: 0,
        }, {
          status: staleBuy.status,
          code: staleBuy.json && staleBuy.json.code,
          retry: staleAgain.status,
          orders: staleHits.length,
          stock: staleStock.json && staleStock.json.stockQuantity,
          qty: staleLine && staleLine.quantity,
          notices: Number(afterStale.n) - Number(beforeStale.n),
          attempts: Number(staleAttempts.n),
        }, { storage: 'PostgreSQL', objective: 'كمية قديمة هائلة مع سقف السعر تُرفض على PostgreSQL' });
      } finally {
        await extra.close();
      }
    } finally {
      await pgApp.close().catch(() => {});
      fs.rmSync(pgDir, { recursive: true, force: true });
    }
  }

  const pgSeen = new Set(results.filter((row) => row.storage === 'PostgreSQL').map((row) => row.scenarioId));
  for (const [routeId, scenarioId, objective] of REQUIRED_PG_SCENARIOS) {
    if (!pgSeen.has(scenarioId)) {
      push(routeId, scenarioId, { listed: true }, { listed: false }, {
        storage: 'PostgreSQL',
        blocked: Boolean(pgBlocked),
        objective,
        note: pgBlocked ? `متعذر: ${pgBlocked}` : 'سقط من التنفيذ',
      });
    }
  }

  await cleanup(ids);

  const ledger = {
    schema: SCHEMA,
    runId,
    stamp,
    command: 'node tools/audit_batch02/run_batch02.js',
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    requiredScenarioIds: REQUIRED_PG_SCENARIOS.map((row) => row[1]),
    scenarios: results,
  };
  const scored = scoreBatch({ catalog: routes, results: ledger, sourceStamp: stamp });
  log(`runId=${runId} stamp=${stamp} command=node tools/audit_batch02/run_batch02.js started=${ledger.startedAt}`);
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'run.stdout.log'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ scenarios: results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'reviews.json'), JSON.stringify({ routes }, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({ summary: scored.summary, routes: scored.routes }, null, 2));
  const gate = evaluateBatch({
    ledger,
    sourceStamp: stamp,
    logText: lines.join('\n'),
    logExists: true,
    exitCode: scored.summary.scenariosFailed === 0 && scored.summary.auditPartial === 0 && scored.summary.notRun === 0 && scored.summary.scenariosBlocked === 0 ? 0 : 1,
    signal: '',
    timedOut: false,
    evidenceRoot: ROOT,
  });
  const meta = {
    runId,
    stamp,
    command: ledger.command,
    startedAt: ledger.startedAt,
    finishedAt: ledger.finishedAt,
    exitCode: gate.accepted ? 0 : 1,
    node: process.version,
    npm: '',
    routes: routes.length,
    summary: scored.summary,
    gate,
  };
  fs.writeFileSync(path.join(OUT, 'run-meta.json'), JSON.stringify(meta, null, 2));
  fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify(gate, null, 2));
  fs.writeFileSync(path.join(OUT, 'groups.json'), JSON.stringify({
    totalInThisGroup: routes.length,
    expected: 19,
    difference: routes.length === 19 ? 'العدد مطابق: 5 منتجات + 5 سلة + 4 طلبات + 3 إدارة منتجات + 2 إدارة طلبات.' : `العدد الفعلي ${routes.length} والمتوقع 19.`,
    routes: routes.map((row) => ({
      method: row.method,
      path: row.path,
      purpose: row.purpose,
      file: row.registrationFile,
      line: row.registrationLine,
      permission: row.permission,
    })),
  }, null, 2));
  log(`EXIT ${meta.exitCode} routes ${routes.length} scenarios ${results.length} failed ${scored.summary.scenariosFailed} blocked ${scored.summary.scenariosBlocked}`);
  process.exitCode = meta.exitCode;
}

async function cleanup(ids) {
  if (!ids.length) return;
  const { Client } = require('pg');
  const client = new Client({ connectionString: PG_URL });
  try {
    await client.connect();
  } catch (_) {
    return;
  }
  const statements = [
    'DELETE FROM commerce_orders WHERE user_id = ANY($1::text[]) OR seller_id = ANY($1::text[])',
    'DELETE FROM commerce_carts WHERE user_id = ANY($1::text[])',
    'DELETE FROM commerce_cart_mutations WHERE user_id = ANY($1::text[])',
    'DELETE FROM commerce_checkout_attempts WHERE user_id = ANY($1::text[])',
    'DELETE FROM commerce_notifications WHERE user_id = ANY($1::text[])',
    'DELETE FROM commerce_catalog_items WHERE seller_id = ANY($1::text[])',
    `DELETE FROM commerce_outbox WHERE payload->>'userId' = ANY($1::text[])`,
  ];
  try {
    for (const sql of statements) {
      try { await client.query(sql, [ids]); } catch (_) { /* الجدول قد يختلف بين الهجرات */ }
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exit(1);
});
