'use strict';

for (const key of [
  'DATABASE_URL',
  'COMMERCE_DATABASE_URL',
  'COMMERCE_TEST_DATABASE_URL',
  'IDENTITY_DATABASE_URL',
  'DOMAIN_DATABASE_URL',
  'AUCTIONS_DATABASE_URL',
]) {
  delete process.env[key];
}
process.env.ENABLE_AUCTIONS = 'false';
process.env.NOMAS_STORAGE = 'json';

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { sourceStamp } = require('../phase3/rc13_source_stamp');
const { SCHEMA, scoreBatch, scenarioSatisfied } = require('../audit_batch01/score_batch');
const { evaluateBatch } = require('../audit_batch01/evidence_gate');
const { functionalScenarios } = require('../audit_batch03/coverage');
const { ROOT, boot, diskJson, register, buildRouteReview, request } = require('./harness');
const { runMessages, runReports, people } = require('./exercise');
const { runListings, runBookings } = require('./listings_bookings');
const { runVideo } = require('./video');
const { runExperts, runGeo } = require('./experts_geo');
const { runEntities } = require('./entities');
const { runTransport } = require('./transport');

const OUT = path.join(ROOT, 'evidence/audit_batch05');
const DOMAIN_URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated?application_name=batch05&connect_timeout=3';
const GROUPS = [
  ['messages', runMessages],
  ['reports', runReports],
  ['listings', runListings],
  ['bookings', runBookings],
  ['video', runVideo],
  ['experts', runExperts],
  ['geo', runGeo],
  ['entities', runEntities],
  ['transport', runTransport],
];

function comparisons(expected, actual) {
  const got = actual && typeof actual === 'object' ? actual : {};
  return Object.keys(expected || {}).map((name) => ({
    name,
    expected: expected[name],
    actual: Object.prototype.hasOwnProperty.call(got, name) ? got[name] : null,
    pass: Object.prototype.hasOwnProperty.call(got, name) && JSON.stringify(got[name]) === JSON.stringify(expected[name]),
  }));
}

function evidenceLine(scenarioId, expected, actual) {
  const values = Object.keys(expected || {}).map((key) => `${key}=${JSON.stringify(actual && Object.prototype.hasOwnProperty.call(actual, key) ? actual[key] : null)}`);
  return `runId=${process.env.BATCH_RUN_ID} stamp=${process.env.BATCH_STAMP} scenario=${scenarioId} ${values.join(' ')}`.trim();
}

function jsFiles() {
  const out = [];
  function walk(dir) {
    for (const name of fs.readdirSync(dir)) {
      if (['node_modules', 'evidence', 'coverage', '.git', 'tools', 'public'].includes(name)) continue;
      const full = path.join(dir, name);
      const stat = fs.statSync(full);
      if (stat.isDirectory()) walk(full);
      else if (name.endsWith('.js')) out.push(full);
    }
  }
  walk(ROOT);
  return out;
}

function exactPath(line, routePath) {
  return [`'${routePath}'`, `"${routePath}"`, `\`${routePath}\``].some((item) => line.includes(item));
}

