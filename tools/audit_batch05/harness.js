'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createApp } = require('../../index.js');
const { functionSlice, sliceIsImplementation, loadAliases } = require('../audit_batch03/route_trace');

const ROOT = path.join(__dirname, '../..');
const USER_PASS = 'Batch05-User-Pass';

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
        resolve({ status: res.statusCode, json, text, type: String(res.headers['content-type'] || '') });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function boot(tag, options = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nomas-b05-${tag}-`));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: {},
    horses: {},
    favorites: {},
    bookings: {},
    services: {},
    videos: {},
    messages: [],
    contentReports: [],
    catalogItems: {},
  }));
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
    tag,
    dir,
    runtime,
    port: server.address().port,
    store: runtime.store,
    close: async () => {
      await new Promise((resolve) => server.close(() => resolve()));
      if (runtime.closeCommerce) await runtime.closeCommerce();
    },
  };
}

function diskJson(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
}

async function register(app, name, patch = {}) {
  const email = `${name}-${app.tag}@example.test`;
  const res = await request(app.port, 'POST', '/auth/register', {
    body: { email, password: USER_PASS, name },
  });
  if (!res.json || !res.json.userId || !res.json.idToken) {
    throw new Error(`register-${name}-${res.status}`);
  }
  const user = app.store.users.get(res.json.userId);
  Object.assign(user, patch);
  app.store.users.set(user.id, user);
  return { id: res.json.userId, token: res.json.idToken, email };
}

function locate(file, method, routePath) {
  const abs = path.join(ROOT, file);
  if (!fs.existsSync(abs)) return 0;
  const text = fs.readFileSync(abs, 'utf8').split('\n');
  const quoted = [`'${routePath}'`, `"${routePath}"`, `\`${routePath}\``];
  for (let i = 0; i < text.length; i += 1) {
    if (!quoted.some((item) => text[i].includes(item))) continue;
    for (let j = i; j >= Math.max(0, i - 12); j -= 1) {
      if (new RegExp(`\\.${method.toLowerCase()}\\(`).test(text[j])) return j + 1;
    }
    return i + 1;
  }
  return 0;
}

function handlerSlice(file, line) {
  if (!line) return '';
  const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n');
  const start = Math.max(0, line - 1);
  let end = Math.min(lines.length, start + 80);
  for (let i = start + 1; i < lines.length; i += 1) {
    if (/^\s*(router|app)\.(get|post|patch|put|delete)\(/.test(lines[i]) && i > start + 2) {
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
  const inline = /saveStore|store\.|domainStore|\.json\(|\.send\(|\.sendFile\(/.test(body);
  const serviceResolved = resolved.length > 0 || (inline && body.length > 40);
  const session = /requireSessionUser/.test(body);
  const authOnly = /[^A-Za-z]auth,/.test(body) || body.includes('auth,');
  let permissionReason;
  if (session) {
    permissionReason = `التسجيل في ${route.registrationFile}:${route.registrationLine}. الجلسة مطلوبة عبر requireSessionUser، والعزل يُفحص داخل المعالج.`;
  } else if (authOnly && !route.path.startsWith('/geo/discover') && !route.path.startsWith('/geo/clusters')) {
    permissionReason = `التسجيل في ${route.registrationFile}:${route.registrationLine}. وسيط auth يرفض غياب التوكن.`;
  } else {
    permissionReason = `التسجيل في ${route.registrationFile}:${route.registrationLine}. المسار عام ولا يُفرض عليه تسجيل دخول.`;
  }
  const operation = resolved[0];
  const storageReason = operation
    ? `التنفيذ في ${operation.file} الدالة ${operation.fn}. التخزين المختبر في هذا التشغيل هو JSON المعزول${body.includes('domainStore') ? '، والمعالج يملك فرع domainStore.' : '.'}`
    : (inline
      ? `التنفيذ داخل المعالج في ${route.registrationFile}:${route.registrationLine} على مخزن JSON المعزول${body.includes('domainStore') ? '، مع فرع domainStore عند تمرير قاعدة النطاق.' : '.'}`
      : 'لم يُقرأ جسم التنفيذ.');
  return {
    serviceResolved,
    hasDomainBranch: body.includes('domainStore'),
    executionTrace: [
      `registration ${route.registrationFile}:${route.registrationLine} ${route.method} ${route.path}`,
      `handler ${route.registrationFile}:${route.registrationLine}`,
      ...resolved.map((item) => `service ${item.file}:${item.fn}`),
      'storage json-isolated',
    ],
    permissionReason,
    storageReason,
  };
}

module.exports = {
  ROOT,
  USER_PASS,
  request,
  boot,
  diskJson,
  register,
  locate,
  handlerSlice,
  buildRouteReview,
};
