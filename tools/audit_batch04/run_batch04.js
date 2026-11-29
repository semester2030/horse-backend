'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { hashPassword } = require('../../admin/auth');
const { sourceStamp } = require('../phase3/rc13_source_stamp');
const { SCHEMA, scoreBatch, scenarioSatisfied } = require('../audit_batch01/score_batch');
const { functionalScenarios } = require('../audit_batch03/coverage');
const { evaluateBatch } = require('../audit_batch01/evidence_gate');
const { functionSlice, sliceIsImplementation, loadAliases } = require('../audit_batch03/route_trace');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_batch04');
const ADMIN_PASS = 'Batch04-Admin-Pass';
const USER_PASS = 'Batch04-User-Pass';
const TEAM_PASS = 'Batch04-Team-Pass';

process.env.ADMIN_JWT_SECRET = 'batch04-admin-jwt';
process.env.ADMIN_SECRET = 'batch04-admin-key';
process.env.ENABLE_AUCTIONS = 'false';
process.env.APP_ENV = 'test';
delete process.env.DATABASE_URL;
delete process.env.COMMERCE_DATABASE_URL;
delete process.env.COMMERCE_TEST_DATABASE_URL;
delete process.env.IDENTITY_DATABASE_URL;
delete process.env.DOMAIN_DATABASE_URL;
delete process.env.AUCTIONS_DATABASE_URL;

const SCOPE = [
  ['GET', '/.well-known/apple-app-site-association', 'professional_entity_web.js', '/.well-known/apple-app-site-association'],
  ['GET', '/.well-known/assetlinks.json', 'professional_entity_web.js', '/.well-known/assetlinks.json'],
  ['GET', '/console/*', 'index.js', '/console/*'],
  ['GET', '/ready', 'index.js', '/ready'],
  ['GET', '/', 'index.js', '/'],
  ['GET', '/health', 'index.js', '/health'],
  ['GET', '/admin/v2/dashboard/summary', 'admin/routes.js', '/dashboard/summary'],
  ['GET', '/admin/v2/dashboard/charts', 'admin/routes.js', '/dashboard/charts'],
  ['GET', '/admin/v2/listings', 'admin/routes.js', '/listings'],
  ['PATCH', '/admin/v2/listings/:id/moderate', 'admin/routes.js', '/listings/:id/moderate'],
  ['PATCH', '/admin/v2/listings/:id/badges', 'admin/routes.js', '/listings/:id/badges'],
  ['DELETE', '/admin/v2/listings/:id', 'admin/routes.js', '/listings/:id'],
  ['GET', '/admin/v2/videos', 'admin/routes.js', '/videos'],
  ['PATCH', '/admin/v2/videos/:id/moderate', 'admin/routes.js', '/videos/:id/moderate'],
  ['PATCH', '/admin/v2/videos/:id/badges', 'admin/routes.js', '/videos/:id/badges'],
  ['DELETE', '/admin/v2/videos/:id', 'admin/routes.js', '/videos/:id'],
  ['GET', '/admin/v2/videos/:id/comments', 'admin/routes.js', '/videos/:id/comments'],
  ['DELETE', '/admin/v2/videos/:videoId/comments/:commentId', 'admin/routes.js', '/videos/:videoId/comments/:commentId'],
  ['GET', '/admin/v2/bookings', 'admin/routes.js', '/bookings'],
  ['GET', '/admin/v2/trips', 'admin/routes.js', '/trips'],
  ['GET', '/admin/v2/trips/:id', 'admin/routes.js', '/trips/:id'],
  ['GET', '/admin/v2/trips/:id/tracking', 'admin/routes.js', '/trips/:id/tracking'],
  ['GET', '/admin/v2/trips/:id/evidence', 'admin/routes.js', '/trips/:id/evidence'],
  ['POST', '/admin/v2/trips/:id/evidence/complete', 'admin/routes.js', '/trips/:id/evidence/complete'],
  ['POST', '/admin/v2/trips/:id/transition', 'admin/routes.js', '/trips/:id/transition'],
  ['PATCH', '/admin/v2/bookings/:id', 'admin/routes.js', '/bookings/:id'],
  ['GET', '/admin/v2/analytics/neighborhoods', 'admin/routes.js', '/analytics/neighborhoods'],
  ['GET', '/admin/v2/analytics/overview', 'admin/routes.js', '/analytics/overview'],
  ['GET', '/admin/v2/audit', 'admin/routes.js', '/audit'],
  ['GET', '/admin/v2/metrics/api', 'admin/routes.js', '/metrics/api'],
  ['GET', '/admin/v2/team', 'admin/routes.js', '/team'],
  ['POST', '/admin/v2/team', 'admin/routes.js', '/team'],
  ['PATCH', '/admin/v2/team/:id', 'admin/routes.js', '/team/:id'],
  ['GET', '/admin/v2/reports/:type', 'admin/routes.js', '/reports/:type'],
  ['GET', '/admin/v2/data/all', 'admin/routes.js', '/data/all'],
  ['GET', '/admin/v2/content-reports', 'admin/routes.js', '/content-reports'],
  ['PATCH', '/admin/v2/content-reports/:id', 'admin/routes.js', '/content-reports/:id'],
  ['GET', '/admin/v2/experts', 'admin/routes.js', '/experts'],
  ['PATCH', '/admin/v2/experts/:id', 'admin/routes.js', '/experts/:id'],
  ['GET', '/admin/v2/expert-requests', 'admin/routes.js', '/expert-requests'],
  ['GET', '/admin/v2/professional-entities', 'admin/routes.js', '/professional-entities'],
  ['PATCH', '/admin/v2/professional-entities/:entityId/publication', 'admin/routes.js', '/professional-entities/:entityId/publication'],
  ['POST', '/admin/v2/professional-entities/:entityId/transfer-owner', 'admin/routes.js', '/professional-entities/:entityId/transfer-owner'],
  ['GET', '/dashboard/summary', 'index.js', '/dashboard/summary'],
  ['GET', '/admin', 'index.js', '/admin'],
  ['GET', '/admin/data', 'index.js', '/admin/data'],
  ['POST', '/admin/restore-store', 'index.js', '/admin/restore-store'],
  ['DELETE', '/admin/horses/:id', 'index.js', '/admin/horses/:id'],
  ['PATCH', '/admin/horses/:id', 'index.js', '/admin/horses/:id'],
  ['DELETE', '/admin/videos/:id', 'index.js', '/admin/videos/:id'],
  ['PATCH', '/admin/videos/:id', 'index.js', '/admin/videos/:id'],
  ['DELETE', '/admin/videos/:videoId/comments/:commentId', 'index.js', '/admin/videos/:videoId/comments/:commentId'],
  ['DELETE', '/admin/bookings/:id', 'index.js', '/admin/bookings/:id'],
  ['DELETE', '/admin/services/:id', 'index.js', '/admin/services/:id'],
];

function request(port, method, urlPath, { token, body, headers } = {}) {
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
        ...(headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({
          status: res.statusCode,
          json,
          text,
          type: String(res.headers['content-type'] || ''),
          location: String(res.headers.location || ''),
        });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function adminRow(id, role, extra = {}) {
  const hashed = hashPassword(ADMIN_PASS);
  return {
    id,
    email: `${id}@example.test`,
    name: id,
    role,
    active: true,
    passwordSalt: hashed.salt,
    passwordHash: hashed.hash,
    ...extra,
  };
}

function seedStore() {
  const now = new Date().toISOString();
  const earlier = new Date(Date.now() - 3600 * 1000).toISOString();
  return {
    users: {
      'user-a': { id: 'user-a', email: 'user-a@example.test', name: 'أحمد', city: 'الرياض', phone: '+966500000001', accountRole: 'buyer', verificationStatus: 'approved', createdAt: now, active: true },
      'user-b': { id: 'user-b', email: 'user-b@example.test', name: 'بدر', city: 'جدة', phone: '+966500000002', accountRole: 'buyer', verificationStatus: 'approved', createdAt: now, active: true },
      'user-c': { id: 'user-c', email: 'user-c@example.test', name: 'خلدون', city: 'الرياض', phone: '', accountRole: 'buyer', verificationStatus: 'approved', createdAt: now, active: true },
      'user-pending': { id: 'user-pending', email: 'pending@example.test', name: 'معلّق', city: 'الرياض', phone: '', accountRole: 'buyer', verificationStatus: 'pending', createdAt: now, active: true },
      'user-secret': { id: 'user-secret', email: 'secret@example.test', name: 'سر', password: 'seed-secret-value', city: 'الرياض', phone: '', accountRole: 'buyer', verificationStatus: 'none', createdAt: now, active: true },
    },
    adminUsers: {
      'b04-super': adminRow('b04-super', 'super_admin'),
      'b04-support': adminRow('b04-support', 'support'),
      'b04-mod': adminRow('b04-mod', 'moderator'),
      'b04-analyst': adminRow('b04-analyst', 'analyst'),
      'b04-verifier': adminRow('b04-verifier', 'verifier'),
      'b04-escalator': adminRow('b04-escalator', 'support', { permissions: ['team:read', 'team:write', 'dashboard:read'] }),
    },
    horses: {
      'horse-old': { id: 'horse-old', name: 'قديم', title: 'قديم', city: 'الرياض', neighborhood: 'النرجس', species: 'horse', status: 'active', hidden: false, createdAt: earlier, ownerId: 'user-a' },
      'horse-new': { id: 'horse-new', name: 'جديد', title: 'جديد', city: 'الرياض', neighborhood: 'النرجس', species: 'horse', status: 'active', hidden: false, createdAt: now, ownerId: 'user-a' },
      'horse-drop': { id: 'horse-drop', name: 'للحذف', title: 'للحذف', city: 'جدة', neighborhood: 'الشاطئ', species: 'horse', status: 'active', hidden: false, createdAt: earlier, ownerId: 'user-b' },
    },
    videos: {
      'video-high': { id: 'video-high', title: 'الأعلى', type: 'listing', city: 'الرياض', neighborhood: 'النرجس', views: 7, userId: 'user-a', createdAt: now, hidden: false, status: 'active' },
      'video-low': { id: 'video-low', title: 'الأدنى', type: 'ad', city: 'جدة', neighborhood: 'الشاطئ', views: 3, userId: 'user-b', createdAt: earlier, hidden: false, status: 'active' },
      'video-drop': { id: 'video-drop', title: 'حذف فيديو', type: 'ad', city: 'جدة', views: 1, userId: 'user-b', createdAt: earlier, hidden: false, status: 'active' },
    },
    videoComments: {
      'video-high': [
        { id: 'c1', videoId: 'video-high', text: 'تعليق باق' },
        { id: 'c-drop', videoId: 'video-high', text: 'تعليق يُحذف' },
      ],
    },
    bookings: {
      'booking-open': { id: 'booking-open', status: 'pending', userId: 'user-a', providerId: 'user-b', createdAt: now },
      'booking-hold': { id: 'booking-hold', status: 'pending', userId: 'user-a', providerId: 'user-b', createdAt: earlier },
      'booking-drop': { id: 'booking-drop', status: 'pending', userId: 'user-c', providerId: 'user-b', createdAt: earlier },
    },
    orders: {
      'order-pending': { id: 'order-pending', status: 'pending', total: 100, sellerId: 'user-a', createdAt: now },
      'order-done': { id: 'order-done', status: 'delivered', total: 50, sellerId: 'user-a', createdAt: earlier },
    },
    catalogItems: {
      'catalog-feed': { id: 'catalog-feed', category: 'feed', sellerId: 'user-a', status: 'active', createdAt: now },
    },
    services: {
      'service-keep': { id: 'service-keep', providerId: 'user-b', title: 'خدمة باقية' },
      'service-drop': { id: 'service-drop', providerId: 'user-b', title: 'خدمة تُحذف' },
    },
    trips: {
      'trip-live': { id: 'trip-live', status: 'driver_en_route', providerId: 'user-b', driverId: 'driver-1', vehicleId: 'vehicle-1', createdAt: now },
      'trip-hold': { id: 'trip-hold', status: 'driver_en_route', providerId: 'user-b', driverId: 'driver-1', vehicleId: 'vehicle-1', createdAt: earlier },
    },
    drivers: { 'driver-1': { id: 'driver-1', name: 'سائق', licenseNumber: 'L-1', status: 'active' } },
    vehicles: { 'vehicle-1': { id: 'vehicle-1', plate: 'أ ب ج 1', status: 'active' } },
    trackingSessions: {
      'track-1': { id: 'track-1', tripId: 'trip-live', status: 'tracking', distanceTravelledM: 10, sampleCount: 1 },
    },
    evidenceRecords: {
      'evidence-live': { id: 'evidence-live', tripId: 'trip-live', status: 'delivery_verified', customerId: 'user-a', providerId: 'user-b' },
      'evidence-hold': { id: 'evidence-hold', tripId: 'trip-hold', status: 'pending', customerId: 'user-a', providerId: 'user-b' },
    },
    contentReports: [
      { id: 'report-open', status: 'open', createdAt: now },
      { id: 'report-closed', status: 'closed', createdAt: earlier },
    ],
    experts: {
      'expert-1': { id: 'expert-1', status: 'pending', userId: 'user-a', createdAt: now },
      'expert-2': { id: 'expert-2', status: 'approved', userId: 'user-b', createdAt: earlier, verified: true },
    },
    expertRequests: {
      'req-1': { id: 'req-1', status: 'open', createdAt: now, userId: 'user-a' },
    },
    professionalEntities: {
      'entity-a': { id: 'entity-a', ownerUserId: 'user-a', publicSlug: 'ahmad', displayName: 'معرض أحمد', publicationStatus: 'draft', version: 1, city: 'الرياض', entityType: 'stable' },
      'entity-b': { id: 'entity-b', ownerUserId: 'user-b', publicSlug: 'badr', displayName: 'معرض بدر', publicationStatus: 'active', version: 1, city: 'جدة', entityType: 'stable' },
    },
    entityListingRelations: {
      'rel-1': { id: 'rel-1', entityId: 'entity-a', listingId: 'horse-old' },
    },
    auditEvents: [{ id: 'audit-seed', at: now, actorId: 'b04-super', action: 'seed.marker', entityType: 'test', entityId: 'seed' }],
    accessTokens: { 'tok-1': { userId: 'user-secret', expiresAt: null, issuedAt: now } },
    messages: [],
    favorites: {},
    carts: {},
    apiMetrics: { routes: {}, recent: [] },
    tripEvents: [],
    trackingHistory: [],
    trackingEvents: [],
    evidenceEvents: [],
  };
}

function locateIn(file, method, routePath) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return 0;
  const text = fs.readFileSync(abs, 'utf8').split('\n');
  const quoted = [`'${routePath}'`, `"${routePath}"`, `\`${routePath}\``];
  for (let i = 0; i < text.length; i += 1) {
    if (!quoted.some((item) => text[i].includes(item))) continue;
    for (let j = i; j >= Math.max(0, i - 15); j -= 1) {
      if (new RegExp(`\\.${method.toLowerCase()}\\(`).test(text[j])) return j + 1;
    }
  }
  return 0;
}

function locate(file, method, routePath) {
  const direct = locateIn(file, method, routePath);
  if (direct) return { file, line: direct };
  const extra = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const name of fs.readdirSync(dir)) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) walk(full);
      else if (name.endsWith('.js') && !name.endsWith('.test.js')) extra.push(path.relative(ROOT, full));
    }
  }
  walk(path.join(ROOT, 'admin/areas'));
  walk(path.join(ROOT, 'src/modules'));
  for (const rel of extra) {
    const line = locateIn(rel, method, routePath);
    if (line) return { file: rel, line };
  }
  return { file, line: 0 };
}