function findRegistration(files, method, routePath) {
  const verb = method.toLowerCase();
  const hits = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    if (rel.endsWith('.test.js')) continue;
    const text = fs.readFileSync(file, 'utf8').split('\n');
    for (let i = 0; i < text.length; i += 1) {
      if (!exactPath(text[i], routePath)) continue;
      if (text[i].includes('lifecycle(')) {
        const fn = text.findIndex((line) => line.includes('function lifecycle('));
        if (fn >= 0) hits.push({ file: rel, line: fn + 2, kind: 'app' });
        continue;
      }
      if (new RegExp(`\\.${verb}\\(`).test(text[i])) {
        hits.push({ file: rel, line: i + 1, kind: /router\./.test(text[i]) ? 'router' : 'app' });
        continue;
      }
      for (let j = i - 1; j >= Math.max(0, i - 15); j -= 1) {
        if (/\.(get|post|patch|put|delete)\(/.test(text[j])) {
          const between = text.slice(j + 1, i).join('\n');
          if (/'\/|"\/|`\//.test(between)) break;
          if (new RegExp(`\\.${verb}\\(`).test(text[j])) {
            hits.push({ file: rel, line: j + 1, kind: /router\./.test(text[j]) ? 'router' : 'app' });
          }
          break;
        }
      }
    }
  }
  const appHits = hits.filter((hit) => hit.kind === 'app' && !hit.file.startsWith('admin/'));
  const pool = appHits.length ? appHits : hits.filter((hit) => !hit.file.startsWith('admin/'));
  const chosen = (pool.length ? pool : hits)[0];
  return chosen || { file: 'index.js', line: 0 };
}

function writeFailed(error) {
  fs.mkdirSync(OUT, { recursive: true });
  let rows = [];
  try {
    const partial = JSON.parse(fs.readFileSync(path.join(OUT, 'partial-results.json'), 'utf8'));
    rows = (partial.groups || []).flatMap((group) => group.rows || []);
  } catch (_) {
    rows = [];
  }
  let current = {};
  try { current = JSON.parse(fs.readFileSync(path.join(OUT, 'run-meta.json'), 'utf8')); } catch (_) { current = {}; }
  const failed = {
    runId: current.runId || null,
    stamp: current.stamp || null,
    command: 'node tools/audit_batch05/run_batch05.js',
    startedAt: current.startedAt || null,
    status: 'failed',
    summary: null,
    reason: error && error.code ? error.code : 'error',
    message: error && error.message ? error.message : String(error),
    finishedAt: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(OUT, 'run-meta.json'), JSON.stringify(failed, null, 2));
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(failed, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({
    runId: failed.runId, stamp: failed.stamp, status: 'failed', summary: null, routes: [],
  }, null, 2));
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({
    runId: failed.runId, stamp: failed.stamp, status: 'failed', scenarios: rows,
  }, null, 2));
}

async function proveInterrupt() {
  const child = spawnSync(process.execPath, [__filename], {
    cwd: ROOT,
    env: {
      ...process.env,
      BATCH05_CHILD: '1',
      BATCH05_SKIP_INTERRUPT: '1',
      BATCH05_INTERRUPT_AFTER: 'messages',
      BATCH05_SKIP_DOMAIN: '1',
    },
    encoding: 'utf8',
    timeout: 180000,
  });
  const partial = JSON.parse(fs.readFileSync(path.join(OUT, 'partial-results.json'), 'utf8'));
  const meta = JSON.parse(fs.readFileSync(path.join(OUT, 'run-meta.json'), 'utf8'));
  const matrix = JSON.parse(fs.readFileSync(path.join(OUT, 'matrix.json'), 'utf8'));
  const rows = (partial.groups || []).flatMap((group) => group.rows || []);
  const proof = {
    childStatus: child.status,
    metaStatus: meta.status,
    matrixStatus: matrix.status,
    summaryIsNull: matrix.summary == null,
    groups: (partial.groups || []).map((group) => group.group),
    rows: rows.length,
    rowHasScenario: rows.every((row) => row && row.scenarioId && row.routeId && row.expected != null && row.actual != null),
    message: meta.message || '',
  };
  proof.ok = proof.metaStatus === 'failed'
    && proof.summaryIsNull
    && proof.rows > 0
    && proof.rowHasScenario
    && proof.groups.includes('messages');
  return proof;
}

