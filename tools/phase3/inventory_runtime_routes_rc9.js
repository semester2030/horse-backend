'use strict';

const fs = require('fs');
const path = require('path');
const { createApp } = require('../../index.js');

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

function walk(stack, prefix, out) {
  for (const layer of stack || []) {
    if (layer.route) {
      const routePath = `${prefix}${layer.route.path}`.replace(/\/{2,}/g, '/');
      const handlers = (layer.route.stack || []).map((item) => item.handle && item.handle.name).filter(Boolean);
      for (const method of Object.keys(layer.route.methods)) {
        if (method === '_all') continue;
        out.push({
          method: method.toUpperCase(),
          fullPath: routePath,
          handlers,
        });
      }
      continue;
    }
    if (layer.name === 'router' && layer.handle && layer.handle.stack) {
      const mounted = mountPath(layer);
      if (mounted == null) {
        out.push({ method: 'MOUNT', fullPath: null, regexp: String(layer.regexp), unresolved: true });
        walk(layer.handle.stack, `${prefix}/*`, out);
        continue;
      }
      walk(layer.handle.stack, `${prefix}${mounted}`, out);
    }
  }
}

const runtime = createApp({ dataDir: fs.mkdtempSync(path.join(require('os').tmpdir(), 'nomas-rc9-routes-')) });
const rows = [];
walk(runtime.app._router.stack, '', rows);
const http = rows.filter((row) => row.method !== 'MOUNT' && row.fullPath);
const unique = new Set(http.map((row) => `${row.method} ${row.fullPath}`));
const summary = {
  generatedAt: new Date().toISOString(),
  registrations: http.length,
  uniqueMethodPath: unique.size,
  unresolvedMounts: rows.filter((row) => row.unresolved).length,
};
const outDir = path.join(__dirname, '../../evidence/phase3_rc9');
fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'runtime_routes.json'), JSON.stringify({ summary, routes: http }, null, 2));
fs.writeFileSync(path.join(outDir, 'runtime_routes_summary.json'), JSON.stringify(summary, null, 2));
const samples = [...new Set(rows.filter((row) => row.unresolved).map((row) => row.regexp))].slice(0, 12);
process.stdout.write(`${JSON.stringify({ ...summary, samples })}\n`);
runtime.closeCommerce().catch(() => {});