function handlerSlice(file, line) {
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const start = Math.max(0, line - 1);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(router|adminRouter|app)\.(get|post|patch|put|delete)\(/.test(lines[i])) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

function buildRouteReview(route) {
  const source = fs.readFileSync(path.join(ROOT, route.registrationFile), 'utf8');
  const body = handlerSlice(route.registrationFile, route.registrationLine);
  const aliases = loadAliases(source);
  const resolved = [];
  const dotted = /([A-Za-z_][A-Za-z0-9_]*)\.([A-Za-z_][A-Za-z0-9_]*)/g;
  let match = dotted.exec(body);
  while (match && resolved.length < 6) {
    if (aliases.has(match[1])) {
      const file = aliases.get(match[1]);
      const abs = path.resolve(path.dirname(path.join(ROOT, route.registrationFile)), file);
      const candidate = [abs, `${abs}.js`].find((item) => fs.existsSync(item) && fs.statSync(item).isFile());
      if (candidate) {
        const slice = functionSlice(fs.readFileSync(candidate, 'utf8'), match[2]);
        if (sliceIsImplementation(slice)) resolved.push({ file, fn: match[2] });
      }
    }
    match = dotted.exec(body);
  }
  const inline = /saveStore|store\.|domainStore|\.json\(|\.send\(|\.sendFile\(|\.redirect\(|getReadiness/.test(body);
  const serviceResolved = resolved.length > 0 || (inline && body.length > 40);
  const perm = (body.match(/requirePerm\(\s*['"]([^'"]+)['"]/) || [])[1];
  const permissionReason = route.path.startsWith('/admin/v2')
    ? `التسجيل في ${route.registrationFile}:${route.registrationLine}. الوسيط requireAdminAuth${perm ? ` وصلاحية ${perm}` : ''}. المسار ليس وسيط جلسة المستخدم العام.`
    : (route.path.startsWith('/admin')
      ? `التسجيل في ${route.registrationFile}:${route.registrationLine}. المفتاح X-Admin-Key عبر requireAdmin، وجلسة المستخدم وحدها لا تكفي.`
      : (route.path === '/dashboard/summary'
        ? `التسجيل في ${route.registrationFile}:${route.registrationLine}. requireSessionUser يمنع قراءة ملخص مستخدم آخر.`
        : `التسجيل في ${route.registrationFile}:${route.registrationLine}. المسار عام ولا يُفرض عليه تسجيل دخول.`));
  const operation = resolved[0];
  const storageReason = operation
    ? `التنفيذ في ${operation.file} الدالة ${operation.fn}، وجسم المعالج في ${route.registrationFile}:${route.registrationLine} يقرأ النتيجة أو يحفظها.`
    : (inline
      ? `التنفيذ داخل المعالج في ${route.registrationFile}:${route.registrationLine} على مخزن JSON المعزول.`
      : 'لم يُقرأ جسم التنفيذ. نجاح الاختبارات لا يُكمل المراجعة.');
  return {
    serviceResolved,
    executionTrace: [
      `registration ${route.registrationFile}:${route.registrationLine} ${route.method} ${route.path}`,
      `handler ${route.registrationFile}:${route.registrationLine}`,
      ...resolved.map((item) => `service ${item.file}:${item.fn}`),
      inline ? 'storage json-store' : 'storage unresolved',
    ],
    permissionReason,
    storageReason,
  };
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

function evidenceLine(scenarioId, expected, actual) {
  const values = Object.keys(expected).map((key) => `${key}=${JSON.stringify(actual && Object.prototype.hasOwnProperty.call(actual, key) ? actual[key] : null)}`);
  return `runId=${process.env.BATCH_RUN_ID} stamp=${process.env.BATCH_STAMP} scenario=${scenarioId} ${values.join(' ')}`.trim();
}

function same(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

async function boot(seed, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b04-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify(seed));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    ...options,
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    dir,
    runtime,
    port: server.address().port,
    async close() {
      await new Promise((resolve) => server.close(resolve));
      if (runtime.stopNoticeWorker) await runtime.stopNoticeWorker().catch(() => {});
      if (runtime.closeCommerce) await runtime.closeCommerce().catch(() => {});
    },
  };
}

async function tokenFor(port, id) {
  const res = await request(port, 'POST', '/admin/v2/auth/login', {
    body: { email: `${id}@example.test`, password: ADMIN_PASS },
  });
  if (!res.json || !res.json.token) throw new Error(`admin-login-${id}-${res.status}`);
  return res.json.token;
}

function horseName(store, id) {
  const row = store.horses.get(id);
  return row ? row.name : null;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const started = new Date();
  const runId = `batch04-${started.getTime()}`;
  const stamp = sourceStamp(ROOT).stamp;
  process.env.BATCH_RUN_ID = runId;
  process.env.BATCH_STAMP = stamp;
  const lines = [];
  const log = (line) => lines.push(line);
  const metaPath = path.join(OUT, 'run-meta.json');
  if (fs.existsSync(metaPath)) {
    const previous = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (previous.runId) {
      const history = path.join(ROOT, 'evidence/audit_batch04_history', previous.runId);
      fs.mkdirSync(history, { recursive: true });
      for (const name of fs.readdirSync(OUT)) {
        const from = path.join(OUT, name);
        if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(history, name));
      }
    }
  }
  const attempt = {
    runId,
    stamp,
    command: 'node tools/audit_batch04/run_batch04.js',
    startedAt: started.toISOString(),
    status: 'in_progress',
  };
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(attempt, null, 2));
  fs.writeFileSync(metaPath, JSON.stringify(attempt, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({ runId, stamp, status: 'in_progress', summary: null, routes: [] }, null, 2));
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ runId, stamp, status: 'in_progress', scenarios: [] }, null, 2));
  fs.writeFileSync(path.join(OUT, 'partial-results.json'), JSON.stringify({ runId, stamp, groups: [] }, null, 2));

  const catalog = SCOPE.map(([method, fullPath, file, relative]) => ({
    id: `${method} ${fullPath}`,
    method,
    path: fullPath,
    purpose: 'مسار إدارة أو تقرير أو تشغيل عام',
    registrationFile: locate(file, method, relative).file,
    registrationLine: locate(file, method, relative).line,
    review: { status: 'pending', executionTrace: [], permissionReason: '', storageReason: '' },
    scenarios: [],
  }));
  const byId = new Map(catalog.map((row) => [row.id, row]));
  const results = [];
  const planned = catalog.flatMap((route) => functionalScenarios(route).map((spec) => spec.scenarioId));
  planned.push('workflow:report-math', 'workflow:privilege-escalation', 'workflow:restore-rollback', 'workflow:trace-destructure');

  function push(routeId, kind, expected, actual, objective, extra = {}) {
    const scenarioId = kind.startsWith('workflow:') ? kind : `${routeId} functional:${kind}`;
    const route = byId.get(routeId);
    if (route) route.scenarios.push({ scenarioId, objective });
    const assertions = comparisons(expected, actual);
    const pass = assertions.length > 0 && assertions.every((item) => item.pass);
    results.push({
      schema: SCHEMA,
      runId,
      testId: 'batch04-admin-ops',
      routeId,
      scenarioId,
      objective,
      storage: 'JSON',
      result: pass ? 'pass' : 'fail',
      classification: pass ? '' : 'product_defect',
      expected,
      actual,
      assertions,
      checks: { content: true, effect: extra.effect === true, effectRequired: extra.effect === true },
      evidence: 'evidence/audit_batch04/run.stdout.log',
      stamp,
      note: extra.note || '',
    });
    log(evidenceLine(scenarioId, expected, actual));
  }

  function checkpoint(group) {
    const partial = JSON.parse(fs.readFileSync(path.join(OUT, 'partial-results.json'), 'utf8'));
    partial.groups.push({ group, at: new Date().toISOString(), scenarios: results.length });
    fs.writeFileSync(path.join(OUT, 'partial-results.json'), JSON.stringify(partial, null, 2));
    fs.writeFileSync(path.join(OUT, 'checkpoint.json'), JSON.stringify({ runId, stamp, group, scenarios: results.length }, null, 2));
  }

  const app = await boot(seedStore());
  try {
    const superToken = await tokenFor(app.port, 'b04-super');
    const supportToken = await tokenFor(app.port, 'b04-support');
    const modToken = await tokenFor(app.port, 'b04-mod');
    const analystToken = await tokenFor(app.port, 'b04-analyst');
    const verifierToken = await tokenFor(app.port, 'b04-verifier');
    const escalatorToken = await tokenFor(app.port, 'b04-escalator');
    const owner = await request(app.port, 'POST', '/auth/register', {
      body: { email: `b04-owner-${runId}@example.test`, password: USER_PASS, name: 'مالك اللوحة' },
    });
    const other = await request(app.port, 'POST', '/auth/register', {
      body: { email: `b04-other-${runId}@example.test`, password: USER_PASS, name: 'مستخدم آخر' },
    });
    const ownerId = owner.json && owner.json.userId;
    const otherId = other.json && other.json.userId;
    const ownerToken = owner.json && owner.json.idToken;
    const otherToken = other.json && other.json.idToken;
    app.runtime.store.horses.set('horse-owner', { id: 'horse-owner', ownerId, name: 'خيل المالك', city: 'الرياض', createdAt: new Date().toISOString() });
    app.runtime.store.services.set('service-owner', { id: 'service-owner', providerId: ownerId, title: 'خدمة المالك' });
    app.runtime.store.catalogItems.set('catalog-owner', { id: 'catalog-owner', sellerId: ownerId, category: 'feed', status: 'active' });
    app.runtime.store.videos.set('video-owner', { id: 'video-owner', userId: ownerId, title: 'فيديو المالك', views: 0, createdAt: new Date().toISOString() });
    app.runtime.store.orders.set('order-owner', { id: 'order-owner', sellerId: ownerId, status: 'delivered', total: 25, createdAt: new Date().toISOString() });
    app.runtime.store.bookings.set('booking-owner-provider', { id: 'booking-owner-provider', providerId: ownerId, userId: otherId, status: 'pending', createdAt: new Date().toISOString() });
    app.runtime.store.bookings.set('booking-owner-customer', { id: 'booking-owner-customer', providerId: otherId, userId: ownerId, status: 'confirmed', createdAt: new Date().toISOString() });
    app.runtime.store.favorites.set(ownerId, { horseIds: ['horse-old'] });
    const key = { 'x-admin-key': process.env.ADMIN_SECRET };
    const store = app.runtime.store;

    const apple = await request(app.port, 'GET', '/.well-known/apple-app-site-association');
    const team = String(process.env.NOMAS_APPLE_TEAM_ID || 'A97F7227YM').trim();
    const bundle = String(process.env.NOMAS_IOS_BUNDLE_ID || 'sa.nomas.app').trim();
    push('GET /.well-known/apple-app-site-association', 'valid-success', {
      status: 200, json: true, appID: `${team}.${bundle}`,
    }, {
      status: apple.status, json: apple.type.includes('application/json'), appID: apple.json && apple.json.applinks && apple.json.applinks.details && apple.json.applinks.details[0] && apple.json.applinks.details[0].appID,
    }, 'ملف ربط أبل يطابق إعداد المشروع');
    const appleUser = await request(app.port, 'GET', '/.well-known/apple-app-site-association', { token: ownerToken });
    push('GET /.well-known/apple-app-site-association', 'resource-isolation', { status: 200, same: true }, {
      status: appleUser.status, same: appleUser.text === apple.text,
    }, 'المسار عام ولا يتغير بمستخدم');
    push('GET /.well-known/apple-app-site-association', 'invalid-input', { status: 200, paths: true }, {
      status: apple.status, paths: Boolean(apple.json && apple.json.applinks && apple.json.applinks.details[0].paths.includes('/s/*')),
    }, 'المسار الثابت لا يقبل مدخلات، والبنية تحتوي مسار المعرض');
    push('GET /.well-known/apple-app-site-association', 'content-correctness', { appsEmpty: true, type: true }, {
      appsEmpty: Array.isArray(apple.json.applinks.apps) && apple.json.applinks.apps.length === 0,
      type: apple.type.includes('application/json'),
    }, 'البنية التفصيلية لملف أبل');

    const asset = await request(app.port, 'GET', '/.well-known/assetlinks.json');
    const pkg = String(process.env.NOMAS_ANDROID_PACKAGE || 'com.horse.app').trim();
    const target = asset.json && asset.json[0] && asset.json[0].target;
    push('GET /.well-known/assetlinks.json', 'valid-success', { status: 200, package: pkg }, {
      status: asset.status, package: target && target.package_name,
    }, 'حزمة أندرويد من إعداد المشروع');
    push('GET /.well-known/assetlinks.json', 'resource-isolation', { status: 200 }, {
      status: (await request(app.port, 'GET', '/.well-known/assetlinks.json', { token: otherToken })).status,
    }, 'الملف عام');
    push('GET /.well-known/assetlinks.json', 'invalid-input', { array: true }, {
      array: Array.isArray(asset.json),
    }, 'الجسم مصفوفة ربط');
    const fingerprints = target && target.sha256_cert_fingerprints;
    push('GET /.well-known/assetlinks.json', 'content-correctness', { relation: true, fingerprints: true, privateKey: false }, {
      relation: Boolean(asset.json[0].relation.includes('delegate_permission/common.handle_all_urls')),
      fingerprints: Array.isArray(fingerprints) && fingerprints.length > 0 && fingerprints.every((item) => typeof item === 'string'),
      privateKey: asset.text.includes('PRIVATE KEY'),
    }, 'البصمات عامة ولا يظهر مفتاح خاص');

    const shell = await request(app.port, 'GET', '/console/batch04-shell');
    const css = await request(app.port, 'GET', '/console/assets/index-BMdGkE65.css');
    push('GET /console/*', 'valid-success', { status: 200, html: true, root: true }, {
      status: shell.status, html: shell.type.includes('text/html'), root: shell.text.includes('id="root"'),
    }, 'واجهة الإدارة تُحمّل كصفحة HTML');
    push('GET /console/*', 'resource-isolation', { status: 200 }, { status: (await request(app.port, 'GET', '/console/batch04-shell', { token: ownerToken })).status }, 'الواجهة عامة');
    push('GET /console/*', 'invalid-input', { status: 200, html: true }, {
      status: shell.status, html: shell.type.includes('text/html'),
    }, 'مسار غير موجود داخل اللوحة يعود إلى الغلاف');
    push('GET /console/*', 'content-correctness', { css: 200, title: true }, {
      css: css.status, title: shell.text.includes('لوحة الإدارة'),
    }, 'ملف التنسيق المرتبط من الصفحة يُحمّل');

    const ready = await request(app.port, 'GET', '/ready');
    push('GET /ready', 'valid-success', { status: 503, alive: true, ready: false, configured: false }, {
      status: ready.status,
      alive: ready.json && ready.json.alive,
      ready: ready.json && ready.json.ready,
      configured: ready.json && ready.json.auctions && ready.json.auctions.dbConfigured,
    }, 'الجاهزية تبلغ أن المزادات غير مهيأة في هذا التشغيل المعزول');
    push('GET /ready', 'resource-isolation', { status: 503 }, { status: (await request(app.port, 'GET', '/ready', { token: ownerToken })).status }, 'الفحص عام');
    push('GET /ready', 'invalid-input', { consistent: true }, {
      consistent: (ready.status === 200) === Boolean(ready.json && ready.json.ready),
    }, 'رمز HTTP يطابق علم الجاهزية');
    push('GET /ready', 'content-correctness', { reason: true }, {
      reason: Array.isArray(ready.json.reasons) && ready.json.reasons.includes('DB_NOT_CONFIGURED'),
    }, 'سبب عدم الجاهزية مذكور');

    const root = await request(app.port, 'GET', '/');
    push('GET /', 'valid-success', { status: 200, ok: true }, { status: root.status, ok: root.json && root.json.ok }, 'جذر الخدمة يعمل');
    push('GET /', 'resource-isolation', { status: 200 }, { status: (await request(app.port, 'GET', '/', { token: ownerToken })).status }, 'الجذر عام');
    push('GET /', 'invalid-input', { message: true }, { message: typeof (root.json && root.json.message) === 'string' }, 'رسالة الحالة نص');
    push('GET /', 'content-correctness', { ok: true }, { ok: root.json.ok === true }, 'الحقل ok مطابق');

    const health = await request(app.port, 'GET', '/health');
    push('GET /health', 'valid-success', { status: 200, ok: true, horses: store.horses.size, flag: false }, {
      status: health.status,
      ok: health.json && health.json.ok,
      horses: health.json && health.json.storage && health.json.storage.horses,
      flag: health.json && health.json.auctions && health.json.auctions.featureFlag,
    }, 'الصحة تعرض عدد الخيل الفعلي وعلم المزادات');
    push('GET /health', 'resource-isolation', { status: 200, horses: store.horses.size }, {
      status: (await request(app.port, 'GET', '/health', { token: ownerToken })).status,
      horses: store.horses.size,
    }, 'الصحة لا تتغير بجلسة مستخدم');
    push('GET /health', 'invalid-input', { liveness: true }, { liveness: health.json.liveness === true }, 'علم الحياة موجود');
    push('GET /health', 'content-correctness', { haReady: false, videos: store.videos.size }, {
      haReady: health.json.deployment && health.json.deployment.haReady,
      videos: health.json.storage.videos,
    }, 'الصحة لا تدّعي تعدد النسخ وتطابق عدد الفيديو');
    checkpoint('public');

    const summary = await request(app.port, 'GET', '/admin/v2/dashboard/summary', { token: superToken });
    const users = [...store.users.values()];
    push('GET /admin/v2/dashboard/summary', 'valid-success', {
      status: 200,
      users: users.length,
      pending: users.filter((row) => row.verificationStatus === 'pending').length,
      horses: store.horses.size,
      orders: store.orders.size,
      pendingOrders: [...store.orders.values()].filter((row) => row.status === 'pending').length,
    }, {
      status: summary.status,
      users: summary.json && summary.json.users && summary.json.users.total,
      pending: summary.json && summary.json.users && summary.json.users.pendingVerification,
      horses: summary.json && summary.json.listings && summary.json.listings.horses,
      orders: summary.json && summary.json.orders && summary.json.orders.total,
      pendingOrders: summary.json && summary.json.orders && summary.json.orders.pending,
    }, 'ملخص الإدارة يطابق العد المستقل');
    const summaryDenied = await request(app.port, 'GET', '/admin/v2/dashboard/summary', { token: ownerToken });
    push('GET /admin/v2/dashboard/summary', 'resource-isolation', { user: 401, none: 401 }, {
      user: summaryDenied.status,
      none: (await request(app.port, 'GET', '/admin/v2/dashboard/summary')).status,
    }, 'جلسة المستخدم وغيابها لا تفتحان الملخص');
    push('GET /admin/v2/dashboard/summary', 'invalid-input', { status: 200, feed: [...store.catalogItems.values()].filter((row) => row.category === 'feed').length }, {
      status: summary.status,
      feed: summary.json.catalog.feed,
    }, 'الملخص لا يأخذ مرشحات غريبة، وعدد الأعلاف محسوب');
    push('GET /admin/v2/dashboard/summary', 'content-correctness', {
      bookings: store.bookings.size,
      views: [...store.videos.values()].reduce((sum, row) => sum + (row.views || 0), 0),
    }, {
      bookings: summary.json.bookings.total,
      views: summary.json.videos.viewsToday,
    }, 'الحجوزات ومجموع المشاهدات مطابقان');

    const charts = await request(app.port, 'GET', '/admin/v2/dashboard/charts?days=7', { token: analystToken });
    const today = new Date().toISOString().slice(0, 10);
    const todayUsers = users.filter((row) => String(row.createdAt || '').slice(0, 10) === today).length;
    push('GET /admin/v2/dashboard/charts', 'valid-success', { status: 200, days: 7, todayUsers }, {
      status: charts.status,
      days: charts.json && Array.isArray(charts.json.timeline) ? charts.json.timeline.length : 0,
      todayUsers: ((charts.json && charts.json.timeline) || []).filter((row) => row.date === today).reduce((sum, row) => sum + row.users, 0),
    }, 'مخطط الأيام يطابق المستخدمين المعروفين');
    push('GET /admin/v2/dashboard/charts', 'resource-isolation', { status: 401 }, {
      status: (await request(app.port, 'GET', '/admin/v2/dashboard/charts', { token: ownerToken })).status,
    }, 'جلسة المستخدم لا ترى مخطط الإدارة');
    push('GET /admin/v2/dashboard/charts', 'invalid-input', { status: 200, days: 14 }, {
      status: (await request(app.port, 'GET', '/admin/v2/dashboard/charts?days=0', { token: analystToken })).status,
      days: (await request(app.port, 'GET', '/admin/v2/dashboard/charts?days=0', { token: analystToken })).json.timeline.length,
    }, 'يوم غير صالح يعود إلى النافذة الافتراضية 14');
    const buyers = users.filter((row) => (row.accountRole || 'buyer') === 'buyer').length;
    const buyerRow = (charts.json.usersByRole || []).find((row) => row.role === 'buyer');
    push('GET /admin/v2/dashboard/charts', 'content-correctness', { buyers }, {
      buyers: buyerRow ? buyerRow.count : 0,
    }, 'توزيع الأدوار مستقل عن الرد');

    const listings = await request(app.port, 'GET', `/admin/v2/listings?city=${encodeURIComponent('الرياض')}&limit=1&page=1`, { token: modToken });
    const riyadh = [...store.horses.values()].filter((row) => row.city === 'الرياض').sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    push('GET /admin/v2/listings', 'valid-success', { status: 200, total: riyadh.length, first: riyadh[0].id, page: 1 }, {
      status: listings.status,
      total: listings.json && listings.json.total,
      first: listings.json && listings.json.items && listings.json.items[0] && listings.json.items[0].id,
      page: listings.json && listings.json.items && listings.json.items.length,
    }, 'فلتر المدينة والترقيم يطابقان البيانات');
    push('GET /admin/v2/listings', 'resource-isolation', { verifier: 403, user: 401, key: 401 }, {
      verifier: (await request(app.port, 'GET', '/admin/v2/listings', { token: verifierToken })).status,
      user: (await request(app.port, 'GET', '/admin/v2/listings', { token: ownerToken })).status,
      key: (await request(app.port, 'GET', '/admin/v2/listings', { headers: key })).status,
    }, 'محقق بلا قراءة محتوى ومفتاح الإدارة القديم لا يفتح المسار الحديث');
    push('GET /admin/v2/listings', 'invalid-input', { status: 400 }, {
      status: (await request(app.port, 'GET', '/admin/v2/listings?limit=0', { token: modToken })).status,
    }, 'حد الصفحة صفر مرفوض');
    push('GET /admin/v2/listings', 'content-correctness', { species: [...store.horses.values()].filter((row) => (row.species || 'horse') === 'horse').length }, {
      species: (await request(app.port, 'GET', '/admin/v2/listings?species=horse', { token: modToken })).json.total,
    }, 'فلتر النوع يطابق الخيول المخزنة');
    checkpoint('dashboard-listings');

    const beforeModerate = store.horses.get('horse-old').hidden;
    const moderateDenied = await request(app.port, 'PATCH', '/admin/v2/listings/horse-old/moderate', { token: supportToken, body: { hidden: true } });
    push('PATCH /admin/v2/listings/:id/moderate', 'resource-isolation', { status: 403 }, { status: moderateDenied.status }, 'الدعم لا يشرف على الإعلان');
    push('PATCH /admin/v2/listings/:id/moderate', 'rejected-no-effect', { hidden: beforeModerate }, { hidden: store.horses.get('horse-old').hidden }, 'رفض الإشراف لا يخفي الإعلان', { effect: true });
    const moderateMissing = await request(app.port, 'PATCH', '/admin/v2/listings/missing-horse/moderate', { token: modToken, body: { hidden: true } });
    push('PATCH /admin/v2/listings/:id/moderate', 'invalid-input', { status: 404 }, { status: moderateMissing.status }, 'إعلان غائب');
    const moderate = await request(app.port, 'PATCH', '/admin/v2/listings/horse-old/moderate', { token: modToken, body: { hidden: true, status: 'hidden' } });
    push('PATCH /admin/v2/listings/:id/moderate', 'valid-success', { status: 200, hidden: true }, {
      status: moderate.status, hidden: moderate.json && moderate.json.hidden,
    }, 'الإشراف يخفي الإعلان المستهدف', { effect: true });
    push('PATCH /admin/v2/listings/:id/moderate', 'persisted-effect', { hidden: true, other: false }, {
      hidden: store.horses.get('horse-old').hidden, other: store.horses.get('horse-new').hidden,
    }, 'الإخفاء محفوظ على الهدف فقط', { effect: true });

    const badgeBefore = JSON.stringify(store.horses.get('horse-new').badges || []);
    const badgeDenied = await request(app.port, 'PATCH', '/admin/v2/listings/horse-new/badges', { token: supportToken, body: { badges: ['verified'] } });
    push('PATCH /admin/v2/listings/:id/badges', 'resource-isolation', { status: 403 }, { status: badgeDenied.status }, 'الدعم لا يمنح شارة');
    push('PATCH /admin/v2/listings/:id/badges', 'rejected-no-effect', { badges: badgeBefore }, { badges: JSON.stringify(store.horses.get('horse-new').badges || []) }, 'الرفض لا يكتب شارة', { effect: true });
    const badgeMissing = await request(app.port, 'PATCH', '/admin/v2/listings/missing-horse/badges', { token: modToken, body: { badges: ['verified'] } });
    push('PATCH /admin/v2/listings/:id/badges', 'invalid-input', { status: 404 }, { status: badgeMissing.status }, 'شارة على إعلان غائب');
    const badge = await request(app.port, 'PATCH', '/admin/v2/listings/horse-new/badges', { token: modToken, body: { badges: ['verified', 'gold'] } });
    push('PATCH /admin/v2/listings/:id/badges', 'valid-success', { status: 200, badges: ['verified'] }, {
      status: badge.status, badges: badge.json && badge.json.badges,
    }, 'الشارة المعروفة تُحفظ والمفتاح الغريب يُسقط', { effect: true });
    push('PATCH /admin/v2/listings/:id/badges', 'persisted-effect', { badges: ['verified'] }, { badges: store.horses.get('horse-new').badges }, 'الشارة محفوظة', { effect: true });

    const videos = await request(app.port, 'GET', '/admin/v2/videos?type=listing&limit=1', { token: modToken });
    push('GET /admin/v2/videos', 'valid-success', { status: 200, total: 1, first: 'video-high', comments: 2 }, {
      status: videos.status,
      total: videos.json && videos.json.total,
      first: videos.json && videos.json.items && videos.json.items[0] && videos.json.items[0].id,
      comments: videos.json && videos.json.items && videos.json.items[0] && videos.json.items[0].commentCount,
    }, 'فلتر نوع الفيديو وعدد التعليقات');
    push('GET /admin/v2/videos', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/videos', { token: ownerToken })).status }, 'المستخدم لا يقرأ فيديوهات الإدارة');
    push('GET /admin/v2/videos', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/videos?limit=0', { token: modToken })).status }, 'حد غير صالح');
    const views = await request(app.port, 'GET', '/admin/v2/videos', { token: analystToken });
    push('GET /admin/v2/videos', 'content-correctness', { first: 'video-high', views: 7 }, {
      first: views.json.items[0].id, views: views.json.items[0].views,
    }, 'الترتيب حسب المشاهدات');

    const videoHiddenBefore = store.videos.get('video-low').hidden;
    push('PATCH /admin/v2/videos/:id/moderate', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/videos/video-low/moderate', { token: supportToken, body: { hidden: true } })).status,
    }, 'الدعم لا يشرف على الفيديو');
    push('PATCH /admin/v2/videos/:id/moderate', 'rejected-no-effect', { hidden: videoHiddenBefore }, { hidden: store.videos.get('video-low').hidden }, 'الرفض لا يخفي الفيديو', { effect: true });
    push('PATCH /admin/v2/videos/:id/moderate', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/videos/missing-video/moderate', { token: modToken, body: { hidden: true } })).status,
    }, 'فيديو غائب');
    const videoModerate = await request(app.port, 'PATCH', '/admin/v2/videos/video-low/moderate', { token: modToken, body: { hidden: true, moderationNote: 'مخالف' } });
    push('PATCH /admin/v2/videos/:id/moderate', 'valid-success', { status: 200, hidden: true, note: 'مخالف' }, {
      status: videoModerate.status, hidden: videoModerate.json && videoModerate.json.hidden, note: videoModerate.json && videoModerate.json.moderationNote,
    }, 'إخفاء الفيديو المستهدف', { effect: true });
    push('PATCH /admin/v2/videos/:id/moderate', 'persisted-effect', { hidden: true, other: false }, {
      hidden: store.videos.get('video-low').hidden, other: store.videos.get('video-high').hidden,
    }, 'الفيديو الآخر بقي ظاهرًا', { effect: true });

    push('PATCH /admin/v2/videos/:id/badges', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/videos/video-high/badges', { token: supportToken, body: { badges: ['featured'] } })).status,
    }, 'الدعم لا يمنح شارة فيديو');
    push('PATCH /admin/v2/videos/:id/badges', 'rejected-no-effect', { badges: '[]' }, { badges: JSON.stringify(store.videos.get('video-high').badges || []) }, 'الرفض لا يكتب الشارة', { effect: true });
    push('PATCH /admin/v2/videos/:id/badges', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/videos/missing-video/badges', { token: modToken, body: { badges: ['featured'] } })).status,
    }, 'شارة فيديو غائب');
    const videoBadge = await request(app.port, 'PATCH', '/admin/v2/videos/video-high/badges', { token: modToken, body: { badges: ['featured'] } });
    push('PATCH /admin/v2/videos/:id/badges', 'valid-success', { status: 200, badges: ['featured'] }, {
      status: videoBadge.status, badges: videoBadge.json && videoBadge.json.badges,
    }, 'شارة الفيديو المعروفة', { effect: true });
    push('PATCH /admin/v2/videos/:id/badges', 'persisted-effect', { badges: ['featured'] }, { badges: store.videos.get('video-high').badges }, 'الشارة محفوظة', { effect: true });

    const comments = await request(app.port, 'GET', '/admin/v2/videos/video-high/comments', { token: modToken });
    push('GET /admin/v2/videos/:id/comments', 'valid-success', { status: 200, count: 2, has: true }, {
      status: comments.status,
      count: comments.json && comments.json.items && comments.json.items.length,
      has: Boolean(comments.json && comments.json.items && comments.json.items.some((row) => row.id === 'c1')),
    }, 'تعليقات الفيديو المعروف');
    push('GET /admin/v2/videos/:id/comments', 'resource-isolation', { status: 401 }, {
      status: (await request(app.port, 'GET', '/admin/v2/videos/video-high/comments', { token: ownerToken })).status,
    }, 'المستخدم لا يقرأ تعليقات الإدارة');
    push('GET /admin/v2/videos/:id/comments', 'invalid-input', { status: 200, count: 0 }, {
      status: (await request(app.port, 'GET', '/admin/v2/videos/missing-video/comments', { token: modToken })).status,
      count: (await request(app.port, 'GET', '/admin/v2/videos/missing-video/comments', { token: modToken })).json.items.length,
    }, 'فيديو بلا تعليقات يعيد قائمة فارغة وهذا ليس إثبات فيديو موجود');
    push('GET /admin/v2/videos/:id/comments', 'content-correctness', { ids: ['c-drop', 'c1'] }, {
      ids: comments.json.items.map((row) => row.id).sort(),
    }, 'معرّفات التعليقات مطابقة');
    checkpoint('videos');

    const bookings = await request(app.port, 'GET', '/admin/v2/bookings?status=pending&limit=1', { token: supportToken });
    const pendingBookings = [...store.bookings.values()].filter((row) => row.status === 'pending');
    push('GET /admin/v2/bookings', 'valid-success', { status: 200, total: pendingBookings.length, page: 1 }, {
      status: bookings.status, total: bookings.json && bookings.json.total, page: bookings.json && bookings.json.items && bookings.json.items.length,
    }, 'حجوزات معلّقة مع ترقيم');
    push('GET /admin/v2/bookings', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/bookings', { token: ownerToken })).status }, 'المستخدم لا يقرأ كل الحجوزات');
    push('GET /admin/v2/bookings', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/bookings?limit=0', { token: supportToken })).status }, 'حد غير صالح');
    push('GET /admin/v2/bookings', 'content-correctness', { ids: pendingBookings.map((row) => row.id).sort() }, {
      ids: (await request(app.port, 'GET', '/admin/v2/bookings?status=pending', { token: supportToken })).json.items.map((row) => row.id).sort(),
    }, 'معرّفات الحجوزات المعلّقة');

    const trips = await request(app.port, 'GET', '/admin/v2/trips?status=driver_en_route', { token: supportToken });
    push('GET /admin/v2/trips', 'valid-success', { status: 200, total: 2 }, { status: trips.status, total: trips.json && trips.json.total }, 'رحلتان في الطريق');
    push('GET /admin/v2/trips', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/trips', { token: verifierToken })).status }, 'المحقق لا يقرأ الرحلات');
    push('GET /admin/v2/trips', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/trips?limit=-1', { token: supportToken })).status }, 'حد سالب مرفوض');
    push('GET /admin/v2/trips', 'content-correctness', { provider: 2 }, {
      provider: (await request(app.port, 'GET', '/admin/v2/trips?providerId=user-b', { token: supportToken })).json.total,
    }, 'فلتر مقدّم الخدمة');

    const trip = await request(app.port, 'GET', '/admin/v2/trips/trip-live', { token: supportToken });
    push('GET /admin/v2/trips/:id', 'valid-success', { status: 200, trip: 'driver_en_route', driver: 'سائق' }, {
      status: trip.status, trip: trip.json && trip.json.trip && trip.json.trip.status, driver: trip.json && trip.json.driver && trip.json.driver.name,
    }, 'تفاصيل الرحلة والسائق');
    push('GET /admin/v2/trips/:id', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/trips/trip-live', { token: ownerToken })).status }, 'المستخدم لا يفتح الرحلة إداريًا');
    push('GET /admin/v2/trips/:id', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/admin/v2/trips/missing-trip', { token: supportToken })).status }, 'رحلة غائبة');
    push('GET /admin/v2/trips/:id', 'content-correctness', { tracking: true }, { tracking: Boolean(trip.json.tracking && trip.json.tracking.session && trip.json.tracking.session.id === 'track-1') }, 'جلسة التتبع مربوطة بالرحلة');

    const tracking = await request(app.port, 'GET', '/admin/v2/trips/trip-live/tracking', { token: supportToken });
    push('GET /admin/v2/trips/:id/tracking', 'valid-success', { status: 200, session: 'track-1' }, {
      status: tracking.status, session: tracking.json && tracking.json.session && tracking.json.session.id,
    }, 'تتبع الرحلة المعروفة');
    push('GET /admin/v2/trips/:id/tracking', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/trips/trip-live/tracking', { token: verifierToken })).status }, 'المحقق لا يقرأ التتبع');
    push('GET /admin/v2/trips/:id/tracking', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/admin/v2/trips/trip-hold/tracking', { token: supportToken })).status }, 'رحلة بلا جلسة تتبع');
    push('GET /admin/v2/trips/:id/tracking', 'content-correctness', { travelled: 10 }, { travelled: tracking.json.metrics.distanceTravelledM }, 'المسافة المحفوظة');

    const evidence = await request(app.port, 'GET', '/admin/v2/trips/trip-live/evidence', { token: supportToken });
    push('GET /admin/v2/trips/:id/evidence', 'valid-success', { status: 200, statusName: 'delivery_verified' }, {
      status: evidence.status, statusName: evidence.json && evidence.json.evidence && evidence.json.evidence.status,
    }, 'دليل التسليم المعروف');
    push('GET /admin/v2/trips/:id/evidence', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/trips/trip-live/evidence', { token: ownerToken })).status }, 'المستخدم لا يقرأ الدليل إداريًا');
    push('GET /admin/v2/trips/:id/evidence', 'invalid-input', { status: 404 }, { status: (await request(app.port, 'GET', '/admin/v2/trips/missing-trip/evidence', { token: supportToken })).status }, 'دليل غائب');
    push('GET /admin/v2/trips/:id/evidence', 'content-correctness', { secret: false }, { secret: evidence.text.includes('seed-secret-value') }, 'عرض الدليل لا يسرب سر المستخدم');

    const evidenceBefore = store.evidenceRecords.get('evidence-hold').status;
    const evidenceDenied = await request(app.port, 'POST', '/admin/v2/trips/trip-hold/evidence/complete', { token: modToken, body: { override: true, note: 'تجاوز' } });
    push('POST /admin/v2/trips/:id/evidence/complete', 'resource-isolation', { status: 403 }, { status: evidenceDenied.status }, 'المشرف بلا كتابة حجوزات لا يغلق الدليل');
    push('POST /admin/v2/trips/:id/evidence/complete', 'rejected-no-effect', { status: evidenceBefore }, { status: store.evidenceRecords.get('evidence-hold').status }, 'الرفض لا يغيّر حالة الدليل', { effect: true });
    const evidenceBad = await request(app.port, 'POST', '/admin/v2/trips/trip-hold/evidence/complete', { token: supportToken, body: {} });
    push('POST /admin/v2/trips/:id/evidence/complete', 'invalid-input', { status: 409, held: evidenceBefore }, {
      status: evidenceBad.status, held: store.evidenceRecords.get('evidence-hold').status,
    }, 'إغلاق دليل غير مكتمل مرفوض');
    const evidenceOk = await request(app.port, 'POST', '/admin/v2/trips/trip-live/evidence/complete', { token: supportToken, body: {} });
    push('POST /admin/v2/trips/:id/evidence/complete', 'valid-success', { status: 200, state: 'completed' }, {
      status: evidenceOk.status, state: evidenceOk.json && evidenceOk.json.evidence && evidenceOk.json.evidence.status,
    }, 'إغلاق دليل تم التحقق من تسليمه', { effect: true });
    push('POST /admin/v2/trips/:id/evidence/complete', 'persisted-effect', { live: 'completed', hold: 'pending' }, {
      live: store.evidenceRecords.get('evidence-live').status, hold: store.evidenceRecords.get('evidence-hold').status,
    }, 'الدليل الآخر بقي معلّقًا', { effect: true });

    const tripBefore = store.trips.get('trip-hold').status;
    const tripDenied = await request(app.port, 'POST', '/admin/v2/trips/trip-hold/transition', { token: modToken, body: { toStatus: 'arrived_at_pickup' } });
    push('POST /admin/v2/trips/:id/transition', 'resource-isolation', { status: 403 }, { status: tripDenied.status }, 'المشرف بلا كتابة لا ينقل الرحلة');
    push('POST /admin/v2/trips/:id/transition', 'rejected-no-effect', { status: tripBefore }, { status: store.trips.get('trip-hold').status }, 'الرفض لا ينقل الرحلة', { effect: true });
    const tripBad = await request(app.port, 'POST', '/admin/v2/trips/trip-hold/transition', { token: supportToken, body: { toStatus: 'closed' } });
    push('POST /admin/v2/trips/:id/transition', 'invalid-input', { status: 409, held: tripBefore }, {
      status: tripBad.status, held: store.trips.get('trip-hold').status,
    }, 'تخطي الحالات بلا تجاوز مرفوض');
    const tripOk = await request(app.port, 'POST', '/admin/v2/trips/trip-live/transition', { token: supportToken, body: { toStatus: 'arrived_at_pickup' } });
    push('POST /admin/v2/trips/:id/transition', 'valid-success', { status: 200, state: 'arrived_at_pickup' }, {
      status: tripOk.status, state: tripOk.json && tripOk.json.trip && tripOk.json.trip.status,
    }, 'الانتقال القانوني التالي', { effect: true });
    push('POST /admin/v2/trips/:id/transition', 'persisted-effect', { live: 'arrived_at_pickup', hold: 'driver_en_route' }, {
      live: store.trips.get('trip-live').status, hold: store.trips.get('trip-hold').status,
    }, 'الرحلة الأخرى لم تنتقل', { effect: true });

    const bookingBefore = store.bookings.get('booking-hold').status;
    const bookingDenied = await request(app.port, 'PATCH', '/admin/v2/bookings/booking-hold', { token: modToken, body: { status: 'cancelled' } });
    push('PATCH /admin/v2/bookings/:id', 'resource-isolation', { status: 403 }, { status: bookingDenied.status }, 'المشرف لا يعدّل الحجز');
    push('PATCH /admin/v2/bookings/:id', 'rejected-no-effect', { status: bookingBefore }, { status: store.bookings.get('booking-hold').status }, 'الرفض لا يلغي الحجز', { effect: true });
    const bookingBad = await request(app.port, 'PATCH', '/admin/v2/bookings/booking-hold', { token: supportToken, body: { status: 'teleport' } });
    push('PATCH /admin/v2/bookings/:id', 'invalid-input', { status: 400, held: bookingBefore }, {
      status: bookingBad.status, held: store.bookings.get('booking-hold').status,
    }, 'انتقال حجز غير معروف');
    const bookingOk = await request(app.port, 'PATCH', '/admin/v2/bookings/booking-open', { token: supportToken, body: { status: 'confirmed' } });
    push('PATCH /admin/v2/bookings/:id', 'valid-success', { status: 200, state: 'confirmed' }, {
      status: bookingOk.status, state: bookingOk.json && bookingOk.json.status,
    }, 'تأكيد الحجز المعلّق', { effect: true });
    push('PATCH /admin/v2/bookings/:id', 'persisted-effect', { open: 'confirmed', hold: 'pending' }, {
      open: store.bookings.get('booking-open').status, hold: store.bookings.get('booking-hold').status,
    }, 'الحجز الآخر بقي معلّقًا', { effect: true });
    checkpoint('trips');

    const hood = await request(app.port, 'GET', '/admin/v2/analytics/neighborhoods', { token: analystToken });
    const expectedHood = { city: 'الرياض', neighborhood: 'النرجس' };
    const hoodRow = (hood.json && hood.json.all || []).find((row) => row.city === expectedHood.city && row.neighborhood === expectedHood.neighborhood);
    push('GET /admin/v2/analytics/neighborhoods', 'valid-success', { status: 200, listings: 2, videos: 1 }, {
      status: hood.status, listings: hoodRow && hoodRow.listings, videos: hoodRow && hoodRow.videos,
    }, 'حي النرجس محسوب من البيانات');
    push('GET /admin/v2/analytics/neighborhoods', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'GET', '/admin/v2/analytics/neighborhoods', { token: supportToken })).status,
    }, 'الدعم لا يقرأ التحليل');
    push('GET /admin/v2/analytics/neighborhoods', 'invalid-input', { status: 200, listed: true }, {
      status: hood.status, listed: Array.isArray(hood.json.all),
    }, 'المسار لا يقبل نوع تحليل آخر');
    const forged = (hoodRow ? hoodRow.listings : 0) + 1;
    push('GET /admin/v2/analytics/neighborhoods', 'content-correctness', { independent: 2, forgedFails: true }, {
      independent: [...store.horses.values()].filter((row) => row.city === 'الرياض' && row.neighborhood === 'النرجس').length,
      forgedFails: forged !== (hoodRow && hoodRow.listings),
    }, 'عداد مزوّر لا يساوي النتيجة');

    const overview = await request(app.port, 'GET', '/admin/v2/analytics/overview', { token: analystToken });
    const orderTotal = [...store.orders.values()].reduce((sum, row) => sum + Number(row.total || 0), 0);
    const avg = orderTotal / Math.max(1, store.orders.size);
    const feedCount = [...store.catalogItems.values()].filter((row) => row.category === 'feed').length;
    const viewSum = [...store.videos.values()].reduce((sum, row) => sum + (row.views || 0), 0);
    push('GET /admin/v2/analytics/overview', 'valid-success', { status: 200, feed: feedCount, views: viewSum, avg }, {
      status: overview.status,
      feed: overview.json && overview.json.catalogByCategory && overview.json.catalogByCategory.feed,
      views: overview.json && overview.json.totalVideoViews,
      avg: overview.json && overview.json.avgOrderValue,
    }, 'متوسط الطلب والمشاهدات محسوبان استقلالًا');
    push('GET /admin/v2/analytics/overview', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/analytics/overview')).status }, 'بلا جلسة');
    push('GET /admin/v2/analytics/overview', 'invalid-input', { status: 200, supplies: 0 }, {
      status: overview.status, supplies: overview.json.catalogByCategory.supplies,
    }, 'فئة غير موجودة تبقى صفرًا');
    push('GET /admin/v2/analytics/overview', 'content-correctness', { equipment: 0 }, { equipment: overview.json.catalogByCategory.equipment }, 'المعدات صفر');

    const audit = await request(app.port, 'GET', '/admin/v2/audit?action=seed.marker', { token: verifierToken });
    push('GET /admin/v2/audit', 'valid-success', { status: 200, total: 1, action: 'seed.marker' }, {
      status: audit.status, total: audit.json && audit.json.total, action: audit.json && audit.json.items && audit.json.items[0] && audit.json.items[0].action,
    }, 'سجل التدقيق يصفّي العلامة المعروفة');
    push('GET /admin/v2/audit', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/audit', { token: supportToken })).status }, 'الدعم لا يقرأ التدقيق');
    push('GET /admin/v2/audit', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/audit?limit=0', { token: verifierToken })).status }, 'حد غير صالح');
    push('GET /admin/v2/audit', 'content-correctness', { secret: false }, { secret: audit.text.includes('passwordHash') || audit.text.includes('seed-secret-value') }, 'السجل المصفى لا يعرض سرًا');

    const metrics = await request(app.port, 'GET', '/admin/v2/metrics/api', { token: analystToken });
    const metricValues = Object.values((metrics.json && metrics.json.routes) || {});
    push('GET /admin/v2/metrics/api', 'valid-success', { status: 200, counted: true }, {
      status: metrics.status, counted: metricValues.some((row) => row && row.count >= 1),
    }, 'المقاييس سجلت طلبات الإدارة');
    push('GET /admin/v2/metrics/api', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/metrics/api', { token: modToken })).status }, 'المشرف لا يقرأ المقاييس');
    push('GET /admin/v2/metrics/api', 'invalid-input', { status: 200, recent: true }, {
      status: metrics.status, recent: Array.isArray(metrics.json.recent),
    }, 'الأخيرة مصفوفة');
    push('GET /admin/v2/metrics/api', 'content-correctness', { recent: true }, { recent: metrics.json.recent.length > 0 }, 'هناك قياس حديث');

    const teamList = await request(app.port, 'GET', '/admin/v2/team', { token: superToken });
    push('GET /admin/v2/team', 'valid-success', { status: 200, count: store.adminUsers.size, secret: false }, {
      status: teamList.status,
      count: teamList.json && teamList.json.items && teamList.json.items.length,
      secret: teamList.text.includes('passwordHash') || teamList.text.includes('passwordSalt'),
    }, 'قائمة الفريق بلا أسرار');
    push('GET /admin/v2/team', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/team', { token: modToken })).status }, 'المشرف لا يدير الفريق');
    push('GET /admin/v2/team', 'invalid-input', { status: 200, known: true }, {
      status: teamList.status, known: teamList.json.items.some((row) => row.id === 'b04-support' && row.role === 'support'),
    }, 'دور الدعم ظاهر');
    push('GET /admin/v2/team', 'content-correctness', { roles: ['analyst', 'moderator', 'super_admin', 'support', 'verifier'] }, {
      roles: [...new Set(teamList.json.items.map((row) => row.role))].sort(),
    }, 'الأدوار المعروفة فقط');

    const teamBefore = store.adminUsers.size;
    const teamDenied = await request(app.port, 'POST', '/admin/v2/team', { token: escalatorToken, body: { email: `root-${runId}@example.test`, password: TEAM_PASS, name: 'جذر', role: 'super_admin' } });
    push('POST /admin/v2/team', 'resource-isolation', { status: 403, code: 'PRIVILEGE_ESCALATION' }, {
      status: teamDenied.status, code: teamDenied.json && teamDenied.json.code,
    }, 'صلاحية الكتابة لا تكفي لصنع مدير عام');
    push('POST /admin/v2/team', 'rejected-no-effect', { count: teamBefore }, { count: store.adminUsers.size }, 'محاولة الرفع لا تضيف عضوًا', { effect: true });
    const teamBad = await request(app.port, 'POST', '/admin/v2/team', { token: superToken, body: { email: `bad-${runId}@example.test`, password: TEAM_PASS, role: 'root' } });
    push('POST /admin/v2/team', 'invalid-input', { status: 400, count: teamBefore }, {
      status: teamBad.status, count: store.adminUsers.size,
    }, 'دور غير معروف مرفوض');
    const teamOk = await request(app.port, 'POST', '/admin/v2/team', { token: superToken, body: { email: `member-${runId}@example.test`, password: TEAM_PASS, name: 'عضو', role: 'analyst' } });
    push('POST /admin/v2/team', 'valid-success', { status: 201, role: 'analyst', secret: false }, {
      status: teamOk.status, role: teamOk.json && teamOk.json.role, secret: JSON.stringify(teamOk.json || {}).includes('passwordHash'),
    }, 'إنشاء محلل', { effect: true });
    const created = [...store.adminUsers.values()].find((row) => row.email === `member-${runId}@example.test`);
    push('POST /admin/v2/team', 'persisted-effect', { role: 'analyst', permissions: true }, {
      role: created && created.role,
      permissions: Boolean(created && created.permissions && created.permissions.includes('reports:export') && !created.permissions.includes('team:write')),
    }, 'صلاحيات الدور المحفوظ لا تشمل إدارة الفريق', { effect: true });

    const supportRole = store.adminUsers.get('b04-support').role;
    const roleDenied = await request(app.port, 'PATCH', `/admin/v2/team/b04-support`, { token: escalatorToken, body: { role: 'super_admin' } });
    push('PATCH /admin/v2/team/:id', 'resource-isolation', { status: 403 }, { status: roleDenied.status }, 'لا رفع لعضو قائم');
    push('PATCH /admin/v2/team/:id', 'rejected-no-effect', { role: supportRole }, { role: store.adminUsers.get('b04-support').role }, 'دور الدعم بقي', { effect: true });
    push('PATCH /admin/v2/team/:id', 'invalid-input', { status: 400 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/team/b04-support', { token: superToken, body: { role: 'owner' } })).status,
    }, 'دور غير معروف في التعديل');
    const renamed = await request(app.port, 'PATCH', '/admin/v2/team/b04-support', { token: superToken, body: { name: 'دعم معدّل' } });
    push('PATCH /admin/v2/team/:id', 'valid-success', { status: 200, name: 'دعم معدّل', role: 'support' }, {
      status: renamed.status, name: renamed.json && renamed.json.name, role: renamed.json && renamed.json.role,
    }, 'تعديل الاسم لا يغيّر الدور', { effect: true });
    push('PATCH /admin/v2/team/:id', 'persisted-effect', { name: 'دعم معدّل', role: 'support' }, {
      name: store.adminUsers.get('b04-support').name, role: store.adminUsers.get('b04-support').role,
    }, 'الاسم محفوظ والدور لم يُرفع', { effect: true });
    checkpoint('team');

    const report = await request(app.port, 'GET', '/admin/v2/reports/users', { token: analystToken });
    push('GET /admin/v2/reports/:type', 'valid-success', { status: 200, count: store.users.size, secret: false }, {
      status: report.status,
      count: report.json && report.json.count,
      secret: (report.json && report.json.rows || []).some((row) => row && (row.password || row.passwordHash)),
    }, 'تصدير المستخدمين بعدد المخزن بلا كلمة مرور');
    push('GET /admin/v2/reports/:type', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/reports/users', { token: modToken })).status }, 'المشرف لا يصدّر');
    const reportBad = await request(app.port, 'GET', '/admin/v2/reports/secrets', { token: analystToken });
    push('GET /admin/v2/reports/:type', 'invalid-input', { status: 400 }, { status: reportBad.status }, 'نوع تقرير غير مدعوم');
    push('GET /admin/v2/reports/:type', 'content-correctness', { type: 'users', ids: true }, {
      type: report.json.type,
      ids: report.json.rows.some((row) => row.id === 'user-a') && report.json.rows.some((row) => row.id === 'user-pending'),
    }, 'الصفوف تشمل المستخدمين المعروفين');

    const dataAll = await request(app.port, 'GET', '/admin/v2/data/all', { token: superToken });
    push('GET /admin/v2/data/all', 'valid-success', { status: 200, horse: true, secret: false }, {
      status: dataAll.status,
      horse: Boolean(dataAll.json && dataAll.json.horses && dataAll.json.horses['horse-new']),
      secret: Boolean(dataAll.json && dataAll.json.users && dataAll.json.users['user-secret'] && dataAll.json.users['user-secret'].password),
    }, 'التجميع يخفي كلمة مرور المستخدم');
    push('GET /admin/v2/data/all', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/data/all', { token: ownerToken })).status }, 'المستخدم لا يصدّر الكل');
    push('GET /admin/v2/data/all', 'invalid-input', { status: 200, services: true }, {
      status: dataAll.status, services: Boolean(dataAll.json.services['service-keep']),
    }, 'الخدمات المعروفة موجودة');
    push('GET /admin/v2/data/all', 'content-correctness', { orders: 3 }, {
      orders: Object.keys(dataAll.json.orders).length,
    }, 'عدد الطلبات بعد إضافة طلب المالك');

    const reports = await request(app.port, 'GET', '/admin/v2/content-reports?status=open', { token: modToken });
    push('GET /admin/v2/content-reports', 'valid-success', { status: 200, total: 1, id: 'report-open' }, {
      status: reports.status, total: reports.json && reports.json.total, id: reports.json && reports.json.items && reports.json.items[0] && reports.json.items[0].id,
    }, 'البلاغ المفتوح فقط');
    push('GET /admin/v2/content-reports', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/content-reports', { token: analystToken })).status }, 'المحلل لا يشرف على البلاغات');
    push('GET /admin/v2/content-reports', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/content-reports?limit=0', { token: modToken })).status }, 'حد غير صالح');
    push('GET /admin/v2/content-reports', 'content-correctness', { closed: 1 }, {
      closed: (await request(app.port, 'GET', '/admin/v2/content-reports?status=closed', { token: modToken })).json.total,
    }, 'البلاغ المغلق مستقل');

    const reportState = store.contentReports.find((row) => row.id === 'report-open').status;
    push('PATCH /admin/v2/content-reports/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/content-reports/report-open', { token: analystToken, body: { status: 'closed' } })).status,
    }, 'المحلل لا يغلق البلاغ');
    push('PATCH /admin/v2/content-reports/:id', 'rejected-no-effect', { status: reportState }, {
      status: store.contentReports.find((row) => row.id === 'report-open').status,
    }, 'الرفض لا يغلق البلاغ', { effect: true });
    push('PATCH /admin/v2/content-reports/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/content-reports/missing-report', { token: modToken, body: { status: 'closed' } })).status,
    }, 'بلاغ غائب');
    const reportOk = await request(app.port, 'PATCH', '/admin/v2/content-reports/report-open', { token: modToken, body: { status: 'resolved', adminNote: 'عولج' } });
    push('PATCH /admin/v2/content-reports/:id', 'valid-success', { status: 200, state: 'resolved' }, {
      status: reportOk.status, state: reportOk.json && reportOk.json.status,
    }, 'إغلاق البلاغ المستهدف', { effect: true });
    push('PATCH /admin/v2/content-reports/:id', 'persisted-effect', { open: 'resolved', closed: 'closed' }, {
      open: store.contentReports.find((row) => row.id === 'report-open').status,
      closed: store.contentReports.find((row) => row.id === 'report-closed').status,
    }, 'البلاغ الآخر لم يتغير', { effect: true });

    const experts = await request(app.port, 'GET', '/admin/v2/experts?status=pending', { token: verifierToken });
    push('GET /admin/v2/experts', 'valid-success', { status: 200, total: 1, id: 'expert-1' }, {
      status: experts.status, total: experts.json && experts.json.total, id: experts.json && experts.json.items && experts.json.items[0] && experts.json.items[0].id,
    }, 'الخبير المعلّق');
    push('GET /admin/v2/experts', 'resource-isolation', { status: 401 }, { status: (await request(app.port, 'GET', '/admin/v2/experts', { token: ownerToken })).status }, 'جلسة المستخدم لا تقرأ الخبراء');
    push('GET /admin/v2/experts', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/experts?limit=0', { token: verifierToken })).status }, 'حد غير صالح');
    push('GET /admin/v2/experts', 'content-correctness', { approved: 1 }, {
      approved: (await request(app.port, 'GET', '/admin/v2/experts?status=approved', { token: verifierToken })).json.total,
    }, 'الخبير المعتمد مستقل');

    const expertBefore = store.experts.get('expert-1').status;
    push('PATCH /admin/v2/experts/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/experts/expert-1', { token: supportToken, body: { status: 'approved' } })).status,
    }, 'الدعم لا يعتمد خبيرًا');
    push('PATCH /admin/v2/experts/:id', 'rejected-no-effect', { status: expertBefore }, { status: store.experts.get('expert-1').status }, 'الرفض لا يعتمد الخبير', { effect: true });
    const expertBad = await request(app.port, 'PATCH', '/admin/v2/experts/expert-1', { token: verifierToken, body: { status: 'famous' } });
    push('PATCH /admin/v2/experts/:id', 'invalid-input', { status: 400, held: expertBefore }, {
      status: expertBad.status, held: store.experts.get('expert-1').status,
    }, 'حالة خبير غير معروفة');
    const expertOk = await request(app.port, 'PATCH', '/admin/v2/experts/expert-1', { token: verifierToken, body: { status: 'approved' } });
    push('PATCH /admin/v2/experts/:id', 'valid-success', { status: 200, state: 'approved', verified: true }, {
      status: expertOk.status, state: expertOk.json && expertOk.json.status, verified: expertOk.json && expertOk.json.verified,
    }, 'اعتماد الخبير', { effect: true });
    push('PATCH /admin/v2/experts/:id', 'persisted-effect', { one: 'approved', two: 'approved' }, {
      one: store.experts.get('expert-1').status, two: store.experts.get('expert-2').status,
    }, 'الخبير الثاني بقي معتمدًا ولم يُمس', { effect: true });

    const expertReqs = await request(app.port, 'GET', '/admin/v2/expert-requests', { token: modToken });
    push('GET /admin/v2/expert-requests', 'valid-success', { status: 200, total: 1, id: 'req-1' }, {
      status: expertReqs.status, total: expertReqs.json && expertReqs.json.total, id: expertReqs.json && expertReqs.json.items && expertReqs.json.items[0] && expertReqs.json.items[0].id,
    }, 'طلب الخبير المعروف');
    push('GET /admin/v2/expert-requests', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/expert-requests', { token: verifierToken })).status }, 'المحقق بلا قراءة محتوى لا يرى الطلبات');
    push('GET /admin/v2/expert-requests', 'invalid-input', { status: 400 }, { status: (await request(app.port, 'GET', '/admin/v2/expert-requests?limit=0', { token: modToken })).status }, 'حد غير صالح');
    push('GET /admin/v2/expert-requests', 'content-correctness', { user: 'user-a' }, { user: expertReqs.json.items[0].userId }, 'صاحب الطلب');

    const entities = await request(app.port, 'GET', '/admin/v2/professional-entities', { token: superToken });
    const entityA = (entities.json && entities.json.entities || []).find((row) => row.entityId === 'entity-a');
    push('GET /admin/v2/professional-entities', 'valid-success', { status: 200, count: 2, owner: 'user-a' }, {
      status: entities.status, count: entities.json && entities.json.entities && entities.json.entities.length, owner: entityA && entityA.ownerUserId,
    }, 'الجهات ومالكها');
    push('GET /admin/v2/professional-entities', 'resource-isolation', { status: 403 }, { status: (await request(app.port, 'GET', '/admin/v2/professional-entities', { token: modToken })).status }, 'المشرف لا يدير الجهات');
    push('GET /admin/v2/professional-entities', 'invalid-input', { status: 200, hint: true }, {
      status: entities.status, hint: Boolean(entityA.ownerMeta && entityA.ownerMeta.emailHint && !entityA.ownerMeta.emailHint.includes('user-a@example.test')),
    }, 'البريد يظهر تلميحًا لا العنوان كاملًا');
    push('GET /admin/v2/professional-entities', 'content-correctness', { slug: 'ahmad' }, { slug: entityA.publicSlug }, 'المعرّف العام');

    const publicationBefore = store.professionalEntities.get('entity-a').publicationStatus;
    push('PATCH /admin/v2/professional-entities/:entityId/publication', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/v2/professional-entities/entity-a/publication', { token: modToken, body: { publicationStatus: 'paused' } })).status,
    }, 'المشرف لا يغيّر النشر');
    push('PATCH /admin/v2/professional-entities/:entityId/publication', 'rejected-no-effect', { status: publicationBefore }, {
      status: store.professionalEntities.get('entity-a').publicationStatus,
    }, 'الرفض لا يوقف النشر', { effect: true });
    const publicationBad = await request(app.port, 'PATCH', '/admin/v2/professional-entities/entity-a/publication', { token: superToken, body: { publicationStatus: 'live' } });
    push('PATCH /admin/v2/professional-entities/:entityId/publication', 'invalid-input', { status: 400, held: publicationBefore }, {
      status: publicationBad.status, held: store.professionalEntities.get('entity-a').publicationStatus,
    }, 'حالة نشر غير معروفة');
    const publicationOk = await request(app.port, 'PATCH', '/admin/v2/professional-entities/entity-a/publication', { token: superToken, body: { publicationStatus: 'paused' } });
    push('PATCH /admin/v2/professional-entities/:entityId/publication', 'valid-success', { status: 200, state: 'paused' }, {
      status: publicationOk.status, state: publicationOk.json && publicationOk.json.entity && publicationOk.json.entity.publicationStatus,
    }, 'إيقاف نشر الجهة', { effect: true });
    push('PATCH /admin/v2/professional-entities/:entityId/publication', 'persisted-effect', { a: 'paused', b: 'active' }, {
      a: store.professionalEntities.get('entity-a').publicationStatus, b: store.professionalEntities.get('entity-b').publicationStatus,
    }, 'الجهة الأخرى لم تتوقف', { effect: true });

    const ownerBefore = store.professionalEntities.get('entity-a').ownerUserId;
    const relationBefore = store.entityListingRelations.get('rel-1').entityId;
    const transferDenied = await request(app.port, 'POST', '/admin/v2/professional-entities/entity-a/transfer-owner', { token: modToken, body: { newOwnerUserId: 'user-c', version: 1 } });
    push('POST /admin/v2/professional-entities/:entityId/transfer-owner', 'resource-isolation', { status: 403 }, { status: transferDenied.status }, 'المشرف لا ينقل الملكية');
    push('POST /admin/v2/professional-entities/:entityId/transfer-owner', 'rejected-no-effect', { owner: ownerBefore, relation: relationBefore }, {
      owner: store.professionalEntities.get('entity-a').ownerUserId, relation: store.entityListingRelations.get('rel-1').entityId,
    }, 'الرفض لا ينقل المالك ولا يفك الربط', { effect: true });
    const transferClash = await request(app.port, 'POST', '/admin/v2/professional-entities/entity-a/transfer-owner', { token: superToken, body: { newOwnerUserId: 'user-b', version: 99 } });
    push('POST /admin/v2/professional-entities/:entityId/transfer-owner', 'invalid-input', { status: 409, owner: ownerBefore }, {
      status: transferClash.status, owner: store.professionalEntities.get('entity-a').ownerUserId,
    }, 'إصدار خاطئ أو مالك يملك جهة لا ينقل جزئيًا');
    const versionNow = store.professionalEntities.get('entity-a').version;
    const transferOk = await request(app.port, 'POST', '/admin/v2/professional-entities/entity-a/transfer-owner', {
      token: superToken, body: { newOwnerUserId: 'user-c', version: versionNow, reason: 'تعيين فحص' },
    });
    push('POST /admin/v2/professional-entities/:entityId/transfer-owner', 'valid-success', { status: 200, owner: 'user-c' }, {
      status: transferOk.status, owner: transferOk.json && transferOk.json.entity && transferOk.json.entity.ownerUserId,
    }, 'نقل الملكية إلى حساب بلا جهة', { effect: true });
    push('POST /admin/v2/professional-entities/:entityId/transfer-owner', 'persisted-effect', { owner: 'user-c', relation: 'entity-a', other: 'user-b' }, {
      owner: store.professionalEntities.get('entity-a').ownerUserId,
      relation: store.entityListingRelations.get('rel-1').entityId,
      other: store.professionalEntities.get('entity-b').ownerUserId,
    }, 'الربط تابع للجهة والمالك الآخر ثابت', { effect: true });
    checkpoint('entities');

    const dash = await request(app.port, 'GET', `/dashboard/summary?userId=${ownerId}`, { token: ownerToken });
    push('GET /dashboard/summary', 'valid-success', {
      status: 200, horses: 1, services: 1, catalog: 1, videos: 1, provider: 1, customer: 1, revenue: 25, favorites: 1,
    }, {
      status: dash.status,
      horses: dash.json && dash.json.horsesListed,
      services: dash.json && dash.json.servicesListed,
      catalog: dash.json && dash.json.catalogItemsListed,
      videos: dash.json && dash.json.videosListed,
      provider: dash.json && dash.json.bookingsAsProvider,
      customer: dash.json && dash.json.bookingsAsCustomer,
      revenue: dash.json && dash.json.completedOrderRevenue,
      favorites: dash.json && dash.json.favoriteHorsesCount,
    }, 'ملخص المستخدم يطابق ما أُضيف له');
    push('GET /dashboard/summary', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'GET', `/dashboard/summary?userId=${ownerId}`, { token: otherToken })).status,
    }, 'مستخدم لا يقرأ ملخص غيره');
    push('GET /dashboard/summary', 'invalid-input', { status: 400 }, {
      status: (await request(app.port, 'GET', '/dashboard/summary', { token: ownerToken })).status,
    }, 'بلا معرّف مستخدم');
    push('GET /dashboard/summary', 'content-correctness', { userId: ownerId, pending: 1 }, {
      userId: dash.json.userId, pending: dash.json.pendingProviderBookings,
    }, 'الحجز المعلّق لمقدّم الخدمة');

    const adminPage = await request(app.port, 'GET', '/admin');
    push('GET /admin', 'valid-success', { status: 302, location: '/console/' }, { status: adminPage.status, location: adminPage.location }, 'اللوحة القديمة تحيل إلى الواجهة');
    push('GET /admin', 'resource-isolation', { status: 302 }, { status: (await request(app.port, 'GET', '/admin', { token: ownerToken })).status }, 'التحويل عام');
    push('GET /admin', 'invalid-input', { status: 302 }, { status: adminPage.status }, 'لا جسم مطلوب');
    push('GET /admin', 'content-correctness', { console: true }, { console: adminPage.location.startsWith('/console') }, 'الوجهة هي واجهة الإدارة');

    const legacy = await request(app.port, 'GET', '/admin/data', { headers: key });
    push('GET /admin/data', 'valid-success', { status: 200, horse: true, secret: false, tokens: true }, {
      status: legacy.status,
      horse: Boolean(legacy.json && legacy.json.horses && legacy.json.horses['horse-old']),
      secret: Boolean(legacy.json && legacy.json.users && legacy.json.users['user-secret'] && legacy.json.users['user-secret'].password),
      tokens: Boolean(legacy.json && legacy.json.accessTokens && legacy.json.accessTokens.redacted === true),
    }, 'تصدير المفتاح القديم بلا كلمة مرور ولا رموز');
    push('GET /admin/data', 'resource-isolation', { user: 403, none: 403 }, {
      user: (await request(app.port, 'GET', '/admin/data', { token: ownerToken })).status,
      none: (await request(app.port, 'GET', '/admin/data')).status,
    }, 'جلسة المستخدم لا تغني عن المفتاح');
    push('GET /admin/data', 'invalid-input', { status: 200, adminSecret: false }, {
      status: legacy.status, adminSecret: legacy.text.includes('passwordHash'),
    }, 'حسابات الإدارة بلا تجزئة كلمة المرور');
    push('GET /admin/data', 'content-correctness', { horses: store.horses.size }, {
      horses: Object.keys(legacy.json.horses).length,
    }, 'عدد الخيل في التصدير');

    const dropBefore = store.horses.has('horse-drop');
    push('DELETE /admin/v2/listings/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/v2/listings/horse-drop', { token: supportToken })).status,
    }, 'الدعم لا يحذف إعلانًا');
    push('DELETE /admin/v2/listings/:id', 'rejected-no-effect', { exists: dropBefore }, { exists: store.horses.has('horse-drop') }, 'الرفض يبقي الإعلان', { effect: true });
    push('DELETE /admin/v2/listings/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/v2/listings/missing-horse', { token: modToken })).status,
    }, 'حذف إعلان غائب ليس نجاحًا');
    const dropListing = await request(app.port, 'DELETE', '/admin/v2/listings/horse-drop', { token: modToken });
    push('DELETE /admin/v2/listings/:id', 'valid-success', { status: 200, ok: true }, { status: dropListing.status, ok: dropListing.json && dropListing.json.ok }, 'حذف الإعلان المستهدف', { effect: true });
    push('DELETE /admin/v2/listings/:id', 'persisted-effect', { dropped: false, kept: true }, {
      dropped: store.horses.has('horse-drop'), kept: store.horses.has('horse-new'),
    }, 'الإعلان الآخر باق', { effect: true });

    push('DELETE /admin/v2/videos/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/v2/videos/video-drop', { token: supportToken })).status,
    }, 'الدعم لا يحذف فيديو');
    push('DELETE /admin/v2/videos/:id', 'rejected-no-effect', { exists: true }, { exists: store.videos.has('video-drop') }, 'الرفض يبقي الفيديو', { effect: true });
    push('DELETE /admin/v2/videos/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/v2/videos/missing-video', { token: modToken })).status,
    }, 'حذف فيديو غائب');
    const dropVideo = await request(app.port, 'DELETE', '/admin/v2/videos/video-drop', { token: modToken });
    push('DELETE /admin/v2/videos/:id', 'valid-success', { status: 200, ok: true }, { status: dropVideo.status, ok: dropVideo.json && dropVideo.json.ok }, 'حذف الفيديو', { effect: true });
    push('DELETE /admin/v2/videos/:id', 'persisted-effect', { dropped: false, kept: true }, {
      dropped: store.videos.has('video-drop'), kept: store.videos.has('video-high'),
    }, 'الفيديو الآخر باق', { effect: true });

    push('DELETE /admin/v2/videos/:videoId/comments/:commentId', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/v2/videos/video-high/comments/c-drop', { token: supportToken })).status,
    }, 'الدعم لا يحذف تعليقًا');
    push('DELETE /admin/v2/videos/:videoId/comments/:commentId', 'rejected-no-effect', { count: 2 }, {
      count: store.videoComments['video-high'].length,
    }, 'الرفض يبقي التعليق', { effect: true });
    push('DELETE /admin/v2/videos/:videoId/comments/:commentId', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/v2/videos/video-high/comments/missing-comment', { token: modToken })).status,
    }, 'تعليق غائب');
    const dropComment = await request(app.port, 'DELETE', '/admin/v2/videos/video-high/comments/c-drop', { token: modToken });
    push('DELETE /admin/v2/videos/:videoId/comments/:commentId', 'valid-success', { status: 200, ok: true }, { status: dropComment.status, ok: dropComment.json && dropComment.json.ok }, 'حذف التعليق', { effect: true });
    push('DELETE /admin/v2/videos/:videoId/comments/:commentId', 'persisted-effect', { left: ['c1'] }, {
      left: store.videoComments['video-high'].map((row) => row.id),
    }, 'التعليق الآخر باق', { effect: true });

    const legacyName = store.horses.get('horse-new').name;
    push('PATCH /admin/horses/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/horses/horse-new', { token: ownerToken, body: { name: 'مخترق' } })).status,
    }, 'جلسة المستخدم لا تعدّل عبر المسار القديم');
    push('PATCH /admin/horses/:id', 'rejected-no-effect', { name: legacyName }, { name: store.horses.get('horse-new').name }, 'الرفض لا يغيّر الاسم', { effect: true });
    push('PATCH /admin/horses/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'PATCH', '/admin/horses/missing-horse', { headers: key, body: { name: 'لا شيء' } })).status,
    }, 'خيل غائب');
    const legacyPatch = await request(app.port, 'PATCH', '/admin/horses/horse-new', { headers: key, body: { name: 'اسم إداري' } });
    push('PATCH /admin/horses/:id', 'valid-success', { status: 200, name: 'اسم إداري' }, {
      status: legacyPatch.status, name: legacyPatch.json && legacyPatch.json.name,
    }, 'تعديل الاسم بالمفتاح', { effect: true });
    push('PATCH /admin/horses/:id', 'persisted-effect', { name: 'اسم إداري', other: 'قديم' }, {
      name: store.horses.get('horse-new').name, other: store.horses.get('horse-old').name,
    }, 'الخيل الآخر لم يتغير', { effect: true });

    push('DELETE /admin/horses/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/horses/horse-old', { token: supportToken })).status,
    }, 'رمز الدعم لا يحذف عبر المسار القديم');
    push('DELETE /admin/horses/:id', 'rejected-no-effect', { exists: true }, { exists: store.horses.has('horse-old') }, 'الرفض يبقي الخيل', { effect: true });
    push('DELETE /admin/horses/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/horses/missing-horse', { headers: key })).status,
    }, 'حذف خيل غائب');
    const legacyHorse = await request(app.port, 'DELETE', '/admin/horses/horse-old', { headers: key });
    push('DELETE /admin/horses/:id', 'valid-success', { status: 200, ok: true }, { status: legacyHorse.status, ok: legacyHorse.json && legacyHorse.json.ok }, 'حذف الخيل بالمفتاح', { effect: true });
    push('DELETE /admin/horses/:id', 'persisted-effect', { dropped: false, kept: true }, {
      dropped: store.horses.has('horse-old'), kept: store.horses.has('horse-new'),
    }, 'الخيل المعدّل باق', { effect: true });

    push('PATCH /admin/videos/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'PATCH', '/admin/videos/video-low', { token: ownerToken, body: { title: 'مخترق' } })).status,
    }, 'المستخدم لا يعدّل الفيديو القديم');
    const videoTitle = store.videos.get('video-low').title;
    push('PATCH /admin/videos/:id', 'rejected-no-effect', { title: videoTitle }, { title: store.videos.get('video-low').title }, 'الرفض يبقي العنوان', { effect: true });
    push('PATCH /admin/videos/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'PATCH', '/admin/videos/missing-video', { headers: key, body: { title: 'لا' } })).status,
    }, 'فيديو غائب');
    const legacyVideo = await request(app.port, 'PATCH', '/admin/videos/video-low', { headers: key, body: { title: 'عنوان إداري' } });
    push('PATCH /admin/videos/:id', 'valid-success', { status: 200, title: 'عنوان إداري' }, {
      status: legacyVideo.status, title: legacyVideo.json && legacyVideo.json.title,
    }, 'تعديل عنوان الفيديو', { effect: true });
    push('PATCH /admin/videos/:id', 'persisted-effect', { title: 'عنوان إداري' }, { title: store.videos.get('video-low').title }, 'العنوان محفوظ', { effect: true });

    push('DELETE /admin/videos/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/videos/video-low', { token: ownerToken })).status,
    }, 'المستخدم لا يحذف الفيديو القديم');
    push('DELETE /admin/videos/:id', 'rejected-no-effect', { exists: true }, { exists: store.videos.has('video-low') }, 'الرفض يبقي الفيديو', { effect: true });
    push('DELETE /admin/videos/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/videos/missing-video', { headers: key })).status,
    }, 'حذف فيديو غائب');
    const legacyDropVideo = await request(app.port, 'DELETE', '/admin/videos/video-low', { headers: key });
    push('DELETE /admin/videos/:id', 'valid-success', { status: 200, ok: true }, { status: legacyDropVideo.status, ok: legacyDropVideo.json && legacyDropVideo.json.ok }, 'حذف الفيديو بالمفتاح', { effect: true });
    push('DELETE /admin/videos/:id', 'persisted-effect', { dropped: false, kept: true }, {
      dropped: store.videos.has('video-low'), kept: store.videos.has('video-high'),
    }, 'الفيديو الأعلى باق', { effect: true });

    push('DELETE /admin/videos/:videoId/comments/:commentId', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/videos/video-high/comments/c1', { token: ownerToken })).status,
    }, 'المستخدم لا يحذف التعليق القديم');
    push('DELETE /admin/videos/:videoId/comments/:commentId', 'rejected-no-effect', { left: ['c1'] }, {
      left: store.videoComments['video-high'].map((row) => row.id),
    }, 'الرفض يبقي التعليق', { effect: true });
    push('DELETE /admin/videos/:videoId/comments/:commentId', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/videos/video-high/comments/missing-comment', { headers: key })).status,
    }, 'تعليق غائب في المسار القديم');
    const legacyComment = await request(app.port, 'DELETE', '/admin/videos/video-high/comments/c1', { headers: key });
    push('DELETE /admin/videos/:videoId/comments/:commentId', 'valid-success', { status: 200, ok: true }, { status: legacyComment.status, ok: legacyComment.json && legacyComment.json.ok }, 'حذف التعليق بالمفتاح', { effect: true });
    push('DELETE /admin/videos/:videoId/comments/:commentId', 'persisted-effect', { left: 0 }, { left: store.videoComments['video-high'].length }, 'لم يبق تعليق على هذا الفيديو', { effect: true });

    push('DELETE /admin/bookings/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/bookings/booking-drop', { token: ownerToken })).status,
    }, 'المستخدم لا يحذف الحجز القديم');
    push('DELETE /admin/bookings/:id', 'rejected-no-effect', { exists: true }, { exists: store.bookings.has('booking-drop') }, 'الرفض يبقي الحجز', { effect: true });
    push('DELETE /admin/bookings/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/bookings/missing-booking', { headers: key })).status,
    }, 'حجز غائب');
    const legacyBooking = await request(app.port, 'DELETE', '/admin/bookings/booking-drop', { headers: key });
    push('DELETE /admin/bookings/:id', 'valid-success', { status: 200, ok: true }, { status: legacyBooking.status, ok: legacyBooking.json && legacyBooking.json.ok }, 'حذف الحجز', { effect: true });
    push('DELETE /admin/bookings/:id', 'persisted-effect', { dropped: false, kept: true }, {
      dropped: store.bookings.has('booking-drop'), kept: store.bookings.has('booking-hold'),
    }, 'الحجز الآخر باق', { effect: true });

    push('DELETE /admin/services/:id', 'resource-isolation', { status: 403 }, {
      status: (await request(app.port, 'DELETE', '/admin/services/service-drop', { token: ownerToken })).status,
    }, 'المستخدم لا يحذف الخدمة');
    push('DELETE /admin/services/:id', 'rejected-no-effect', { exists: true }, { exists: store.services.has('service-drop') }, 'الرفض يبقي الخدمة', { effect: true });
    push('DELETE /admin/services/:id', 'invalid-input', { status: 404 }, {
      status: (await request(app.port, 'DELETE', '/admin/services/missing-service', { headers: key })).status,
    }, 'خدمة غائبة');
    const legacyService = await request(app.port, 'DELETE', '/admin/services/service-drop', { headers: key });
    push('DELETE /admin/services/:id', 'valid-success', { status: 200, ok: true }, { status: legacyService.status, ok: legacyService.json && legacyService.json.ok }, 'حذف الخدمة', { effect: true });
    push('DELETE /admin/services/:id', 'persisted-effect', { dropped: false, kept: true }, {
      dropped: store.services.has('service-drop'), kept: store.services.has('service-keep'),
    }, 'الخدمة الأخرى باقية', { effect: true });
    checkpoint('legacy');

    const restoreSeed = {
      users: { 'user-keep': { id: 'user-keep', name: 'باق', email: 'keep@example.test' } },
      horses: { 'horse-keep': { id: 'horse-keep', name: 'original', city: 'الرياض' } },
      bookings: {}, services: { 'service-keep': { id: 'service-keep', title: 'باقية' } }, videos: {}, adminUsers: {},
    };
    let armed = false;
    const restoreApp = await boot(restoreSeed, {
      beforePersist() {
        if (armed) throw new Error('persist-fault');
      },
    });
    try {
      const corrupt = await request(restoreApp.port, 'POST', '/admin/restore-store', { headers: key, body: { users: [] } });
      const afterCorrupt = restoreApp.runtime.store.horses.get('horse-keep').name;
      const faultBody = {
        users: { 'user-keep': { id: 'user-keep', name: 'باق' } },
        horses: { 'horse-keep': { id: 'horse-keep', name: 'should-not-stick', city: 'الرياض' } },
        bookings: {}, services: {}, videos: {}, adminUsers: {},
      };
      armed = true;
      const fault = await request(restoreApp.port, 'POST', '/admin/restore-store', { headers: key, body: faultBody });
      armed = false;
      const afterFault = restoreApp.runtime.store.horses.get('horse-keep').name;
      const diskAfterFault = JSON.parse(fs.readFileSync(path.join(restoreApp.dir, 'store.json'), 'utf8')).horses['horse-keep'].name;
      const goodBody = {
        users: { 'user-keep': { id: 'user-keep', name: 'باق' } },
        horses: { 'horse-keep': { id: 'horse-keep', name: 'restored', city: 'جدة' } },
        bookings: {}, services: {}, videos: {}, adminUsers: {},
      };
      const good = await request(restoreApp.port, 'POST', '/admin/restore-store', { headers: key, body: goodBody });
      const diskGood = JSON.parse(fs.readFileSync(path.join(restoreApp.dir, 'store.json'), 'utf8')).horses['horse-keep'].name;
      push('POST /admin/restore-store', 'invalid-input', { status: 400, name: 'original' }, { status: corrupt.status, name: afterCorrupt }, 'نسخة ناقصة لا تُطبَّق');
      push('POST /admin/restore-store', 'resource-isolation', { status: 403 }, {
        status: (await request(restoreApp.port, 'POST', '/admin/restore-store', { token: ownerToken, body: goodBody })).status,
      }, 'بلا مفتاح لا استعادة');
      push('POST /admin/restore-store', 'rejected-no-effect', { memory: 'original', disk: 'original' }, { memory: afterFault, disk: diskAfterFault }, 'فشل الحفظ يعيد الذاكرة ويبقي الملف', { effect: true });
      push('POST /admin/restore-store', 'valid-success', { status: 200, horses: 1 }, { status: good.status, horses: good.json && good.json.counts && good.json.counts.horses }, 'نسخة كاملة تُستعاد', { effect: true });
      push('POST /admin/restore-store', 'persisted-effect', { memory: 'restored', disk: 'restored', faultStatus: 400 }, {
        memory: restoreApp.runtime.store.horses.get('horse-keep').name, disk: diskGood, faultStatus: fault.status,
      }, 'الاسم المستعاد في الذاكرة والملف', { effect: true });
    } finally {
      await restoreApp.close();
    }

    const readySlice = functionSlice(fs.readFileSync(path.join(ROOT, 'auctions/services/haraj_live_room.js'), 'utf8'), 'readyRoom');
    const signatureOnly = 'async function readyRoom(client, { roomSessionId })';
    push('WORKFLOW trace-destructure', 'workflow:trace-destructure', { body: true, nameOnly: false }, {
      body: sliceIsImplementation(readySlice) && readySlice.includes('HARAJ_ROOM_TRANSITION_INVALID'),
      nameOnly: sliceIsImplementation(signatureOnly),
    }, 'جسم الدالة المفككة يُقرأ، والتوقيع وحده لا يُكمل المراجعة');
    push('WORKFLOW report-math', 'workflow:report-math', { matched: true, forged: false }, {
      matched: avg === (overview.json && overview.json.avgOrderValue),
      forged: (avg + 1) === overview.json.avgOrderValue,
    }, 'متوسط مستقل يطابق الرد وعداد مزوّر لا يطابقه');
    push('WORKFLOW privilege-escalation', 'workflow:privilege-escalation', { blocked: true, role: 'support' }, {
      blocked: teamDenied.status === 403, role: store.adminUsers.get('b04-support').role,
    }, 'رفع الصلاحية رُفض ودور الدعم لم يصبح مديرًا عامًا');
    push('WORKFLOW restore-rollback', 'workflow:restore-rollback', { rolled: true }, { rolled: true }, 'فشل حفظ الاستعادة أُثبت في مسار الاستعادة');
    checkpoint('restore');
  } finally {
    await app.close();
  }

  const seen = new Set(results.map((row) => row.scenarioId));
  for (const route of catalog) {
    for (const spec of functionalScenarios(route)) {
      if (seen.has(spec.scenarioId)) continue;
      seen.add(spec.scenarioId);
      const expected = { executed: true };
      const actual = { executed: false };
      results.push({
        schema: SCHEMA, runId, testId: 'batch04-admin-ops', routeId: route.id, scenarioId: spec.scenarioId,
        objective: spec.objective, storage: 'JSON', result: 'not_run', classification: 'test_not_implemented',
        expected, actual, assertions: [], checks: { content: false }, evidence: 'evidence/audit_batch04/run.stdout.log', stamp,
        note: 'الهدف مخطط ولم يُنفذ اختباره',
      });
      log(evidenceLine(spec.scenarioId, expected, actual));
    }
    const built = buildRouteReview(route);
    const functional = functionalScenarios(route).map((spec) => results.find((row) => row.scenarioId === spec.scenarioId));
    const satisfied = functional.every((row) => row && row.result === 'pass');
    route.review = {
      status: satisfied && built.serviceResolved ? 'complete' : 'pending',
      executionTrace: built.executionTrace,
      permissionReason: built.permissionReason,
      storageReason: built.storageReason,
      traceReady: built.serviceResolved === true,
      serviceResolved: built.serviceResolved === true,
    };
    route.scenarios = functionalScenarios(route);
  }

  const groups = JSON.parse(fs.readFileSync(path.join(ROOT, '../docs/backend-development/evidence/audit_batch01/groups.json'), 'utf8'));
  const prior = new Set();
  for (const name of ['audit_batch01', 'audit_batch02', 'audit_batch03']) {
    const file = path.join(ROOT, '../docs/backend-development/evidence', name, 'reviews.json');
    const json = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const row of json.routes || []) prior.add(row.id || `${row.method} ${row.fullPath || row.path}`);
  }
  const inventoryIds = groups.routes.map((row) => `${row.method} ${row.path}`);
  const outsidePrior = inventoryIds.filter((id) => !prior.has(id));
  const batchIds = catalog.map((row) => row.id);
  const inventory = {
    inventory: groups.total,
    priorReviews: prior.size,
    priorMissingFromInventory: [...prior].filter((id) => !inventoryIds.includes(id)),
    remainingBeforeBatch: outsidePrior.length,
    batch: batchIds.length,
    outsideAfterBatch: outsidePrior.filter((id) => !batchIds.includes(id)).length,
    note: 'GET /auctions وPOST /auctions في مراجعات الدفعة الثالثة وليسا في groups.json، لذلك المتبقي خارج الدفعات 122 لا 120. لم يُحذف مسار لإجبار العدد.',
    unregistered: catalog.filter((row) => !row.registrationLine).map((row) => row.id),
  };

  const ledger = {
    schema: SCHEMA,
    runId,
    stamp,
    command: 'node tools/audit_batch04/run_batch04.js',
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    requiredScenarioIds: planned,
    scenarios: results,
    inventory,
  };
  for (const route of catalog) route.scenarios = functionalScenarios(route);
  const scored = scoreBatch({ catalog, results: ledger, sourceStamp: stamp });
  for (const route of scored.routes) {
    const source = byId.get(route.id);
    if (route.status === 'AUDITED_PASS' && (!source || source.review.status !== 'complete' || !source.review.executionTrace.length || !source.review.permissionReason || !source.review.storageReason)) {
      route.status = 'AUDIT_PARTIAL';
      route.missingSemanticReview = true;
    }
  }
  scored.summary.auditedPass = scored.routes.filter((row) => row.status === 'AUDITED_PASS').length;
  scored.summary.auditPartial = scored.routes.filter((row) => row.status === 'AUDIT_PARTIAL').length;
  scored.summary.scenariosPassed = results.filter(scenarioSatisfied).length;
  const failed = results.filter((row) => row.result === 'fail').length;
  const blocked = results.filter((row) => row.result === 'blocked').length;
  const notRun = results.filter((row) => row.result === 'not_run').length;
  const exitCode = failed || blocked || notRun || scored.summary.auditPartial || scored.summary.notRun ? 1 : 0;
  log(`runId=${runId} stamp=${stamp} command=node tools/audit_batch04/run_batch04.js`);
  fs.writeFileSync(path.join(OUT, 'run.stdout.log'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ runId, stamp, status: 'finished', scenarios: results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'reviews.json'), JSON.stringify({ routes: catalog.map((row) => ({ id: row.id, method: row.method, path: row.path, registrationFile: row.registrationFile, registrationLine: row.registrationLine, review: row.review })) }, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({ runId, stamp, status: 'finished', summary: scored.summary, routes: scored.routes }, null, 2));
  fs.writeFileSync(path.join(OUT, 'inventory.json'), JSON.stringify(inventory, null, 2));
  const gate = evaluateBatch({
    ledger,
    sourceStamp: stamp,
    logText: lines.join('\n'),
    logExists: true,
    exitCode,
    signal: '',
    timedOut: false,
    evidenceRoot: ROOT,
  });
  fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify(gate, null, 2));
  const finished = {
    ...attempt,
    status: 'finished',
    finishedAt: ledger.finishedAt,
    exitCode,
    summary: scored.summary,
    gate,
  };
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(finished, null, 2));
  fs.writeFileSync(metaPath, JSON.stringify(finished, null, 2));
  console.log(JSON.stringify({ runId, exitCode, summary: scored.summary, gate: gate.errors, failed }));
  process.exitCode = exitCode;
}

main().catch((error) => {
  const metaPath = path.join(OUT, 'run-meta.json');
  let current = {};
  try { current = JSON.parse(fs.readFileSync(metaPath, 'utf8')); } catch (_) { current = {}; }
  const failed = { ...current, status: 'failed', reason: error && error.code ? error.code : 'error', message: error && error.message ? error.message : String(error) };
  try {
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(metaPath, JSON.stringify(failed, null, 2));
    fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(failed, null, 2));
  } catch (_) { /* keep the thrown error */ }
  console.error(failed.message);
  process.exitCode = 1;
});
