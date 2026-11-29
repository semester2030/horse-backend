'use strict';

const fs = require('fs');
const path = require('path');

function sameValue(left, right) {
  return JSON.stringify(left) === JSON.stringify(right);
}

function assertionsForged(row) {
  if (!row || row.result !== 'pass' || !Array.isArray(row.assertions)) return false;
  return row.assertions.some((item) => !item || typeof item !== 'object' || item.pass !== true);
}

function contradicts(row) {
  if (!row || row.result !== 'pass') return false;
  if (row.expected && typeof row.expected === 'object' && !Array.isArray(row.expected)) {
    const actual = row.actual && typeof row.actual === 'object' ? row.actual : {};
    for (const key of Object.keys(row.expected)) {
      if (!Object.prototype.hasOwnProperty.call(actual, key) || !sameValue(row.expected[key], actual[key])) {
        return true;
      }
    }
  }
  if (!Array.isArray(row.assertions)) return false;
  return row.assertions.some((item) => item && typeof item === 'object' && item.pass === true && !sameValue(item.expected, item.actual));
}

function evidenceProblems(scenarios, evidenceRoot, runId, sourceStamp) {
  const problems = [];
  if (!evidenceRoot) return ['missing-evidence-root'];
  const root = path.resolve(evidenceRoot);
  for (const row of scenarios) {
    if (!row || !row.evidence) {
      problems.push('missing-ref');
      continue;
    }
    const abs = path.resolve(root, row.evidence);
    if (abs !== root && !abs.startsWith(`${root}${path.sep}`)) {
      problems.push('outside');
      continue;
    }
    if (!fs.existsSync(abs)) {
      problems.push('missing-file');
      continue;
    }
    const text = fs.readFileSync(abs, 'utf8');
    const issue = evidenceIssue(row, text, runId, sourceStamp);
    if (issue) problems.push(issue);
  }
  return problems;
}

function evidenceIssue(row, text, runId, stamp) {
  if (!runId || !text.includes(String(runId))) return 'stale-run';
  const marker = `scenario=${row && row.scenarioId}`;
  if (!row || !row.scenarioId || !text.includes(marker)) return 'unrelated-evidence';
  const sourceStamp = stamp || row.sourceStamp;
  if (sourceStamp && !text.includes(`stamp=${sourceStamp}`)) return 'unrelated-evidence';
  if (row.result !== 'pass' || !row.expected || typeof row.expected !== 'object' || Array.isArray(row.expected)) return null;
  const actual = row.actual && typeof row.actual === 'object' ? row.actual : {};
  const line = text.split('\n').find((item) => item.includes(marker));
  if (!line) return 'unrelated-evidence';
  for (const key of Object.keys(row.expected)) {
    if (!line.includes(`${key}=${JSON.stringify(actual[key])}`)) return 'unrelated-evidence';
  }
  return null;
}

function evaluateBatch({
  ledger,
  sourceStamp,
  logText,
  logExists,
  exitCode,
  signal,
  timedOut,
  evidenceRoot,
}) {
  const errors = [];
  if (!ledger || ledger.schema !== 'nomas-audit-result-v1') errors.push('schema');
  if (!sourceStamp || !ledger || ledger.stamp !== sourceStamp || !ledger.runId) errors.push('stamp');
  if (!ledger || !Array.isArray(ledger.scenarios) || ledger.scenarios.length === 0) errors.push('empty-ledger');
  if (!logExists) errors.push('missing-log');
  if (exitCode !== 0) errors.push('exit-code');
  if (signal) errors.push('signal');
  if (timedOut === true) errors.push('timeout');
  const text = typeof logText === 'string' ? logText : '';
  const lines = text.split('\n').filter((line) => line.trim());
  if (!text.includes(ledger && ledger.runId ? String(ledger.runId) : 'missing-run') || lines.length < 8) {
    errors.push('summary-log');
  }
  if (/TAP version|# Subtest:|ℹ tests |ℹ fail /.test(text)) errors.push('spec-text-not-a-report');
  const scenarios = ledger && Array.isArray(ledger.scenarios) ? ledger.scenarios : [];
  if (scenarios.some((row) => ['skipped', 'cancelled', 'timeout', 'not_run', 'blocked'].includes(row && row.result) && row.countedAsPass === true)) {
    errors.push('skipped-counted-pass');
  }
  if (scenarios.some((row) => row && row.runId && ledger && row.runId !== ledger.runId)) errors.push('run-id');
  if (scenarios.some((row) => row && row.result === 'fail' && row.classification === 'product_defect' && (!row.evidence || row.expected == null || row.actual == null))) {
    errors.push('defect-without-evidence');
  }
  if (scenarios.some(assertionsForged)) errors.push('forged-pass');
  if (scenarios.some(contradicts)) errors.push('contradiction');
  const required = ledger && Array.isArray(ledger.requiredScenarioIds) ? ledger.requiredScenarioIds : null;
  if (required) {
    const have = new Set(scenarios.map((row) => row && row.scenarioId));
    if (required.some((id) => !have.has(id))) errors.push('plan-gap');
  }
  const evidence = evidenceProblems(scenarios, evidenceRoot, ledger && ledger.runId, sourceStamp);
  if (evidence.includes('missing-file')) errors.push('missing-file');
  if (evidence.includes('stale-run')) errors.push('stale-run');
  if (evidence.includes('unrelated-evidence')) errors.push('unrelated-evidence');
  if (evidence.includes('missing-ref')) errors.push('missing-ref');
  if (evidence.includes('outside')) errors.push('outside');
  if (evidence.includes('missing-evidence-root')) errors.push('missing-evidence-root');
  return { accepted: errors.length === 0, errors };
}

function evaluateBatchFile(file, sourceStamp, logFile, options = {}) {
  const logExists = Boolean(logFile && fs.existsSync(logFile));
  const logText = logExists ? fs.readFileSync(logFile, 'utf8') : '';
  const ledger = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
  return evaluateBatch({
    ledger,
    sourceStamp,
    logText,
    logExists,
    exitCode: options.exitCode,
    signal: options.signal,
    timedOut: options.timedOut,
    evidenceRoot: options.evidenceRoot,
  });
}

module.exports = { evaluateBatch, evaluateBatchFile };