async function execute(interruptProof) {
  fs.mkdirSync(OUT, { recursive: true });
  const started = new Date();
  const runId = `batch05-${started.getTime()}`;
  const stamp = sourceStamp(ROOT).stamp;
  process.env.BATCH_RUN_ID = runId;
  process.env.BATCH_STAMP = stamp;
  const lines = [];
  const metaPath = path.join(OUT, 'run-meta.json');
  if (fs.existsSync(metaPath)) {
    const previous = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (previous.runId) {
      const history = path.join(ROOT, 'evidence/audit_batch05_history', previous.runId);
      fs.mkdirSync(history, { recursive: true });
      for (const name of fs.readdirSync(OUT)) {
        const from = path.join(OUT, name);
        if (fs.statSync(from).isFile()) fs.copyFileSync(from, path.join(history, name));
      }
    }
  }
  const attempt = {
    runId,
    stamp,
    command: 'node tools/audit_batch05/run_batch05.js',
    startedAt: started.toISOString(),
    status: 'in_progress',
    summary: null,
  };
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(attempt, null, 2));
  fs.writeFileSync(metaPath, JSON.stringify(attempt, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({ runId, stamp, status: 'in_progress', summary: null, routes: [] }, null, 2));
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ runId, stamp, status: 'in_progress', scenarios: [] }, null, 2));
  fs.writeFileSync(path.join(OUT, 'partial-results.json'), JSON.stringify({ runId, stamp, groups: [] }, null, 2));

  const scope = JSON.parse(fs.readFileSync(path.join(__dirname, 'scope.json'), 'utf8'));
  const files = jsFiles();
  const catalog = scope.map((row) => {
    const found = findRegistration(files, row.method, row.path);
    return {
      id: `${row.method} ${row.path}`,
      method: row.method,
      path: row.path,
      group: row.group,
      purpose: `مسار ${row.group}`,
      registrationFile: found.file,
      registrationLine: found.line,
      review: { status: 'pending', executionTrace: [], permissionReason: '', storageReason: '' },
      scenarios: [],
    };
  });
  const byId = new Map(catalog.map((row) => [row.id, row]));
  const results = [];
  const seen = new Set();
  const planned = catalog.flatMap((route) => functionalScenarios(route).map((spec) => spec.scenarioId));
  planned.push('workflow:write-failure', 'workflow:domain-store');
  const groupErrors = [];

  function push(routeId, kind, expected, actual, objective, extra = {}) {
    const scenarioId = kind.startsWith('workflow:') ? kind : `${routeId} functional:${kind}`;
    const key = `${routeId} ${scenarioId}`;
    if (seen.has(key)) throw new Error(`duplicate-scenario ${key}`);
    seen.add(key);
    const route = byId.get(routeId);
    if (route) route.scenarios.push({ scenarioId, objective });
    const assertions = comparisons(expected, actual);
    const pass = assertions.length > 0 && assertions.every((item) => item.pass);
    const unconfigured = expected && expected.configured === false;
    const provider503 = expected && expected.status === 503 && expected.code === 'MEDIA_PROVIDER_UNCONFIGURED';
    let result = pass ? 'pass' : 'fail';
    let classification = pass ? '' : 'product_defect';
    let note = extra.note || '';
    if (extra.blocked) {
      result = 'blocked';
      classification = 'environment';
      note = note || 'البيئة المطلوبة غير متاحة';
    } else if (extra.notApplicable) {
      result = 'not_applicable';
      classification = 'not_applicable';
      note = note || 'لا ينطبق على عقد المسار';
    } else if ((unconfigured || provider503) && pass) {
      result = 'blocked';
      classification = 'environment';
      note = 'مزود Cloudflare غير مكوّن. غياب الإعداد ليس نجاحًا وظيفيًا.';
    }
    results.push({
      schema: SCHEMA,
      runId,
      testId: 'batch05-remaining-routes',
      routeId,
      scenarioId,
      objective,
      storage: 'JSON',
      result,
      classification,
      expected,
      actual,
      assertions,
      checks: { content: true, effect: extra.effect === true, effectRequired: extra.effect === true },
      evidence: 'evidence/audit_batch05/run.stdout.log',
      stamp,
      note,
    });
    lines.push(evidenceLine(scenarioId, expected, actual));
  }

  function checkpoint(group) {
    const partial = JSON.parse(fs.readFileSync(path.join(OUT, 'partial-results.json'), 'utf8'));
    partial.groups.push({
      group,
      at: new Date().toISOString(),
      rows: results.filter((row) => !partial.groups.some((item) => (item.rows || []).some((saved) => saved.scenarioId === row.scenarioId && saved.routeId === row.routeId))),
    });
    fs.writeFileSync(path.join(OUT, 'partial-results.json'), JSON.stringify(partial, null, 2));
    fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ runId, stamp, status: 'in_progress', scenarios: results }, null, 2));
    fs.writeFileSync(path.join(OUT, 'checkpoint.json'), JSON.stringify({
      runId, stamp, group, scenarios: results.length, rows: results.length,
    }, null, 2));
  }

  const app = await boot('json');
  try {
    const actors = await people(app, register);
    for (const [name, fn] of GROUPS) {
      try {
        await fn(app, actors, push);
      } catch (error) {
        groupErrors.push({ group: name, message: error && error.message ? error.message : String(error) });
        if (error && error.code === 'BATCH05_INTERRUPT') throw error;
      }
      checkpoint(name);
      if (process.env.BATCH05_INTERRUPT_AFTER === name) {
        const err = new Error(`interrupted-after-${name}`);
        err.code = 'BATCH05_INTERRUPT';
        throw err;
      }
    }

    const beforeCount = app.store.messages.length;
    const beforeDisk = (diskJson(app.dir).messages || []).length;
    app.runtime.options.beforePersist = () => {
      const err = new Error('injected');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    };
    let fault;
    try {
      fault = await request(app.port, 'POST', '/messages', {
        token: actors.buyer.token,
        body: { toUserId: actors.ad.id, text: 'عطل الحفظ' },
      });
    } finally {
      app.runtime.options.beforePersist = null;
    }
    const afterFault = app.store.messages.length;
    const diskFault = (diskJson(app.dir).messages || []).length;
    const recovered = await request(app.port, 'POST', '/messages', {
      token: actors.buyer.token,
      body: { toUserId: actors.ad.id, text: 'بعد العطل' },
    });
    push('WORKFLOW write-failure', 'workflow:write-failure', {
      status: 503, memory: beforeCount, disk: beforeDisk, recovered: 201,
    }, {
      status: fault.status,
      memory: afterFault,
      disk: diskFault,
      recovered: recovered.status,
    }, 'فشل الحفظ لا يثبت الرسالة، والكتابة التالية تنجح');

    if (process.env.BATCH05_SKIP_DOMAIN === '1') {
      push('WORKFLOW domain-store', 'workflow:domain-store', { ran: false }, { ran: false }, 'فُحص المجال في التشغيل الرسمي', {
        notApplicable: true,
        note: 'التشغيل الجزئي يتخطى المجال حتى لا يمس القاعدة أثناء إثبات الانقطاع',
      });
    } else {
      await probeDomain(push, runId);
    }
  } finally {
    await app.close();
  }

  for (const route of catalog) {
    for (const spec of functionalScenarios(route)) {
      if (seen.has(`${route.id} ${spec.scenarioId}`)) continue;
      seen.add(`${route.id} ${spec.scenarioId}`);
      const expected = { executed: true };
      const actual = { executed: false };
      results.push({
        schema: SCHEMA, runId, testId: 'batch05-remaining-routes', routeId: route.id, scenarioId: spec.scenarioId,
        objective: spec.objective, storage: 'JSON', result: 'not_run', classification: 'test_not_implemented',
        expected, actual, assertions: [], checks: { content: false }, evidence: 'evidence/audit_batch05/run.stdout.log', stamp,
        note: groupErrors.length ? 'المجموعة توقفت قبل هذا السيناريو' : 'الهدف مخطط ولم يُنفذ اختباره',
      });
      lines.push(evidenceLine(spec.scenarioId, expected, actual));
    }
    const built = buildRouteReview(route);
    const functional = functionalScenarios(route).map((spec) => results.find((row) => row.scenarioId === spec.scenarioId && row.routeId === route.id));
    const satisfied = functional.every((row) => row && (row.result === 'pass' || (row.result === 'not_applicable' && row.note)));
    const blocked = functional.some((row) => row && row.result === 'blocked');
    route.review = {
      status: satisfied && built.serviceResolved && !blocked ? 'complete' : 'pending',
      executionTrace: built.executionTrace,
      permissionReason: built.permissionReason,
      storageReason: built.hasDomainBranch
        ? `${built.storageReason} فرع domainStore لم يُعد تشغيل كل سيناريو عليه؛ راجع workflow:domain-store.`
        : built.storageReason,
      traceReady: built.serviceResolved === true,
      serviceResolved: built.serviceResolved === true,
    };
    route.scenarios = functionalScenarios(route);
  }

  const ledger = {
    schema: SCHEMA,
    runId,
    stamp,
    command: 'node tools/audit_batch05/run_batch05.js',
    startedAt: started.toISOString(),
    finishedAt: new Date().toISOString(),
    requiredScenarioIds: planned,
    scenarios: results,
    groupErrors,
  };
  const scored = scoreBatch({ catalog, results: ledger, sourceStamp: stamp });
  for (const route of scored.routes) {
    const source = byId.get(route.id);
    if (route.status === 'AUDITED_PASS' && (!source || source.review.status !== 'complete' || !source.review.executionTrace.length || !source.review.permissionReason || !source.review.storageReason)) {
      route.status = 'AUDIT_PARTIAL';
      route.missingSemanticReview = true;
    }
  }
  scored.summary.auditedPass = scored.routes.filter((row) => row.status === 'AUDITED_PASS').length;
  scored.summary.auditPartial = scored.routes.filter((row) => row.status === 'AUDIT_PARTIAL').length;
  scored.summary.scenariosPassed = results.filter(scenarioSatisfied).length;
  const failed = results.filter((row) => row.result === 'fail').length;
  const blocked = results.filter((row) => row.result === 'blocked').length;
  const notRun = results.filter((row) => row.result === 'not_run').length;
  const exitCode = failed || blocked || notRun || scored.summary.auditPartial || scored.summary.notRun ? 1 : 0;
  lines.push(`runId=${runId} stamp=${stamp} command=node tools/audit_batch05/run_batch05.js`);
  fs.writeFileSync(path.join(OUT, 'run.stdout.log'), `${lines.join('\n')}\n`);
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ runId, stamp, status: 'finished', scenarios: results }, null, 2));
  fs.writeFileSync(path.join(OUT, 'reviews.json'), JSON.stringify({
    routes: catalog.map((row) => ({
      id: row.id, method: row.method, path: row.path, group: row.group,
      registrationFile: row.registrationFile, registrationLine: row.registrationLine, review: row.review,
    })),
  }, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({ runId, stamp, status: 'finished', summary: scored.summary, routes: scored.routes }, null, 2));
  fs.writeFileSync(path.join(OUT, 'group-errors.json'), JSON.stringify(groupErrors, null, 2));
  const gate = evaluateBatch({
    ledger,
    sourceStamp: stamp,
    logText: lines.join('\n'),
    logExists: true,
    exitCode,
    signal: '',
    timedOut: false,
    evidenceRoot: ROOT,
  });
  fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify(gate, null, 2));
  if (interruptProof) fs.writeFileSync(path.join(OUT, 'interrupt-proof.json'), JSON.stringify(interruptProof, null, 2));
  const finished = {
    ...attempt,
    status: 'finished',
    finishedAt: ledger.finishedAt,
    exitCode,
    summary: scored.summary,
    gate,
  };
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(finished, null, 2));
  fs.writeFileSync(metaPath, JSON.stringify(finished, null, 2));
  const byGroup = {};
  for (const route of catalog) {
    const scoredRoute = scored.routes.find((row) => row.id === route.id);
    const bucket = byGroup[route.group] || { routes: 0, pass: 0, partial: 0, blocked: 0, defect: 0, notRun: 0 };
    bucket.routes += 1;
    if (scoredRoute.status === 'AUDITED_PASS') bucket.pass += 1;
    else if (scoredRoute.status === 'AUDIT_PARTIAL') bucket.partial += 1;
    else if (scoredRoute.status === 'BLOCKED') bucket.blocked += 1;
    else if (scoredRoute.status === 'AUDITED_DEFECT') bucket.defect += 1;
    else bucket.notRun += 1;
    byGroup[route.group] = bucket;
  }
  fs.writeFileSync(path.join(OUT, 'groups.json'), JSON.stringify(byGroup, null, 2));
  console.log(JSON.stringify({
    runId,
    exitCode,
    summary: scored.summary,
    gate: gate.errors,
    failed,
    groupErrors: groupErrors.map((row) => row.group),
    byGroup,
    unregistered: catalog.filter((row) => !row.registrationLine).map((row) => row.id),
  }));
  process.exitCode = exitCode;
}

