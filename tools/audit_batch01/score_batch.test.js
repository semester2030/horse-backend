'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { scoreBatch, SCHEMA } = require('./score_batch');

const stamp = 'stamp-batch01';
const catalog = [{
  id: 'POST /auth/login',
  review: 'يطابق كلمة المرور ويفحص التعطيل',
  scenarios: [
    { scenarioId: 'login-ok' },
    { scenarioId: 'login-content' },
  ],
}];

function row(overrides) {
  return {
    scenarioId: 'login-ok',
    routeId: 'POST /auth/login',
    objective: 'دخول صحيح',
    preconditions: 'حساب موجود',
    expected: { status: 200 },
    actual: { status: 200, userId: 'u1' },
    result: 'pass',
    classification: 'product_ok',
    testId: 'login-ok',
    runId: 'run-1',
    evidence: 'evidence/audit_batch01/run.json',
    assertions: [{ name: 'status', expected: 200, actual: 200, pass: true }],
    checks: { content: true, effect: true, effectRequired: true },
    ...overrides,
  };
}

test('empty results do not complete routes', () => {
  const scored = scoreBatch({ catalog, results: null, sourceStamp: stamp });
  assert.equal(scored.accepted, false);
  assert.equal(scored.summary.auditedPass, 0);
  assert.equal(scored.routes[0].status, 'NOT_RUN');
});

test('removing a required scenario lowers completeness', () => {
  const full = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: { schema: SCHEMA, stamp, runId: 'run-1', scenarios: [row(), row({ scenarioId: 'login-content', testId: 'login-content' })] },
  });
  const dropped = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: { schema: SCHEMA, stamp, runId: 'run-1', scenarios: [row()] },
  });
  assert.equal(full.routes[0].status, 'AUDITED_PASS');
  assert.equal(dropped.routes[0].status, 'AUDIT_PARTIAL');
});

test('a failed assertion is not success', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [
        row({ result: 'fail', classification: 'product_defect', checks: { content: true, effect: false, effectRequired: true } }),
        row({ scenarioId: 'login-content', testId: 'login-content' }),
      ],
    },
  });
  assert.equal(scored.summary.auditedPass, 0);
  assert.equal(scored.routes[0].status, 'AUDITED_DEFECT');
});

test('http 200 without a content check is not success', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [
        row({ checks: { content: false }, actual: { status: 200 } }),
        row({ scenarioId: 'login-content', testId: 'login-content' }),
      ],
    },
  });
  assert.equal(scored.summary.scenariosPassed, 1);
  assert.equal(scored.routes[0].status, 'AUDIT_PARTIAL');
});

test('skipped cancelled and timeout are not complete', () => {
  for (const result of ['skipped', 'cancelled', 'timeout']) {
    const scored = scoreBatch({
      catalog,
      sourceStamp: stamp,
      results: { schema: SCHEMA, stamp, runId: 'run-1', scenarios: [row({ result }), row({ scenarioId: 'login-content', testId: 'login-content' })] },
    });
    assert.equal(scored.routes[0].status, 'AUDIT_PARTIAL', result);
  }
});

test('the RC15 matrix builder does not pass routes from a name list', () => {
  const { buildFromFiles } = require('../audit_rc15/build_matrix');
  const built = buildFromFiles({
    captured: { routes: [{ method: 'GET', fullPath: '/horses', registrationFile: 'index.js', registrationLine: 1, middleware: [] }] },
    reviews: { routes: [{ id: 'GET /horses', codeReview: 'complete', module: 'horses' }] },
    functional: { results: [] },
    sourceStamp: stamp,
  });
  assert.equal(built.summary.auditedPass, 0);
  assert.equal(built.routes[0].behaviorTest, 'NOT_RUN');
});

test('a result from another source stamp is rejected', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: { schema: SCHEMA, stamp: 'other', scenarios: [row(), row({ scenarioId: 'login-content', testId: 'login-content' })] },
  });
  assert.equal(scored.accepted, false);
  assert.equal(scored.summary.auditedPass, 0);
  assert.equal(scored.routes[0].status, 'NOT_RUN');
});

test('an empty ledger is rejected', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: { schema: SCHEMA, stamp, runId: 'run-1', scenarios: [] },
  });
  assert.equal(scored.accepted, false);
  assert.equal(scored.reason, 'empty-ledger');
});

test('a mismatched run id is rejected', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'other-run',
      scenarios: [row(), row({ scenarioId: 'login-content', testId: 'login-content' })],
    },
  });
  assert.equal(scored.accepted, false);
  assert.equal(scored.reason, 'run-id');
});

test('a product defect without evidence is not a completed audit', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [
        row({ result: 'fail', classification: 'product_defect', evidence: '', assertions: [], expected: null }),
        row({ scenarioId: 'login-content', testId: 'login-content' }),
      ],
    },
  });
  assert.equal(scored.routes[0].status, 'AUDIT_PARTIAL');
  assert.equal(scored.summary.auditedDefect, 0);
});

test('a pass flag does not hide a mismatched comparison', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [
        row({
          expected: { status: 200 },
          actual: { status: 500 },
          assertions: [{ name: 'status', expected: 200, actual: 500, pass: true }],
        }),
        row({ scenarioId: 'login-content', testId: 'login-content' }),
      ],
    },
  });
  assert.equal(scored.summary.auditedPass, 0);
  assert.equal(scored.summary.scenariosPassed, 1);
});

test('a forged pass with a failed comparison is not success', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [
        row({ assertions: [{ name: 'status', expected: 200, actual: 500, pass: false }] }),
        row({ scenarioId: 'login-content', testId: 'login-content' }),
      ],
    },
  });
  assert.equal(scored.summary.auditedPass, 0);
  assert.equal(scored.summary.scenariosPassed, 1);
  assert.notEqual(scored.routes[0].status, 'AUDITED_PASS');
});

test('a generic comparison phrase is not an assertion', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [
        row({ assertions: ['expected-compared-to-actual'] }),
        row({ scenarioId: 'login-content', testId: 'login-content' }),
      ],
    },
  });
  assert.equal(scored.summary.auditedPass, 0);
  assert.equal(scored.routes[0].status, 'AUDIT_PARTIAL');
});

test('a pass without an assertion is not success', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [row({ assertions: [] }), row({ scenarioId: 'login-content', testId: 'login-content' })],
    },
  });
  assert.equal(scored.routes[0].status, 'AUDIT_PARTIAL');
});

test('conflicting duplicates are rejected', () => {
  const scored = scoreBatch({
    catalog,
    sourceStamp: stamp,
    results: {
      schema: SCHEMA,
      stamp,
      runId: 'run-1',
      scenarios: [row(), row({ result: 'fail', classification: 'product_defect' })],
    },
  });
  assert.equal(scored.accepted, false);
  assert.equal(scored.reason, 'duplicate');
});
