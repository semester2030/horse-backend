'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { evaluate } = require('../phase3/match_rc13_progress_gate');

test('progress gate rejects a ledger whose log file is missing', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-gate-'));
  const testsRoot = path.join(root, 'tests');
  fs.mkdirSync(testsRoot);
  fs.writeFileSync(path.join(testsRoot, 'sample.test.js'), "test('sample works', () => {});\n");
  const missing = path.join(root, 'missing.txt');
  const live = [{ method: 'GET', fullPath: '/health' }];
  const matrix = {
    summary: { registrations: 1, behaviorVerified: 1, behaviorNotRun: 0, jobs: [], journeys: [] },
    routes: [{
      id: 'GET /health',
      module: 'health',
      auth: 'NOT_APPLICABLE: فحص',
      ownership: 'N/A: بلا سجل',
      validation: 'N/A: بلا جسم',
      storage: 'قراءة فقط',
      behaviorTest: 'BEHAVIOR_VERIFIED',
      evidence: 'sample.test.js test:sample works',
    }],
  };
  const ledger = {
    stamp: 'stamp-1',
    runs: [{
      file: 'sample.test.js',
      test: 'sample works',
      status: 'pass',
      command: 'node --test',
      log: 'missing.txt',
      logSha256: 'abc',
      logFile: missing,
    }],
  };
  const errors = evaluate({ live, matrix, ledger, testsRoot, stamp: 'stamp-1', report: 'الحالة IN_PROGRESS\nالسلوك الموثق: 1\n' });
  const out = path.join(__dirname, '..', '..', 'evidence', 'audit_rc14');
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'gate-missing-log.json'), JSON.stringify({ id: 'AUDIT-GATE-01', errors }, null, 2));
  assert.ok(errors.some((row) => /missing log|log hash|absent/i.test(row)));
});

test('progress gate rejects a failed run and a stamp mismatch', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc14-gate2-'));
  const testsRoot = path.join(root, 'tests');
  fs.mkdirSync(testsRoot);
  fs.writeFileSync(path.join(testsRoot, 'sample.test.js'), "test('sample works', () => {});\n");
  const log = path.join(root, 'run.txt');
  fs.writeFileSync(log, 'pass\n');
  const crypto = require('crypto');
  const logSha256 = crypto.createHash('sha256').update(fs.readFileSync(log)).digest('hex');
  const base = {
    live: [{ method: 'GET', fullPath: '/health' }],
    testsRoot,
    matrix: {
      summary: { registrations: 1, behaviorVerified: 1, behaviorNotRun: 0 },
      routes: [{
        id: 'GET /health',
        module: 'health',
        auth: 'NOT_APPLICABLE: فحص',
        ownership: 'N/A: بلا سجل',
        validation: 'N/A: بلا جسم',
        storage: 'قراءة فقط',
        behaviorTest: 'BEHAVIOR_VERIFIED',
        evidence: 'sample.test.js test:sample works',
      }],
    },
    report: 'الحالة IN_PROGRESS\nالسلوك الموثق: 1\n',
  };
  const failed = evaluate({
    ...base,
    stamp: 'stamp-1',
    ledger: { stamp: 'stamp-1', runs: [{ file: 'sample.test.js', test: 'sample works', status: 'fail', command: 'node --test', log: 'run.txt', logSha256, logFile: log }] },
  });
  const stale = evaluate({
    ...base,
    stamp: 'current',
    ledger: { stamp: 'old', runs: [{ file: 'sample.test.js', test: 'sample works', status: 'pass', command: 'node --test', log: 'run.txt', logSha256, logFile: log }] },
  });
  assert.ok(failed.some((row) => row.includes('non-success')));
  assert.ok(stale.some((row) => row.includes('stale')));
});
