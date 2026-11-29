'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sourceStamp } = require('./rc13_source_stamp');

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function evaluate({ live, matrix, ledger, testsRoot, stamp, report }) {
  const errors = [];
  const liveIds = new Set(live.map((row) => `${row.method} ${row.fullPath}`));
  const matrixIds = new Set(matrix.routes.map((row) => row.id));
  for (const id of liveIds) if (!matrixIds.has(id)) errors.push(`missing ${id}`);
  for (const id of matrixIds) if (!liveIds.has(id)) errors.push(`extra ${id}`);
  if (live.length !== matrix.summary.registrations) errors.push('registration count mismatch');
  const verified = matrix.routes.filter((row) => row.behaviorTest === 'BEHAVIOR_VERIFIED');
  const notRun = matrix.routes.filter((row) => row.behaviorTest === 'NOT_RUN');
  if (matrix.summary.behaviorVerified !== verified.length) errors.push('behavior count mismatch');
  if (matrix.summary.behaviorNotRun !== notRun.length) errors.push('not-run count mismatch');
  if (!ledger || ledger.stamp !== stamp) errors.push('stale or missing run ledger');
  const passed = new Set();
  for (const row of (ledger && ledger.runs) || []) {
    if (row.status !== 'pass') errors.push(`non-success counted ${row.test}`);
    if (!row.command || !row.log || !row.logSha256) errors.push(`run missing command or log ${row.test}`);
    else if (row.logFile) {
      if (!fs.existsSync(row.logFile)) errors.push(`missing log file ${row.log}`);
      else if (sha256(row.logFile) !== row.logSha256) errors.push(`log hash mismatch ${row.log}`);
      else {
        const raw = fs.readFileSync(row.logFile, 'utf8');
        if (row.status === 'pass' && /(^|\n)(not ok |# fail [1-9]|# cancelled [1-9]|# skipped [1-9])/.test(raw)) {
          errors.push(`raw log contradicts success ${row.log}`);
        }
      }
    }
    if (row.status === 'pass' && /^(cancelled|skipped|fail)$/.test(String(row.outcome || ''))) {
      errors.push(`non-success counted ${row.test}`);
    }
    if (row.status === 'pass') passed.add(`${row.file} ${row.test}`);
  }
  for (const row of matrix.routes) {
    if (!row.module) errors.push(`module missing ${row.id}`);
    if (row.behaviorTest !== 'BEHAVIOR_VERIFIED') continue;
    for (const field of ['auth', 'ownership', 'validation', 'storage']) {
      if (!row[field] || String(row[field]).includes('UNKNOWN')) errors.push(`complete row ${row.id} has ${field} UNKNOWN`);
    }
    const match = String(row.evidence || '').match(/^(\S+\.js) test:(.+)$/);
    if (!match) {
      errors.push(`verified without a test reference ${row.id}`);
      continue;
    }
    const full = path.join(testsRoot, match[1]);
    if (!fs.existsSync(full)) {
      errors.push(`missing test file ${match[1]}`);
      continue;
    }
    if (!fs.readFileSync(full, 'utf8').includes(`test('${match[2]}'`)) errors.push(`missing test case ${match[2]}`);
    if (!passed.has(`${match[1]} ${match[2]}`)) errors.push(`no passing run for ${match[2]}`);
  }
  if (report && !/IN_PROGRESS|READY_FOR_INDEPENDENT_REVIEW|BLOCKED/.test(report)) errors.push('report missing execution status');
  const claimed = report && /السلوك الموثق:\s*(\d+)/.exec(report);
  if (claimed && Number(claimed[1]) !== verified.length) errors.push('report count mismatch');
  return errors;
}

function main() {
  const backend = path.join(__dirname, '../..');
  const repo = path.join(backend, '..');
  const live = JSON.parse(fs.readFileSync(path.join(backend, 'evidence/phase3_rc9/runtime_routes.json'), 'utf8'));
  const matrix = JSON.parse(fs.readFileSync(path.join(repo, 'docs/backend-development/data/rc13-routes.json'), 'utf8'));
  const ledger = JSON.parse(fs.readFileSync(path.join(backend, 'evidence/phase3_rc13/run-ledger.json'), 'utf8'));
  for (const row of ledger.runs || []) {
    row.logFile = path.join(backend, row.log);
  }
  const report = fs.readFileSync(path.join(repo, 'docs/backend-development/evidence/phase1_restructure_20261008/P3_FULL_CLOSURE_RC13_REPORT_AR.txt'), 'utf8');
  const errors = evaluate({
    live: live.routes,
    matrix,
    ledger,
    testsRoot: path.join(backend, 'src/storage'),
    stamp: sourceStamp(backend).stamp,
    report,
  });
  if (errors.length) {
    process.stderr.write(errors.join('\n') + '\n');
    process.exit(1);
  }
  process.stdout.write(`progress gate ok ${matrix.summary.registrations} verified ${matrix.summary.behaviorVerified}\n`);
}

module.exports = { evaluate };
if (require.main === module) main();