async function probeDomain(push, runId) {
  let domainApp;
  let second;
  try {
    domainApp = await boot(`pg-${runId.slice(-6)}`, { domainDatabaseUrl: DOMAIN_URL });
    const actors = await people(domainApp, register);
    const text = `domain-${runId}`;
    const sent = await request(domainApp.port, 'POST', '/messages', {
      token: actors.buyer.token,
      body: { toUserId: actors.ad.id, text },
    });
    const { openDomainStore } = require('../../src/storage/domain_repository');
    second = openDomainStore(DOMAIN_URL);
    await second.ready();
    const map = await second.readMap('messages');
    const hit = [...map.values()].some((row) => row && row.text === text && row.fromUserId === actors.buyer.id);
    const memory = domainApp.store.messages.some((row) => row && row.text === text);
    const horse = await request(domainApp.port, 'POST', '/horses', {
      token: actors.ad.token,
      body: { name: `خيل-${runId.slice(-6)}`, species: 'horse', price: 20, city: 'الرياض' },
    });
    const horseId = horse.json && horse.json.id;
    const horseDoc = horseId ? await second.getDoc('horses', horseId) : null;
    const payload = horseDoc && horseDoc.payload;
    push('WORKFLOW domain-store', 'workflow:domain-store', {
      message: 201, stored: true, memory: false, horse: 201, horseStored: true,
    }, {
      message: sent.status,
      stored: hit,
      memory,
      horse: horse.status,
      horseStored: Boolean(payload && (payload.id === horseId || payload.name)),
    }, 'كتابة الرسالة والإعلان تُقرأ من اتصال ثان بقاعدة المجال ولا تُنسخ الرسالة إلى الذاكرة');
  } catch (error) {
    push('WORKFLOW domain-store', 'workflow:domain-store', { available: true }, { available: false }, 'تعذر إثبات فرع المجال', {
      blocked: true,
      note: error && error.code ? error.code : (error && error.message ? error.message : 'domain-unavailable'),
    });
  } finally {
    if (second) await second.close();
    if (domainApp) await domainApp.close();
  }
}

async function main() {
  let proof = null;
  if (!process.env.BATCH05_CHILD && !process.env.BATCH05_SKIP_INTERRUPT) {
    proof = await proveInterrupt();
    if (!proof.ok) {
      fs.mkdirSync(OUT, { recursive: true });
      fs.writeFileSync(path.join(OUT, 'interrupt-proof.json'), JSON.stringify(proof, null, 2));
    }
  }
  await execute(proof);
}

main().catch((error) => {
  writeFailed(error);
  console.error(error && error.message ? error.message : String(error));
  process.exitCode = 1;
});
