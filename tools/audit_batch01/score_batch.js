'use strict';

const SCHEMA = 'nomas-audit-result-v1';

function hasAssertion(row) {
  if (!row || !row.checks || row.checks.content !== true) return false;
  if (!Array.isArray(row.assertions) || row.assertions.length === 0) return false;
  return row.assertions.every((item) => {
    if (!item || typeof item !== 'object') return false;
    if (item.pass !== true || !item.name) return false;
    if (item.name === 'expected-compared-to-actual') return false;
    if (JSON.stringify(item.expected) !== JSON.stringify(item.actual)) return false;
    return Object.prototype.hasOwnProperty.call(item, 'expected') && Object.prototype.hasOwnProperty.call(item, 'actual');
  });
}

function scenarioSatisfied(row) {
  if (!row || row.result !== 'pass') return false;
  if (['skipped', 'cancelled', 'timeout', 'not_run'].includes(row.result)) return false;
  if (!hasAssertion(row)) return false;
  if (row.checks.effectRequired === true && row.checks.effect !== true) return false;
  if (!row.scenarioId || !row.routeId || !row.testId || !row.runId || !row.evidence) return false;
  if (row.expected == null || row.actual == null) return false;
  return true;
}

function defectEvidenced(row) {
  if (!row || row.result !== 'fail' || row.classification !== 'product_defect') return false;
  if (!row.scenarioId || !row.routeId || !row.testId || !row.runId || !row.evidence) return false;
  if (row.expected == null || row.actual == null) return false;
  if (!Array.isArray(row.assertions) || row.assertions.length === 0) return false;
  return true;
}

function scenarioExecuted(row) {
  if (!row) return false;
  if (['skipped', 'cancelled', 'timeout', 'not_run'].includes(row.result)) return false;
  if (row.result === 'not_applicable') return Boolean(row.note);
  if (row.result === 'blocked') return Boolean(row.note);
  if (row.result === 'pass') return scenarioSatisfied(row);
  if (row.result === 'fail' && row.classification === 'product_defect') return defectEvidenced(row);
  return false;
}

function reviewReady(route) {
  return Boolean(route && route.review && Array.isArray(route.scenarios) && route.scenarios.length > 0);
}

function scoreBatch({ catalog, results, sourceStamp }) {
  const routes = Array.isArray(catalog) ? catalog : [];
  const reject = (reason) => ({
    accepted: false,
    reason,
    summary: {
      registrations: routes.length,
      auditedPass: 0,
      auditedDefect: 0,
      auditPartial: 0,
      blocked: 0,
      notRun: routes.length,
      scenarios: 0,
      scenariosPassed: 0,
      scenariosFailed: 0,
      scenariosNotApplicable: 0,
    },
    routes: routes.map((route) => ({ id: route.id, status: 'NOT_RUN', scenarios: [] })),
  });
  if (!results || !Array.isArray(results.scenarios)) return reject('empty');
  if (results.scenarios.length === 0) return reject('empty-ledger');
  if (results.schema !== SCHEMA) return reject('schema');
  if (!sourceStamp || results.stamp !== sourceStamp || results.runId == null || results.runId === '') return reject('stamp');

  const byKey = new Map();
  for (const row of results.scenarios) {
    if (!row || row.runId !== results.runId) return reject('run-id');
    const key = `${row.routeId} ${row.scenarioId}`;
    if (byKey.has(key)) {
      const prev = byKey.get(key);
      if (prev.result !== row.result || prev.classification !== row.classification) return reject('duplicate');
    }
    byKey.set(key, row);
  }

  const scored = routes.map((route) => {
    const required = route.scenarios || [];
    const rows = required.map((spec) => byKey.get(`${route.id} ${spec.scenarioId}`) || null);
    const missing = rows.some((row) => !row);
    const incomplete = rows.some((row) => row && !scenarioExecuted(row));
    const blocked = rows.some((row) => row && row.result === 'blocked');
    const productFail = rows.some((row) => defectEvidenced(row));
    const allSatisfied = rows.length > 0 && rows.every((row) => row && (row.result === 'not_applicable' ? Boolean(row.note) : scenarioSatisfied(row)));
    const ready = reviewReady(route);
    let status = 'NOT_RUN';
    if (blocked && !productFail) status = 'BLOCKED';
    else if (!missing && !incomplete && ready && productFail) status = 'AUDITED_DEFECT';
    else if (!missing && !incomplete && ready && allSatisfied) status = 'AUDITED_PASS';
    else if (rows.some(Boolean)) status = 'AUDIT_PARTIAL';
    return { id: route.id, status, scenarios: rows.filter(Boolean), added: Boolean(route.added) };
  });
  const applicable = results.scenarios.filter((row) => row.result !== 'not_applicable');
  const summary = {
    registrations: scored.length,
    auditedPass: scored.filter((row) => row.status === 'AUDITED_PASS').length,
    auditedDefect: scored.filter((row) => row.status === 'AUDITED_DEFECT').length,
    auditPartial: scored.filter((row) => row.status === 'AUDIT_PARTIAL').length,
    blocked: scored.filter((row) => row.status === 'BLOCKED').length,
    notRun: scored.filter((row) => row.status === 'NOT_RUN').length,
    scenarios: applicable.length,
    scenariosPassed: results.scenarios.filter(scenarioSatisfied).length,
    scenariosFailed: results.scenarios.filter(defectEvidenced).length,
    scenariosNotApplicable: results.scenarios.filter((row) => row.result === 'not_applicable').length,
    scenariosBlocked: results.scenarios.filter((row) => row.result === 'blocked').length,
    scenariosNotRun: results.scenarios.filter((row) => ['not_run', 'skipped', 'cancelled', 'timeout'].includes(row.result)).length,
  };
  return { accepted: true, reason: '', summary, routes: scored };
}

module.exports = { SCHEMA, scoreBatch, scenarioSatisfied, defectEvidenced };
