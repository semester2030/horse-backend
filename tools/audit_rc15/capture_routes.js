'use strict';

const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc15');
const records = [];
const parentOf = new WeakMap();
const middlewareOf = new WeakMap();

function callsite() {
  const stack = new Error().stack.split('\n');
  for (const line of stack) {
    const match = line.match(/\(([^)]+):(\d+):\d+\)/) || line.match(/at (.+):(\d+):\d+/);
    if (!match) continue;
    const file = match[1];
    if (file.includes('node_modules') || file.includes('audit_rc15') || file.includes('node:')) continue;
    return { file, line: Number(match[2]) };
  }
  return null;
}

function rel(file) {
  if (!file) return null;
  return path.relative(ROOT, file).split(path.sep).join('/');
}

function joinPath(prefix, routePath) {
  const left = prefix || '';
  const right = routePath == null ? '' : String(routePath);
  if (right === '/' && left) return `${left}/`;
  if (!right || right === '/') return left || '/';
  const joined = `${left}${right.startsWith('/') ? right : `/${right}`}`;
  return joined.replace(/\/{2,}/g, '/') || '/';
}

function fullPrefix(router) {
  const parts = [];
  let current = router;
  const seen = new Set();
  while (current && parentOf.has(current) && !seen.has(current)) {
    seen.add(current);
    const link = parentOf.get(current);
    if (typeof link.mountPath === 'string') parts.unshift(link.mountPath);
    current = link.parent;
  }
  return parts.reduce((prefix, part) => joinPath(prefix, part), '');
}

function inheritedMiddleware(router) {
  const names = [];
  let current = router;
  const seen = new Set();
  while (current && !seen.has(current)) {
    seen.add(current);
    const own = middlewareOf.get(current) || [];
    names.unshift(...own);
    const link = parentOf.get(current);
    current = link && link.parent;
  }
  return names.filter(Boolean);
}

function rememberMiddleware(router, fns) {
  const list = middlewareOf.get(router) || [];
  for (const fn of fns) {
    if (typeof fn === 'function' && fn.name && !Array.isArray(fn.stack)) list.push(fn.name);
  }
  middlewareOf.set(router, list);
}

function wrapUse(proto) {
  const original = proto.use;
  if (!original || original.__rc15) return;
  function use(first) {
    let mountPath = '/';
    let start = 0;
    if (typeof first === 'string') {
      mountPath = first;
      start = 1;
    }
    const args = Array.prototype.slice.call(arguments, start);
    const routers = args.filter((item) => item && typeof item === 'function' && Array.isArray(item.stack));
    const fns = args.filter((item) => typeof item === 'function' && !Array.isArray(item.stack));
    if (!routers.length) rememberMiddleware(this, fns);
    for (const router of routers) {
      parentOf.set(router, { parent: this, mountPath });
    }
    return original.apply(this, arguments);
  }
  use.__rc15 = true;
  proto.use = use;
}

function wrapMethod(proto, method) {
  const original = proto[method];
  if (!original || original.__rc15) return;
  function wrapped(routePath) {
    const site = callsite();
    const fns = Array.prototype.slice.call(arguments, 1).filter((item) => typeof item === 'function');
    records.push({
      router: this,
      method: method.toUpperCase(),
      routePath: typeof routePath === 'string' ? routePath : null,
      registrationFile: rel(site && site.file),
      registrationLine: site ? site.line : null,
      routeMiddleware: fns.map((fn) => fn.name).filter(Boolean),
    });
    return original.apply(this, arguments);
  }
  wrapped.__rc15 = true;
  proto[method] = wrapped;
}

const express = require('express');
wrapUse(express.application);
wrapUse(express.Router);
for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
  wrapMethod(express.application, method);
  wrapMethod(express.Router, method);
}
const originalFactory = express;
function factory() {
  return originalFactory();
}
Object.assign(factory, originalFactory);
factory.application = originalFactory.application;
factory.Router = function routerFactory() {
  return originalFactory.Router();
};
Object.assign(factory.Router, originalFactory.Router);
require.cache[require.resolve('express')].exports = factory;

if (!process.env.ADMIN_JWT_SECRET && !process.env.ADMIN_SECRET) {
  process.env.ADMIN_JWT_SECRET = 'audit-rc15-local-only';
}
process.env.ENABLE_AUCTIONS = 'false';
process.env.NODE_ENV = 'development';

const { createApp } = require(path.join(ROOT, 'index.js'));
const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'nomas-rc15-capture-'));
const runtime = createApp({
  dataDir: dir,
  loadFromDisk: false,
  rebuildGeo: false,
  persistGeo: false,
  seedAdmin: false,
  enableMdns: false,
});

const routes = records
  .filter((row) => typeof row.routePath === 'string' && row.routePath.startsWith('/'))
  .map((row) => {
    const prefix = fullPrefix(row.router);
    const fullPath = joinPath(prefix, row.routePath);
    return {
      method: row.method,
      routePath: row.routePath,
      fullPath,
      registrationFile: row.registrationFile,
      registrationLine: row.registrationLine,
      middleware: [...new Set([...inheritedMiddleware(row.router), ...row.routeMiddleware])],
    };
  });

const unique = new Map();
for (const row of routes) unique.set(`${row.method} ${row.fullPath}`, row);
const list = [...unique.values()].sort((a, b) => a.fullPath.localeCompare(b.fullPath) || a.method.localeCompare(b.method));
const summary = {
  registrations: routes.length,
  uniqueMethodPath: list.length,
  missingFile: list.filter((row) => !row.registrationFile).length,
  missingLine: list.filter((row) => !row.registrationLine).length,
};
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'routes-captured.json'), JSON.stringify({ summary, routes: list }, null, 2));
process.stdout.write(`${JSON.stringify(summary)}\n`);
runtime.closeCommerce().catch(() => {});
