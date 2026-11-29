'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/p4');

for (const key of [
  'DATABASE_URL',
  'COMMERCE_DATABASE_URL',
  'COMMERCE_TEST_DATABASE_URL',
  'IDENTITY_DATABASE_URL',
  'DOMAIN_DATABASE_URL',
  'AUCTIONS_DATABASE_URL',
]) {
  delete process.env[key];
}
process.env.ENABLE_AUCTIONS = 'false';
process.env.NOMAS_STORAGE = 'json';

function mountPath(layer) {
  if (typeof layer.path === 'string') return layer.path;
  const source = layer.regexp && layer.regexp.source ? layer.regexp.source : '';
  const match = source.match(/^\^\\\/(.+?)\\\/\?\(\?=\\\/\|\$\)/);
  if (!match) return '';
  return `/${match[1].replace(/\\\//g, '/')}`;
}

function walk(stack, prefix, out) {
  for (const layer of stack || []) {
    if (layer.route) {
      const routePath = `${prefix}${layer.route.path}`.replace(/\/{2,}/g, '/');
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all') continue;
        out.push({ method: method.toUpperCase(), path: routePath });
      }
      continue;
    }
    if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      walk(layer.handle.stack, `${prefix}${mountPath(layer)}`, out);
    }
  }
}

function fileSizes() {
  const skip = new Set(['node_modules', 'evidence', 'coverage', '.git', 'data']);
  const rows = [];
  function rec(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (skip.has(name)) continue;
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) rec(full);
      else if (name.endsWith('.js') && !name.endsWith('.test.js')) {
        const text = fs.readFileSync(full, 'utf8');
        rows.push({
          file: path.relative(ROOT, full),
          lines: text.split('\n').length,
          bytes: stat.size,
        });
      }
    }
  }
  rec(ROOT);
  rows.sort((a, b) => b.lines - a.lines);
  return rows;
}

const { createApp } = require(path.join(ROOT, 'index.js'));
const runtime = createApp({
  loadFromDisk: false,
  persistGeo: false,
  rebuildGeo: false,
  seedAdmin: false,
  enableMdns: false,
});
const routes = [];
walk(runtime.app._router.stack, '', routes);
const explicit = routes.filter((row) => row.method !== 'HEAD');
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'baseline-routes.json'), JSON.stringify({
  capturedAt: new Date().toISOString(),
  explicit: explicit.length,
  withHead: routes.length,
  routes,
}, null, 2));
fs.writeFileSync(path.join(OUT, 'baseline-sizes.json'), JSON.stringify(fileSizes(), null, 2));
console.log(JSON.stringify({
  explicit: explicit.length,
  withHead: routes.length,
  sample: routes.slice(0, 8),
}, null, 2));
runtime.closeCommerce().catch(() => {});
