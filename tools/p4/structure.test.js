'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

test('index.js stays an entry point and does not listen on import', () => {
  const text = fs.readFileSync(path.join(ROOT, 'index.js'), 'utf8');
  assert.ok(text.split('\n').length < 80);
  assert.match(text, /require\.main === module/);
  assert.match(text, /create_app/);
  for (const key of ['DATABASE_URL', 'COMMERCE_DATABASE_URL', 'IDENTITY_DATABASE_URL', 'DOMAIN_DATABASE_URL', 'AUCTIONS_DATABASE_URL']) {
    delete process.env[key];
  }
  process.env.ENABLE_AUCTIONS = 'false';
  process.env.NOMAS_STORAGE = 'json';
  const loaded = require(path.join(ROOT, 'index.js'));
  assert.equal(typeof loaded.createApp, 'function');
  assert.equal(typeof loaded.startServer, 'function');
});

test('live route list matches the pre-move inventory', () => {
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const runtime = createApp({
    loadFromDisk: false,
    persistGeo: false,
    rebuildGeo: false,
    seedAdmin: false,
    enableMdns: false,
  });
  function mountPath(layer) {
    if (typeof layer.path === 'string') return layer.path;
    const source = layer.regexp && layer.regexp.source ? layer.regexp.source : '';
    const match = source.match(/^\^\\\/(.+?)\\\/\?\(\?=\\\/\|\$\)/);
    return match ? `/${match[1].replace(/\\\//g, '/')}` : '';
  }
  function walk(stack, prefix, out) {
    for (const layer of stack || []) {
      if (layer.route) {
        const routePath = `${prefix}${layer.route.path}`.replace(/\/{2,}/g, '/');
        for (const method of Object.keys(layer.route.methods)) {
          if (method !== '_all') out.push(`${method.toUpperCase()} ${routePath}`);
        }
      } else if (layer.name === 'router' && layer.handle && layer.handle.stack) {
        walk(layer.handle.stack, `${prefix}${mountPath(layer)}`, out);
      }
    }
  }
  const now = [];
  walk(runtime.app._router.stack, '', now);
  const before = JSON.parse(fs.readFileSync(path.join(ROOT, 'evidence/p4/baseline-routes.json'), 'utf8'))
    .routes.map((row) => `${row.method} ${row.path}`);
  assert.equal(now.length, before.length);
  assert.deepEqual(now, before);
  return runtime.closeCommerce();
});

test('professional entity and listings do not require each other', () => {
  const entity = fs.readFileSync(path.join(ROOT, 'professional_entity.js'), 'utf8');
  const listings = fs.readFileSync(path.join(ROOT, 'professional_entity_listings.js'), 'utf8');
  assert.match(entity, /require\('\.\/professional_entity_listings'\)/);
  assert.doesNotMatch(listings, /require\('\.\/professional_entity'\)/);
  assert.match(listings, /entity_lookup/);
  assert.match(entity, /entity_lookup/);
});
