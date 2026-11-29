'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { evaluate } = require('./match_rc12_gate');

function base() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-gate-'));
  fs.writeFileSync(path.join(dir, 'sample.pg.test.js'), "test('alpha works', async () => {});\n");
  const live = [{ method: 'GET', fullPath: '/health' }];
  const matrix = {
    summary: { registrations: 1, behaviorVerified: 1, behaviorNotRun: 0 },
    routes: [{
      id: 'GET /health', method: 'GET', fullPath: '/health', module: 'health',
      auth: 'N/A', ownership: 'N/A', validation: 'N/A', storage: 'none',
      behaviorTest: 'BEHAVIOR_VERIFIED', evidence: 'sample.pg.test.js test:alpha works',
    }],
  };
  const ledger = { stamp: 'current', runs: [{ file: 'sample.pg.test.js', test: 'alpha works', status: 'pass' }] };
  return { dir, live, matrix, ledger };
}

test('gate accepts a passing current run', () => {
  const sample = base();
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.deepEqual(errors, []);
});

test('gate rejects a missing test file', () => {
  const sample = base();
  sample.matrix.routes[0].evidence = 'missing.pg.test.js test:alpha works';
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('missing test file')), true);
});

test('gate rejects a missing test case', () => {
  const sample = base();
  sample.matrix.routes[0].evidence = 'sample.pg.test.js test:not in file';
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('missing test case')), true);
});

test('gate rejects a failed run', () => {
  const sample = base();
  sample.ledger.runs[0].status = 'fail';
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('non-success') || row.includes('no passing run')), true);
});

test('gate rejects a stale stamp', () => {
  const sample = base();
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'newer-source', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('stale')), true);
});

test('gate rejects a route missing from the matrix', () => {
  const sample = base();
  sample.live.push({ method: 'POST', fullPath: '/new' });
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('missing POST /new')), true);
});

test('gate rejects a count mismatch', () => {
  const sample = base();
  sample.matrix.summary.behaviorVerified = 4;
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('count mismatch')), true);
});

test('gate rejects UNKNOWN on a verified row', () => {
  const sample = base();
  sample.matrix.routes[0].storage = 'UNKNOWN';
  const errors = evaluate({
    live: sample.live, matrix: sample.matrix, ledger: sample.ledger,
    testsRoot: sample.dir, stamp: 'current', report: 'IN_PROGRESS REPRODUCED',
  });
  assert.equal(errors.some((row) => row.includes('UNKNOWN')), true);
});
