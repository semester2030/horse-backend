'use strict';

const fs = require('fs');
const path = require('path');

const repo = path.join(__dirname, '../../..');
const live = JSON.parse(fs.readFileSync(path.join(__dirname, '../../evidence/phase3_rc9/runtime_routes.json'), 'utf8'));
const matrix = JSON.parse(fs.readFileSync(path.join(repo, 'docs/backend-development/data/rc11-routes.json'), 'utf8'));
const report = fs.readFileSync(path.join(repo, 'docs/backend-development/evidence/phase1_restructure_20261008/P3_FULL_CLOSURE_RC11_REPORT_AR.txt'), 'utf8');
const errors = [];

const liveIds = live.routes.map((row) => `${row.method} ${row.fullPath}`);
const matrixIds = matrix.routes.map((row) => row.id);
const liveSet = new Set(liveIds);
const matrixSet = new Set(matrixIds);
for (const id of liveSet) if (!matrixSet.has(id)) errors.push(`missing ${id}`);
for (const id of matrixSet) if (!liveSet.has(id)) errors.push(`extra ${id}`);
if (liveIds.length !== matrix.summary.registrations) errors.push('registration count mismatch');
if (matrix.summary.behaviorVerified !== matrix.routes.filter((row) => row.behaviorTest === 'BEHAVIOR_VERIFIED').length) {
  errors.push('behavior count mismatch');
}
if (matrix.summary.behaviorNotRun !== matrix.routes.filter((row) => row.behaviorTest === 'NOT_RUN').length) {
  errors.push('not-run count mismatch');
}

for (const row of matrix.routes) {
  if (!row.module) errors.push(`module missing ${row.id}`);
  if (row.behaviorTest === 'BEHAVIOR_VERIFIED') {
    if (!row.evidence) errors.push(`verified without evidence ${row.id}`);
    for (const field of ['auth', 'ownership', 'validation', 'storage']) {
      if (!row[field] || row[field] === 'UNKNOWN') errors.push(`complete row ${row.id} has ${field} UNKNOWN`);
    }
  }
  if (row.behaviorTest === 'FAILED' || row.behaviorTest === 'SKIPPED') errors.push(`non-success counted ${row.id}`);
}

if (!report.includes(String(matrix.summary.registrations))) errors.push('report missing registration count');
if (!report.includes(String(matrix.summary.behaviorVerified))) errors.push('report missing verified count');
if (!report.includes('IN_PROGRESS')) errors.push('report missing status');
if (!report.includes('NOT_REPRODUCED')) errors.push('report missing runner diagnosis');

if (errors.length) {
  process.stderr.write(errors.join('\n') + '\n');
  process.exit(1);
}
process.stdout.write(`gate ok ${matrix.summary.registrations} routes, verified ${matrix.summary.behaviorVerified}\n`);
