'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  extractFromFile,
  isInventoryTool,
  selfCheckFalsePositives,
  stripComments,
} = require('./extract_routes_live');

test('inventory tool path is excluded from runtime HTTP scan', () => {
  assert.equal(isInventoryTool('tools/phase1/extract_routes_live.js'), true);
  assert.equal(isInventoryTool('tools/phase1/extract_routes_selfcheck_samples.json'), true);
  assert.equal(isInventoryTool('src/modules/cart/registerCartRoutes.js'), false);
});

test('commented route is not extracted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-'));
  const f = path.join(dir, 'x.js');
  fs.writeFileSync(f, "// app.get('/hidden', h);\napp.get('/visible', h);\n");
  const rows = extractFromFile(f, 'x.js', 'runtime');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].path, '/visible');
});

test('route-like text inside a string literal is not extracted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ex-'));
  const f = path.join(dir, 'x.js');
  fs.writeFileSync(f, 'const demo = "app.get(\'/not-real\', x)";\n');
  const rows = extractFromFile(f, 'x.js', 'runtime');
  assert.equal(rows.length, 0);
});

test('self-check samples + tool skip all pass', () => {
  const checks = selfCheckFalsePositives();
  const failed = checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, JSON.stringify(failed, null, 2));
});

test('stripComments removes line comments but keeps code', () => {
  const out = stripComments("app.get('/a', h); // app.get('/b', h);\n");
  assert.match(out, /\/a/);
  assert.equal(out.includes('/b'), false);
});
