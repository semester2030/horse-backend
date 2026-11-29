'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const { evaluateBatch } = require('./evidence_gate');
const { acceptChildResult } = require('./child_result');

const stamp = 'stamp-batch01';

function ledger(scenarios, extra) {
  return { schema: 'nomas-audit-result-v1', stamp, runId: 'run-1', scenarios, ...extra };
}

function longLog(runId) {
  return [
    `runId=${runId}`,
    'command=node tools/audit_batch01/run_batch01.js',
    'started=2026-10-11T00:00:00.000Z',
    'login-ok status=200',
    'users-list leaked=false',
    'upload-merchant status=201',
    'doc-query-token status=401',
    'finished=2026-10-11T00:00:01.000Z',
  ].join('\n');
}

function passingRow(dir) {
  const evidence = path.join(dir, 'case.log');
  fs.writeFileSync(evidence, `runId=run-1\nstamp=${stamp}\nscenario=login-ok status=200\nlogin-ok status=200\nusers-list leaked=false\nupload-merchant status=201\ndoc-query-token status=401\nfinished=2026-10-11T00:00:01.000Z\n`);
  return {
    scenarioId: 'login-ok',
    routeId: 'POST /auth/login',
    result: 'pass',
    runId: 'run-1',
    evidence: 'case.log',
    expected: { status: 200 },
    actual: { status: 200 },
    assertions: [{ name: 'status', expected: 200, actual: 200, pass: true }],
  };
}

test('a real failing node:test process is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-spec-'));
  const spec = path.join(dir, 'bad.test.js');
  fs.writeFileSync(spec, "const test=require('node:test');const assert=require('node:assert/strict');test('bad',()=>assert.equal(1,2));\n");
  const child = spawnSync(process.execPath, ['--test', spec], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: process.env.HOME },
  });
  assert.equal(child.status, 1);
  const result = evaluateBatch({
    ledger: ledger([passingRow(dir)]),
    sourceStamp: stamp,
    logExists: true,
    logText: child.stdout,
    exitCode: child.status,
    signal: child.signal,
    timedOut: false,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('exit-code'));
  assert.ok(result.errors.includes('spec-text-not-a-report'));
});

test('an empty ledger is rejected by the gate', () => {
  const result = evaluateBatch({
    ledger: ledger([]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: fs.mkdtempSync(path.join(os.tmpdir(), 'b01-empty-')),
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('empty-ledger'));
});

test('a three-line summary log is not an execution record', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-sum-'));
  const result = evaluateBatch({
    ledger: ledger([passingRow(dir)]),
    sourceStamp: stamp,
    logExists: true,
    logText: 'runId=run-1\nstamp=stamp-batch01\naccepted=true\n',
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('summary-log'));
});

test('a missing evidence file is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-miss-'));
  const row = passingRow(dir);
  row.evidence = 'absent.log';
  const result = evaluateBatch({
    ledger: ledger([row]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('missing-file'));
});

test('evidence from another run is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-stale-'));
  const row = passingRow(dir);
  fs.writeFileSync(path.join(dir, 'case.log'), longLog('run-old'));
  const result = evaluateBatch({
    ledger: ledger([row]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('stale-run'));
});

test('a forged pass with a failed comparison is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-forge-'));
  const row = passingRow(dir);
  row.assertions = [{ name: 'status', expected: 200, actual: 500, pass: false }];
  const result = evaluateBatch({
    ledger: ledger([row]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('forged-pass'));
});

test('a pass flag does not hide expected 200 against actual 500', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-contra-'));
  const row = passingRow(dir);
  row.expected = { status: 200 };
  row.actual = { status: 500 };
  row.assertions = [{ name: 'status', expected: 200, actual: 500, pass: true }];
  fs.writeFileSync(path.join(dir, 'case.log'), `runId=run-1\nstamp=${stamp}\nscenario=login-ok status=500\n`);
  const result = evaluateBatch({
    ledger: ledger([row]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('contradiction'));
});

test('evidence for another scenario in the same run is rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-other-'));
  const row = passingRow(dir);
  fs.writeFileSync(path.join(dir, 'case.log'), `runId=run-1\nstamp=${stamp}\nscenario=upload-merchant status=201\n`);
  const result = evaluateBatch({
    ledger: ledger([row]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('unrelated-evidence'));
});

test('a timeout or signal is not a successful run', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-time-'));
  const timed = evaluateBatch({
    ledger: ledger([passingRow(dir)]),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: null,
    signal: 'SIGTERM',
    timedOut: true,
    evidenceRoot: dir,
  });
  assert.equal(timed.accepted, false);
  assert.ok(timed.errors.includes('timeout'));
  assert.ok(timed.errors.includes('signal'));
  assert.ok(timed.errors.includes('exit-code'));
});

test('results that omit a required scenario are rejected', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-plan-'));
  const result = evaluateBatch({
    ledger: ledger([passingRow(dir)], { requiredScenarioIds: ['login-ok', 'login-bad'] }),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    evidenceRoot: dir,
  });
  assert.equal(result.accepted, false);
  assert.ok(result.errors.includes('plan-gap'));
});

test('a complete run with a real log and matching evidence is accepted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b01-ok-'));
  const result = evaluateBatch({
    ledger: ledger([passingRow(dir)], { requiredScenarioIds: ['login-ok'] }),
    sourceStamp: stamp,
    logExists: true,
    logText: longLog('run-1'),
    exitCode: 0,
    signal: null,
    timedOut: false,
    evidenceRoot: dir,
  });
  assert.deepEqual(result.errors, []);
  assert.equal(result.accepted, true);
});

test('a stale child file is ignored when the process exits 1', () => {
  const result = acceptChildResult({
    code: 1,
    signal: null,
    fileExists: true,
    json: { pass: true, runId: 'old', stamp, scenarioId: 'verify-json-file', assertions: ['state'] },
    runId: 'new',
    stamp,
    scenarioId: 'verify-json-file',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'exit');
});

test('a missing child file is not read as success', () => {
  const result = acceptChildResult({
    code: 0, signal: null, fileExists: false, json: null, runId: 'new', stamp, scenarioId: 'x',
  });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'missing');
});

test('a child result from another run or stamp is rejected', () => {
  const base = {
    code: 0, signal: null, fileExists: true, scenarioId: 'x',
    json: { pass: true, runId: 'other', stamp: 'other', scenarioId: 'x', assertions: ['state'] },
  };
  assert.equal(acceptChildResult({ ...base, runId: 'new', stamp }).reason, 'run-id');
  assert.equal(acceptChildResult({
    ...base,
    runId: 'other',
    stamp,
    json: { ...base.json, runId: 'other', stamp: 'nope' },
  }).reason, 'stamp');
});
