'use strict';

const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { sourceStamp } = require('../phase3/rc13_source_stamp');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc14');
const MODE = process.env.AUDIT_MODE || 'main';

function walk(stack, prefix, out) {
  for (const layer of stack || []) {
    if (layer.route) {
      const routePath = `${prefix}${layer.route.path}`.replace(/\/{2,}/g, '/');
      const handlers = (layer.route.stack || []).map((item) => item.handle && item.handle.name).filter(Boolean);
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all') continue;
        out.push({ method: method.toUpperCase(), fullPath: routePath, handlers });
      }
      continue;
    }
    if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      const mounted = mountPath(layer);
      if (mounted == null) continue;
      walk(layer.handle.stack, `${prefix}${mounted}`, out);
    }
  }
}

function mountPath(layer) {
  if (!layer || !layer.regexp) return '';
  if (layer.regexp.fast_slash) return '';
  const source = String(layer.regexp.source || '');
  if (source === '^\\/?$' || source === '^\\/?(?=\\/|$)') return '';
  const cleaned = source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)$/, '')
    .replace(/\(\?=\\\/\|\$\)$/, '')
    .replace(/\$$/, '');
  if (!cleaned || cleaned === '\\/') return '';
  if (cleaned.includes('(')) return null;
  const text = cleaned.replace(/\\\//g, '/').replace(/\\\./g, '.');
  return text.startsWith('/') ? text : `/${text}`;
}

function fileFor(fullPath) {
  if (fullPath.startsWith('/admin/')) return 'admin/routes.js';
  if (fullPath.startsWith('/auctions')) return 'auctions/routes.js';
  if (fullPath.startsWith('/geo/')) return 'geo_discovery/routes.js';
  if (fullPath.startsWith('/auth/')) return 'src/modules/identity/registerIdentityRoutes.js';
  if (fullPath.startsWith('/experts')) return 'experts.js';
  if (fullPath.startsWith('/professional-entities')) return 'professional_entity.js';
  if (fullPath.startsWith('/cart')) return 'src/modules/cart/registerCartRoutes.js';
  if (fullPath.startsWith('/trips') || fullPath.startsWith('/providers/')) return 'src/modules/journeys/journey_routes.js';
  if (fullPath.includes('/negotiation') || fullPath.includes('/offers') || fullPath.endsWith('/cancel')) return 'src/modules/negotiation/negotiation_routes.js';
  if (fullPath.startsWith('/tracking') || fullPath.includes('tracking')) return 'src/modules/tracking/tracking_routes.js';
  return 'index.js';
}

function locateLine(rel, method, fullPath) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) return null;
  const text = fs.readFileSync(abs, 'utf8');
  const parts = fullPath.split('/').filter(Boolean);
  const needle = '/' + parts.slice(-2).join('/');
  const lines = text.split('\n');
  const methodName = method.toLowerCase();
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle) && lines[i].toLowerCase().includes(methodName)) return i + 1;
  }
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].includes(needle)) return i + 1;
  }
  return null;
}

function materialize(fullPath) {
  return fullPath
    .replace(/:userId\b/g, 'owner-audit')
    .replace(/:ownerId\b/g, 'owner-audit')
    .replace(/:customerId\b/g, 'owner-audit')
    .replace(/:horseId\b/g, 'horse-audit')
    .replace(/:slug\b/g, 'missing-slug')
    .replace(/:docId\b/g, 'missing-doc')
    .replace(/:[A-Za-z0-9_]+\b/g, 'missing-audit')
    .replace(/\*/g, 'index.html');
}

