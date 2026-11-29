'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('node:assert/strict');
const { evaluate } = require('../phase3/match_rc13_progress_gate');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc15-gate-'));
const logFile = path.join(dir, 'missing.log');
const present = path.join(dir, 'present.log');
fs.writeFileSync(present, 'not ok 1 failing test\n# fail 1\n');
const live = [{ method: 'GET', fullPath: '/health' }];
const matrix = {
  summary: { registrations: 1, behaviorVerified: 0, behaviorNotRun: 1 },
  routes: [{ id: 'GET /health', module: 'root', behaviorTest: 'NOT_RUN' }],
};
const base = {
  live,
  matrix,
  testsRoot: dir,
  stamp: 'stamp-a',
  report: 'IN_PROGRESS',
};

const missing = evaluate({
  ...base,
  ledger: { stamp: 'stamp-a', runs: [{ status: 'pass', test: 'missing', file: 'x.js', command: 'node', log: 'missing.log', logSha256: 'abc', logFile }] },
});
const contradicted = evaluate({
  ...base,
  ledger: {
    stamp: 'stamp-a',
    runs: [{
      status: 'pass', test: 'raw', file: 'x.js', command: 'node', log: 'present.log',
      logSha256: require('crypto').createHash('sha256').update(fs.readFileSync(present)).digest('hex'),
      logFile: present,
    }],
  },
});
const skipped = evaluate({
  ...base,
  ledger: { stamp: 'stamp-a', runs: [{ status: 'pass', outcome: 'skipped', test: 'skip', file: 'x.js', command: 'node', log: 'none', logSha256: 'abc' }] },
});
const wrongStamp = evaluate({
  ...base,
  ledger: { stamp: 'other', runs: [] },
});
const out = {
  before: 'RC14 gate-missing-log.json had errors [].',
  missingLogRejected: missing.some((item) => item.includes('missing log file')),
  rawFailureRejected: contradicted.some((item) => item.includes('raw log contradicts')),
  skippedRejected: skipped.some((item) => item.includes('non-success')),
  stampRejected: wrongStamp.some((item) => item.includes('stale or missing')),
};
fs.mkdirSync(path.join(__dirname, '../../evidence/audit_rc15'), { recursive: true });
fs.writeFileSync(path.join(__dirname, '../../evidence/audit_rc15/gate-after.json'), JSON.stringify(out, null, 2));
assert.equal(out.missingLogRejected, true);
assert.equal(out.rawFailureRejected, true);
assert.equal(out.skippedRejected, true);
assert.equal(out.stampRejected, true);
process.stdout.write(`${JSON.stringify(out)}\n`);
