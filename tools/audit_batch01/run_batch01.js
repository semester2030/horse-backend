'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');
const { catalog } = require('./catalog');
const { SCHEMA, scoreBatch } = require('./score_batch');
const { evaluateBatchFile } = require('./evidence_gate');
const { acceptChildResult } = require('./child_result');
const { sourceStamp } = require('../phase3/rc13_source_stamp');

const ROOT = path.join(__dirname, '../..');
const samples = require(path.join(ROOT, 'verification_samples'));
const OUT = path.join(ROOT, 'evidence/audit_batch01');
const ISOLATED = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const USER_PASS = 'Batch01-User-Pass';
const ADMIN_PASS = 'Batch01-Admin-Pass';

function redact(line) {
  return String(line)
    .replace(/\[OTP\/DEV\][^\n]*/g, '[OTP/DEV] redacted')
    .replace(/devCode\\?":\\?"?\d+/g, 'devCode":"redacted');
}

function installRedaction() {
  for (const name of ['log', 'info', 'warn', 'error']) {
    const orig = console[name].bind(console);
    console[name] = (...args) => orig(redact(args.map((item) => (typeof item === 'string' ? item : JSON.stringify(item))).join(' ')));
  }
}

function baseEnv(overrides = {}) {
  const env = { ...process.env, ...overrides };
  for (const key of [
    'DATABASE_URL', 'COMMERCE_TEST_DATABASE_URL', 'IDENTITY_DATABASE_URL', 'DOMAIN_DATABASE_URL',
    'TAQNYAT_BEARER_TOKEN', 'TAQNYAT_SENDER', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY',
    'OTP_DEV_PHONES', 'OTP_DEV_CODE',
  ]) delete env[key];
  env.ENABLE_AUCTIONS = 'false';
  env.ADMIN_JWT_SECRET = 'batch01-admin-jwt';
  env.ADMIN_SECRET = 'batch01-admin-key';
  env.PORT = '0';
  env.HOST = '127.0.0.1';
  env.NODE_PATH = path.join(ROOT, 'node_modules');
  delete env.DATA_DIR;
  return env;
}

function request(port, method, urlPath, { token, body, raw, contentType, headers } = {}) {
  const payload = raw || (body == null ? null : Buffer.from(JSON.stringify(body)));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload && !raw ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...(raw ? { 'content-type': contentType, 'content-length': payload.length } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        const text = buf.toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex') });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function user(id, extra) {
  return {
    id,
    email: `${id}@example.test`,
    password: USER_PASS,
    name: id,
    city: 'الرياض',
    phone: '',
    accountRole: 'buyer',
    verificationStatus: 'approved',
    countryCode: 'SA',
    createdAt: '2026-01-01T00:00:00.000Z',
    status: 'active',
    active: true,
    ...extra,
  };
}

function hashedAdmin(id, role) {
  const { hashPassword } = require(path.join(ROOT, 'admin/auth'));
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
  const users = {
    'b01-buyer': user('b01-buyer', { phone: '+966500000001' }),
    'b01-other': user('b01-other'),
    'b01-merchant': user('b01-merchant', { accountRole: 'feed_merchant', verificationStatus: 'none', phone: '+966500000009' }),
    'b01-pending': user('b01-pending', { accountRole: 'feed_merchant', verificationStatus: 'pending' }),
    'b01-reject': user('b01-reject', { accountRole: 'feed_merchant', verificationStatus: 'pending' }),
    'b01-disabled': user('b01-disabled', { status: 'disabled', active: false }),
    'b01-delete-self': user('b01-delete-self'),
    'b01-legacy': user('b01-legacy', { verificationStatus: 'pending', accountRole: 'buyer' }),
    'b01-legacy-delete': user('b01-legacy-delete'),
    'b01-v2-delete': user('b01-v2-delete'),
    'b01-role': user('b01-role'),
    'b01-switch': user('b01-switch', { accountRole: 'feed_merchant', verificationStatus: 'none' }),
    'b01-suspend': user('b01-suspend', { accountRole: 'feed_merchant', verificationStatus: 'pending' }),
    'b01-docs': user('b01-docs', { accountRole: 'feed_merchant', verificationStatus: 'pending' }),
  };
  return {
    users,
    adminUsers: {
      'b01-super': hashedAdmin('b01-super', 'super_admin'),
      'b01-support': hashedAdmin('b01-support', 'support'),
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

async function boot(seed, create = {}) {
  const dir = create.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b01-'));
  if (seed) fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify(seed));
  const mailCapture = [];
  const { createApp } = require(create.indexPath || path.join(ROOT, 'index.js'));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    ...create.options,
    mailer: Object.prototype.hasOwnProperty.call(create, 'mailer') ? create.mailer : {
      async sendPasswordReset(message) {
        mailCapture.push({ to: message.to, token: message.token });
      },
    },
  });
  if (create.readyDomain && runtime.ensureDomainReady) await runtime.ensureDomainReady();
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    dir,
    runtime,
    mailCapture,
    port: server.address().port,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (runtime.stopNoticeWorker) await runtime.stopNoticeWorker().catch(() => {});
      if (runtime.closeCommerce) await runtime.closeCommerce().catch(() => {});
    },
  };
}

function evidenceLine(scenarioId, expected, actual) {
  const values = expected && typeof expected === 'object' && !Array.isArray(expected)
    ? Object.keys(expected).map((key) => {
      const value = actual && Object.prototype.hasOwnProperty.call(actual, key) ? actual[key] : null;
      return `${key}=${JSON.stringify(value)}`;
    })
    : [];
  return `runId=${process.env.BATCH_RUN_ID || ''} stamp=${process.env.BATCH_STAMP || ''} scenario=${scenarioId} ${values.join(' ')}`.trim();
}

