'use strict';

const fs = require('fs');
const path = require('path');
const { scoreBatch, scenarioSatisfied } = require('../audit_batch01/score_batch');

function deriveRouteStatus({ id, review, scenarios, sourceStamp, resultStamp }) {
  const scored = scoreBatch({
    catalog: [{
      id,
      reviewComplete: review && review.codeReview === 'complete',
      scenarios: (scenarios || []).map((row) => ({ scenarioId: row.scenarioId })),
    }],
    results: {
      schema: 'nomas-audit-result-v1',
      stamp: resultStamp,
      scenarios: scenarios || [],
    },
    sourceStamp,
  });
  return {
    status: scored.accepted ? scored.routes[0].status : 'NOT_RUN',
    accepted: scored.accepted,
  };
}

function buildFromFiles({ captured, reviews, functional, sourceStamp }) {
  const byReview = new Map((reviews.routes || []).map((row) => [row.id, row]));
  const byFunctional = new Map((functional.results || []).map((row) => [row.id, row]));
  const resultStamp = functional.stamp || '';
  const routes = captured.routes.map((route) => {
    const id = `${route.method} ${route.fullPath}`;
    const review = byReview.get(id);
    const scenarios = (byFunctional.get(id) || {}).scenarios || [];
    const derived = deriveRouteStatus({
      id,
      review,
      scenarios,
      sourceStamp,
      resultStamp,
    });
    return {
      id,
      method: route.method,
      fullPath: route.fullPath,
      module: review ? review.module : 'root',
      registrationFile: route.registrationFile,
      registrationLine: route.registrationLine,
      handlerFile: review && review.handlerFile,
      handlerLine: review && review.handlerLine,
      middleware: route.middleware,
      auth: review ? review.caller : '',
      ownership: review ? review.ownership : '',
      validation: review ? review.validation : {},
      storage: review ? review.data : [],
      purpose: review ? review.purpose : '',
      codeReview: review && review.codeReview === 'complete' ? 'complete' : 'partial',
      behaviorTest: derived.status,
      scenarios,
      scenarioPassCount: scenarios.filter(scenarioSatisfied).length,
    };
  });
  const summary = {
    registrations: routes.length,
    auditedPass: routes.filter((row) => row.behaviorTest === 'AUDITED_PASS').length,
    auditedDefect: routes.filter((row) => row.behaviorTest === 'AUDITED_DEFECT').length,
    auditPartial: routes.filter((row) => row.behaviorTest === 'AUDIT_PARTIAL').length,
    blocked: routes.filter((row) => row.behaviorTest === 'BLOCKED').length,
    notRun: routes.filter((row) => row.behaviorTest === 'NOT_RUN').length,
  };
  return { summary, routes, accepted: functional.schema === 'nomas-audit-result-v1' && functional.stamp === sourceStamp };
}

function main() {
  const ROOT = path.join(__dirname, '../..');
  const OUT = path.join(ROOT, 'evidence/audit_rc15');
  const captured = JSON.parse(fs.readFileSync(path.join(OUT, 'routes-captured.json'), 'utf8'));
  const reviews = JSON.parse(fs.readFileSync(path.join(OUT, 'reviews.json'), 'utf8'));
  const functional = JSON.parse(fs.readFileSync(path.join(OUT, 'functional-scenarios.json'), 'utf8'));
  const built = buildFromFiles({
    captured,
    reviews,
    functional,
    sourceStamp: process.env.AUDIT_SOURCE_STAMP || '',
  });
  const target = path.join(OUT, 'matrix-rescored.json');
  fs.writeFileSync(target, JSON.stringify({ summary: built.summary, routes: built.routes }));
  process.stdout.write(`${JSON.stringify(built.summary)}\n`);
}

module.exports = { deriveRouteStatus, buildFromFiles, scoreBatch };

if (require.main === module) main();
