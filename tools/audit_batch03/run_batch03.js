'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { startServerPair } = require('./server_pair');
const { runWorkflows } = require('./workflows');
const { runFunctional } = require('./functional_suite');
const { SCENARIOS: BID_REGRESSION_SCENARIOS, runBidRegressions } = require('./bid_regressions');
const { hashPassword } = require('../../admin/auth');
const { sourceStamp } = require('../phase3/rc13_source_stamp');
const { scoreBatch, SCHEMA, functionalScenarios, WORKFLOW_REQUIREMENTS, unexecutedStatus, coverageComplete } = require('./coverage');
const { evaluateBatch } = require('../audit_batch01/evidence_gate');
const { assertIsolatedTestDatabase } = require('../../src/storage/isolated_database');
const { buildReview } = require('./route_trace');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_batch03');
const PG_URL = process.env.BATCH03_PROOF_DATABASE_URL || 'postgresql://127.0.0.1:5432/nomas_p3_auctions_isolated';
const DB_NAME = 'nomas_p3_auctions_isolated';
const ADMIN_PASS = 'Batch03-Admin-Pass';
const USER_PASS = 'Batch03-User-Pass';

process.env.ADMIN_JWT_SECRET = 'batch03-admin-jwt';
process.env.ADMIN_SECRET = 'batch03-admin-key';
process.env.ENABLE_AUCTIONS = 'true';
process.env.AUCTIONS_DATABASE_URL = PG_URL;
process.env.APP_ENV = 'test';
process.env.HARAJ_G17_INJECT_ENABLE = 'true';
process.env.AUCTION_AUDIO_PROVIDER = 'noop';
delete process.env.DATABASE_URL;
delete process.env.COMMERCE_DATABASE_URL;
delete process.env.COMMERCE_TEST_DATABASE_URL;

const LEAK_RE = /invalid input syntax|does not exist|syntax error at or near|password authentication|SQLSTATE/i;
const NIL_UUID = '00000000-0000-4000-8000-000000000000';

