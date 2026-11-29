'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { evaluate: progress } = require('./match_rc13_progress_gate');
const { evaluate: closure } = require('./match_rc13_closure_gate');

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc13-gate-'));
  const testsRoot = path.join(root, 'tests');
  fs.mkdirSync(testsRoot);
  fs.writeFileSync(path.join(testsRoot, 'sample.test.js'), "test('sample works', () => {});\n");
  const log = path.join(root, 'run.txt');
  fs.writeFileSync(log, 'pass\n');
  const logSha256 = crypto.createHash('sha256').update(fs.readFileSync(log)).digest('hex');
  const live = [{ method: 'GET', fullPath: '/health' }];
  const matrix = {
    summary: {
      registrations: 1,
      behaviorVerified: 1,
      behaviorNotRun: 0,
      jobs: [{ id: 'media-cleanup', status: 'BEHAVIOR_VERIFIED', evidence: 'sample.test.js test:sample works' }],
      journeys: [{ id: 'transport', status: 'BEHAVIOR_VERIFIED', evidence: 'sample.test.js test:sample works' }],
    },
    routes: [{
      id: 'GET /health',
      module: 'health',
      auth: 'NOT_APPLICABLE: فحص',
      ownership: 'N/A: بلا سجل',
      validation: 'N/A: بلا جسم',
      storage: 'قراءة فقط',
      codeReview: 'CODE_REVIEWED',
      behaviorTest: 'BEHAVIOR_VERIFIED',
      evidence: 'sample.test.js test:sample works',
    }],
  };
  const ledger = {
    stamp: 'stamp-1',
    runs: [{ file: 'sample.test.js', test: 'sample works', status: 'pass', command: 'node --test', log: 'run.txt', logSha256, logFile: log }],
  };
  const report = 'الحالة IN_PROGRESS\nالسلوك الموثق: 1\nREADY_FOR_INDEPENDENT_REVIEW\n';
  return { root, testsRoot, live, matrix, ledger, report, log };
}

test('progress gate accepts an honest in-progress matrix when the ledger matches', () => {
  const fx = fixture();
  fx.matrix.summary.behaviorNotRun = 1;
  fx.matrix.summary.registrations = 2;
  fx.matrix.routes.push({
    id: 'GET /missing-review',
    module: 'other',
    auth: 'UNKNOWN',
    ownership: 'UNKNOWN',
    validation: 'UNKNOWN',
    storage: 'UNKNOWN',
    codeReview: 'NOT_RUN',
    behaviorTest: 'NOT_RUN',
    evidence: '',
  });
  fx.live.push({ method: 'GET', fullPath: '/missing-review' });
  fx.report = 'الحالة IN_PROGRESS\nالسلوك الموثق: 1\n';
  const errors = progress({ ...fx, stamp: 'stamp-1' });
  assert.deepEqual(errors, []);
});

test('closure gate rejects unfinished routes jobs and journeys', () => {
  const fx = fixture();
  fx.matrix.summary.behaviorNotRun = 1;
  fx.matrix.summary.registrations = 2;
  fx.matrix.routes.push({
    id: 'GET /later',
    module: 'other',
    auth: 'UNKNOWN',
    ownership: 'UNKNOWN',
    validation: 'UNKNOWN',
    storage: 'UNKNOWN',
    codeReview: 'NOT_RUN',
    behaviorTest: 'NOT_RUN',
    evidence: '',
  });
  fx.matrix.summary.jobs[0].status = 'NOT_RUN';
  fx.matrix.summary.journeys[0].status = 'NOT_RUN';
  fx.live.push({ method: 'GET', fullPath: '/later' });
  fx.report = 'الحالة IN_PROGRESS\nالسلوك الموثق: 1\n';
  const errors = closure({ ...fx, stamp: 'stamp-1' });
  assert.ok(errors.some((row) => row.includes('NOT_RUN')));
  assert.ok(errors.some((row) => row.includes('job')));
  assert.ok(errors.some((row) => row.includes('journey')));
});

test('progress gate rejects a missing test, a stale log, a count mismatch, and UNKNOWN on a complete row', () => {
  const fx = fixture();
  fx.matrix.routes[0].evidence = 'missing.test.js test:gone';
  let errors = progress({ ...fx, stamp: 'stamp-1' });
  assert.ok(errors.some((row) => row.includes('missing test file')));
  fx.matrix.routes[0].evidence = 'sample.test.js test:sample works';
  fs.writeFileSync(fx.log, 'changed\n');
  errors = progress({ ...fx, stamp: 'stamp-1' });
  assert.ok(errors.some((row) => row.includes('log hash mismatch')));
  fx.ledger.runs[0].logSha256 = crypto.createHash('sha256').update(fs.readFileSync(fx.log)).digest('hex');
  fx.matrix.summary.behaviorVerified = 9;
  errors = progress({ ...fx, stamp: 'stamp-1' });
  assert.ok(errors.some((row) => row.includes('behavior count mismatch')));
  fx.matrix.summary.behaviorVerified = 1;
  fx.matrix.routes[0].auth = 'UNKNOWN';
  errors = progress({ ...fx, stamp: 'other' });
  assert.ok(errors.some((row) => row.includes('UNKNOWN')));
  assert.ok(errors.some((row) => row.includes('stale')));
});

test('progress gate rejects a live route that is absent from the matrix', () => {
  const fx = fixture();
  fx.live.push({ method: 'POST', fullPath: '/new' });
  const errors = progress({ ...fx, stamp: 'stamp-1' });
  assert.ok(errors.some((row) => row.includes('missing POST /new')));
});