function request(port, method, reqPath, body, headers) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        ...(headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8').slice(0, 4000);
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({
          status: res.statusCode,
          code: json && json.code ? String(json.code) : null,
          message: json && typeof json.message === 'string' ? json.message.slice(0, 180) : null,
          type: Array.isArray(json) ? 'array' : json ? 'object' : 'other',
          length: Array.isArray(json) ? json.length : null,
          keys: json && !Array.isArray(json) ? Object.keys(json).slice(0, 12) : [],
        });
      });
    });
    req.setTimeout(2000, () => {
      req.destroy();
      resolve({ status: 0, code: 'TIMEOUT', message: null, type: 'other', length: null, keys: [] });
    });
    req.on('error', (err) => {
      resolve({ status: 0, code: err.code || 'REQUEST_ERROR', message: null, type: 'other', length: null, keys: [] });
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function authOf(handlers, fullPath) {
  const names = handlers || [];
  if (names.includes('requireAdminAuth') || names.includes('requireAdmin')) {
    return 'جلسة إدارة JWT. غيابها 401.';
  }
  if (names.includes('auth')) {
    return 'Bearer جلسة مستخدم. غيابها 401.';
  }
  if (fullPath.startsWith('/auctions')) {
    return 'بوابة المزادات قبل المعالج: التعطيل 404، وغياب القاعدة 503.';
  }
  return 'NOT_APPLICABLE: لا وسيط جلسة على التسجيل. قد يفحص المعالج التوكن اختياريًا.';
}

function ownershipOf(handlers, fullPath) {
  if ((handlers || []).includes('resourceOwner') || fullPath.includes('/favorites/')) {
    return 'الوسيط أو المسار يقيد السجل بصاحب الجلسة.';
  }
  if ((handlers || []).includes('requireHarajAuctioneer')) {
    return 'دور مندوب الحراج مطلوب بعد الجلسة.';
  }
  if (!(handlers || []).includes('auth') && !(handlers || []).includes('requireAdminAuth')) {
    return 'NOT_APPLICABLE: مسار بلا وسيط ملكية.';
  }
  return 'الملكية تُفحص داخل المعالج إن كان للسجل مالك؛ الفحص الآلي لا يستنتجها من اسم الوسيط.';
}

async function listen(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return server;
}

async function probeApp(runtime, routes, token, admin) {
  const server = await listen(runtime.app);
  const port = server.address().port;
  const rows = [];
  try {
    for (const route of routes) {
      if (MODE === 'auctions' && !route.fullPath.startsWith('/auctions')) continue;
      if (MODE === 'main' && route.fullPath.startsWith('/auctions')) {
        rows.push(await oneRoute(port, route, token, admin));
        continue;
      }
      rows.push(await oneRoute(port, route, token, admin));
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  return rows;
}

async function oneRoute(port, route, token, admin) {
  const url = materialize(route.fullPath);
  const write = !['GET', 'HEAD'].includes(route.method);
  const cases = [];
  cases.push({ name: 'no-session', ...(await request(port, route.method, url, write ? {} : null, {})) });
  cases.push({ name: 'bad-session', ...(await request(port, route.method, url, write ? {} : null, { authorization: 'Bearer not-a-session' })) });
  if (route.fullPath.startsWith('/admin/')) {
    cases.push({ name: 'user-on-admin', ...(await request(port, route.method, url, write ? {} : null, { authorization: `Bearer ${token}` })) });
    cases.push({ name: 'admin', ...(await request(port, route.method, url, write ? {} : null, { authorization: `Bearer ${admin}` })) });
  } else {
    cases.push({ name: 'owner', ...(await request(port, route.method, url, write ? {} : null, { authorization: `Bearer ${token}` })) });
    if (route.fullPath.includes(':userId') || route.fullPath.includes('/favorites/')) {
      cases.push({ name: 'other-user', ...(await request(port, route.method, url, write ? {} : null, { authorization: 'Bearer tok-buyer-audit' })) });
    }
  }
  const rel = fileFor(route.fullPath);
  const line = locateLine(rel, route.method, route.fullPath);
  return {
    id: `${route.method} ${route.fullPath}`,
    method: route.method,
    fullPath: route.fullPath,
    file: rel,
    line,
    handlers: route.handlers,
    auth: authOf(route.handlers, route.fullPath),
    ownership: ownershipOf(route.handlers, route.fullPath),
    validation: write ? 'جسم JSON فارغ أو غير مطابق أُرسل في الفحص.' : 'NOT_APPLICABLE: قراءة بلا جسم. معاملات المسار استُبدلت بقيم اختبار.',
    storage: 'يُحدد من ملف التنفيذ والوسيط؛ الفحص لم يفتح معاملة لكل مسار.',
    cases,
  };
}

function verdict(row) {
  const names = row.handlers || [];
  const noSession = row.cases.find((item) => item.name === 'no-session');
  if (noSession && noSession.code === 'TIMEOUT') return 'DEFECT';
  if (names.includes('auth') || names.includes('requireAdminAuth') || names.includes('requireAdmin')) {
    if (noSession && noSession.status !== 401 && noSession.code !== 'AUCTIONS_DISABLED' && noSession.code !== 'AUCTIONS_DB_MISSING' && noSession.code !== 'AUCTIONS_MIGRATIONS_NOT_READY') {
      return 'DEFECT';
    }
  }
  const asserted = new Set([
    'GET /health', 'GET /', 'GET /ready', 'GET /auth/countries', 'GET /auth/account-roles',
    'GET /horses', 'GET /services', 'GET /videos', 'GET /geo/categories',
  ]);
  if (asserted.has(row.id)) {
    const pub = row.cases.find((item) => item.name === 'no-session');
    if (pub && pub.status === 200) return 'ASSERTED';
    return 'DEFECT';
  }
  if (row.fullPath.startsWith('/auctions') && noSession && noSession.code === 'AUCTIONS_DISABLED') return 'PROBED';
  return 'PROBED';
}

async function mainPass() {
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) {
    process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  }
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-probe-'));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  runtime.store.users.set('owner-audit', {
    id: 'owner-audit', name: 'مالك فحص', accountRole: 'heritage_advertiser', verificationStatus: 'approved',
  });
  runtime.store.users.set('buyer-audit', {
    id: 'buyer-audit', name: 'مشتري فحص', accountRole: 'buyer', verificationStatus: 'approved',
  });
  runtime.store.accessTokens.set('tok-owner-audit', { userId: 'owner-audit' });
  runtime.store.accessTokens.set('tok-buyer-audit', { userId: 'buyer-audit' });
  runtime.store.horses.set('horse-audit', {
    id: 'horse-audit', title: 'إعلان فحص', price: 1000, species: 'horse', status: 'active',
    city: 'الرياض', userId: 'owner-audit', sellerId: 'owner-audit',
  });
  runtime.store.adminUsers.set('audit-admin', {
    id: 'audit-admin', email: 'audit@nomas.test', name: 'مدقق', role: 'super_admin', active: true,
  });
  const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET;
  const admin = signToken({ sub: 'audit-admin' }, secret);
  const routes = [];
  walk(runtime.app._router.stack, '', routes);
  const httpRoutes = routes.filter((row) => row.fullPath);
  const probed = await probeApp(runtime, httpRoutes, 'tok-owner-audit', admin);
  await runtime.closeCommerce();
  for (const row of probed) row.behaviorAudit = verdict(row);
  fs.mkdirSync(OUT, { recursive: true });
  const stamp = sourceStamp(ROOT).stamp;
  const summary = {
    generatedAt: new Date().toISOString(),
    stamp,
    registrations: httpRoutes.length,
    uniqueMethodPath: new Set(httpRoutes.map((row) => `${row.method} ${row.fullPath}`)).size,
    probed: probed.length,
    asserted: probed.filter((row) => row.behaviorAudit === 'ASSERTED').length,
    defects: probed.filter((row) => row.behaviorAudit === 'DEFECT').length,
    auctionPass: 'pending',
  };
  fs.writeFileSync(path.join(OUT, 'probe.json'), JSON.stringify({ summary, routes: probed }, null, 2));
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  if (probed.length !== httpRoutes.length) process.exit(2);
}

async function auctionPass() {
  process.env.ENABLE_AUCTIONS = 'true';
  process.env.AUCTIONS_DATABASE_URL = 'postgresql://127.0.0.1:5432/nomas_rc14_auctions';
  const db = require(path.join(ROOT, 'auctions/db.js'));
  const applied = await db.runMigrations();
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, 'auction-migrations.json'), JSON.stringify({
    appliedNow: applied,
    ready: db.areMigrationsReady(),
    schemaVersion: db.getSchemaVersion(),
  }, null, 2));
  if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) {
    process.env.ADMIN_JWT_SECRET = 'audit-rc14-local-only';
  }
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-auc-'));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  runtime.store.users.set('owner-audit', {
    id: 'owner-audit', name: 'مالك فحص', accountRole: 'heritage_advertiser', verificationStatus: 'approved',
  });
  runtime.store.accessTokens.set('tok-owner-audit', { userId: 'owner-audit' });
  runtime.store.adminUsers.set('audit-admin', {
    id: 'audit-admin', email: 'audit@nomas.test', name: 'مدقق', role: 'super_admin', active: true,
  });
  const admin = signToken({ sub: 'audit-admin' }, process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET);
  const routes = [];
  walk(runtime.app._router.stack, '', routes);
  const probed = await probeApp(runtime, routes.filter((row) => row.fullPath), 'tok-owner-audit', admin);
  await runtime.closeCommerce();
  if (db.closePool) await db.closePool().catch(() => {});
  const prior = JSON.parse(fs.readFileSync(path.join(OUT, 'probe.json'), 'utf8'));
  const byId = new Map(prior.routes.map((row) => [row.id, row]));
  for (const row of probed) {
    row.behaviorAudit = verdict(row);
    row.auctionMode = 'enabled-with-isolated-db';
    byId.set(row.id, row);
  }
  prior.routes = [...byId.values()];
  prior.summary.auctionPass = 'done';
  prior.summary.registrations = prior.routes.length;
  prior.summary.probed = prior.routes.length;
  prior.summary.asserted = prior.routes.filter((row) => row.behaviorAudit === 'ASSERTED').length;
  prior.summary.defects = prior.routes.filter((row) => row.behaviorAudit === 'DEFECT').length;
  fs.writeFileSync(path.join(OUT, 'probe.json'), JSON.stringify(prior, null, 2));
  process.stdout.write(`${JSON.stringify({ auctionRoutes: probed.length, ready: db.areMigrationsReady() })}\n`);
}

function spawnAuction() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename], {
      env: {
        ...process.env,
        AUDIT_MODE: 'auctions',
        ENABLE_AUCTIONS: 'true',
        AUCTIONS_DATABASE_URL: 'postgresql://127.0.0.1:5432/nomas_rc14_auctions',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('exit', (code) => {
      fs.mkdirSync(OUT, { recursive: true });
      fs.writeFileSync(path.join(OUT, 'auction-probe.stdout.txt'), out);
      fs.writeFileSync(path.join(OUT, 'auction-probe.stderr.txt'), err);
      if (code !== 0) reject(new Error(`auction probe exit ${code}`));
      else resolve(out);
    });
  });
}

async function run() {
  if (MODE === 'auctions') {
    await auctionPass();
    return;
  }
  await mainPass();
  await spawnAuction();
}

run().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