function request(port, method, urlPath, { token, body, headers } = {}) {
  const payload = body == null ? null : Buffer.from(JSON.stringify(body));
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: urlPath,
      method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(headers || {}),
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json, leak: LEAK_RE.test(text) });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function parseSourceRoutes() {
  const text = fs.readFileSync(path.join(ROOT, 'auctions/routes.js'), 'utf8').split('\n');
  const rows = [];
  for (let i = 0; i < text.length; i += 1) {
    const found = text[i].match(/^\s*(router|adminRouter)\.(get|post|patch|put|delete)\(/);
    if (!found) continue;
    const window = text.slice(i, i + 12).join('\n');
    const pathMatch = window.match(/['`](\/[^'`]*)['`]/);
    const rel = pathMatch ? pathMatch[1] : '/';
    const prefix = found[1] === 'adminRouter' ? '/admin/v2' : '/auctions';
    const full = `${prefix}${rel === '/' ? '' : rel}`.replace(/\/+/g, '/');
    const authWindow = text.slice(i, i + 8).join('\n');
    const admin = found[1] === 'adminRouter';
    rows.push({
      method: found[2].toUpperCase(),
      path: full,
      line: i + 1,
      admin,
      scheduler: /requireSchedulerOrAdmin/.test(authWindow),
      perm: /requirePerm\(/.test(authWindow) || /requireAdminAuth/.test(authWindow) || /requireSchedulerOrAdmin/.test(authWindow),
    });
  }
  return rows;
}

function fill(routePath, token) {
  return routePath
    .replace(/:userId/g, 'buyer-x')
    .replace(/:[A-Za-z0-9_]+/g, token);
}

function hasUuidParam(routePath) {
  return /:(?!userId)[A-Za-z0-9_]+/.test(routePath);
}

function isPublicRead(route) {
  return [
    'GET /auctions/ready',
    'GET /auctions/status',
    'GET /auctions',
    'GET /auctions/haraj/after-market',
    'GET /auctions/audio/pre-audio-contract',
  ].includes(`${route.method} ${route.path}`);
}

function isPublicItem(route) {
  return route.method === 'GET' && route.path === '/auctions/:id';
}

function isPublicBids(route) {
  return route.method === 'GET' && route.path === '/auctions/:id/bids';
}

async function recreateDatabase() {
  const identity = assertIsolatedTestDatabase(PG_URL);
  if (identity.database !== DB_NAME || identity.host !== '127.0.0.1') {
    throw new Error('refusing database');
  }
  const { Client } = require('pg');
  const admin = new Client({ connectionString: 'postgresql://127.0.0.1:5432/postgres' });
  await admin.connect();
  const check = await admin.query('SELECT datname FROM pg_database WHERE datname = $1', [DB_NAME]);
  if (check.rows.length) {
    await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [DB_NAME]);
    await admin.query(`DROP DATABASE ${DB_NAME}`);
  }
  await admin.query(`CREATE DATABASE ${DB_NAME}`);
  const probe = new Client({ connectionString: PG_URL });
  await probe.connect();
  const who = await probe.query('SELECT current_database() AS name');
  await probe.end();
  await admin.end();
  if (who.rows[0].name !== DB_NAME) throw new Error('database identity mismatch');
  return identity;
}

async function applyFiles(client, files) {
  for (const file of files) {
    const id = file.replace(/\.sql$/, '');
    const sql = fs.readFileSync(path.join(ROOT, 'auctions/migrations', file), 'utf8');
    await client.query('BEGIN');
    try {
      await client.query(sql);
      await client.query('INSERT INTO auction_schema_migrations (id) VALUES ($1)', [id]);
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    }
  }
}

async function migrationProof() {
  await recreateDatabase();
  const { Client } = require('pg');
  const client = new Client({ connectionString: PG_URL });
  await client.connect();
  await client.query(`CREATE TABLE IF NOT EXISTS auction_schema_migrations (id TEXT PRIMARY KEY, applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  const files = fs.readdirSync(path.join(ROOT, 'auctions/migrations')).filter((file) => file.endsWith('.sql')).sort();
  const previous = files.filter((file) => /^00[1-8]_/.test(file));
  await applyFiles(client, previous);
  await client.end();
  const db = require('../../auctions/db');
  const upgraded = await db.runMigrations();
  const again = await db.runMigrations();
  const applied = await db.getPool().query('SELECT id FROM auction_schema_migrations ORDER BY id');
  const categories = await db.getPool().query(`SELECT to_regclass('public.haraj_categories') AS name`);
  await db.closePool();
  delete require.cache[require.resolve('../../auctions/db')];
  await recreateDatabase();
  const db2 = require('../../auctions/db');
  const fresh = await db2.runMigrations();
  const freshAgain = await db2.runMigrations();
  const freshApplied = await db2.getPool().query('SELECT id FROM auction_schema_migrations ORDER BY id');
  return {
    upgradeApplied: upgraded.ids,
    upgradeRerun: again.ids,
    upgradedIds: applied.rows.map((row) => row.id),
    categories: categories.rows[0].name,
    freshApplied: fresh.ids,
    freshRerun: freshAgain.ids,
    freshIds: freshApplied.rows.map((row) => row.id),
    db: db2,
  };
}

function adminRow(id, role) {
  const hashed = hashPassword(ADMIN_PASS);
  return {
    id, email: `${id}@example.test`, name: id, role, active: true,
    passwordSalt: hashed.salt, passwordHash: hashed.hash,
  };
}

async function boot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b03-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: {},
    adminUsers: {
      'b03-super': adminRow('b03-super', 'super_admin'),
      'b03-support': adminRow('b03-support', 'support'),
    },
    messages: [], auditEvents: [], horses: {}, bookings: {}, orders: {}, videos: {}, catalogItems: {},
  }));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false,
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: server.address().port,
    dir,
    runtime,
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

function evidenceLine(scenarioId, expected, actual) {
  const keys = Object.keys(expected);
  const values = keys.map((key) => `${key}=${JSON.stringify(actual && Object.prototype.hasOwnProperty.call(actual, key) ? actual[key] : null)}`);
  return `runId=${process.env.BATCH_RUN_ID} stamp=${process.env.BATCH_STAMP} scenario=${scenarioId} ${values.join(' ')}`.trim();
}

function comparisons(expected, actual) {
  const got = actual && typeof actual === 'object' ? actual : {};
  return Object.keys(expected).map((name) => ({
    name,
    expected: expected[name],
    actual: Object.prototype.hasOwnProperty.call(got, name) ? got[name] : null,
    pass: Object.prototype.hasOwnProperty.call(got, name) && JSON.stringify(got[name]) === JSON.stringify(expected[name]),
  }));
}

function bidChild(port, token, auctionId, amount, key) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, 'bid_once.js')], {
      env: {
        ...process.env,
        BID_PORT: String(port),
        BID_TOKEN: token,
        BID_AUCTION: auctionId,
        BID_AMOUNT: String(amount),
        BID_KEY: key,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.on('close', () => {
      try { resolve(JSON.parse(out)); } catch (_) { resolve({ status: 0, body: out }); }
    });
  });
}

async function main() {
  const started = new Date();
  const runId = `batch03-${started.getTime()}`;
  const stamp = sourceStamp(ROOT).stamp;
  process.env.BATCH_RUN_ID = runId;
  process.env.BATCH_STAMP = stamp;
  fs.mkdirSync(OUT, { recursive: true });
  const lines = [];
  const log = (line) => { lines.push(line); process.stdout.write(`${line}\n`); };
  let previousRunId = null;
  const metaPath = path.join(OUT, 'run-meta.json');
  if (fs.existsSync(metaPath)) {
    const previous = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    previousRunId = previous.runId || null;
    const historyDir = path.join(ROOT, 'evidence/audit_batch03_history', previousRunId || 'previous');
    fs.mkdirSync(path.dirname(historyDir), { recursive: true });
    fs.cpSync(OUT, historyDir, { recursive: true });
  }
  const attempt = {
    runId,
    stamp,
    command: 'node tools/audit_batch03/run_batch03.js',
    startedAt: started.toISOString(),
    status: 'starting',
    previousRunId,
  };
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(attempt, null, 2));
  fs.writeFileSync(metaPath, JSON.stringify({ ...attempt, status: 'in_progress' }, null, 2));
  fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({
    runId, stamp, status: 'in_progress', summary: null, routes: [],
  }, null, 2));
  fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({
    runId, stamp, status: 'in_progress', scenarios: [],
  }, null, 2));
  fs.writeFileSync(path.join(OUT, 'partial-results.json'), JSON.stringify({ runId, stamp, groups: [] }, null, 2));
  const identity = assertIsolatedTestDatabase(PG_URL);
  const sourceRoutes = parseSourceRoutes();
  const rc15 = JSON.parse(fs.readFileSync(path.join(ROOT, '../docs/backend-development/data/rc15-routes.json'), 'utf8'));
  const baseline = rc15.routes.filter((row) => /\/(auctions|haraj)/.test(row.fullPath || '')).map((row) => `${row.method} ${row.fullPath}`);
  const sourceIds = sourceRoutes.map((row) => `${row.method} ${row.path}`);
  const missing = baseline.filter((id) => !sourceIds.includes(id));
  const extra = sourceIds.filter((id) => !baseline.includes(id));

  const catalog = sourceRoutes.map((row) => ({
    id: `${row.method} ${row.path}`,
    method: row.method,
    path: row.path,
    purpose: row.admin ? 'مسار إدارة المزادات أو الحراج' : 'مسار المزادات أو الحراج',
    registrationFile: 'auctions/routes.js',
    registrationLine: row.line,
    admin: row.admin,
    permission: row.admin ? 'إدارة' : (isPublicRead(row) || isPublicItem(row) ? 'عام' : 'جلسة'),
    review: { status: 'pending', executionTrace: [], permissionReason: '', storageReason: '' },
    scenarios: [],
  }));
  const byId = new Map(catalog.map((row) => [row.id, row]));
  const results = [];
  const planned = [];

  function push(routeId, scenarioId, expected, actual, extraInfo = {}) {
    const route = byId.get(routeId);
    if (route) route.scenarios.push({ scenarioId, objective: extraInfo.objective || scenarioId });
    const assertions = comparisons(expected, actual);
    const pass = assertions.every((item) => item.pass);
    results.push({
      schema: SCHEMA,
      runId,
      testId: 'batch03-auctions',
      routeId,
      scenarioId,
      objective: extraInfo.objective || scenarioId,
      storage: 'PostgreSQL',
      result: pass ? 'pass' : 'fail',
      classification: pass ? '' : 'product_defect',
      expected,
      actual,
      assertions,
      checks: { content: true, effect: extraInfo.effect === true, effectRequired: extraInfo.effect === true },
      evidence: 'evidence/audit_batch03/run.stdout.log',
      stamp,
      note: extraInfo.note || '',
      satisfiesWorkflow: extraInfo.satisfiesWorkflow || undefined,
    });
    log(evidenceLine(scenarioId, expected, actual));
  }

  for (const row of catalog) {
    planned.push(`${row.id} unauth`);
    if (row.path.startsWith('/admin/')) planned.push(`${row.id} support`);
    if (hasUuidParam(row.path)) planned.push(`${row.id} bad-id`);
  }
  planned.push(
    'GET /admin/v2/haraj/categories categories',
    'GET /admin/v2/auctions/not-a-uuid invalid-id',
    'POST /auctions lifecycle-create',
    'POST /auctions/:id/submit-review lifecycle-submit',
    'POST /admin/v2/auctions/:id/review lifecycle-approve',
    'POST /auctions/:id/go-live lifecycle-live',
    'POST /auctions/:id/bids lifecycle-bid-low',
    'POST /auctions/:id/bids lifecycle-bid-negative',
    'POST /auctions/:id/bids lifecycle-bid-ok',
    'POST /auctions/:id/bids lifecycle-concurrent',
    'POST /auctions/:id/close lifecycle-close',
    'POST /auctions/:id/close lifecycle-close-again',
    'POST /auctions/:id/bids lifecycle-bid-after-close',
    'POST /admin/v2/haraj/rooms scheduler-room',
    'POST /admin/v2/haraj/schedule/policies scheduler-policy',
    'POST /admin/v2/haraj/schedule/run scheduler-twice',
    'POST /admin/v2/haraj/ops/inject inject-disabled-or-set',
    'POST /admin/v2/haraj/ops/probe probe',
    'GET /admin/v2/haraj/bidders/:userId rc2-schema-unavailable',
    ...BID_REGRESSION_SCENARIOS,
    ...WORKFLOW_REQUIREMENTS.map(([name]) => `workflow:${name}`),
  );
  for (const route of catalog) {
    for (const spec of functionalScenarios(route)) planned.push(spec.scenarioId);
  }
  fs.writeFileSync(path.join(OUT, 'plan.json'), JSON.stringify({
    runId, stamp, frozenAt: new Date().toISOString(), routes: catalog.length, requiredScenarioIds: planned,
  }, null, 2));
  attempt.status = 'planned';
  attempt.routes = catalog.length;
  attempt.requiredScenarios = planned.length;
  fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(attempt, null, 2));
  log(`runId=${runId} stamp=${stamp} plan-frozen routes=${catalog.length} scenarios=${planned.length}`);
  const migrations = await migrationProof();

  const app = await boot();
  try {
    const port = app.port;
    const adminLogin = await request(port, 'POST', '/admin/v2/auth/login', { body: { email: 'b03-super@example.test', password: ADMIN_PASS } });
    const supportLogin = await request(port, 'POST', '/admin/v2/auth/login', { body: { email: 'b03-support@example.test', password: ADMIN_PASS } });
    const seller = await request(port, 'POST', '/auth/register', { body: { email: `b03-seller-${runId}@example.test`, password: USER_PASS, name: 'بائع' } });
    const bidder = await request(port, 'POST', '/auth/register', { body: { email: `b03-bidder-${runId}@example.test`, password: USER_PASS, name: 'مزايد' } });
    const bidderB = await request(port, 'POST', '/auth/register', { body: { email: `b03-bidder-b-${runId}@example.test`, password: USER_PASS, name: 'مزايد ب' } });
    const adminToken = adminLogin.json && adminLogin.json.token;
    const supportToken = supportLogin.json && supportLogin.json.token;
    const sellerToken = seller.json && seller.json.idToken;
    const sellerId = seller.json && seller.json.user && seller.json.user.id;
    if (sellerId) process.env.HARAJ_AUCTIONEER_USER_IDS = sellerId;
    const bidderToken = bidder.json && bidder.json.idToken;
    const bidderBToken = bidderB.json && bidderB.json.idToken;

    for (const row of sourceRoutes) {
      const id = `${row.method} ${row.path}`;
      const openPath = isPublicItem(row) ? fill(row.path, NIL_UUID) : fill(row.path, NIL_UUID);
      const unauth = await request(port, row.method, openPath, { body: row.method === 'GET' ? null : {} });
      const unauthExpected = isPublicRead(row) || isPublicBids(row)
        ? { status: 200, leak: false }
        : (isPublicItem(row) ? { status: 404, leak: false } : { status: 401, leak: false });
      push(id, `${id} unauth`, unauthExpected, { status: unauth.status, leak: unauth.leak }, { objective: 'طلب بلا جلسة' });
      if (row.admin) {
        const support = await request(port, row.method, openPath, { token: supportToken, body: row.method === 'GET' ? null : {} });
        push(id, `${id} support`, { status: 403, leak: false }, { status: support.status, leak: support.leak }, { objective: 'دعم بلا صلاحية المزادات' });
      }
      if (hasUuidParam(row.path)) {
        const badPath = fill(row.path, 'not-a-uuid');
        const token = row.admin ? adminToken : (isPublicItem(row) || isPublicRead(row) ? null : sellerToken);
        const bad = await request(port, row.method, badPath, { token, body: row.method === 'GET' ? null : {} });
        const hostBooking = row.path === '/auctions/:auctionId/host-bookings';
        push(id, `${id} bad-id`, hostBooking ? { status: 409, leak: false } : { controlled: true, leak: false }, hostBooking ? {
          status: bad.status,
          leak: bad.leak,
        } : {
          controlled: bad.status === 400 || bad.status === 403 || bad.status === 404,
          leak: bad.leak,
        }, { objective: hostBooking ? 'طلب حجز بلا مضيف نشط يُرفض قبل فحص المزاد' : 'معرّف غير صالح يُرفض بلا تسريب', note: `status=${bad.status}` });
      }
    }

    if (app.runtime.saveStore) await app.runtime.saveStore();
    const unavailable = await request(port, 'GET', `/admin/v2/haraj/bidders/${encodeURIComponent(bidder.json && bidder.json.user && bidder.json.user.id)}`, { token: adminToken });
    push('GET /admin/v2/haraj/bidders/:userId', 'GET /admin/v2/haraj/bidders/:userId rc2-schema-unavailable', {
      status: 503, code: 'HARAJ_G10_SCHEMA_MISSING', genericMessage: true, leak: false,
    }, {
      status: unavailable.status,
      code: unavailable.json && unavailable.json.code,
      genericMessage: unavailable.json && unavailable.json.message === 'تعذر تنفيذ العملية',
      leak: unavailable.leak,
    }, { objective: 'غياب مخطط 011 يعيد 503 ورمز السبب دون نص داخلي', effect: true });

    const categories = await request(port, 'GET', '/admin/v2/haraj/categories', { token: adminToken });
    push('GET /admin/v2/haraj/categories', 'GET /admin/v2/haraj/categories categories', {
      status: 200, count: 3, leak: false,
    }, {
      status: categories.status,
      count: Array.isArray(categories.json && categories.json.categories) ? categories.json.categories.length : 0,
      leak: categories.leak,
    }, { objective: 'فئات الحراج من مسار الترقية', effect: true });

    const badAdmin = await request(port, 'GET', '/admin/v2/auctions/not-a-uuid', { token: adminToken });
    push('GET /admin/v2/auctions/:id', 'GET /admin/v2/auctions/not-a-uuid invalid-id', {
      status: 400, code: 'INVALID_ID', leak: false,
    }, {
      status: badAdmin.status, code: badAdmin.json && badAdmin.json.code, leak: badAdmin.leak,
    }, { objective: 'معرّف المزاد الإداري غير الصالح', effect: true });

    const start = new Date(Date.now() - 60 * 1000).toISOString();
    const end = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    const created = await request(port, 'POST', '/auctions', {
      token: sellerToken,
      body: {
        independent: true,
        species: 'horse',
        title: 'Batch03 lot',
        startingPrice: 1000,
        minimumIncrement: 50,
        startAt: start,
        endAt: end,
        location: { city: 'الرياض', lat: 24.7136, lng: 46.6753 },
        mediaVideoHlsUrl: 'https://videodelivery.net/batch03/manifest/video.m3u8',
        mediaVideoCloudflareId: 'batch03-video',
      },
    });
    const auctionId = created.json && created.json.auction && created.json.auction.id;
    push('POST /auctions', 'POST /auctions lifecycle-create', { status: 201, leak: false }, {
      status: created.status, leak: created.leak,
    }, { objective: 'إنشاء مزاد مستقل', effect: true, note: created.json && created.json.code ? created.json.code : '' });

    const submitted = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/submit-review`, { token: sellerToken, body: {} }) : { status: 0, leak: false, json: null };
    push('POST /auctions/:id/submit-review', 'POST /auctions/:id/submit-review lifecycle-submit', { status: 200, leak: false }, {
      status: submitted.status, leak: submitted.leak,
    }, { objective: 'إرسال المزاد للمراجعة', effect: true });

    const approved = auctionId ? await request(port, 'POST', `/admin/v2/auctions/${auctionId}/review`, { token: adminToken, body: { approve: true } }) : { status: 0, leak: false };
    push('POST /admin/v2/auctions/:id/review', 'POST /admin/v2/auctions/:id/review lifecycle-approve', { status: 200, leak: false }, {
      status: approved.status, leak: approved.leak,
    }, { objective: 'قبول المراجعة', effect: true });

    const scheduled = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/schedule`, { token: sellerToken, body: {} }) : { status: 0, leak: false };
    const live = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/go-live`, { token: sellerToken, body: {} }) : { status: 0, leak: false };
    push('POST /auctions/:id/go-live', 'POST /auctions/:id/go-live lifecycle-live', { status: 200, leak: false }, {
      status: live.status, leak: live.leak,
    }, { objective: 'بدء المزاد', effect: true, note: `schedule=${scheduled.status}` });

    const negative = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/bids`, { token: bidderToken, body: { amount: -1, idempotencyKey: `${runId}-neg` } }) : { status: 0, leak: false };
    push('POST /auctions/:id/bids', 'POST /auctions/:id/bids lifecycle-bid-negative', { status: 400, leak: false }, {
      status: negative.status, leak: negative.leak,
    }, { objective: 'مزايدة سالبة مرفوضة', effect: true });

    const low = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/bids`, { token: bidderToken, body: { amount: 1, idempotencyKey: `${runId}-low` } }) : { status: 0, leak: false };
    push('POST /auctions/:id/bids', 'POST /auctions/:id/bids lifecycle-bid-low', { status: 400, leak: false }, {
      status: low.status, leak: low.leak,
    }, { objective: 'مزايدة دون الحد مرفوضة', effect: true });

    const okBid = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/bids`, { token: bidderToken, body: { amount: 1050, idempotencyKey: `${runId}-ok` } }) : { status: 0, leak: false };
    push('POST /auctions/:id/bids', 'POST /auctions/:id/bids lifecycle-bid-ok', { status: 201, leak: false }, {
      status: okBid.status, leak: okBid.leak,
    }, { objective: 'مزايدة مقبولة', effect: true });

    if (auctionId && okBid.status === 201) {
      await runBidRegressions({
        request, pool: migrations.db.getPool(), port, auctionId, bidderToken, bidderBToken,
        bidderId: bidder.json && bidder.json.user && bidder.json.user.id,
        runId, acceptedBid: okBid.json && okBid.json.bid, push,
      });
    }
    let concurrent = { statuses: [], bids: 0, servers: 0, pidsDistinct: false, leak: false };
    if (auctionId && okBid.status === 201) {
      if (app.runtime.saveStore) await app.runtime.saveStore();
      const pair = await startServerPair(app.dir, OUT);
      try {
        const [serverA, serverB] = pair.instances;
        log(`runId=${runId} stamp=${stamp} two-server-identities=${JSON.stringify(pair.instances.map(({ pid, port: childPort }) => ({ pid, port: childPort })))}`);
        const responses = await Promise.all([
          request(serverA.port, 'POST', `/auctions/${auctionId}/bids`, { token: bidderToken, body: { amount: 1100, idempotencyKey: `${runId}-c1` } }),
          request(serverB.port, 'POST', `/auctions/${auctionId}/bids`, { token: bidderBToken, body: { amount: 1100, idempotencyKey: `${runId}-c2` } }),
        ]);
        const count = await migrations.db.getPool().query('SELECT COUNT(*)::int AS c FROM bids WHERE auction_id = $1 AND amount = 1100', [auctionId]);
        concurrent = {
          statuses: responses.map((item) => item.status).sort(),
          bids: count.rows[0].c,
          servers: pair.instances.length,
          pidsDistinct: serverA.pid !== serverB.pid,
          leak: responses.some((item) => item.leak),
        };
      } finally {
        await pair.close();
      }
    }
    push('POST /auctions/:id/bids', 'POST /auctions/:id/bids lifecycle-concurrent', {
      bids: 1, servers: 2, pidsDistinct: true, statuses: [201, 400], leak: false,
    }, concurrent, { objective: 'مزايدتان عبر عمليتين مستقلتين للتطبيق: أثر واحد', effect: true, satisfiesWorkflow: 'two-server-bids' });

    if (auctionId) {
      await migrations.db.getPool().query(
        `UPDATE auctions SET end_at = NOW() - interval '1 minute', extended_until = NOW() - interval '1 minute' WHERE id = $1`,
        [auctionId],
      );
    }
    const closed = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/close`, { token: sellerToken, body: {} }) : { status: 0, leak: false, json: null };
    const closedAgain = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/close`, { token: sellerToken, body: {} }) : { status: 0, leak: false };
    const bidAfter = auctionId ? await request(port, 'POST', `/auctions/${auctionId}/bids`, { token: bidderToken, body: { amount: 1200, idempotencyKey: `${runId}-after` } }) : { status: 0, leak: false };
    const closeEvents = auctionId ? await migrations.db.getPool().query(
      `SELECT COUNT(*)::int AS c FROM auction_events WHERE auction_id = $1 AND event_type = 'auction.closed'`,
      [auctionId],
    ) : { rows: [{ c: 0 }] };
    const closeStatus = closed.json && closed.json.auction && closed.json.auction.status;
    push('POST /auctions/:id/close', 'POST /auctions/:id/close lifecycle-close', { status: 200, leak: false }, {
      status: closed.status, leak: closed.leak,
    }, { objective: 'إغلاق المزاد بعد نهاية وقته', effect: true, note: `state=${closeStatus || ''}` });
    push('POST /auctions/:id/close', 'POST /auctions/:id/close lifecycle-close-again', { status: 200, events: 1, leak: false }, {
      status: closedAgain.status, events: closeEvents.rows[0].c, leak: closedAgain.leak,
    }, { objective: 'تكرار الإغلاق لا ينشئ حدث إغلاق ثان', effect: true });
    push('POST /auctions/:id/bids', 'POST /auctions/:id/bids lifecycle-bid-after-close', { status: 409, leak: false }, {
      status: bidAfter.status, leak: bidAfter.leak,
    }, { objective: 'المزايدة بعد الإغلاق مرفوضة', effect: true });

    const room = await request(port, 'POST', '/admin/v2/haraj/rooms', {
      token: adminToken,
      body: { category: 'horse', code: `b03-${runId}`, nameAr: 'غرفة الفحص' },
    });
    push('POST /admin/v2/haraj/rooms', 'POST /admin/v2/haraj/rooms scheduler-room', { status: 201, leak: false }, {
      status: room.status, leak: room.leak,
    }, { objective: 'إنشاء غرفة', effect: true });
    const roomId = room.json && room.json.room && room.json.room.id;
    const policy = roomId ? await request(port, 'POST', '/admin/v2/haraj/schedule/policies', {
      token: adminToken,
      body: {
        roomId,
        recurrence: 'daily',
        startTimeLocal: '18:00',
        endTimeLocal: '20:00',
        timezone: 'Asia/Riyadh',
        effectiveFrom: new Date().toISOString().slice(0, 10),
        defaultAuctioneerUserId: sellerId,
        auctioneerAssignmentRule: 'fixed_user',
      },
    }) : { status: 0, leak: false };
    push('POST /admin/v2/haraj/schedule/policies', 'POST /admin/v2/haraj/schedule/policies scheduler-policy', { status: 201, leak: false }, {
      status: policy.status, leak: policy.leak,
    }, { objective: 'سياسة جدولة يومية', effect: true });
    const beforeSessions = await migrations.db.getPool().query('SELECT COUNT(*)::int AS c FROM haraj_sessions');
    const run1 = await request(port, 'POST', '/admin/v2/haraj/schedule/run', { token: adminToken, body: { horizonDays: 2 } });
    const midSessions = await migrations.db.getPool().query('SELECT COUNT(*)::int AS c FROM haraj_sessions');
    const run2 = await request(port, 'POST', '/admin/v2/haraj/schedule/run', { token: adminToken, body: { horizonDays: 2 } });
    const afterSessions = await migrations.db.getPool().query('SELECT COUNT(*)::int AS c FROM haraj_sessions');
    push('POST /admin/v2/haraj/schedule/run', 'POST /admin/v2/haraj/schedule/run scheduler-twice', {
      first: 200, second: 200, created: true, stable: true, leak: false,
    }, {
      first: run1.status,
      second: run2.status,
      created: midSessions.rows[0].c > beforeSessions.rows[0].c,
      stable: afterSessions.rows[0].c === midSessions.rows[0].c,
      leak: run1.leak || run2.leak,
    }, { objective: 'تشغيل المجدول مرتين لا يضاعف الجلسات', effect: true, note: `before=${beforeSessions.rows[0].c} mid=${midSessions.rows[0].c} after=${afterSessions.rows[0].c}` });

    const inject = await request(port, 'POST', '/admin/v2/haraj/ops/inject', { token: adminToken, body: { mode: null } });
    const injectUnauth = await request(port, 'POST', '/admin/v2/haraj/ops/inject', { body: { mode: 'db_unavailable' } });
    push('POST /admin/v2/haraj/ops/inject', 'POST /admin/v2/haraj/ops/inject inject-disabled-or-set', {
      unauth: 401, leak: false,
    }, { unauth: injectUnauth.status, leak: inject.leak || injectUnauth.leak }, { objective: 'حقن الأعطال بلا جلسة مرفوض', effect: true, note: `admin=${inject.status}` });
    const probe = await request(port, 'POST', '/admin/v2/haraj/ops/probe', { token: adminToken, body: { readOnly: true } });
    push('POST /admin/v2/haraj/ops/probe', 'POST /admin/v2/haraj/ops/probe probe', { status: 200, leak: false }, {
      status: probe.status, leak: probe.leak,
    }, { objective: 'مسبار القراءة داخل الاختبار', effect: true });

    const flows = await runWorkflows({
      request,
      pool: migrations.db.getPool(),
      port,
      appDir: app.dir,
      outputDir: OUT,
      adminToken,
      supportToken,
      sellerToken,
      bidderToken,
      bidderBToken,
      bidderId: bidder.json && bidder.json.user && bidder.json.user.id,
      bidderBId: bidderB.json && bidderB.json.user && bidderB.json.user.id,
      sellerId,
      auctionId,
      runId,
      saveStore: app.runtime.saveStore ? () => app.runtime.saveStore() : null,
    });
    push('WORKFLOW close-versus-bid', 'workflow:close-versus-bid', {
      issuedWhileLive: true, measuredStatus: 'live', stillOpen: true, consistent: true, leak: false, servers: 2, pidsDistinct: true,
    }, flows.closeVersusBid, { objective: 'يُقاس أن المزاد live ووقته لم ينتهِ فورًا قبل إرسال الإغلاق والمزايدة', effect: true, satisfiesWorkflow: 'close-versus-bid' });
    push('WORKFLOW scheduler-race', 'workflow:scheduler-race', {
      emptyBefore: true, createdOnce: true, stable: true, statuses: [200, 200], replayStatus: 200, leak: false, servers: 2, roomStatus: 201, policyStatus: 201,
    }, flows.schedulerRace, { objective: 'موعد بلا جلسة يُنشأ مرة واحدة من عمليتين ثم تثبت الإعادة', effect: true, satisfiesWorkflow: 'scheduler-race' });
    push('WORKFLOW after-market-accept-race', 'workflow:after-market-accept-race', {
      closeStatus: 200, listedStatus: 201, offerStatuses: [201, 201], statuses: [200, 409], acceptedEvents: 1, leak: false, servers: 2,
    }, flows.afterMarket, { objective: 'قبول عرضين متعارضين ينتج قبولاً واحداً', effect: true });
    push('WORKFLOW write-failure-recovery', 'workflow:write-failure-recovery', {
      operation: 'bid', armed: 200, failedStatus: 500, unchanged: true, recoveredStatus: 201, changed: true, leak: false,
    }, flows.writeFailure, { objective: 'عطل المزايدة قبل الالتزام يتراجع ثم تنجح الإعادة', effect: true, satisfiesWorkflow: 'write-failure-recovery' });
    push('WORKFLOW worker-lifecycle', 'workflow:worker-lifecycle', {
      automatic: true, wentLive: true, closed: true, events: 1, heldWhileStopped: true, resumed: true, resumedEvents: 1, leak: false,
    }, flows.worker, { objective: 'العامل الدوري يبدأ ويغلق تلقائيًا ويتوقف ثم يستأنف بلا تكرار', effect: true, satisfiesWorkflow: 'worker-lifecycle' });
    push('WORKFLOW websocket-isolation-reconnect', 'workflow:websocket-isolation-reconnect', {
      controlDetectedEarlyLeak: true, subscribed: true, otherSubscribed: true, crossInstance: true, isolated: true, reconnectReceived: true,
      bidStatus: 201, secondStatus: 201, leak: false, servers: 2,
      forwardedType: 'bid.accepted', forwardedAuction: true, forwardedAmount: 1050, reconnectAmount: 1100,
    }, flows.websocket, { objective: 'التسرب المبكر يمر من ملتقط الرسائل نفسه، والنجاح مربوط بنوع الحدث والمزاد والمبلغ', effect: true, satisfiesWorkflow: 'websocket-isolation-reconnect' });
    push('WORKFLOW bidder-eligibility-011', 'workflow:bidder-eligibility-011', {
      live: 200, unverified: 403, unverifiedCode: 'HARAJ_BIDDER_NOT_VERIFIED', profile: 200, security: 201,
      accepted: 201, over: 409, overCode: 'HARAJ_EXPOSURE_LIMIT', suspended: 200, afterSuspend: 403,
      afterSuspendCode: 'HARAJ_BIDDER_SUSPENDED', bids: 1, snapshots: 1, mainSchemaAbsent: true, leak: false,
    }, flows.eligibility, { objective: 'أهلية المزايد وحدوده وتعليقه على مخطط 011 في قاعدة اختبار منفصلة', effect: true });
    for (const item of (flows.eligibility && flows.eligibility.rows) || []) {
      push(item.routeId, `${item.routeId} functional:${item.kind}`, item.expected, item.actual, { objective: item.objective, effect: item.effect });
    }
    push('WORKFLOW inspection-full-journey', 'workflow:inspection-full-journey', {
      readStatus: 200, strangerStatus: 403, unchangedOnStranger: true, decisionStatus: 200, replayStatus: 200, events: 1, leak: false,
    }, flows.inspection, { objective: 'قراءة المعاينة وقرار الفائز ورفض الغريب دون أثر', effect: true });
    push('WORKFLOW risk-disputes-full-journey', 'workflow:risk-disputes-full-journey', {
      invalidStatus: 400, noRowOnInvalid: true, createdStatus: 201, supportStatus: 403, stayedOpen: true,
      resolvedStatus: 200, secondStatus: 409, resolvedEvents: 1, riskStatus: 200, riskDenied: 403, leak: false,
    }, flows.disputes, { objective: 'النزاع يُنشأ ويُغلق مرة واحدة وتقييم المخاطر محصور بالصلاحية', effect: true });
    const audioExpected = { executed: true };
    const audioActual = { executed: false, provider: 'noop' };
    results.push({
      schema: SCHEMA, runId, testId: 'batch03-auctions', routeId: 'WORKFLOW audio-provider-sandbox', scenarioId: 'workflow:audio-provider-sandbox',
      objective: 'الصوت بمزود Sandbox غير متاح في هذا التشغيل', storage: 'PostgreSQL', result: 'blocked', classification: 'environment',
      expected: audioExpected, actual: audioActual, assertions: [], checks: { content: false },
      evidence: 'evidence/audit_batch03/run.stdout.log', stamp,
      note: 'AUCTION_AUDIO_PROVIDER=noop. لم يُفتح اتصال بمزود صوت.',
    });
    log(evidenceLine('workflow:audio-provider-sandbox', audioExpected, audioActual));

    let functionalRows = [];
    try {
      functionalRows = await runFunctional({
        request, pool: migrations.db.getPool(), port, runId,
        adminToken, sellerToken, bidderToken, sellerId,
        bidderId: bidder.json && bidder.json.user && bidder.json.user.id,
        userPass: USER_PASS,
        log,
        checkpoint(group, error, produced) {
          const detail = error ? String(error.message || '').replace(/\s+/g, ' ').slice(0, 180) : '';
          if (error) log(`runId=${runId} stamp=${stamp} functional-group=${group} code=${error.code || 'REST_SECTION'} detail=${detail}`);
          const partialPath = path.join(OUT, 'partial-results.json');
          const previousPartial = fs.existsSync(partialPath) ? JSON.parse(fs.readFileSync(partialPath, 'utf8')) : { groups: [] };
          const groups = Array.isArray(previousPartial.groups) ? previousPartial.groups : [];
          groups.push({
            group,
            at: new Date().toISOString(),
            rows: produced || [],
            error: error ? { code: error.code || 'REST_SECTION', detail } : null,
          });
          fs.writeFileSync(partialPath, JSON.stringify({ runId, stamp, groups }, null, 2));
          fs.writeFileSync(path.join(OUT, 'checkpoint.json'), JSON.stringify({
            runId, stamp, at: new Date().toISOString(), group, rows: produced || [],
            error: error ? { code: error.code || 'REST_SECTION', detail } : null,
          }, null, 2));
        },
      });
    } catch (error) {
      log(`runId=${runId} stamp=${stamp} functional-suite-error code=${error.code || 'FUNCTIONAL_SUITE_FAILED'}`);
    }
    for (const item of functionalRows) {
      if (item.na) {
        results.push({
          schema: SCHEMA, runId, testId: 'batch03-auctions', routeId: item.routeId, scenarioId: item.scenarioId,
          objective: item.objective, storage: 'PostgreSQL', result: 'not_applicable', classification: '',
          expected: item.expected, actual: item.actual, assertions: [], checks: { content: false },
          evidence: 'evidence/audit_batch03/run.stdout.log', stamp, note: item.note,
        });
        log(evidenceLine(item.scenarioId, item.expected, item.actual));
        const route = byId.get(item.routeId);
        if (route) route.scenarios.push({ scenarioId: item.scenarioId, objective: item.objective });
      } else if (item.blocked) {
        results.push({
          schema: SCHEMA, runId, testId: 'batch03-auctions', routeId: item.routeId, scenarioId: item.scenarioId,
          objective: item.objective, storage: 'PostgreSQL', result: 'blocked', classification: 'environment',
          expected: item.expected, actual: item.actual, assertions: [], checks: { content: false },
          evidence: 'evidence/audit_batch03/run.stdout.log', stamp, note: item.note,
        });
        log(evidenceLine(item.scenarioId, item.expected, item.actual));
        const route = byId.get(item.routeId);
        if (route) route.scenarios.push({ scenarioId: item.scenarioId, objective: item.objective });
      } else {
        push(item.routeId, item.scenarioId, item.expected, item.actual, { objective: item.objective, effect: item.effect, note: item.note });
      }
    }
    fs.writeFileSync(path.join(OUT, 'checkpoint.json'), JSON.stringify({
      runId, stamp, at: new Date().toISOString(), group: 'functional-core', scenarios: results.length,
    }, null, 2));

    const seen = new Set(results.map((row) => row.scenarioId));
    function recordGap(routeId, scenarioId, objective) {
      if (seen.has(scenarioId)) return;
      seen.add(scenarioId);
      const gap = unexecutedStatus({ executor: 'planned' }, false);
      const expected = { executed: true };
      const actual = { executed: false };
      results.push({
        schema: SCHEMA,
        runId,
        testId: 'batch03-auctions',
        routeId,
        scenarioId,
        objective,
        storage: 'PostgreSQL',
        result: gap.result,
        classification: gap.classification,
        expected,
        actual,
        assertions: [],
        checks: { content: false },
        evidence: 'evidence/audit_batch03/run.stdout.log',
        stamp,
        note: gap.note,
      });
      log(evidenceLine(scenarioId, expected, actual));
    }
    for (const route of catalog) {
      for (const spec of functionalScenarios(route)) recordGap(route.id, spec.scenarioId, spec.objective);
    }
    for (const [name, objective] of WORKFLOW_REQUIREMENTS) {
      const source = results.find((row) => row.satisfiesWorkflow === name);
      if (!source) {
        recordGap(`WORKFLOW ${name}`, `workflow:${name}`, objective);
        continue;
      }
      const scenarioId = `workflow:${name}`;
      if (seen.has(scenarioId)) continue;
      seen.add(scenarioId);
      results.push({
        schema: SCHEMA, runId, testId: 'batch03-auctions', routeId: `WORKFLOW ${name}`, scenarioId,
        objective, storage: 'PostgreSQL', result: 'not_applicable', classification: '',
        expected: { linked: true }, actual: { linked: true }, assertions: [], checks: { content: false },
        evidence: source.evidence, stamp, note: `نفس إثبات ${source.scenarioId}`, aliasOf: source.scenarioId,
      });
      log(evidenceLine(scenarioId, { linked: true }, { linked: true }));
    }

    const routeSource = fs.readFileSync(path.join(ROOT, 'auctions/routes.js'), 'utf8');
    for (const route of catalog) {
      const built = buildReview(route, routeSource);
      const specs = functionalScenarios(route);
      const functional = specs.map((spec) => results.find((row) => row.routeId === route.id && row.scenarioId === spec.scenarioId));
      const satisfied = functional.length > 0
        && functional.every((row) => row)
        && functional.some((row) => row.result === 'pass')
        && functional.every((row) => row.result === 'pass' || (row.result === 'not_applicable' && row.note));
      route.review = {
        status: satisfied && built.serviceResolved === true ? 'complete' : 'pending',
        executionTrace: built.executionTrace,
        permissionReason: built.permissionReason,
        storageReason: built.storageReason,
        traceReady: built.serviceResolved === true,
        serviceResolved: built.serviceResolved === true,
      };
    }

    const ledger = {
      schema: SCHEMA,
      runId,
      stamp,
      command: 'node tools/audit_batch03/run_batch03.js',
      startedAt: started.toISOString(),
      finishedAt: new Date().toISOString(),
      requiredScenarioIds: planned,
      scenarios: results,
      inventory: { source: sourceIds.length, baseline: baseline.length, missing, extra },
      migrations: {
        upgradeApplied: migrations.upgradeApplied,
        upgradeRerun: migrations.upgradeRerun,
        freshApplied: migrations.freshApplied,
        freshRerun: migrations.freshRerun,
        categories: migrations.categories,
        database: identity.database,
        host: identity.host,
      },
    };
    const scored = scoreBatch({ catalog, results: ledger, sourceStamp: stamp });
    log(`runId=${runId} stamp=${stamp} command=node tools/audit_batch03/run_batch03.js started=${ledger.startedAt}`);
    fs.writeFileSync(path.join(OUT, 'run.stdout.log'), `${lines.join('\n')}\n`);
    fs.writeFileSync(path.join(OUT, 'scenarios.json'), JSON.stringify({ runId, stamp, status: 'finished', scenarios: results }, null, 2));
    fs.writeFileSync(path.join(OUT, 'reviews.json'), JSON.stringify({ routes: catalog }, null, 2));
    fs.writeFileSync(path.join(OUT, 'matrix.json'), JSON.stringify({
      runId, stamp, status: 'finished', summary: scored.summary, routes: scored.routes,
    }, null, 2));
    fs.writeFileSync(path.join(OUT, 'inventory.json'), JSON.stringify(ledger.inventory, null, 2));
    fs.writeFileSync(path.join(OUT, 'migrations.json'), JSON.stringify(ledger.migrations, null, 2));
    const gate = evaluateBatch({
      ledger,
      sourceStamp: stamp,
      logText: lines.join('\n'),
      logExists: true,
      exitCode: coverageComplete(scored, ledger) ? 0 : 1,
      signal: '',
      timedOut: false,
      evidenceRoot: ROOT,
    });
    const meta = {
      runId,
      stamp,
      status: 'finished',
      command: ledger.command,
      startedAt: ledger.startedAt,
      finishedAt: ledger.finishedAt,
      exitCode: gate.accepted ? 0 : 1,
      node: process.version,
      database: identity.database,
      host: identity.host,
      routes: catalog.length,
      summary: scored.summary,
      gate,
      audioProvider: 'noop',
      audioNote: 'مزود الصوت في هذا التشغيل noop وليس اتصالاً حقيقياً بمزود.',
    };
    attempt.status = 'finished';
    attempt.finishedAt = meta.finishedAt;
    attempt.exitCode = meta.exitCode;
    fs.writeFileSync(path.join(OUT, 'attempt.json'), JSON.stringify(attempt, null, 2));
    fs.writeFileSync(path.join(OUT, 'run-meta.json'), JSON.stringify(meta, null, 2));
    fs.writeFileSync(path.join(OUT, 'gate.json'), JSON.stringify(gate, null, 2));
    fs.writeFileSync(path.join(OUT, 'ledger.json'), JSON.stringify(ledger, null, 2));
    log(`EXIT ${meta.exitCode} routes ${catalog.length} scenarios ${results.length} failed ${scored.summary.scenariosFailed} partial ${scored.summary.auditPartial}`);
    process.exitCode = meta.exitCode;
  } finally {
    await app.close();
    if (migrations.db) await migrations.db.closePool();
  }
}

main().catch((err) => {
  try {
    const attemptPath = path.join(OUT, 'attempt.json');
    const previous = fs.existsSync(attemptPath) ? JSON.parse(fs.readFileSync(attemptPath, 'utf8')) : {};
    const failed = {
      ...previous,
      status: 'failed',
      failedAt: new Date().toISOString(),
      reason: err.code || 'EARLY_FAILURE',
      message: String(err.message || '').replace(/\s+/g, ' ').slice(0, 400),
    };
    fs.mkdirSync(OUT, { recursive: true });
    fs.writeFileSync(attemptPath, JSON.stringify(failed, null, 2));
    fs.writeFileSync(path.join(OUT, 'run-meta.json'), JSON.stringify(failed, null, 2));
  } catch (_) { /* keep the original failure */ }
  process.stderr.write(`${err.stack}\n`);
  process.exit(1);
});
