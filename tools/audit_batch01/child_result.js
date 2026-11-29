'use strict';

function acceptChildResult({ code, signal, fileExists, json, runId, stamp, scenarioId }) {
  if (code !== 0 || signal) return { ok: false, reason: 'exit' };
  if (!fileExists || !json) return { ok: false, reason: 'missing' };
  if (!json.runId || json.runId !== runId) return { ok: false, reason: 'run-id' };
  if (!json.stamp || json.stamp !== stamp) return { ok: false, reason: 'stamp' };
  if (scenarioId && json.scenarioId !== scenarioId) return { ok: false, reason: 'scenario' };
  if (!json.actual || typeof json.actual !== 'object') return { ok: false, reason: 'assertion' };
  return { ok: true, reason: '', json };
}

module.exports = { acceptChildResult };
