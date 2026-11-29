'use strict';

const fs = require('fs');
const path = require('path');
const { evaluate: progress } = require('./match_rc13_progress_gate');
const { sourceStamp } = require('./rc13_source_stamp');

function evaluate(input) {
  const errors = progress(input);
  const matrix = input.matrix;
  if (matrix.summary.behaviorNotRun !== 0) errors.push('closure blocked: routes remain NOT_RUN');
  if (matrix.routes.some((row) => row.behaviorTest !== 'BEHAVIOR_VERIFIED' || row.codeReview !== 'CODE_REVIEWED')) {
    errors.push('closure blocked: a route is not reviewed and behavior-tested');
  }
  for (const job of matrix.summary.jobs || []) {
    if (job.status !== 'BEHAVIOR_VERIFIED' || !job.evidence) errors.push(`closure blocked: job ${job.id}`);
  }
  for (const journey of matrix.summary.journeys || []) {
    if (journey.status !== 'BEHAVIOR_VERIFIED' || !journey.evidence) errors.push(`closure blocked: journey ${journey.id}`);
  }
  if (input.report && !input.report.includes('READY_FOR_INDEPENDENT_REVIEW')) {
    errors.push('closure blocked: report is not ready for review');
  }
  return errors;
}

function main() {
  const backend = path.join(__dirname, '../..');
  const repo = path.join(backend, '..');
  const live = JSON.parse(fs.readFileSync(path.join(backend, 'evidence/phase3_rc9/runtime_routes.json'), 'utf8'));
  const matrix = JSON.parse(fs.readFileSync(path.join(repo, 'docs/backend-development/data/rc13-routes.json'), 'utf8'));
  const ledger = JSON.parse(fs.readFileSync(path.join(backend, 'evidence/phase3_rc13/run-ledger.json'), 'utf8'));
  for (const row of ledger.runs || []) row.logFile = path.join(backend, row.log);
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
  process.stdout.write('closure gate ok\n');
}

module.exports = { evaluate };
if (require.main === module) main();