function noPassword(value) {
  if (!value) return true;
  return !['password', 'passwordHash', 'passwordSalt'].some((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function comparisons(expected, actual) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return [];
  const got = actual && typeof actual === 'object' ? actual : {};
  return Object.keys(expected).map((name) => ({
    name,
    expected: expected[name],
    actual: Object.prototype.hasOwnProperty.call(got, name) ? got[name] : null,
    pass: Object.prototype.hasOwnProperty.call(got, name) && JSON.stringify(got[name]) === JSON.stringify(expected[name]),
  }));
}

function multipartBytes(filename, mime, bytes) {
  const boundary = '----b01boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${mime}\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { raw: body, contentType: `multipart/form-data; boundary=${boundary}` };
}

function fileCount(root) {
  if (!fs.existsSync(root)) return 0;
  let count = 0;
  for (const name of fs.readdirSync(root)) {
    const full = path.join(root, name);
    count += fs.statSync(full).isDirectory() ? fileCount(full) : 1;
  }
  return count;
}

function multipart(filename) {
  const boundary = '----b01boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="type"\r\n\r\ncommercial_register\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/jpeg\r\n\r\n`),
    samples.jpeg,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { raw: body, contentType: `multipart/form-data; boundary=${boundary}` };
}

async function runFunctional(ctx, scenarios, runId) {
  const { port, runtime, dir } = ctx;
  const objectives = {
    'legacy-delete-no-key': 'رفض الحذف الإداري القديم بلا مفتاح',
    'legacy-delete-missing': 'حذف إداري قديم لسجل غير موجود',
    'legacy-delete-ok': 'حذف إداري قديم بسجل موجود',
    'legacy-patch-no-key': 'رفض التعديل الإداري القديم بلا مفتاح',
    'legacy-patch-name': 'تعديل اسم عبر الإدارة القديمة',
    'legacy-patch-privilege': 'منع نسخ الدور وحالة التوثيق من جسم الطلب',
    'admin-login-missing': 'دخول المدير بلا بيانات',
    'admin-login-bad': 'دخول المدير بكلمة خاطئة',
    'admin-login-ok': 'دخول المدير وكتابة أثر',
    'admin-me-anon': 'هوية المدير بلا جلسة',
    'admin-me-ok': 'هوية المدير صاحب الجلسة',
    'admin-perm-anon': 'صلاحيات المدير بلا جلسة',
    'admin-perm-ok': 'قراءة صلاحيات الإدارة',
    'admin-users-anon': 'قائمة المستخدمين بلا جلسة',
    'admin-users-support': 'الدعم يقرأ القائمة دون أسرار',
    'admin-users-filter': 'تصفية طلبات التوثيق المعلقة',
    'admin-delete-support': 'الدعم لا يحذف مستخدماً',
    'admin-delete-missing': 'حذف إداري لسجل غير موجود',
    'admin-delete-ok': 'حذف إداري مسموح',
    'admin-user-missing': 'قراءة مستخدم غير موجود',
    'admin-user-ok': 'قراءة مستخدم دون كلمة المرور',
    'admin-patch-support': 'الدعم لا يعدل مستخدماً',
    'admin-patch-city': 'تعديل المدينة المسموح',
    'admin-patch-ignores-verification': 'تجاهل حالة التوثيق في التعديل الجديد',
    'doc-anon': 'مستند بلا توكن',
    'doc-support': 'دور بلا صلاحية المستند',
    'doc-owner-admin': 'مدير مخول يقرأ المستند',
    'doc-missing': 'مستند غير موجود',
    'doc-query-token': 'توكن المستند في الاستعلام',
    'verify-bad-action': 'إجراء توثيق غير صالح',
    'verify-support': 'دور بلا صلاحية الاعتماد',
    'verify-approve': 'اعتماد مع أثر وإشعار',
    'verify-replay': 'إعادة الطلب بنفس المفتاح',
    'verify-mismatch': 'نفس المفتاح بمحتوى مختلف',
    'verify-reject': 'رفض التوثيق',
    'verifications-support': 'قائمة التوثيق بلا الصلاحية',
    'verifications-pending': 'قائمة الطلبات المعلقة',
    'role-anon': 'تعيين الدور بلا جلسة',
    'role-invalid': 'دور غير صالح',
    'role-once': 'تعيين الدور مرة أولى',
    'role-second': 'منع تغيير الدور مرة ثانية',
    'role-does-not-self-approve': 'تغيير الدور لا يمنح اعتماداً ذاتياً',
    'roles-public': 'قائمة الأدوار العامة',
    'roles-session-na': 'الجلسة لا تغيّر قائمة الأدوار',
    'countries-public': 'قائمة الدول',
    'countries-session-na': 'الجلسة لا تغيّر قائمة الدول',
    'forgot-missing': 'استعادة بلا بريد',
    'forgot-unknown': 'استعادة لبريد غير مسجل',
    'forgot-no-effect': 'وجود أثر فعلي لإعادة التعيين',
    'login-missing': 'دخول بلا بيانات',
    'login-bad': 'دخول بكلمة خاطئة',
    'login-ok': 'دخول صحيح وهوية المطابقة',
    'login-disabled': 'رفض الحساب المعطل',
    'login-deleted': 'رفض الحساب المحذوف',
    'me-anon': 'هويتي بلا جلسة',
    'me-bad-token': 'هويتي بتوكن غير صالح',
    'me-self': 'هويتي لصاحب الجلسة',
    'onboard-missing': 'إكمال التسجيل بلا بيانات',
    'onboard-ok': 'إكمال التسجيل بدور صالح',
    'onboard-reuse': 'منع إعادة استخدام إعداد التسجيل',
    'otp-send-bad': 'إرسال رمز لرقم غير صالح',
    'otp-send-ok': 'إرسال رمز دون رسالة خارجية',
    'otp-send-limit': 'حد إرسال الرمز',
    'otp-verify-short': 'تحقق برمز قصير',
    'otp-verify-wrong': 'تحقق برمز خاطئ',
    'otp-verify-ok': 'تحقق صحيح يربط الحساب',
    'otp-verify-reuse': 'منع إعادة استخدام الرمز',
    'otp-verify-lock': 'قفل محاولات التحقق',
    'refresh-missing': 'تحديث الجلسة بلا رمز',
    'refresh-bad': 'تحديث الجلسة برمز غير صالح',
    'refresh-ok': 'تحديث الجلسة ثم قراءة الهوية',
    'refresh-lifetime': 'عمر رمز الوصول مخزن وملزم',
    'register-missing': 'تسجيل بلا الحقول المطلوبة',
    'register-ok': 'تسجيل صحيح',
    'register-duplicate': 'رفض تكرار البريد',
    'register-ignores-verification': 'التسجيل يتجاهل حالة توثيق يرسلها العميل',
    'register-password-storage': 'كلمة المرور لا تُحفظ كنص',
    'users-no-key': 'قائمة المستخدمين بلا مفتاح',
    'users-list': 'قائمة المستخدمين بلا كلمات مرور',
    'user-anon': 'قراءة حساب بلا جلسة',
    'user-other': 'منع قراءة حساب آخر',
    'user-self': 'قراءة الحساب الذاتي',
    'user-missing': 'حساب غير موجود',
    'patch-other': 'منع تعديل حساب آخر',
    'patch-name': 'تعديل الاسم الذاتي وحفظه',
    'patch-role-forbidden': 'منع رفع الدور ذاتياً',
    'put-other': 'منع استبدال حساب آخر',
    'put-name': 'استبدال الاسم الذاتي وحفظه',
    'put-role-forbidden': 'منع رفع الدور عبر الاستبدال',
    'delete-unconfirmed': 'رفض الحذف بلا تأكيد',
    'delete-confirmed': 'حذف مؤكد وإبطال الجلسة',
    'delete-docs-json': 'حذف الحساب يزيل مستنده ويبقي ملفات الحساب الآخر',
    'delete-docs-fault': 'فشل حفظ الحذف يبقي المستند ثم تنجح الإعادة',
    'delete-docs-pg': 'حذف مستند التحقق على PostgreSQL يبقى بعد إعادة التشغيل',
    'upload-anon': 'رفع مستند بلا جلسة',
    'upload-no-file': 'رفع بلا ملف',
    'upload-buyer': 'حساب غير تاجر لا يرفع مستنداً ولا يترك ملفاً',
    'upload-fake-jpeg': 'نص يدّعي أنه JPEG يُرفض من المحتوى',
    'upload-truncated': 'صورة بتوقيع قصير أو مقطع غير مكتمل تُرفض',
    'upload-bad-pdf': 'ملف يبدأ بتوقيع PDF دون بنية قابلة للقراءة يُرفض',
    'upload-png': 'صورة PNG سليمة تُقبل',
    'upload-pdf': 'ملف PDF سليم يُقبل',
    'upload-webp': 'صورة WebP سليمة تُقبل',
    'upload-oversize': 'ملف أكبر من 15 ميغابايت يعيد 413',
    'upload-limit-exact': 'ملف بحجم الحد الأقصى يُقبل',
    'upload-limit-plus': 'بايت واحد فوق الحد يُرفض',
    'upload-merchant': 'تاجر يرفع مستنداً وتصبح الحالة معلقة',
    'verify-suspend': 'تعليق التوثيق',
    'verify-request-docs': 'طلب مستندات إضافية',
    'reset-expired': 'رمز استعادة منتهٍ',
    'reset-concurrent': 'رمز الاستعادة ينجح مرة واحدة عند التزامن',
  };

  function push(routeId, scenarioId, row) {
    if (row.notApplicable) {
      scenarios.push({
        scenarioId,
        routeId,
        objective: objectives[scenarioId] || scenarioId,
        preconditions: row.preconditions || 'بيانات اختبار اصطناعية',
        expected: row.expected,
        actual: row.actual,
        result: 'not_applicable',
        classification: 'not_applicable',
        testId: scenarioId,
        runId,
        evidence: 'evidence/audit_batch01/run.stdout.log',
        storage: row.storage || 'json',
        assertions: [],
        checks: { content: false, effect: false, effectRequired: false },
        note: row.note || '',
      });
    console.log(evidenceLine(scenarioId, row.expected, row.actual));
    return;
  }
  const assertions = comparisons(row.expected, row.actual);
    const compared = assertions.length > 0 && assertions.every((item) => item.pass === true);
    const pass = row.pass === true && compared;
    const result = pass ? 'pass' : 'fail';
    scenarios.push({
      scenarioId,
      routeId,
      objective: objectives[scenarioId] || scenarioId,
      preconditions: row.preconditions || 'بيانات اختبار اصطناعية',
      expected: row.expected,
      actual: row.actual,
      result,
      classification: pass ? 'product_ok' : (row.productDefect ? 'product_defect' : 'test_error'),
      testId: scenarioId,
      runId,
      evidence: 'evidence/audit_batch01/run.stdout.log',
      storage: row.storage || 'json',
      assertions,
      checks: {
        content: compared,
        effect: row.effectOk === true,
        effectRequired: row.effectRequired === true,
      },
      note: row.note || '',
    });
    console.log(evidenceLine(scenarioId, row.expected, row.actual));
  }

  async function step(routeId, scenarioId, fn) {
    try {
      push(routeId, scenarioId, await fn());
    } catch (err) {
      push(routeId, scenarioId, {
        expected: { completed: true },
        actual: { error: String(err.message || err).slice(0, 300) },
        pass: false,
        contentChecked: true,
      });
    }
  }

  const key = process.env.ADMIN_SECRET;
  const adminKey = { 'x-admin-key': key };
  const buyerLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-buyer@example.test', password: USER_PASS } });
  const otherLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-other@example.test', password: USER_PASS } });
  const merchantLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-merchant@example.test', password: USER_PASS } });
  const roleLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-role@example.test', password: USER_PASS } });
  const switchLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-switch@example.test', password: USER_PASS } });
  const deleteLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-delete-self@example.test', password: USER_PASS } });
  const adminLogin = await request(port, 'POST', '/admin/v2/auth/login', { body: { email: 'b01-super@example.test', password: ADMIN_PASS } });
  const supportLogin = await request(port, 'POST', '/admin/v2/auth/login', { body: { email: 'b01-support@example.test', password: ADMIN_PASS } });
  const buyer = buyerLogin.json && buyerLogin.json.idToken;
  const other = otherLogin.json && otherLogin.json.idToken;
  const merchant = merchantLogin.json && merchantLogin.json.idToken;
  const roleToken = roleLogin.json && roleLogin.json.idToken;
  const switchToken = switchLogin.json && switchLogin.json.idToken;
  const deleteToken = deleteLogin.json && deleteLogin.json.idToken;
  const admin = adminLogin.json && adminLogin.json.token;
  const support = supportLogin.json && supportLogin.json.token;

  await step('POST /auth/login', 'login-missing', async () => {
    const res = await request(port, 'POST', '/auth/login', { body: {} });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/login', 'login-bad', async () => {
    const res = await request(port, 'POST', '/auth/login', { body: { email: 'b01-buyer@example.test', password: 'wrong-pass' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('POST /auth/login', 'login-ok', async () => {
    const match = buyerLogin.status === 200 && buyerLogin.json && buyerLogin.json.userId === 'b01-buyer' && noPassword(buyerLogin.json.user);
    return {
      expected: { status: 200, userId: 'b01-buyer', passwordVisible: false },
      actual: { status: buyerLogin.status, userId: buyerLogin.json && buyerLogin.json.userId, passwordVisible: !noPassword(buyerLogin.json && buyerLogin.json.user) },
      pass: match, contentChecked: true, effectRequired: true, effectOk: match,
    };
  });
  await step('POST /auth/login', 'login-disabled', async () => {
    const res = await request(port, 'POST', '/auth/login', { body: { email: 'b01-disabled@example.test', password: USER_PASS } });
    return {
      expected: { status: 403, code: 'ACCOUNT_DISABLED' },
      actual: { status: res.status, code: res.json && res.json.code },
      pass: res.status === 403 && res.json && res.json.code === 'ACCOUNT_DISABLED',
      productDefect: res.status === 200,
      contentChecked: true,
      note: 'الحقل المعتمد هو active=false، ومعه accountState=disabled',
    };
  });

  await step('GET /auth/me', 'me-anon', async () => {
    const res = await request(port, 'GET', '/auth/me');
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /auth/me', 'me-bad-token', async () => {
    const res = await request(port, 'GET', '/auth/me', { token: 'not-a-session' });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /auth/me', 'me-self', async () => {
    const res = await request(port, 'GET', '/auth/me', { token: buyer });
    const id = res.json && res.json.user && res.json.user.id;
    return { expected: { status: 200, id: 'b01-buyer' }, actual: { status: res.status, id }, pass: res.status === 200 && id === 'b01-buyer', contentChecked: true };
  });

  await step('POST /auth/register', 'register-missing', async () => {
    const res = await request(port, 'POST', '/auth/register', { body: { email: 'only@example.test' } });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  let registeredId = null;
  await step('POST /auth/register', 'register-ok', async () => {
    const res = await request(port, 'POST', '/auth/register', { body: { email: 'b01-new@example.test', password: USER_PASS, name: 'جديد' } });
    registeredId = res.json && res.json.userId;
    const ok = res.status === 201 && registeredId && res.json.accountRole === 'buyer' && noPassword(res.json.user);
    return {
      expected: { status: 201, accountRole: 'buyer', passwordVisible: false },
      actual: { status: res.status, accountRole: res.json && res.json.accountRole, passwordVisible: !noPassword(res.json && res.json.user) },
      pass: ok, contentChecked: true, effectRequired: true, effectOk: Boolean(runtime.store.users.get(registeredId)),
    };
  });
  await step('POST /auth/register', 'register-duplicate', async () => {
    const res = await request(port, 'POST', '/auth/register', { body: { email: 'b01-new@example.test', password: USER_PASS } });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/register', 'register-ignores-verification', async () => {
    const res = await request(port, 'POST', '/auth/register', {
      body: { email: 'b01-merchant-new@example.test', password: USER_PASS, accountRole: 'feed_merchant', verificationStatus: 'approved' },
    });
    const status = res.json && res.json.user && res.json.user.verificationStatus;
    return {
      expected: { status: 201, verificationStatus: 'none' },
      actual: { status: res.status, verificationStatus: status },
      pass: res.status === 201 && status === 'none',
      contentChecked: true,
    };
  });
  await step('POST /auth/register', 'register-password-storage', async () => {
    const saved = registeredId ? runtime.store.users.get(registeredId) : null;
    const plain = Boolean(saved && saved.password);
    const hashed = Boolean(saved && saved.passwordHash && saved.passwordSalt);
    return {
      expected: { passwordStoredPlain: false, hashed: true },
      actual: { passwordStoredPlain: plain, hashed, stored: Boolean(saved) },
      pass: Boolean(saved) && !plain && hashed,
      productDefect: plain,
      contentChecked: true,
      effectRequired: true,
      effectOk: true,
    };
  });

  await step('POST /auth/account-role/set', 'role-anon', async () => {
    const res = await request(port, 'POST', '/auth/account-role/set', { body: { accountRole: 'buyer' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('POST /auth/account-role/set', 'role-invalid', async () => {
    const res = await request(port, 'POST', '/auth/account-role/set', { token: roleToken, body: { accountRole: 'super_admin' } });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/account-role/set', 'role-once', async () => {
    const res = await request(port, 'POST', '/auth/account-role/set', { token: roleToken, body: { accountRole: 'heritage_advertiser' } });
    const role = res.json && res.json.accountRole;
    return { expected: { status: 200, accountRole: 'heritage_advertiser' }, actual: { status: res.status, accountRole: role }, pass: res.status === 200 && role === 'heritage_advertiser', contentChecked: true, effectRequired: true, effectOk: runtime.store.users.get('b01-role').accountRole === 'heritage_advertiser' };
  });
  await step('POST /auth/account-role/set', 'role-second', async () => {
    const res = await request(port, 'POST', '/auth/account-role/set', { token: roleToken, body: { accountRole: 'buyer' } });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('POST /auth/account-role/set', 'role-heritage-policy', async () => {
    const roles = require(path.join(ROOT, 'account_roles'));
    const res = await request(port, 'POST', '/auth/account-role/set', { token: switchToken, body: { accountRole: 'heritage_advertiser' } });
    const verification = res.json && res.json.user && res.json.user.verificationStatus;
    const merchantRequired = roles.requiresMerchantVerification('heritage_advertiser');
    const ok = res.status === 200 && verification === 'approved' && merchantRequired === false;
    return {
      expected: { status: 200, verificationStatus: 'approved', merchantVerificationRequired: false },
      actual: { status: res.status, verificationStatus: verification, merchantVerificationRequired: merchantRequired },
      pass: ok,
      contentChecked: true,
      note: 'heritage_advertiser لا يتطلب توثيق تاجر. الموافقة هنا سياسة الدور وليست تجاوزاً.',
    };
  });
  await step('POST /auth/account-role/set', 'role-merchant-stays-unverified', async () => {
    const created = await request(port, 'POST', '/auth/register', {
      body: { email: 'b01-merchant-pick@example.test', password: USER_PASS, name: 'تاجر' },
    });
    const res = await request(port, 'POST', '/auth/account-role/set', {
      token: created.json && created.json.idToken,
      body: { accountRole: 'feed_merchant' },
    });
    const verification = res.json && res.json.user && res.json.user.verificationStatus;
    const ok = res.status === 200 && verification === 'none';
    return {
      expected: { status: 200, verificationStatus: 'none' },
      actual: { status: res.status, verificationStatus: verification },
      pass: ok,
      productDefect: verification === 'approved',
      contentChecked: true,
    };
  });

  await step('GET /auth/account-roles', 'roles-public', async () => {
    const res = await request(port, 'GET', '/auth/account-roles');
    const ids = ((res.json && res.json.roles) || []).map((row) => row.id);
    return { expected: { status: 200, hasBuyer: true }, actual: { status: res.status, hasBuyer: ids.includes('buyer') }, pass: res.status === 200 && ids.includes('buyer'), contentChecked: true };
  });
  await step('GET /auth/account-roles', 'roles-session-na', async () => ({
    notApplicable: true, note: 'المسار لا يقرأ الجلسة ولا يغيّر النتيجة', expected: { readsSession: false }, actual: { readsSession: false }, contentChecked: true,
  }));
  await step('GET /auth/countries', 'countries-public', async () => {
    const res = await request(port, 'GET', '/auth/countries');
    const codes = ((res.json && res.json.countries) || []).map((row) => row.code);
    return { expected: { status: 200, defaultCountry: 'SA' }, actual: { status: res.status, defaultCountry: res.json && res.json.defaultCountry, hasSA: codes.includes('SA') }, pass: res.status === 200 && res.json.defaultCountry === 'SA' && codes.includes('SA'), contentChecked: true };
  });
  await step('GET /auth/countries', 'countries-session-na', async () => ({
    notApplicable: true, note: 'المسار عام ولا يميز صاحب الجلسة', expected: { readsSession: false }, actual: { readsSession: false }, contentChecked: true,
  }));

  await step('POST /auth/forgot-password', 'forgot-missing', async () => {
    const res = await request(port, 'POST', '/auth/forgot-password', { body: {} });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/forgot-password', 'forgot-unknown', async () => {
    const res = await request(port, 'POST', '/auth/forgot-password', { body: { email: 'missing@example.test' } });
    return { expected: { status: 404 }, actual: { status: res.status }, pass: res.status === 404, contentChecked: true };
  });
  await step('POST /auth/forgot-password', 'forgot-reset-created', async () => {
    const before = runtime.store.users.get('b01-buyer').passwordHash;
    const res = await request(port, 'POST', '/auth/forgot-password', { body: { email: 'b01-buyer@example.test' } });
    const after = runtime.store.users.get('b01-buyer').passwordHash;
    const artifact = Boolean(runtime.store.passwordResets && runtime.store.passwordResets.size);
    const leaked = Boolean(res.json && (res.json.token || res.json.resetToken));
    const delivered = Array.isArray(ctx.mailCapture) && ctx.mailCapture.some((row) => row.to === 'b01-buyer@example.test');
    const ok = res.status === 200 && artifact && before === after && !leaked && delivered;
    return {
      expected: { status: 200, resetArtifact: true, passwordChanged: false, tokenLeaked: false },
      actual: { status: res.status, resetArtifact: artifact, passwordChanged: before !== after, tokenLeaked: leaked, delivered },
      pass: ok,
      productDefect: res.status === 200 && !artifact,
      contentChecked: true,
      effectRequired: true,
      effectOk: artifact && before === after,
    };
  });
  await step('POST /auth/reset-password', 'reset-missing', async () => {
    const res = await request(port, 'POST', '/auth/reset-password', { body: {} });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/reset-password', 'reset-bad', async () => {
    const res = await request(port, 'POST', '/auth/reset-password', { body: { token: 'wrong-token', password: 'Batch01-Reset-Pass' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });

  await step('POST /auth/refresh', 'refresh-missing', async () => {
    const res = await request(port, 'POST', '/auth/refresh', { body: {} });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/refresh', 'refresh-bad', async () => {
    const res = await request(port, 'POST', '/auth/refresh', { body: { refreshToken: 'missing-token' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('POST /auth/refresh', 'refresh-ok', async () => {
    const refresh = buyerLogin.json && buyerLogin.json.refreshToken;
    const res = await request(port, 'POST', '/auth/refresh', { body: { refreshToken: refresh } });
    const me = await request(port, 'GET', '/auth/me', { token: res.json && res.json.idToken });
    const ok = res.status === 200 && me.status === 200 && me.json.user.id === 'b01-buyer';
    return { expected: { status: 200, me: 'b01-buyer' }, actual: { status: res.status, me: me.json && me.json.user && me.json.user.id }, pass: ok, contentChecked: true, effectRequired: true, effectOk: ok };
  });
  await step('POST /auth/refresh', 'refresh-lifetime', async () => {
    const entry = runtime.store.accessTokens.get(buyer);
    const delta = entry && entry.expiresAt ? Date.parse(entry.expiresAt) - Date.now() : 0;
    const claimed = buyerLogin.json && buyerLogin.json.expiresIn;
    const matched = claimed === 3600 && delta > 50 * 60 * 1000 && delta <= 3600 * 1000;
    return {
      expected: { responseClaim: 3600, storedExpiry: true },
      actual: { responseClaim: claimed, storedExpiry: Boolean(entry && entry.expiresAt), remainingMs: delta },
      pass: matched,
      productDefect: !matched,
      contentChecked: true,
      effectRequired: true,
      effectOk: true,
    };
  });

  const otpPhone = '500000001';
  let otpCode = null;
  await step('POST /auth/otp/send', 'otp-send-bad', async () => {
    const res = await request(port, 'POST', '/auth/otp/send', { body: { phone: '123' } });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/otp/send', 'otp-send-ok', async () => {
    const res = await request(port, 'POST', '/auth/otp/send', { body: { phone: otpPhone } });
    otpCode = res.json && res.json.devCode;
    const ok = res.status === 200 && res.json && res.json.smsSent === false && Boolean(otpCode);
    return { expected: { status: 200, smsSent: false }, actual: { status: res.status, smsSent: res.json && res.json.smsSent, codeCaptured: Boolean(otpCode) }, pass: ok, contentChecked: true };
  });
  await step('POST /auth/otp/verify', 'otp-verify-short', async () => {
    const res = await request(port, 'POST', '/auth/otp/verify', { body: { phone: otpPhone, code: '1' } });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /auth/otp/verify', 'otp-verify-wrong', async () => {
    const res = await request(port, 'POST', '/auth/otp/verify', { body: { phone: '500000003', code: '000000' } });
    await request(port, 'POST', '/auth/otp/send', { body: { phone: '500000003' } });
    const wrong = await request(port, 'POST', '/auth/otp/verify', { body: { phone: '500000003', code: '000000' } });
    return { expected: { status: 401 }, actual: { status: wrong.status }, pass: wrong.status === 401, contentChecked: true, note: `probe ${res.status}` };
  });
  await step('POST /auth/otp/verify', 'otp-verify-ok', async () => {
    const res = await request(port, 'POST', '/auth/otp/verify', { body: { phone: otpPhone, code: otpCode } });
    const ok = res.status === 200 && res.json && res.json.userId === 'b01-buyer';
    return { expected: { status: 200, userId: 'b01-buyer' }, actual: { status: res.status, userId: res.json && res.json.userId }, pass: ok, contentChecked: true };
  });
  await step('POST /auth/otp/verify', 'otp-verify-reuse', async () => {
    const res = await request(port, 'POST', '/auth/otp/verify', { body: { phone: otpPhone, code: otpCode } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('POST /auth/otp/send', 'otp-send-limit', async () => {
    const phone = '500000004';
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await request(port, 'POST', '/auth/otp/send', { body: { phone } })).status);
    const ok = statuses.slice(0, 5).every((status) => status === 200) && statuses[5] === 429;
    return { expected: { sixth: 429 }, actual: { sixth: statuses[5] }, pass: ok, contentChecked: true };
  });
  await step('POST /auth/otp/verify', 'otp-verify-lock', async () => {
    const phone = '500000005';
    await request(port, 'POST', '/auth/otp/send', { body: { phone } });
    const statuses = [];
    for (let i = 0; i < 6; i += 1) statuses.push((await request(port, 'POST', '/auth/otp/verify', { body: { phone, code: '000000' } })).status);
    const ok = statuses[4] === 401 && statuses[5] === 429;
    return { expected: { fifth: 401, sixth: 429 }, actual: { fifth: statuses[4], sixth: statuses[5] }, pass: ok, contentChecked: true };
  });

  let setupToken = null;
  await step('POST /auth/onboarding/complete', 'onboard-missing', async () => {
    const sent = await request(port, 'POST', '/auth/otp/send', { body: { phone: '500000006' } });
    const verified = await request(port, 'POST', '/auth/otp/verify', { body: { phone: '500000006', code: sent.json && sent.json.devCode } });
    setupToken = verified.json && verified.json.setupToken;
    const res = await request(port, 'POST', '/auth/onboarding/complete', { body: {} });
    return { expected: { status: 400, setupReady: true }, actual: { status: res.status, setupReady: Boolean(setupToken) }, pass: res.status === 400 && Boolean(setupToken), contentChecked: true };
  });
  await step('POST /auth/onboarding/complete', 'onboard-ok', async () => {
    const res = await request(port, 'POST', '/auth/onboarding/complete', { body: { setupToken, accountRole: 'buyer', name: 'مبتدئ' } });
    const body = res.json || {};
    const stored = [...runtime.store.users.values()].find((row) => row.name === 'مبتدئ');
    const ok = res.status === 201 && body.accountRole === 'buyer' && Boolean(stored && stored.accountRole === 'buyer');
    return { expected: { status: 201, accountRole: 'buyer', stored: true }, actual: { status: res.status, accountRole: body.accountRole, hasUserId: Boolean(body.userId), stored: Boolean(stored) }, pass: ok, contentChecked: true, effectRequired: true, effectOk: Boolean(stored) };
  });
  await step('POST /auth/onboarding/complete', 'onboard-reuse', async () => {
    const res = await request(port, 'POST', '/auth/onboarding/complete', { body: { setupToken, accountRole: 'buyer' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });

  await step('GET /users', 'users-no-key', async () => {
    const res = await request(port, 'GET', '/users');
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('GET /users', 'users-list', async () => {
    const res = await request(port, 'GET', '/users', { headers: adminKey });
    const rows = Array.isArray(res.json) ? res.json : [];
    const stored = runtime.store.users.get('b01-buyer');
    const leaked = rows.some((row) => !noPassword(row));
    const storedHashed = Boolean(stored && stored.passwordHash && !stored.password);
    return {
      expected: { status: 200, leaked: false, storedHashed: true },
      actual: { status: res.status, count: rows.length, leaked, storedHashed },
      pass: res.status === 200 && !leaked && storedHashed,
      contentChecked: true,
    };
  });
  await step('GET /users/:id', 'user-anon', async () => {
    const res = await request(port, 'GET', '/users/b01-buyer');
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /users/:id', 'user-other', async () => {
    const res = await request(port, 'GET', '/users/b01-buyer', { token: other });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('GET /users/:id', 'user-self', async () => {
    const res = await request(port, 'GET', '/users/b01-buyer', { token: buyer });
    return { expected: { status: 200, leaked: false }, actual: { status: res.status, id: res.json && res.json.id, leaked: !noPassword(res.json) }, pass: res.status === 200 && res.json.id === 'b01-buyer' && noPassword(res.json), contentChecked: true };
  });
  await step('GET /users/:id', 'user-missing', async () => {
    const res = await request(port, 'GET', '/users/missing-user', { token: buyer, headers: adminKey });
    return { expected: { status: 404 }, actual: { status: res.status }, pass: res.status === 404, contentChecked: true, note: 'بلا مفتاح الإدارة يُرفض الطلب 403 قبل فحص وجود السجل، وهذا مغطى في user-other' };
  });
  await step('PATCH /users/:id', 'patch-other', async () => {
    const res = await request(port, 'PATCH', '/users/b01-buyer', { token: other, body: { name: 'اختراق' } });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('PATCH /users/:id', 'patch-name', async () => {
    const res = await request(port, 'PATCH', '/users/b01-buyer', { token: buyer, body: { name: 'اسم معدّل' } });
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
    const saved = disk.users['b01-buyer'] && disk.users['b01-buyer'].name === 'اسم معدّل';
    return { expected: { status: 200, saved: true }, actual: { status: res.status, name: res.json && res.json.name, saved }, pass: res.status === 200 && saved, contentChecked: true, effectRequired: true, effectOk: saved };
  });
  await step('PATCH /users/:id', 'patch-role-forbidden', async () => {
    const before = runtime.store.users.get('b01-buyer').accountRole;
    const res = await request(port, 'PATCH', '/users/b01-buyer', { token: buyer, body: { accountRole: 'heritage_advertiser', verificationStatus: 'approved' } });
    const after = runtime.store.users.get('b01-buyer').accountRole;
    return { expected: { status: 400, roleUnchanged: true }, actual: { status: res.status, roleUnchanged: before === after }, pass: res.status === 400 && before === after, contentChecked: true, effectRequired: true, effectOk: before === after };
  });
  await step('PUT /users/:id', 'put-other', async () => {
    const res = await request(port, 'PUT', '/users/b01-buyer', { token: other, body: { name: 'اختراق' } });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('PUT /users/:id', 'put-name', async () => {
    const res = await request(port, 'PUT', '/users/b01-other', { token: other, body: { city: 'جدة' } });
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
    const saved = disk.users['b01-other'] && disk.users['b01-other'].city === 'جدة';
    return { expected: { status: 200, saved: true }, actual: { status: res.status, saved }, pass: res.status === 200 && saved, contentChecked: true, effectRequired: true, effectOk: saved };
  });
  await step('PUT /users/:id', 'put-role-forbidden', async () => {
    const before = runtime.store.users.get('b01-other').accountRole;
    const res = await request(port, 'PUT', '/users/b01-other', { token: other, body: { accountRole: 'feed_merchant' } });
    const after = runtime.store.users.get('b01-other').accountRole;
    return { expected: { status: 400, roleUnchanged: true }, actual: { status: res.status, roleUnchanged: before === after }, pass: res.status === 400 && before === after, contentChecked: true, effectRequired: true, effectOk: before === after };
  });

  await step('POST /admin/v2/auth/login', 'admin-login-missing', async () => {
    const res = await request(port, 'POST', '/admin/v2/auth/login', { body: {} });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true, note: 'العقد الحالي يعيد 401 عند غياب البيانات' };
  });
  await step('POST /admin/v2/auth/login', 'admin-login-bad', async () => {
    const res = await request(port, 'POST', '/admin/v2/auth/login', { body: { email: 'b01-super@example.test', password: 'wrong-pass' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('POST /admin/v2/auth/login', 'admin-login-ok', async () => {
    const audited = (runtime.store.auditEvents || []).some((row) => row.action === 'admin.login' && row.actorId === 'b01-super');
    const ok = adminLogin.status === 200 && adminLogin.json && adminLogin.json.admin && adminLogin.json.admin.id === 'b01-super' && audited;
    return { expected: { status: 200, audit: true }, actual: { status: adminLogin.status, id: adminLogin.json && adminLogin.json.admin && adminLogin.json.admin.id, audit: audited }, pass: ok, contentChecked: true, effectRequired: true, effectOk: audited };
  });
  await step('GET /admin/v2/auth/me', 'admin-me-anon', async () => {
    const res = await request(port, 'GET', '/admin/v2/auth/me');
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /admin/v2/auth/me', 'admin-me-ok', async () => {
    const res = await request(port, 'GET', '/admin/v2/auth/me', { token: admin });
    return { expected: { status: 200, id: 'b01-super' }, actual: { status: res.status, id: res.json && res.json.admin && res.json.admin.id }, pass: res.status === 200 && res.json.admin.id === 'b01-super', contentChecked: true };
  });
  await step('GET /admin/v2/auth/permissions', 'admin-perm-anon', async () => {
    const res = await request(port, 'GET', '/admin/v2/auth/permissions');
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /admin/v2/auth/permissions', 'admin-perm-ok', async () => {
    const res = await request(port, 'GET', '/admin/v2/auth/permissions', { token: admin });
    const text = JSON.stringify(res.json || {});
    return { expected: { status: 200, hasVerify: true }, actual: { status: res.status, hasVerify: text.includes('users:verify') }, pass: res.status === 200 && text.includes('users:verify'), contentChecked: true };
  });
  await step('GET /admin/v2/users', 'admin-users-anon', async () => {
    const res = await request(port, 'GET', '/admin/v2/users');
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /admin/v2/users', 'admin-users-support', async () => {
    const res = await request(port, 'GET', '/admin/v2/users', { token: support });
    const items = res.json && res.json.items;
    const leaked = Array.isArray(items) && items.some((row) => row.password || row.passwordHash || row.passwordSalt);
    return { expected: { status: 200, leaked: false }, actual: { status: res.status, leaked }, pass: res.status === 200 && Array.isArray(items) && !leaked, contentChecked: true };
  });
  await step('GET /admin/v2/users', 'admin-users-filter', async () => {
    const res = await request(port, 'GET', '/admin/v2/users?verificationStatus=pending', { token: admin });
    const ids = ((res.json && res.json.items) || []).map((row) => row.id);
    return { expected: { status: 200, includes: true }, actual: { status: res.status, includes: ids.includes('b01-pending') }, pass: res.status === 200 && ids.includes('b01-pending'), contentChecked: true };
  });
  await step('GET /admin/v2/users/:id', 'admin-user-missing', async () => {
    const res = await request(port, 'GET', '/admin/v2/users/missing-user', { token: admin });
    return { expected: { status: 404 }, actual: { status: res.status }, pass: res.status === 404, contentChecked: true };
  });
  await step('GET /admin/v2/users/:id', 'admin-user-ok', async () => {
    const res = await request(port, 'GET', '/admin/v2/users/b01-buyer', { token: admin });
    const row = res.json && res.json.user;
    return { expected: { status: 200, stats: true, leaked: false }, actual: { status: res.status, id: row && row.id, stats: Boolean(res.json && res.json.stats), leaked: !noPassword(row) }, pass: res.status === 200 && row && row.id === 'b01-buyer' && res.json.stats && noPassword(row), contentChecked: true };
  });
  await step('GET /admin/v2/verifications', 'verifications-support', async () => {
    const res = await request(port, 'GET', '/admin/v2/verifications', { token: support });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('GET /admin/v2/verifications', 'verifications-pending', async () => {
    const res = await request(port, 'GET', '/admin/v2/verifications', { token: admin });
    const ids = ((res.json && res.json.items) || []).map((row) => row.id);
    return { expected: { status: 200, includes: true }, actual: { status: res.status, includes: ids.includes('b01-pending') }, pass: res.status === 200 && ids.includes('b01-pending'), contentChecked: true };
  });
  await step('PATCH /admin/v2/users/:id', 'admin-patch-support', async () => {
    const res = await request(port, 'PATCH', '/admin/v2/users/b01-buyer', { token: support, body: { city: 'مكة' } });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('PATCH /admin/v2/users/:id', 'admin-patch-city', async () => {
    const res = await request(port, 'PATCH', '/admin/v2/users/b01-buyer', { token: admin, body: { city: 'الدمام' } });
    const saved = runtime.store.users.get('b01-buyer').city === 'الدمام';
    return { expected: { status: 200, saved: true }, actual: { status: res.status, saved }, pass: res.status === 200 && saved, contentChecked: true, effectRequired: true, effectOk: saved };
  });
  await step('PATCH /admin/v2/users/:id', 'admin-patch-ignores-verification', async () => {
    const before = runtime.store.users.get('b01-reject').verificationStatus;
    const res = await request(port, 'PATCH', '/admin/v2/users/b01-reject', { token: admin, body: { verificationStatus: 'approved' } });
    const after = runtime.store.users.get('b01-reject').verificationStatus;
    return { expected: { unchanged: true }, actual: { status: res.status, unchanged: before === after }, pass: res.status === 200 && before === after, contentChecked: true, effectRequired: true, effectOk: before === after };
  });

  await step('POST /admin/v2/users/:id/verify', 'verify-bad-action', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-pending/verify', { token: admin, body: { action: 'nope' } });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-support', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-pending/verify', { token: support, body: { action: 'approve' } });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-approve', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-pending/verify', {
      token: admin, body: { action: 'approve', note: 'قبول' }, headers: { 'idempotency-key': 'b01-approve-1' },
    });
    const userRow = runtime.store.users.get('b01-pending');
    const audited = (runtime.store.auditEvents || []).some((row) => row.action === 'user.verify.approve' && row.entityId === 'b01-pending');
    const notice = (runtime.store.messages || []).some((row) => row && String(row.id || '').includes('b01-pending'));
    const ok = res.status === 200 && userRow.verificationStatus === 'approved' && audited && notice;
    return { expected: { status: 200, approved: true, audit: true, notice: true }, actual: { status: res.status, approved: userRow.verificationStatus === 'approved', audit: audited, notice }, pass: ok, contentChecked: true, effectRequired: true, effectOk: ok };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-replay', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-pending/verify', {
      token: admin, body: { action: 'approve', note: 'قبول' }, headers: { 'idempotency-key': 'b01-approve-1' },
    });
    return { expected: { status: 200, replayed: true }, actual: { status: res.status, replayed: Boolean(res.json && res.json.replayed) }, pass: res.status === 200 && Boolean(res.json && res.json.replayed), contentChecked: true };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-mismatch', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-pending/verify', {
      token: admin, body: { action: 'approve', note: 'ملاحظة أخرى' }, headers: { 'idempotency-key': 'b01-approve-1' },
    });
    return { expected: { status: 409 }, actual: { status: res.status, code: res.json && res.json.code }, pass: res.status === 409, contentChecked: true };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-reject', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-reject/verify', { token: admin, body: { action: 'reject', note: 'رفض' } });
    const status = runtime.store.users.get('b01-reject').verificationStatus;
    return { expected: { status: 200, verificationStatus: 'rejected' }, actual: { status: res.status, verificationStatus: status }, pass: res.status === 200 && status === 'rejected', contentChecked: true, effectRequired: true, effectOk: status === 'rejected' };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-suspend', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-suspend/verify', { token: admin, body: { action: 'suspend', note: 'تعليق' } });
    const status = runtime.store.users.get('b01-suspend').verificationStatus;
    return { expected: { status: 200, verificationStatus: 'suspended' }, actual: { status: res.status, verificationStatus: status }, pass: res.status === 200 && status === 'suspended', contentChecked: true, effectRequired: true, effectOk: status === 'suspended' };
  });
  await step('POST /admin/v2/users/:id/verify', 'verify-request-docs', async () => {
    const res = await request(port, 'POST', '/admin/v2/users/b01-docs/verify', { token: admin, body: { action: 'request_docs', note: 'مستندات' } });
    const row = runtime.store.users.get('b01-docs');
    return {
      expected: { status: 200, verificationStatus: 'pending', note: 'مستندات' },
      actual: { status: res.status, verificationStatus: row.verificationStatus, note: row.verificationNote },
      pass: res.status === 200 && row.verificationStatus === 'pending' && row.verificationNote === 'مستندات',
      contentChecked: true,
      effectRequired: true,
      effectOk: row.verificationNote === 'مستندات',
    };
  });

  await step('POST /verification/documents', 'upload-anon', async () => {
    const res = await request(port, 'POST', '/verification/documents', multipart('doc.jpg'));
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-no-file', async () => {
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, body: {} });
    return { expected: { status: 400 }, actual: { status: res.status }, pass: res.status === 400, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-buyer', async () => {
    const before = fileCount(path.join(dir, 'verification'));
    const res = await request(port, 'POST', '/verification/documents', { token: buyer, ...multipart('buyer.jpg') });
    const after = fileCount(path.join(dir, 'verification'));
    return { expected: { status: 400, filesAdded: 0 }, actual: { status: res.status, filesAdded: after - before }, pass: res.status === 400 && after === before, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-fake-jpeg', async () => {
    const before = fileCount(path.join(dir, 'verification'));
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('note.jpg', 'image/jpeg', Buffer.from('not a jpeg')) });
    const after = fileCount(path.join(dir, 'verification'));
    return { expected: { status: 400, filesAdded: 0 }, actual: { status: res.status, code: res.json && res.json.code, filesAdded: after - before }, pass: res.status === 400 && after === before, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-truncated', async () => {
    const before = fileCount(path.join(dir, 'verification'));
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('short.jpg', 'image/jpeg', samples.truncatedJpeg) });
    const signed = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('cut.jpg', 'image/jpeg', samples.signedGarbageJpeg) });
    const after = fileCount(path.join(dir, 'verification'));
    const ok = res.status === 400 && signed.status === 400 && after === before;
    return { expected: { status: 400, signed: 400, filesAdded: 0 }, actual: { status: res.status, signed: signed.status, filesAdded: after - before }, pass: ok, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-bad-pdf', async () => {
    const before = fileCount(path.join(dir, 'verification'));
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('note.pdf', 'application/pdf', samples.fakePdf) });
    const after = fileCount(path.join(dir, 'verification'));
    return { expected: { status: 400, filesAdded: 0 }, actual: { status: res.status, filesAdded: after - before }, pass: res.status === 400 && after === before, contentChecked: true };
  });
  const maxBytes = 15 * 1024 * 1024;
  await step('POST /verification/documents', 'upload-limit-exact', async () => {
    const body = samples.jpegOfSize(maxBytes);
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('exact.jpg', 'application/octet-stream', body) });
    return { expected: { status: 201 }, actual: { status: res.status }, pass: res.status === 201, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-limit-plus', async () => {
    const before = fileCount(path.join(dir, 'verification'));
    const body = Buffer.alloc(maxBytes + 1, 0);
    body[0] = 0xff; body[1] = 0xd8; body[2] = 0xff;
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('plus.jpg', 'image/jpeg', body) });
    const after = fileCount(path.join(dir, 'verification'));
    return { expected: { status: 413, filesAdded: 0 }, actual: { status: res.status, code: res.json && res.json.code, filesAdded: after - before }, pass: res.status === 413 && after === before, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-oversize', async () => {
    const before = fileCount(path.join(dir, 'verification'));
    const body = Buffer.alloc(maxBytes + 64, 0);
    body[0] = 0xff; body[1] = 0xd8; body[2] = 0xff;
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('big.jpg', 'image/jpeg', body) });
    const after = fileCount(path.join(dir, 'verification'));
    return { expected: { status: 413, filesAdded: 0 }, actual: { status: res.status, filesAdded: after - before }, pass: res.status === 413 && after === before, contentChecked: true };
  });
  const jpegSha = crypto.createHash('sha256').update(samples.jpeg).digest('hex');
  let docId = null;
  await step('POST /verification/documents', 'upload-png', async () => {
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('ok.png', 'application/octet-stream', samples.png()) });
    return { expected: { status: 201 }, actual: { status: res.status }, pass: res.status === 201, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-pdf', async () => {
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('ok.pdf', 'text/plain', samples.pdf()) });
    return { expected: { status: 201 }, actual: { status: res.status }, pass: res.status === 201, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-webp', async () => {
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipartBytes('ok.webp', 'image/jpeg', samples.webp) });
    return { expected: { status: 201 }, actual: { status: res.status }, pass: res.status === 201, contentChecked: true };
  });
  await step('POST /verification/documents', 'upload-merchant', async () => {
    const res = await request(port, 'POST', '/verification/documents', { token: merchant, ...multipart('merchant.jpg') });
    docId = res.json && res.json.document && res.json.document.id;
    const saved = runtime.store.users.get('b01-merchant');
    const hidden = res.json && res.json.document && !res.json.document.path;
    const ok = res.status === 201 && docId && saved.verificationStatus === 'pending' && hidden;
    return { expected: { status: 201, pending: true, pathHidden: true }, actual: { status: res.status, pending: saved.verificationStatus === 'pending', pathHidden: hidden }, pass: ok, contentChecked: true, effectRequired: true, effectOk: ok };
  });
  await step('GET /admin/v2/users/:id/documents/:docId', 'doc-anon', async () => {
    const res = await request(port, 'GET', `/admin/v2/users/b01-merchant/documents/${docId || 'none'}`);
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /admin/v2/users/:id/documents/:docId', 'doc-support', async () => {
    const res = await request(port, 'GET', `/admin/v2/users/b01-merchant/documents/${docId}`, { token: support });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('GET /admin/v2/users/:id/documents/:docId', 'doc-owner-admin', async () => {
    const res = await request(port, 'GET', `/admin/v2/users/b01-merchant/documents/${docId}`, { token: admin });
    const content = res.sha256 === jpegSha;
    return { expected: { status: 200, content: true }, actual: { status: res.status, content }, pass: res.status === 200 && content, contentChecked: true };
  });
  await step('GET /admin/v2/users/:id/documents/:docId', 'doc-missing', async () => {
    const res = await request(port, 'GET', '/admin/v2/users/b01-merchant/documents/missing-doc', { token: admin });
    return { expected: { status: 404 }, actual: { status: res.status }, pass: res.status === 404, contentChecked: true };
  });
  await step('GET /admin/v2/users/:id/documents/:docId', 'doc-query-token', async () => {
    const res = await request(port, 'GET', `/admin/v2/users/b01-merchant/documents/${docId}?t=${encodeURIComponent(admin)}`);
    return {
      expected: { status: 401 },
      actual: { status: res.status, bytes: res.bytes > 2 },
      pass: res.status === 401,
      productDefect: res.status === 200,
      contentChecked: true,
      note: 'تمرير التوكن في query t يجعله قابلاً للتسرب عبر السجلات',
    };
  });

  await step('PATCH /admin/users/:id', 'legacy-patch-no-key', async () => {
    const res = await request(port, 'PATCH', '/admin/users/b01-legacy');
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('PATCH /admin/users/:id', 'legacy-patch-name', async () => {
    const res = await request(port, 'PATCH', '/admin/users/b01-legacy', { headers: adminKey, body: { name: 'اسم إداري' } });
    const saved = runtime.store.users.get('b01-legacy').name === 'اسم إداري';
    return { expected: { status: 200, saved: true }, actual: { status: res.status, saved }, pass: res.status === 200 && saved, contentChecked: true, effectRequired: true, effectOk: saved };
  });
  await step('PATCH /admin/users/:id', 'legacy-patch-privilege', async () => {
    const res = await request(port, 'PATCH', '/admin/users/b01-legacy', {
      headers: adminKey, body: { verificationStatus: 'approved', accountRole: 'heritage_advertiser' },
    });
    const row = runtime.store.users.get('b01-legacy');
    const unchanged = row.verificationStatus === 'pending' && row.accountRole === 'buyer';
    return {
      expected: { verificationUnchanged: true, roleUnchanged: true },
      actual: { status: res.status, verificationUnchanged: row.verificationStatus === 'pending', roleUnchanged: row.accountRole === 'buyer' },
      pass: unchanged,
      productDefect: !unchanged,
      contentChecked: true,
      effectRequired: true,
      effectOk: true,
    };
  });
  await step('DELETE /admin/users/:id', 'legacy-delete-no-key', async () => {
    const res = await request(port, 'DELETE', '/admin/users/b01-legacy-delete');
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('DELETE /admin/users/:id', 'legacy-delete-missing', async () => {
    const res = await request(port, 'DELETE', '/admin/users/missing-user', { headers: adminKey });
    return { expected: { status: 404 }, actual: { status: res.status }, pass: res.status === 404, contentChecked: true };
  });
  await step('DELETE /admin/users/:id', 'legacy-delete-ok', async () => {
    const res = await request(port, 'DELETE', '/admin/users/b01-legacy-delete', { headers: adminKey });
    const gone = !runtime.store.users.get('b01-legacy-delete');
    return { expected: { status: 200, gone: true }, actual: { status: res.status, gone }, pass: res.status === 200 && gone, contentChecked: true, effectRequired: true, effectOk: gone };
  });
  await step('DELETE /admin/v2/users/:id', 'admin-delete-support', async () => {
    const res = await request(port, 'DELETE', '/admin/v2/users/b01-v2-delete', { token: support });
    return { expected: { status: 403 }, actual: { status: res.status }, pass: res.status === 403, contentChecked: true };
  });
  await step('DELETE /admin/v2/users/:id', 'admin-delete-missing', async () => {
    const res = await request(port, 'DELETE', '/admin/v2/users/missing-user', { token: admin });
    return { expected: { status: 404 }, actual: { status: res.status }, pass: res.status === 404, contentChecked: true };
  });
  await step('DELETE /admin/v2/users/:id', 'admin-delete-ok', async () => {
    const res = await request(port, 'DELETE', '/admin/v2/users/b01-v2-delete', { token: admin });
    const gone = !runtime.store.users.get('b01-v2-delete');
    return { expected: { status: 200, gone: true }, actual: { status: res.status, gone }, pass: res.status === 200 && gone, contentChecked: true, effectRequired: true, effectOk: gone };
  });
  await step('DELETE /users/me', 'delete-unconfirmed', async () => {
    const res = await request(port, 'DELETE', '/users/me', { token: deleteToken, body: {} });
    const remains = Boolean(runtime.store.users.get('b01-delete-self'));
    return { expected: { status: 400, remains: true }, actual: { status: res.status, remains }, pass: res.status === 400 && remains, contentChecked: true, effectRequired: true, effectOk: remains };
  });
  await step('DELETE /users/me', 'delete-confirmed', async () => {
    const res = await request(port, 'DELETE', '/users/me', { token: deleteToken, body: { confirm: 'DELETE' } });
    const me = await request(port, 'GET', '/auth/me', { token: deleteToken });
    const gone = !runtime.store.users.get('b01-delete-self');
    return { expected: { status: 200, gone: true, later: 401 }, actual: { status: res.status, gone, later: me.status }, pass: res.status === 200 && gone && me.status === 401, contentChecked: true, effectRequired: true, effectOk: gone };
  });
  await step('POST /auth/login', 'login-deleted', async () => {
    const res = await request(port, 'POST', '/auth/login', { body: { email: 'b01-delete-self@example.test', password: USER_PASS } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
  await step('GET /auth/me', 'me-disabled-session', async () => {
    const created = await request(port, 'POST', '/auth/register', {
      body: { email: 'b01-live-disable@example.test', password: USER_PASS, name: 'تعطيل' },
    });
    const token = created.json && created.json.idToken;
    const userId = created.json && created.json.userId;
    const row = runtime.store.users.get(userId);
    row.active = false;
    row.accountState = 'disabled';
    const res = await request(port, 'GET', '/auth/me', { token });
    return {
      expected: { status: 403 },
      actual: { status: res.status, code: res.json && res.json.code },
      pass: res.status === 403,
      contentChecked: true,
    };
  });
  await step('POST /auth/reset-password', 'reset-expired', async () => {
    const realNow = Date.now;
    try {
      const sent = await request(port, 'POST', '/auth/forgot-password', { body: { email: 'b01-other@example.test' } });
      const captured = [...(ctx.mailCapture || [])].reverse().find((row) => row.to === 'b01-other@example.test');
      Date.now = () => realNow() + (31 * 60 * 1000);
      const res = await request(port, 'POST', '/auth/reset-password', { body: { token: captured && captured.token, password: 'Batch01-Reset-Pass' } });
      return { expected: { created: 200, status: 401 }, actual: { created: sent.status, status: res.status }, pass: sent.status === 200 && res.status === 401, contentChecked: true };
    } finally {
      Date.now = realNow;
    }
  });
  await step('POST /auth/reset-password', 'reset-concurrent', async () => {
    const sent = await request(port, 'POST', '/auth/forgot-password', { body: { email: 'b01-role@example.test' } });
    const captured = [...(ctx.mailCapture || [])].reverse().find((row) => row.to === 'b01-role@example.test');
    const body = { token: captured && captured.token, password: 'Batch01-Reset-Pass' };
    const pair = await Promise.all([
      request(port, 'POST', '/auth/reset-password', { body }),
      request(port, 'POST', '/auth/reset-password', { body }),
    ]);
    const successes = pair.filter((row) => row.status === 200).length;
    return { expected: { created: 200, successes: 1 }, actual: { created: sent.status, successes }, pass: sent.status === 200 && successes === 1, contentChecked: true };
  });
  await step('POST /auth/reset-password', 'reset-ok', async () => {
    const captured = (ctx.mailCapture || []).find((row) => row.to === 'b01-buyer@example.test');
    const res = await request(port, 'POST', '/auth/reset-password', { body: { token: captured && captured.token, password: 'Batch01-Reset-Pass' } });
    const oldLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-buyer@example.test', password: USER_PASS } });
    const newLogin = await request(port, 'POST', '/auth/login', { body: { email: 'b01-buyer@example.test', password: 'Batch01-Reset-Pass' } });
    const ok = res.status === 200 && oldLogin.status === 401 && newLogin.status === 200;
    return {
      expected: { status: 200, oldPassword: 401, newPassword: 200 },
      actual: { status: res.status, oldPassword: oldLogin.status, newPassword: newLogin.status },
      pass: ok,
      contentChecked: true,
      effectRequired: true,
      effectOk: ok,
    };
  });
  await step('POST /auth/reset-password', 'reset-reuse', async () => {
    const captured = (ctx.mailCapture || []).find((row) => row.to === 'b01-buyer@example.test');
    const res = await request(port, 'POST', '/auth/reset-password', { body: { token: captured && captured.token, password: 'Batch01-Reset-Pass' } });
    return { expected: { status: 401 }, actual: { status: res.status }, pass: res.status === 401, contentChecked: true };
  });
}

function writeJson(file, value) {
  const body = { ...value };
    if (process.env.BATCH_RUN_ID) {
      body.runId = process.env.BATCH_RUN_ID;
      body.stamp = process.env.BATCH_STAMP || '';
      body.scenarioId = process.env.BATCH_SCENARIO || '';
    }
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(body, null, 2));
  fs.renameSync(tmp, file);
}

async function modeJsonFile(outFile) {
  let fail = false;
  const ctx = await boot({
    users: { 'b01-json-user': user('b01-json-user', { verificationStatus: 'pending', accountRole: 'heritage_advertiser' }) },
    adminUsers: { 'b01-super': hashedAdmin('b01-super', 'super_admin') },
    messages: [],
  }, { options: { beforePersist() { if (!fail) return; const err = new Error('forced'); err.code = 'STORE_PERSIST_FAILED'; throw err; } } });
  try {
    const { signToken } = require(path.join(ROOT, 'admin/auth'));
    const token = signToken({ sub: 'b01-super', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
    fail = true;
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'b01-json-key' };
    const first = await request(ctx.port, 'POST', '/admin/v2/users/b01-json-user/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const memoryAfterFirst = ctx.runtime.store.users.get('b01-json-user').verificationStatus;
    const diskParsed = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'store.json'), 'utf8'));
    const diskAfterFirst = diskParsed.users['b01-json-user'].verificationStatus;
    const second = await request(ctx.port, 'POST', '/admin/v2/users/b01-json-user/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const memoryAfterSecond = ctx.runtime.store.users.get('b01-json-user');
    const actual = {
      firstStatus: first.status,
      memoryAfterFirst,
      diskAfterFirst,
      retractedTestError: memoryAfterFirst === 'pending' && diskAfterFirst === 'pending',
      secondStatus: second.status,
      secondReplayed: Boolean(second.json && second.json.replayed),
      secondUser: second.json && second.json.verificationStatus,
      memoryAfterSecond: memoryAfterSecond && memoryAfterSecond.verificationStatus,
    };
    const falseReplay = actual.secondUser === 'approved' && (actual.memoryAfterSecond === 'pending' || actual.diskAfterFirst === 'pending');
    const consistent = actual.memoryAfterFirst === 'pending' && actual.diskAfterFirst === 'pending' && !falseReplay;
    writeJson(outFile, { actual, pass: actual.firstStatus === 503 && consistent, productDefect: !consistent });
  } finally {
    await ctx.close();
  }
}

async function modeJsonEmpty(outFile) {
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b01-src-'));
  fs.cpSync(ROOT, copy, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(ROOT, src);
      if (!rel) return true;
      if (['node_modules', 'evidence', '.git', 'coverage'].some((name) => rel === name || rel.startsWith(`${name}${path.sep}`))) return false;
      if (rel === path.join('data', 'store.json') || rel.endsWith('.zip')) return false;
      return true;
    },
  });
  const legacy = path.join(copy, 'data', 'store.json');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b01-empty-'));
  const dataFile = path.join(dataDir, 'store.json');
  if (fs.existsSync(legacy) || fs.existsSync(dataFile)) throw new Error('empty fixture is not empty');
  let fail = false;
  const ctx = await boot(null, {
    dataDir,
    indexPath: path.join(copy, 'index.js'),
    options: { beforePersist() { if (!fail) return; const err = new Error('forced'); err.code = 'STORE_PERSIST_FAILED'; throw err; } },
  });
  try {
    const seededOps = Boolean(ctx.runtime.store.verificationOps);
    ctx.runtime.store.users.set('b01-empty-user', user('b01-empty-user', { verificationStatus: 'pending', accountRole: 'heritage_advertiser' }));
    ctx.runtime.store.adminUsers.set('b01-super', hashedAdmin('b01-super', 'super_admin'));
    const { signToken } = require(path.join(ROOT, 'admin/auth'));
    const token = signToken({ sub: 'b01-super', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
    fail = true;
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'b01-empty-key' };
    const first = await request(ctx.port, 'POST', '/admin/v2/users/b01-empty-user/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const memoryStatus = ctx.runtime.store.users.get('b01-empty-user').verificationStatus;
    const diskExists = fs.existsSync(dataFile);
    const disk = diskExists ? JSON.parse(fs.readFileSync(dataFile, 'utf8')) : null;
    const diskStatus = disk && disk.users && disk.users['b01-empty-user'] ? disk.users['b01-empty-user'].verificationStatus : 'absent';
    const second = await request(ctx.port, 'POST', '/admin/v2/users/b01-empty-user/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const actual = {
      legacyMissing: true,
      dataFileMissingBeforeBoot: true,
      verificationOpsSeeded: seededOps,
      firstStatus: first.status,
      memoryStatus,
      diskStatus,
      secondStatus: second.status,
      secondReplayed: Boolean(second.json && second.json.replayed),
      secondUser: second.json && second.json.verificationStatus,
    };
    const falseReplay = actual.secondUser === 'approved' && (actual.memoryStatus === 'pending' || actual.diskStatus === 'pending' || actual.diskStatus === 'absent');
    writeJson(outFile, { actual, pass: actual.firstStatus === 503 && !falseReplay, productDefect: falseReplay });
  } finally {
    await ctx.close();
  }
}

async function modeMixed(outFile) {
  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const pool = new Pool({ connectionString: ISOLATED, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('target mismatch');
  let fail = false;
  const ctx = await boot({
    users: { 'b01-mix-user': user('b01-mix-user', { verificationStatus: 'pending', accountRole: 'heritage_advertiser' }) },
    adminUsers: { 'b01-super': hashedAdmin('b01-super', 'super_admin') },
    messages: [],
  }, {
    readyDomain: true,
    options: {
      domainDatabaseUrl: ISOLATED,
      beforePersist() { if (!fail) return; const err = new Error('forced'); err.code = 'STORE_PERSIST_FAILED'; throw err; },
    },
  });
  try {
    const { signToken } = require(path.join(ROOT, 'admin/auth'));
    const token = signToken({ sub: 'b01-super', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
    fail = true;
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'b01-mix-key' };
    const first = await request(ctx.port, 'POST', '/admin/v2/users/b01-mix-user/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const memoryStatus = ctx.runtime.store.users.get('b01-mix-user').verificationStatus;
    const disk = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'store.json'), 'utf8'));
    const diskStatus = disk.users['b01-mix-user'].verificationStatus;
    const memoryKey = Boolean(ctx.runtime.store.verificationOps && ctx.runtime.store.verificationOps.keys && ctx.runtime.store.verificationOps.keys['admin-verify:b01-super:b01-mix-user:b01-mix-key']);
    const diskKey = Boolean(disk.verificationOps && disk.verificationOps.keys && disk.verificationOps.keys['admin-verify:b01-super:b01-mix-user:b01-mix-key']);
    const second = await request(ctx.port, 'POST', '/admin/v2/users/b01-mix-user/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const actual = {
      firstStatus: first.status,
      memoryStatus,
      diskStatus,
      memoryKey,
      diskKey,
      secondStatus: second.status,
      secondReplayed: Boolean(second.json && second.json.replayed),
      secondUser: second.json && second.json.verificationStatus,
    };
    const falseReplay = actual.secondStatus === 200 && actual.secondUser === 'approved' && actual.diskStatus === 'pending';
    writeJson(outFile, { actual, pass: !falseReplay && actual.memoryStatus === actual.diskStatus, productDefect: falseReplay || actual.memoryStatus !== actual.diskStatus });
  } finally {
    await ctx.close();
    await pool.query(`DELETE FROM domain_messages WHERE id LIKE 'notice:%b01-mix-user%' OR owner_id = 'b01-mix-user'`).catch(() => {});
    await pool.end();
  }
}

async function modeNoChange(outFile) {
  let fail = false;
  const ctx = await boot({
    users: { 'b01-same-user': user('b01-same-user', { verificationStatus: 'pending', accountRole: 'heritage_advertiser' }) },
    adminUsers: { 'b01-super': hashedAdmin('b01-super', 'super_admin') },
    messages: [],
  }, { options: { beforePersist() { if (!fail) return; const err = new Error('forced'); err.code = 'STORE_PERSIST_FAILED'; throw err; } } });
  try {
    const { signToken } = require(path.join(ROOT, 'admin/auth'));
    const token = signToken({ sub: 'b01-super', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
    const first = await request(ctx.port, 'POST', '/admin/v2/users/b01-same-user/verify', {
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'b01-same-1' },
      body: { action: 'approve', note: 'قبول' },
    });
    fail = true;
    const second = await request(ctx.port, 'POST', '/admin/v2/users/b01-same-user/verify', {
      headers: { authorization: `Bearer ${token}`, 'idempotency-key': 'b01-same-2' },
      body: { action: 'approve', note: 'قبول' },
    });
    const health = await request(ctx.port, 'GET', '/health');
    const actual = { firstStatus: first.status, secondStatus: second.status, health: health.status, alive: true };
    writeJson(outFile, { actual, pass: first.status === 200 && second.status === 503 && health.status === 200, productDefect: false });
  } finally {
    await ctx.close();
  }
}

async function modeOpsRecovery(outFile) {
  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const pool = new Pool({ connectionString: ISOLATED, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('target mismatch');
  const ctx = await boot({
    users: { 'b01-ops-user': user('b01-ops-user', { verificationStatus: 'pending', accountRole: 'heritage_advertiser' }) },
    adminUsers: { 'b01-super': hashedAdmin('b01-super', 'super_admin') },
    messages: [],
  }, { readyDomain: true, options: { domainDatabaseUrl: ISOLATED } });
  let dataDir = ctx.dir;
  try {
    const { signToken } = require(path.join(ROOT, 'admin/auth'));
    const token = signToken({ sub: 'b01-super', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
    ctx.runtime.domainStore.setFault('commit');
    const approved = await request(ctx.port, 'POST', '/admin/v2/users/b01-ops-user/verify', {
      headers: { authorization: `Bearer ${token}` },
      body: { action: 'approve', note: 'قبول' },
    });
    const diskBefore = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'store.json'), 'utf8'));
    const before = ((diskBefore.verificationOps && diskBefore.verificationOps.notices) || []).find((row) => row.userId === 'b01-ops-user');
    await ctx.close();
    const { createApp } = require(path.join(ROOT, 'index.js'));
    const { startServer } = require(path.join(ROOT, 'src/bootstrap/startServer'));
    const runtime = createApp({
      dataDir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false,
      domainDatabaseUrl: ISOLATED,
    });
    const handle = startServer(runtime);
    let afterStatus = null;
    let messages = 0;
    try {
      await handle.whenListening;
      await new Promise((resolve) => setTimeout(resolve, 1500));
      const diskAfter = JSON.parse(fs.readFileSync(path.join(dataDir, 'store.json'), 'utf8'));
      const after = ((diskAfter.verificationOps && diskAfter.verificationOps.notices) || []).find((row) => row.userId === 'b01-ops-user');
      afterStatus = after ? after.status : 'absent';
      const counted = await pool.query(`SELECT count(*)::int AS n FROM domain_messages WHERE id LIKE 'notice:%b01-ops-user%'`);
      messages = counted.rows[0].n;
    } finally {
      await handle.shutdown();
    }
    const beforeStatus = before ? before.status : 'absent';
    const automaticDrain = beforeStatus !== 'delivered' && afterStatus === 'delivered';
    const actual = { approveStatus: approved.status, beforeStatus, afterStatus, domainMessages: messages, automaticDrain, newVerifySent: false, messagesGetSent: false };
    writeJson(outFile, { actual, pass: automaticDrain, productDefect: !automaticDrain });
  } finally {
    await pool.query(`DELETE FROM domain_messages WHERE id LIKE 'notice:%b01-ops-user%' OR owner_id = 'b01-ops-user'`).catch(() => {});
    await pool.end();
  }
}

async function modeIdentityRecovery(outFile) {
  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const eventId = `b01-boot-identity-${Date.now()}`;
  const pool = new Pool({ connectionString: ISOLATED, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('target mismatch');
  await pool.query(
    `INSERT INTO identity_notice_outbox (event_id, user_id, payload) VALUES ($1, $2, $3::jsonb)`,
    [eventId, 'b01-notice-user', JSON.stringify({ userId: 'b01-notice-user', title: 'b01', body: 'b01', eventId })],
  );
  await pool.end();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b01-id-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, messages: [] }));
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { startServer } = require(path.join(ROOT, 'src/bootstrap/startServer'));
  const runtime = createApp({
    dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false,
    identityDatabaseUrl: ISOLATED, domainDatabaseUrl: ISOLATED,
  });
  const handle = startServer(runtime);
  const check = new Pool({ connectionString: ISOLATED, max: 1 });
  try {
    await handle.whenListening;
    await new Promise((resolve) => setTimeout(resolve, 1600));
    const notice = await check.query(`SELECT delivered_at IS NOT NULL AS delivered FROM identity_notice_outbox WHERE event_id = $1`, [eventId]);
    const delivered = Boolean(notice.rows[0] && notice.rows[0].delivered);
    const actual = { delivered, newVerifySent: false, messagesGetSent: false };
    writeJson(outFile, { actual, pass: delivered, productDefect: !delivered });
  } finally {
    await handle.shutdown();
    await check.query(`DELETE FROM identity_notice_outbox WHERE event_id = $1`, [eventId]).catch(() => {});
    await check.query(`DELETE FROM domain_messages WHERE id = $1`, [`notice:${eventId}`]).catch(() => {});
    await check.end();
  }
}

async function modeExpiry(outFile) {
  const realNow = Date.now;
  let now = realNow.call(Date);
  Date.now = () => now;
  const ctx = await boot(seedStore());
  try {
    const sent = await request(ctx.port, 'POST', '/auth/otp/send', { body: { phone: '500000007' } });
    const immediate = await request(ctx.port, 'POST', '/auth/otp/verify', { body: { phone: '500000008', code: '000000' } });
    now += (5 * 60 * 1000) + 1;
    const expired = await request(ctx.port, 'POST', '/auth/otp/verify', { body: { phone: '500000007', code: sent.json && sent.json.devCode } });
    const actual = { send: sent.status, control: immediate.status, expired: expired.status };
    writeJson(outFile, { actual, pass: sent.status === 200 && expired.status === 401, productDefect: expired.status !== 401 });
  } finally {
    Date.now = realNow;
    await ctx.close();
  }
}

async function modeProduction(outFile) {
  const ctx = await boot({ users: {}, messages: [] });
  try {
    const res = await request(ctx.port, 'POST', '/auth/otp/send', { body: { phone: '500000010' } });
    const body = res.json || {};
    const actual = { status: res.status, devCodePresent: Object.prototype.hasOwnProperty.call(body, 'devCode') };
    writeJson(outFile, { actual, pass: res.status === 503 && actual.devCodePresent === false, productDefect: actual.devCodePresent === true || res.status === 200 });
  } finally {
    await ctx.close();
  }
}

async function modeRestart(outFile) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b01-restart-'));
  const first = await boot({ users: {}, messages: [], adminUsers: {} }, { dataDir: dir });
  let created = false;
  try {
    const res = await request(first.port, 'POST', '/auth/register', { body: { email: 'b01-restart@example.test', password: USER_PASS, name: 'باقي' } });
    created = res.status === 201;
  } finally {
    await first.close();
  }
  const second = await boot(null, { dataDir: dir });
  try {
    const login = await request(second.port, 'POST', '/auth/login', { body: { email: 'b01-restart@example.test', password: USER_PASS } });
    const actual = { created, login: login.status, userId: login.json && login.json.userId };
    writeJson(outFile, { actual, pass: created && login.status === 200, productDefect: false });
  } finally {
    await second.close();
  }
}

const rc3 = require('./rc3_modes');

async function runMode(mode, outFile) {
  installRedaction();
  const deps = {
    boot, request, writeJson, seedStore, multipart, fileCount, noPassword,
    USER_PASS, ADMIN_PASS, ROOT, ISOLATED,
  };
  if (mode === '--json-file') return modeJsonFile(outFile);
  if (mode === '--json-empty') return modeJsonEmpty(outFile);
  if (mode === '--mixed') return modeMixed(outFile);
  if (mode === '--nochange') return modeNoChange(outFile);
  if (mode === '--ops') return modeOpsRecovery(outFile);
  if (mode === '--identity') return modeIdentityRecovery(outFile);
  if (mode === '--expiry') return modeExpiry(outFile);
  if (mode === '--production') return modeProduction(outFile);
  if (mode === '--restart') return modeRestart(outFile);
  if (mode === '--session-clock') return modeSessionClock(outFile);
  if (mode === '--identity-auth') return modeIdentityAuth(outFile);
  if (mode === '--mail-absent') return rc3.modeMailAbsent(outFile, deps);
  if (mode === '--mail-fail') return rc3.modeMailFail(outFile, deps);
  if (mode === '--upload-fault') return rc3.modeUploadFault(outFile, deps);
  if (mode === '--upload-pg') return rc3.modeUploadPg(outFile, deps);
  if (mode === '--migrate') return rc3.modeMigrate(outFile, deps);
  if (mode === '--delete-docs') return rc3.modeDeleteDocs(outFile, deps);
  if (mode === '--ui') return rc3.modeUi(outFile, deps);
  throw new Error(`unknown mode ${mode}`);
}

async function modeSessionClock(outFile) {
  const ctx = await boot(seedStore());
  const realNow = Date.now;
  try {
    const login = await request(ctx.port, 'POST', '/auth/login', {
      body: { email: 'b01-buyer@example.test', password: USER_PASS },
    });
    const token = login.json && login.json.idToken;
    const before = await request(ctx.port, 'GET', '/auth/me', { token });
    Date.now = () => realNow() + (60 * 60 * 1000) + 1000;
    const after = await request(ctx.port, 'GET', '/auth/me', { token });
    const actual = { before: before.status, after: after.status };
    writeJson(outFile, {
      actual,
      pass: before.status === 200 && after.status === 401,
      productDefect: before.status === 200 && after.status === 200,
      assertions: ['session accepted before expiry and rejected one hour later'],
    });
  } finally {
    Date.now = realNow;
    await ctx.close();
  }
}

async function modeIdentityAuth(outFile) {
  const { Pool } = require(path.join(ROOT, 'node_modules/pg'));
  const { hashPassword } = require(path.join(ROOT, 'admin/auth'));
  const pool = new Pool({ connectionString: ISOLATED, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('target mismatch');
  const stamp = Date.now();
  const email = `rc3b01-${stamp}@example.test`;
  const deleteEmail = `rc3del-${stamp}@example.test`;
  const adminEmail = `rc3-admin-${stamp}@example.test`;
  const ctx = await boot({ users: {}, adminUsers: {}, messages: [] }, {
    options: { identityDatabaseUrl: ISOLATED },
  });
  const realNow = Date.now;
  const createdIds = [];
  let closed = false;
  try {
    await ctx.runtime.ensureIdentityReady();
    const created = await request(ctx.port, 'POST', '/auth/register', {
      body: { email, password: USER_PASS, name: 'قاعدة' },
    });
    const userId = created.json && created.json.userId;
    if (userId) createdIds.push(userId);
    const bad = await request(ctx.port, 'POST', '/auth/login', { body: { email, password: 'wrong-pass' } });
    const good = await request(ctx.port, 'POST', '/auth/login', { body: { email, password: USER_PASS } });
    const token = good.json && good.json.idToken;
    const refresh = good.json && good.json.refreshToken;
    const stored = await pool.query(
      `SELECT document ? 'password' AS plain, document ? 'passwordHash' AS hashed
         FROM identity_users WHERE email = $1`,
      [email],
    );
    const row = stored.rows[0] || {};
    const list = await request(ctx.port, 'GET', '/users', { headers: { 'x-admin-key': process.env.ADMIN_SECRET } });
    const denied = await request(ctx.port, 'GET', '/users');
    const listRows = Array.isArray(list.json) ? list.json : [];
    const listLeaked = listRows.some((item) => !noPassword(item));
    await pool.query(
      `UPDATE identity_users
          SET document = document || '{"active":false,"accountState":"disabled"}'::jsonb
        WHERE email = $1`,
      [email],
    );
    const disabledSession = await request(ctx.port, 'GET', '/auth/me', { token });
    const disabledLogin = await request(ctx.port, 'POST', '/auth/login', { body: { email, password: USER_PASS } });
    await pool.query(
      `UPDATE identity_users
          SET document = document || '{"active":true,"accountState":"active"}'::jsonb
        WHERE email = $1`,
      [email],
    );
    const again = await request(ctx.port, 'POST', '/auth/login', { body: { email, password: USER_PASS } });
    const accessToken = again.json && again.json.idToken;
    const refreshToken = again.json && again.json.refreshToken;
    Date.now = () => realNow() + (60 * 60 * 1000) + 1000;
    const accessAfter = await request(ctx.port, 'GET', '/auth/me', { token: accessToken });
    Date.now = () => realNow() + (31 * 24 * 60 * 60 * 1000);
    const refreshAfter = await request(ctx.port, 'POST', '/auth/refresh', { body: { refreshToken } });
    Date.now = realNow;
    const live = await request(ctx.port, 'POST', '/auth/login', { body: { email, password: USER_PASS } });
    const liveAccess = live.json && live.json.idToken;
    const liveRefresh = live.json && live.json.refreshToken;
    const resetWrong = await request(ctx.port, 'POST', '/auth/reset-password', {
      body: { token: 'wrong-token', password: 'Batch01-Reset-Pass' },
    });
    const forgotExpired = await request(ctx.port, 'POST', '/auth/forgot-password', { body: { email } });
    const expiredCapture = [...ctx.mailCapture].reverse().find((item) => item.to === email);
    Date.now = () => realNow() + (31 * 60 * 1000);
    const resetExpired = await request(ctx.port, 'POST', '/auth/reset-password', {
      body: { token: expiredCapture && expiredCapture.token, password: 'Batch01-Reset-Pass' },
    });
    Date.now = realNow;
    const forgot = await request(ctx.port, 'POST', '/auth/forgot-password', { body: { email } });
    const captured = [...ctx.mailCapture].reverse().find((item) => item.to === email);
    const reset = await request(ctx.port, 'POST', '/auth/reset-password', {
      body: { token: captured && captured.token, password: 'Batch01-Reset-Pass' },
    });
    const sessionAfterReset = await request(ctx.port, 'GET', '/auth/me', { token: liveAccess });
    const refreshAfterReset = await request(ctx.port, 'POST', '/auth/refresh', { body: { refreshToken: liveRefresh } });
    const reuse = await request(ctx.port, 'POST', '/auth/reset-password', {
      body: { token: captured && captured.token, password: 'Batch01-Reset-Pass' },
    });
    const forgotAgain = await request(ctx.port, 'POST', '/auth/forgot-password', { body: { email } });
    const second = [...ctx.mailCapture].reverse().find((item) => item.to === email && item !== captured);
    const concurrentBody = { token: second && second.token, password: 'Batch01-Reset-Pass' };
    const pair = await Promise.all([
      request(ctx.port, 'POST', '/auth/reset-password', { body: concurrentBody }),
      request(ctx.port, 'POST', '/auth/reset-password', { body: concurrentBody }),
    ]);
    const resetConcurrentOk = pair.filter((item) => item.status === 200).length;
    const hashed = hashPassword(ADMIN_PASS);
    await pool.query(
      `INSERT INTO identity_admin_users (id, email, document, active, version)
       VALUES ($1, $2, $3::jsonb, TRUE, 1)`,
      [`rc3-admin-${stamp}`, adminEmail, JSON.stringify({
        id: `rc3-admin-${stamp}`, email: adminEmail, name: 'rc3', role: 'super_admin', active: true,
        passwordHash: hashed.hash, passwordSalt: hashed.salt,
      })],
    );
    const merchant = await request(ctx.port, 'POST', '/auth/register', {
      body: { email: `rc3mer-${stamp}@example.test`, password: USER_PASS, name: 'تاجر' },
    });
    const merchantId = merchant.json && merchant.json.userId;
    if (merchantId) createdIds.push(merchantId);
    const merchantToken = merchant.json && merchant.json.idToken;
    await request(ctx.port, 'POST', '/auth/account-role/set', {
      token: merchantToken, body: { accountRole: 'feed_merchant' },
    });
    const adminLogin = await request(ctx.port, 'POST', '/admin/v2/auth/login', {
      body: { email: adminEmail, password: ADMIN_PASS },
    });
    const adminToken = adminLogin.json && adminLogin.json.token;
    const suspended = await request(ctx.port, 'POST', `/admin/v2/users/${merchantId}/verify`, {
      token: adminToken, body: { action: 'suspend', note: 'تعليق' },
    });
    const docs = await request(ctx.port, 'POST', `/admin/v2/users/${merchantId}/verify`, {
      token: adminToken, body: { action: 'request_docs', note: 'مستندات' },
    });
    const deleted = await request(ctx.port, 'POST', '/auth/register', {
      body: { email: deleteEmail, password: USER_PASS, name: 'حذف' },
    });
    const deleteId = deleted.json && deleted.json.userId;
    const deleteToken = deleted.json && deleted.json.idToken;
    const removed = await request(ctx.port, 'DELETE', '/users/me', { token: deleteToken, body: { confirm: 'DELETE' } });
    await ctx.close();
    closed = true;
    const restarted = await boot({ users: {}, adminUsers: {}, messages: [] }, {
      options: { identityDatabaseUrl: ISOLATED },
    });
    let deleteLogin = { status: 0 };
    try {
      await restarted.runtime.ensureIdentityReady();
      deleteLogin = await request(restarted.port, 'POST', '/auth/login', { body: { email: deleteEmail, password: USER_PASS } });
    } finally {
      await restarted.close();
    }
    const stillThere = await pool.query('SELECT COUNT(*)::int AS n FROM identity_users WHERE email = $1', [deleteEmail]);
    const actual = {
      database: 'nomas_p3_store_isolated',
      register: created.status,
      bad: bad.status,
      good: good.status,
      plain: row.plain === true,
      hashed: row.hashed === true,
      listStatus: list.status,
      listLeaked,
      listDenied: denied.status,
      disabledLogin: disabledLogin.status,
      disabledSession: disabledSession.status,
      accessAfter: accessAfter.status,
      refreshAfter: refreshAfter.status,
      resetOk: reset.status,
      resetReuse: reuse.status,
      resetWrong: resetWrong.status,
      resetExpired: resetExpired.status,
      sessionAfterReset: sessionAfterReset.status,
      refreshAfterReset: refreshAfterReset.status,
      resetConcurrentOk,
      forgot: forgot.status,
      forgotAgain: forgotAgain.status,
      suspend: suspended.status,
      requestDocs: docs.status,
      deleteStatus: removed.status,
      deleteLoginAfterRestart: deleteLogin.status,
      deleteRow: stillThere.rows[0].n,
    };
    const pass = created.status === 201 && bad.status === 401 && good.status === 200 && actual.plain === false
      && actual.hashed === true && list.status === 200 && listLeaked === false && denied.status === 403
      && disabledLogin.status === 403 && disabledSession.status === 403 && accessAfter.status === 401
      && refreshAfter.status === 401 && reset.status === 200 && reuse.status === 401 && resetConcurrentOk === 1
      && resetWrong.status === 401 && resetExpired.status === 401
      && sessionAfterReset.status === 401 && refreshAfterReset.status === 401
      && suspended.status === 200 && docs.status === 200 && removed.status === 200
      && deleteLogin.status === 401 && stillThere.rows[0].n === 0;
    writeJson(outFile, { actual, pass, productDefect: !pass });
    void refresh;
    void userId;
  } finally {
    Date.now = realNow;
    if (!closed) await ctx.close();
    await pool.query('DELETE FROM identity_password_resets WHERE user_id = ANY($1::text[])', [createdIds]).catch(() => {});
    await pool.query('DELETE FROM identity_users WHERE email = ANY($1::text[])', [[email, deleteEmail, `rc3mer-${stamp}@example.test`]]).catch(() => {});
    await pool.query('DELETE FROM identity_admin_users WHERE email = $1', [adminEmail]).catch(() => {});
    await pool.end();
  }
}

function runChild(mode, env, runId, stamp, scenarioId) {
  const outFile = path.join(OUT, 'runs', runId, `child-${mode.slice(2)}.json`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const childEnv = {
    ...env,
    BATCH_RUN_ID: runId,
    BATCH_STAMP: stamp,
    BATCH_SCENARIO: scenarioId,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [__filename, mode, outFile], {
      cwd: ROOT,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
    }, 180000);
    child.stdout.on('data', (buf) => { stdout += buf; });
    child.stderr.on('data', (buf) => { stderr += buf; });
    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const logDir = path.join(OUT, 'runs', runId);
      fs.writeFileSync(path.join(logDir, `child-${mode.slice(2)}.stdout.log`), `runId=${runId}\n${redact(stdout)}`);
      fs.writeFileSync(path.join(logDir, `child-${mode.slice(2)}.stderr.log`), `runId=${runId}\n${redact(stderr)}`);
      fs.writeFileSync(path.join(logDir, `child-${mode.slice(2)}.exit`), String(code));
      const fileExists = fs.existsSync(outFile);
      const parsed = fileExists ? JSON.parse(fs.readFileSync(outFile, 'utf8')) : null;
      const accepted = acceptChildResult({
        code, signal, fileExists, json: parsed, runId, stamp, scenarioId,
      });
      resolve({
        code,
        signal,
        json: accepted.ok ? accepted.json : null,
        reason: accepted.reason,
        stderr: redact(stderr).slice(0, 500),
      });
    });
  });
}

function childScenario(routeId, scenarioId, objective, child, expected, storage) {
  const evidence = child && child.evidence;
  const json = child && child.json;
  if (!json) {
    return {
      scenarioId, routeId, objective, preconditions: 'عملية معزولة',
      expected, actual: { exitCode: child && child.code, signal: (child && child.signal) || null, reason: child && child.reason },
      result: 'fail', classification: 'test_error', testId: scenarioId, runId: '',
      storage: storage || 'process',
      assertions: [],
      checks: { content: false, effect: false, effectRequired: true },
      evidence,
      note: 'العملية الحالية لم تُنتج نتيجة مقبولة',
    };
  }
  const assertions = comparisons(expected, json.actual);
  const compared = assertions.length > 0 && assertions.every((item) => item.pass === true);
  const pass = json.pass === true && compared;
  return {
    scenarioId, routeId, objective, preconditions: 'عملية معزولة وبيانات اصطناعية',
    expected, actual: json.actual, result: pass ? 'pass' : 'fail',
    classification: pass ? 'product_ok' : (json.productDefect ? 'product_defect' : 'test_error'),
    testId: scenarioId,
    storage: storage || 'process',
    assertions,
    checks: { content: compared, effect: compared && pass, effectRequired: true },
    evidence,
    note: json.actual && json.actual.retractedTestError ? 'RETRACTED_TEST_ERROR' : '',
  };
}

function listRoutes(app) {
  const out = [];
  function walk(stack, prefix) {
    for (const layer of stack || []) {
      if (layer.route) {
        const routePath = `${prefix}${layer.route.path}`.replace(/\/{2,}/g, '/') || '/';
        for (const method of Object.keys(layer.route.methods)) {
          if (layer.route.methods[method]) out.push({ method: method.toUpperCase(), path: routePath });
        }
      } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
        let mount = '';
        if (layer.regexp && !layer.regexp.fast_slash) {
          mount = layer.regexp.source
            .replace('\\/?', '')
            .replace('(?=\\/|$)', '')
            .replace(/\\\//g, '/')
            .replace(/^\^/, '')
            .replace(/\$/g, '')
            .replace(/\\/g, '');
        }
        walk(layer.handle.stack, `${prefix}/${mount}`.replace(/\/{2,}/g, '/'));
      }
    }
  }
  walk(app && app._router && app._router.stack, '');
  return out;
}

function groupInventory(liveRoutes) {
  const identity = new Set(catalog().map((row) => row.id));
  const seen = new Set();
  const routes = [];
  for (const route of liveRoutes || []) {
    const id = `${route.method} ${route.path}`;
    if (seen.has(id)) continue;
    seen.add(id);
    routes.push({
      method: route.method,
      path: route.path,
      group: identity.has(id) ? 'accounts' : 'unreviewed',
    });
  }
  return {
    source: 'live-app',
    total: routes.length,
    accounts: routes.filter((row) => row.group === 'accounts').length,
    outside: routes.filter((row) => row.group !== 'accounts').length,
    missingAccounts: [...identity].filter((id) => !seen.has(id)),
    binding: 'accounts-explicit-id',
    otherClassification: 'unreviewed-draft',
    note: 'تصنيف الحسابات من قائمة المسارات الصريحة. بقية المسارات لم تُراجع ولم تُختبر في هذه المجموعة.',
    routes,
  };
}

async function main() {
  installRedaction();
  Object.assign(process.env, baseEnv({ NODE_ENV: 'development', OTP_EXPOSE_CODE: '1' }));
  fs.mkdirSync(OUT, { recursive: true });
  const started = new Date();
  const stamp = sourceStamp(ROOT).stamp;
  const runId = `batch01-${started.getTime()}`;
  const logFile = path.join(OUT, 'run.stdout.log');
  const errFile = path.join(OUT, 'run.stderr.log');
  fs.writeFileSync(logFile, '');
  fs.writeFileSync(errFile, '');
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => {
    fs.appendFileSync(logFile, `${args.map(String).join(' ')}\n`);
    origLog(...args);
  };
  console.error = (...args) => {
    fs.appendFileSync(errFile, `${args.map(String).join(' ')}\n`);
    origErr(...args);
  };
  console.log(`runId=${runId}`);
  console.log(`stamp=${stamp}`);
  process.env.BATCH_RUN_ID = runId;
  process.env.BATCH_STAMP = stamp;
  console.log('command=node tools/audit_batch01/run_batch01.js');
  console.log(`started=${started.toISOString()}`);
  const scenarios = [];
  const ctx = await boot(seedStore());
  const liveRoutes = listRoutes(ctx.runtime.app);
  const grouped = groupInventory(liveRoutes);
  console.log(`liveRoutes=${grouped.total} accounts=${grouped.accounts} outside=${grouped.outside} missing=${grouped.missingAccounts.join(',')}`);
  try {
    await runFunctional(ctx, scenarios, runId);
  } finally {
    await ctx.close();
  }
  const children = [
    ['--expiry', 'POST /auth/otp/verify', 'otp-verify-expired', 'انتهاء رمز التحقق بعد خمس دقائق', { send: 200, control: 401, expired: 401 }, { NODE_ENV: 'development', OTP_EXPOSE_CODE: '1' }, 'json'],
    ['--production', 'POST /auth/otp/send', 'otp-send-production', 'إخفاء رمز التطوير في إعداد الإنتاج المحلي', { status: 503, devCodePresent: false }, { NODE_ENV: 'production', OTP_EXPOSE_CODE: 'false' }, 'json'],
    ['--restart', 'POST /auth/register', 'register-restart', 'بقاء الحساب بعد إعادة التشغيل', { created: true, login: 200 }, { NODE_ENV: 'development', OTP_EXPOSE_CODE: 'false' }, 'json'],
    ['--json-file', 'POST /admin/v2/users/:id/verify', 'verify-json-file', 'فشل الحفظ مع ملف JSON سابق يبقى متسقاً', { firstStatus: 503, memoryAfterFirst: 'pending', diskAfterFirst: 'pending', secondStatus: 503, secondReplayed: false, retractedTestError: true }, { NODE_ENV: 'development' }, 'json'],
    ['--json-empty', 'POST /admin/v2/users/:id/verify', 'verify-json-empty', 'فشل الحفظ بلا ملف سابق ولا استيراد legacy', { firstStatus: 503, secondStatus: 503, secondReplayed: false }, { NODE_ENV: 'development' }, 'json'],
    ['--mixed', 'POST /admin/v2/users/:id/verify', 'verify-mixed', 'فشل الحفظ في الوضع المختلط لا يعيد approved كاذباً', { firstStatus: 503, memoryStatus: 'pending', diskStatus: 'pending', secondStatus: 503, secondReplayed: false }, { NODE_ENV: 'development' }, 'mixed'],
    ['--nochange', 'POST /admin/v2/users/:id/verify', 'verify-nochange-alive', 'فشل حفظ مفتاح بلا تغيير لا يقتل العملية', { firstStatus: 200, secondStatus: 503, health: 200 }, { NODE_ENV: 'development' }, 'json'],
    ['--ops', 'POST /admin/v2/users/:id/verify', 'verify-ops-recovery', 'استعادة آثار verificationOps بعد إزالة العطل', { automaticDrain: true, newVerifySent: false, messagesGetSent: false }, { NODE_ENV: 'development' }, 'postgresql'],
    ['--identity', 'POST /admin/v2/users/:id/verify', 'verify-identity-recovery', 'استعادة identity_notice_outbox عبر startServer', { delivered: true, newVerifySent: false, messagesGetSent: false }, { NODE_ENV: 'development' }, 'postgresql'],
    ['--session-clock', 'GET /auth/me', 'me-expired', 'رفض الجلسة بعد ساعة اختبار مضبوطة', { before: 200, after: 401 }, { NODE_ENV: 'development' }, 'json'],
    ['--identity-auth', 'POST /auth/login', 'login-identity-pg', 'تسجيل ودخول على PostgreSQL المعزولة دون نص واضح', { register: 201, bad: 401, good: 200, plain: false, hashed: true }, { NODE_ENV: 'development' }, 'postgresql'],
    ['--mail-absent', 'POST /auth/forgot-password', 'forgot-unconfigured', 'غياب مزود البريد يعيد 503 ولا ينشئ أثراً', { status: 503, code: 'MAIL_NOT_CONFIGURED', artifact: false }, { NODE_ENV: 'development' }, 'json'],
    ['--mail-fail', 'POST /auth/forgot-password', 'forgot-delivery-failed', 'فشل التسليم يعيد 503 ويحذف أثر JSON', { status: 503, code: 'MAIL_DELIVERY_FAILED', artifact: false }, { NODE_ENV: 'development' }, 'json'],
    ['--upload-fault', 'POST /verification/documents', 'upload-save-failed', 'فشل الحفظ بعد الكتابة يحذف الملف الجديد ويبقي السابق', { first: 201, second: 503, filesBefore: 1, filesAfter: 1, docs: 1 }, { NODE_ENV: 'development' }, 'json'],
    ['--upload-pg', 'POST /verification/documents', 'upload-pg', 'الرفع على PostgreSQL ينظف الملف عند الرفض وفشل الحفظ', { rejected: 400, orphanOnReject: 0, uploaded: 201, savedFiles: 1, failed: 500, orphanOnFail: 0, records: 1 }, { NODE_ENV: 'development' }, 'postgresql'],
    ['--migrate', 'MIGRATION identity', 'migrate-rollback', 'التراجع ثم إعادة الترقية على قاعدة قابلة للإتلاف', { upgraded: true, rollbackError: null, tablesAfterRollback: 0, reupgraded: true, resetsTable: 1, oldUserAfterReupgrade: 0 }, { NODE_ENV: 'development' }, 'postgresql'],
    ['--delete-docs', 'DELETE /users/me', 'delete-docs-json', 'حذف الحساب يزيل مستند التحقق ويبقي ملفات حساب آخر', { jsonStatus: 200, jsonFiles: 0, jsonOtherFiles: 1, jsonHorse: false, jsonBookingRetained: true }, { NODE_ENV: 'development' }, 'json'],
    ['--ui', 'GET /admin/v2/users/:id/documents/:docId', 'doc-panel', 'زر لوحة الإدارة يحمّل المستند برأس Authorization', { downloaded: true, queryHasCredential: false, queryStatus: 401, invalidSessionLeftUserPage: true, bundleHasQueryToken: false, upload: 201, contentMatch: true, apiContent: true }, { NODE_ENV: 'development' }, 'ui'],
  ];
  for (const [mode, routeId, scenarioId, objective, expected, env, storage] of children) {
    console.log(`${runId} child=${mode} start`);
    const child = await runChild(mode, baseEnv(env), runId, stamp, scenarioId);
    const row = childScenario(routeId, scenarioId, objective, child, expected, storage);
    row.runId = runId;
    row.evidence = 'evidence/audit_batch01/run.stdout.log';
    scenarios.push(row);
    console.log(evidenceLine(scenarioId, expected, child.json && child.json.actual));
    if (mode === '--identity-auth' && child.json) {
      const extras = [
        ['GET /users', 'users-list-pg', 'قائمة المستخدمين على PostgreSQL بلا أسرار', { listStatus: 200, listLeaked: false, listDenied: 403 }],
        ['POST /auth/login', 'login-disabled-pg', 'الحساب المعطل على PostgreSQL لا يدخل', { disabledLogin: 403 }],
        ['GET /auth/me', 'me-disabled-pg', 'جلسة الحساب المعطل على PostgreSQL تُرفض', { disabledSession: 403 }],
        ['POST /auth/refresh', 'refresh-expired', 'رمز التجديد المنتهي على PostgreSQL يُرفض', { refreshAfter: 401 }],
        ['POST /auth/reset-password', 'reset-ok-pg', 'استعادة كلمة المرور على PostgreSQL', { resetOk: 200, resetReuse: 401 }],
        ['POST /auth/reset-password', 'reset-reuse-pg', 'رمز PostgreSQL لا يُعاد استخدامه', { resetReuse: 401 }],
        ['POST /auth/reset-password', 'reset-concurrent-pg', 'طلبان متزامنان على PostgreSQL ينجح أحدهما', { resetConcurrentOk: 1 }],
        ['POST /auth/reset-password', 'reset-wrong-pg', 'رمز استعادة خاطئ على PostgreSQL يُرفض', { resetWrong: 401 }],
        ['POST /auth/reset-password', 'reset-expired-pg', 'رمز استعادة منتهٍ على PostgreSQL يُرفض', { resetExpired: 401 }],
        ['POST /auth/reset-password', 'reset-sessions-pg', 'تغيير كلمة المرور على PostgreSQL يبطل الجلسات السابقة', { sessionAfterReset: 401, refreshAfterReset: 401 }],
        ['DELETE /users/me', 'delete-pg-restart', 'الحذف على PostgreSQL يبقى بعد إعادة التشغيل', { deleteStatus: 200, deleteLoginAfterRestart: 401, deleteRow: 0 }],
      ];
      for (const [extraRoute, extraId, extraObjective, extraExpected] of extras) {
        const extra = childScenario(extraRoute, extraId, extraObjective, child, extraExpected, 'postgresql');
        extra.runId = runId;
        extra.evidence = 'evidence/audit_batch01/run.stdout.log';
        scenarios.push(extra);
        console.log(evidenceLine(extraId, extraExpected, child.json && child.json.actual));
      }
    }
    if (mode === '--delete-docs' && child.json) {
      const extras = [
        ['DELETE /users/me', 'delete-docs-fault', 'فشل حفظ الحذف يبقي المستند ثم تنجح إعادة المحاولة', { faultStatus: 503, faultFiles: 1, faultUser: true, retryFiles: 0 }],
        ['DELETE /users/me', 'delete-docs-pg', 'حذف مستند التحقق على PostgreSQL يبقى بعد إعادة التشغيل', { pgStatus: 200, pgFiles: 0, pgOtherFiles: 1, pgLoginAfterRestart: 401, pgFilesAfterRestart: 0 }],
      ];
      for (const [extraRoute, extraId, extraObjective, extraExpected] of extras) {
        const extra = childScenario(extraRoute, extraId, extraObjective, child, extraExpected, extraId.endsWith('-pg') ? 'postgresql' : 'json');
        extra.runId = runId;
        extra.evidence = 'evidence/audit_batch01/run.stdout.log';
        scenarios.push(extra);
        console.log(evidenceLine(extraId, extraExpected, child.json && child.json.actual));
      }
    }
    if (mode === '--migrate' && child.json) {
      const extraExpected = { upgradeApplied: true, keptName: true, keptEmail: true, keptToken: true, oldExpiryNull: true };
      const extra = childScenario('MIGRATION identity', 'migrate-upgrade', 'ترقية بنية قديمة مع بيانات موجودة تبقي البيانات', child, extraExpected, 'postgresql');
      extra.runId = runId;
      extra.evidence = 'evidence/audit_batch01/run.stdout.log';
      scenarios.push(extra);
      console.log(evidenceLine('migrate-upgrade', extraExpected, child.json && child.json.actual));
    }
  }
  const requiredScenarioIds = catalog().flatMap((route) => route.scenarios.map((item) => item.scenarioId));
  requiredScenarioIds.push('migrate-rollback', 'migrate-upgrade');
  const results = { schema: SCHEMA, stamp, runId, requiredScenarioIds, scenarios };
  const scored = scoreBatch({ catalog: catalog(), results, sourceStamp: stamp });
  const failed = scenarios.filter((row) => row.result === 'fail');
  const exitCode = !scored.accepted || scored.summary.auditedDefect || scored.summary.auditPartial || scored.summary.notRun || scored.summary.blocked || failed.length ? 1 : 0;
  const npm = spawnSync('npm', ['--version'], { encoding: 'utf8' });
  console.log(`finished=${new Date().toISOString()}`);
  console.log(`exitCode=${exitCode}`);
  const meta = {
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: Date.now() - started.getTime(),
    command: 'node tools/audit_batch01/run_batch01.js',
    cwd: ROOT,
    node: process.version,
    npm: (npm.stdout || '').trim(),
    stamp,
    runId,
    exitCode,
    signal: null,
    timedOut: false,
    liveRoutes: liveRoutes.length,
    mailProvider: 'blocked-no-smtp-module',
  };
  writeJson(path.join(OUT, 'scenarios.json'), results);
  writeJson(path.join(OUT, 'matrix.json'), scored);
  writeJson(path.join(OUT, 'run-meta.json'), meta);
  writeJson(path.join(OUT, 'groups.json'), groupInventory(liveRoutes));
  writeJson(path.join(OUT, 'reviews.json'), { routes: catalog() });
  const gate = evaluateBatchFile(path.join(OUT, 'scenarios.json'), stamp, logFile, {
    exitCode,
    signal: null,
    timedOut: false,
    evidenceRoot: ROOT,
  });
  fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify(gate, null, 2));
  console.log(`gate=${gate.accepted}`);
  process.stdout.write(`${JSON.stringify({ summary: scored.summary, accepted: scored.accepted, gate, liveRoutes: liveRoutes.length })}\n`);
  if (exitCode !== 0 || !gate.accepted) process.exitCode = 1;
}

if (process.argv[2] && process.argv[2].startsWith('--')) {
  Object.assign(process.env, baseEnv({
    NODE_ENV: process.env.NODE_ENV || 'development',
    OTP_EXPOSE_CODE: process.env.OTP_EXPOSE_CODE || 'false',
  }));
  runMode(process.argv[2], process.argv[3]).then(() => {
    process.exit(0);
  }).catch((err) => {
    process.stderr.write(`${redact(err.stack || err.message)}\n`);
    process.exit(1);
  });
} else {
  main().catch((err) => {
    process.stderr.write(`${redact(err.stack || err.message)}\n`);
    process.exit(1);
  });
}
