'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openCommerceStore } = require('./commerce_repository');

const backend = path.join(__dirname, '..', '..');

function refused(url) {
  assert.throws(() => assertIsolatedTestDatabase(url), (err) => err.code === 'ISOLATED_DB_REFUSED');
}

test('rejects a real database whose query string contains test', () => {
  refused('postgresql://127.0.0.1:5432/customer_data?application_name=test');
});

test('rejects nomas_auctions after percent-decoding', () => {
  refused('postgresql://127.0.0.1:5432/nomas_auctions');
  refused('postgresql://127.0.0.1:5432/nomas%5Fauctions');
  refused('postgresql://127.0.0.1:5432/nomas%255Fauctions');
});

test('does not treat the userinfo or query as the database name', () => {
  const target = assertIsolatedTestDatabase(
    'postgresql://nomas_auctions:secret@127.0.0.1:5432/nomas_p3_store_isolated?application_name=test',
  );
  assert.equal(target.database, 'nomas_p3_store_isolated');
  assert.equal(target.host, '127.0.0.1');
});

test('accepts only the listed isolated databases on loopback', () => {
  assert.equal(
    assertIsolatedTestDatabase('postgresql://127.0.0.1:5432/nomas_p2_rc2c_isolated').database,
    'nomas_p2_rc2c_isolated',
  );
  assert.equal(
    assertIsolatedTestDatabase('postgres://localhost:5432/nomas_p3_store_isolated').database,
    'nomas_p3_store_isolated',
  );
  refused('postgresql://example.com:5432/nomas_p3_store_isolated');
  refused('postgresql://127.0.0.1:5432/nomas_p3_store_isolated?host=example.com');
  refused('postgresql://127.0.0.1:5432/nomas_p3_store_isolated?dbname=nomas_auctions');
  refused('postgresql://127.0.0.1:5432/not_a_test_database');
});

test('openCommerceStore refuses before opening a pool', () => {
  assert.throws(
    () => openCommerceStore('postgresql://127.0.0.1:5432/customer_data?application_name=test'),
    (err) => err.code === 'ISOLATED_DB_REFUSED',
  );
});

test('auction_core applies the guard before migrations', () => {
  const source = fs.readFileSync(path.join(backend, 'auctions', 'auction_core.test.js'), 'utf8');
  const guardAt = source.indexOf('assertIsolatedTestDatabase(url)');
  const migrateAt = source.indexOf('await db.runMigrations()');
  assert.ok(guardAt > 0);
  assert.ok(migrateAt > guardAt);
});

test('shell script refuses bypass URLs and does not start the suite', () => {
  const script = path.join(backend, 'tools', 'phase2', 'run_isolated_auction_core.sh');
  const urls = [
    'postgresql://127.0.0.1:5432/customer_data?application_name=test',
    'postgresql://127.0.0.1:5432/nomas%5Fauctions',
  ];
  for (const url of urls) {
    const result = spawnSync('bash', [script], {
      cwd: backend,
      env: { ...process.env, AUCTIONS_TEST_DATABASE_URL: url },
      encoding: 'utf8',
    });
    assert.equal(result.status, 3, result.stderr || result.stdout);
    const text = `${result.stdout}\n${result.stderr}`;
    assert.match(text, /REFUSED/);
    assert.equal(text.includes('COMMAND=node --test'), false);
  }
});
