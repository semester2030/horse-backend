'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sourceStamp(root) {
  const files = [
    'index.js',
    'admin/routes.js',
    'src/storage/identity_repository.js',
    'src/bootstrap/startServer.js',
  ];
  const hash = crypto.createHash('sha256');
  for (const rel of files) hash.update(fs.readFileSync(path.join(root, rel)));
  return hash.digest('hex');
}

function evaluate({ live, matrix, ledger, testsRoot, stamp, report }) {
  const errors = [];
  const liveIds = new Set(live.map((row) => `${row.method} ${row.fullPath}`));
  const matrixIds = new Set(matrix.routes.map((row) => row.id));
  for (const id of liveIds) if (!matrixIds.has(id)) errors.push(`missing ${id}`);
  for (const id of matrixIds) if (!liveIds.has(id)) errors.push(`extra ${id}`);
  if (live.length !== matrix.summary.registrations) errors.push('registration count mismatch');
  const verified = matrix.routes.filter((row) => row.behaviorTest === 'BEHAVIOR_VERIFIED');
  if (matrix.summary.behaviorVerified !== verified.length) errors.push('behavior count mismatch');
  if (matrix.summary.behaviorNotRun !== matrix.routes.filter((row) => row.behaviorTest === 'NOT_RUN').length) {
    errors.push('not-run count mismatch');
  }
  if (!ledger || ledger.stamp !== stamp) errors.push('stale or missing run ledger');
  const passed = new Set((ledger && ledger.runs || []).filter((row) => row.status === 'pass').map((row) => `${row.file} ${row.test}`));
  for (const row of (ledger && ledger.runs || [])) {
    if (row.status === 'fail' || row.status === 'skip') errors.push(`non-success counted ${row.test}`);
  }
  for (const row of matrix.routes) {
    if (!row.module) errors.push(`module missing ${row.id}`);
    if (row.behaviorTest !== 'BEHAVIOR_VERIFIED') continue;
    for (const field of ['auth', 'ownership', 'validation', 'storage']) {
      if (!row[field] || row[field] === 'UNKNOWN') errors.push(`complete row ${row.id} has ${field} UNKNOWN`);
    }
    const match = String(row.evidence || '').match(/^(\S+\.js) test:(.+)$/);
    if (!match) {
      errors.push(`verified without a test reference ${row.id}`);
      continue;
    }
    const file = match[1];
    const name = match[2];
    const full = path.join(testsRoot, file);
    if (!fs.existsSync(full)) {
      errors.push(`missing test file ${file}`);
      continue;
    }
    if (!fs.readFileSync(full, 'utf8').includes(`test('${name}'`)) errors.push(`missing test case ${name}`);
    if (!passed.has(`${file} ${name}`)) errors.push(`no passing run for ${name}`);
  }
  if (report && !report.includes('IN_PROGRESS')) errors.push('report missing execution status');
  if (report && !report.includes('REPRODUCED')) errors.push('report missing runner diagnosis');
  return errors;
}

function main() {
  const backend = path.join(__dirname, '../..');
  const repo = path.join(backend, '..');
  const live = JSON.parse(fs.readFileSync(path.join(backend, 'evidence/phase3_rc9/runtime_routes.json'), 'utf8'));
  const matrix = JSON.parse(fs.readFileSync(path.join(repo, 'docs/backend-development/data/rc12-routes.json'), 'utf8'));
  const ledger = JSON.parse(fs.readFileSync(path.join(backend, 'evidence/phase3_rc12/run-ledger.json'), 'utf8'));
  const report = fs.readFileSync(path.join(repo, 'docs/backend-development/evidence/phase1_restructure_20261008/P3_FULL_CLOSURE_RC12_REPORT_AR.txt'), 'utf8');
  const errors = evaluate({
    live: live.routes,
    matrix,
    ledger,
    testsRoot: path.join(backend, 'src/storage'),
    stamp: sourceStamp(backend),
    report,
  });
  if (errors.length) {
    process.stderr.write(errors.join('\n') + '\n');
    process.exit(1);
  }
  process.stdout.write(`gate ok ${matrix.summary.registrations} verified ${matrix.summary.behaviorVerified}\n`);
}

module.exports = { evaluate, sourceStamp };
if (require.main === module) main();
