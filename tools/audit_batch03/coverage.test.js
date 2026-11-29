'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreBatch, SCHEMA, functionalScenarios, unexecutedStatus, coverageComplete } = require('./coverage');

const route = { id: 'POST /auctions/:id/inspection/decision', method: 'POST', path: '/auctions/:id/inspection/decision', review: { reviewed: true }, scenarios: [{ scenarioId: 'unauth' }] };
function row(id, result = 'pass') {
  return { schema: SCHEMA, runId: 'run', testId: 'test', routeId: route.id, scenarioId: id, stamp: 'source', result, expected: { status: 401 }, actual: { status: 401 }, assertions: [{ name: 'status', expected: 401, actual: 401, pass: true }], checks: { content: true }, evidence: 'log', note: result === 'blocked' ? 'PostgreSQL unavailable' : '' };
}
function score(scenarios, catalog = route) {
  return scoreBatch({ catalog: [catalog], sourceStamp: 'source', results: { schema: SCHEMA, runId: 'run', stamp: 'source', scenarios } });
}

test('RC1 guard-only success cannot close a functional route', () => {
  const s = score([row('unauth')]);
  assert.equal(s.summary.auditedPass, 0);
  assert.equal(s.summary.auditPartial, 1);
});

test('a reviewed:true marker cannot substitute a semantic execution trace', () => {
  const s = score([row('unauth'), ...functionalScenarios(route).map(x => row(x.scenarioId))]);
  assert.equal(s.summary.auditedPass, 0);
  assert.equal(s.summary.auditPartial, 1);
});

test('missing database obligations remain visible and blocked rather than pass', () => {
  const s = score([row('unauth'), ...functionalScenarios(route).map(x => row(x.scenarioId, 'blocked'))]);
  assert.equal(s.summary.auditedPass, 0);
  assert.equal(s.summary.blocked, 1);
  assert.equal(s.summary.scenariosBlocked, 5);
});

test('read and mutation obligations remain different and deterministic', () => {
  assert.deepEqual(functionalScenarios(route), functionalScenarios(route));
  const kinds = functionalScenarios({ id: 'GET /auctions', method: 'GET', path: '/auctions' }).map(x => x.kind);
  assert.ok(kinds.includes('content-correctness'));
  assert.ok(!kinds.includes('persisted-effect'));
});

test('missing test implementations are not hidden behind a database outage', () => {
  assert.equal(unexecutedStatus({ executor: 'missing' }, true).classification, 'test_not_implemented');
  assert.equal(unexecutedStatus({ executor: 'missing' }, true).result, 'not_run');
  assert.equal(unexecutedStatus({ executor: 'implemented' }, true).result, 'blocked');
});

test('route totals cannot close an audit with missing cross-route workflows', () => {
  const scored = { accepted: true, summary: { registrations: 157, auditedPass: 157, scenariosFailed: 0, scenariosBlocked: 0, scenariosNotRun: 0 } };
  assert.equal(coverageComplete(scored, { scenarios: [] }), false);
});
