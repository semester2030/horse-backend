'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc15');
const ISOLATED = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';
const STORE = 'postgresql://127.0.0.1:5432/nomas_rc15_store';
const AUCTIONS = 'postgresql://127.0.0.1:5432/nomas_rc15_auctions';

function request(port, method, urlPath, { token, body, headers } = {}) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1', port, path: urlPath, method,
      headers: {
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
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
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function close(server, runtime) {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (runtime) await runtime.closeCommerce();
}

async function currentDatabase(url) {
  const pool = new Pool({ connectionString: url, max: 1 });
  const result = await pool.query('SELECT current_database() AS name, current_setting(\'server_version\') AS version');
  await pool.end();
  return result.rows[0];
}

function user(id, extra) {
  return { id, name: id, accountRole: 'heritage_advertiser', verificationStatus: 'pending', status: 'pending', countryCode: 'SA', ...extra };
}

async function jsonApproval(label, dirHasFile) {
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `nomas-rc15-${label}-`));
  const file = path.join(dir, 'store.json');
  if (dirHasFile) fs.writeFileSync(file, JSON.stringify({ users: { 'rc15-json-user': user('rc15-json-user') }, messages: [], verificationOps: { keys: {}, audits: [], notices: [] } }));
  let fail = false;
  const runtime = createApp({
    dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false, rebuildGeo: false, persistGeo: false,
    beforePersist() {
      if (!fail) return;
      const err = new Error('forced');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    },
  });
  if (!dirHasFile) runtime.store.users.set('rc15-json-user', user('rc15-json-user'));
  runtime.store.adminUsers.set('rc15-admin', { id: 'rc15-admin', email: 'rc15@example.test', name: 'RC15', role: 'super_admin', active: true });
  const server = await listen(runtime.app);
  const token = signToken({ sub: 'rc15-admin', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
  const headers = { authorization: `Bearer ${token}`, 'idempotency-key': `rc15-${label}` };
  const observed = { id: label };
  try {
    fail = true;
    const first = await request(server.address().port, 'POST', '/admin/v2/users/rc15-json-user/verify', { token, body: { action: 'approve', note: 'قبول' }, headers });
    const memory = runtime.store.users.get('rc15-json-user');
    const disk = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
    observed.firstStatus = first.status;
    observed.memoryStatus = memory && memory.verificationStatus;
    observed.diskStatus = disk && disk.users && disk.users['rc15-json-user'] && disk.users['rc15-json-user'].verificationStatus;
    fail = false;
    const second = await request(server.address().port, 'POST', '/admin/v2/users/rc15-json-user/verify', { token, body: { action: 'approve', note: 'قبول' }, headers });
    observed.secondStatus = second.status;
    observed.secondReplayed = Boolean(second.json && second.json.replayed);
    observed.alive = true;
    const health = await request(server.address().port, 'GET', '/health');
    observed.health = health.status;
  } finally {
    await close(server, runtime);
  }
  return observed;
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  process.env.NODE_ENV = 'development';
  process.env.ADMIN_JWT_SECRET = 'rc15-audit-secret';
  process.env.ENABLE_AUCTIONS = 'false';
  delete process.env.DATABASE_URL;
  delete process.env.AUCTIONS_DATABASE_URL;
  const out = {};
  out.databases = {
    isolated: await currentDatabase(ISOLATED),
    store: await currentDatabase(STORE),
    auctions: await currentDatabase(AUCTIONS),
  };
  if (out.databases.isolated.name !== 'nomas_p3_store_isolated') throw new Error('isolated target mismatch');
  if (out.databases.store.name !== 'nomas_rc15_store') throw new Error('rc15 store target mismatch');

  out.jsonWithFile = await jsonApproval('json-with-file', true);
  out.migrations = await migrations();
  out.jobs = await jobs();
  fs.writeFileSync(path.join(OUT, 'remainder.json'), JSON.stringify(out, null, 2));
  process.stdout.write(`${JSON.stringify({
    jsonFirst: out.jsonWithFile.firstStatus,
    jsonMemory: out.jsonWithFile.memoryStatus,
    migrations: out.migrations.identityRerun,
    commerce: out.jobs.commerce,
    notice: out.jobs.notice,
  })}\n`);
}

async function migrations() {
  const pool = new Pool({ connectionString: STORE, max: 2 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_rc15_store') throw new Error('migration target mismatch');
  const { runIdentityMigrations } = require(path.join(ROOT, 'src/storage/identity_migrate'));
  const { runDomainMigrations } = require(path.join(ROOT, 'src/storage/domain_migrate'));
  const { runCommerceMigrations, rollbackCommerceMigrations } = require(path.join(ROOT, 'src/storage/commerce_migrate'));
  const identityFirst = await runIdentityMigrations(pool);
  await pool.query(`INSERT INTO identity_notice_outbox (event_id, user_id, payload) VALUES ('rc15-keep', 'rc15-user', '{"title":"t"}')`);
  const identitySecond = await runIdentityMigrations(pool);
  const kept = await pool.query(`SELECT payload->>'title' AS title, attempts FROM identity_notice_outbox WHERE event_id = 'rc15-keep'`);
  const domainFirst = await runDomainMigrations(pool);
  const domainSecond = await runDomainMigrations(pool);
  const commerceFirst = await runCommerceMigrations(pool);
  await pool.query(`INSERT INTO commerce_outbox (kind, event_id, payload) VALUES ('notify', 'rc15-commerce-keep', '{"userId":"rc15-user"}')`);
  const commerceSecond = await runCommerceMigrations(pool);
  const commerceKept = await pool.query(`SELECT count(*)::int AS n FROM commerce_outbox WHERE event_id = 'rc15-commerce-keep'`);
  await rollbackCommerceMigrations(pool);
  const commerceTables = await pool.query(`SELECT count(*)::int AS n FROM information_schema.tables WHERE table_name LIKE 'commerce_%'`);
  await pool.end();
  return {
    database: 'nomas_rc15_store',
    identityFirst,
    identityRerun: identitySecond,
    keptTitle: kept.rows[0] && kept.rows[0].title,
    keptAttempts: kept.rows[0] && kept.rows[0].attempts,
    domainFirst,
    domainRerun: domainSecond,
    commerceFirst,
    commerceRerun: commerceSecond,
    commerceKept: commerceKept.rows[0].n,
    commerceTablesAfterDown: commerceTables.rows[0].n,
    identityDown: '004_identity.down.sql drops the identity tables. It is not an independent down for 009. Not executed here because it would remove the synthetic notice used as upgrade evidence.',
    domain007Down: '007_entity_slug has no independent down file.',
    proposedAuction009: 'auctions/migrations/proposed/009_haraj_core_orchestration.sql is not applied by runMigrations.',
  };
}

async function jobs() {
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { startServer } = require(path.join(ROOT, 'src/bootstrap/startServer'));
  const pool = new Pool({ connectionString: ISOLATED, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('job target mismatch');
  const before = await pool.query(`SELECT count(*)::int AS n FROM commerce_outbox WHERE delivered_at IS NULL`);
  if (before.rows[0].n !== 0) {
    await pool.end();
    return { blocked: 'pending commerce outbox already existed; recovery was not run' };
  }
  await pool.query(
    `INSERT INTO commerce_outbox (kind, event_id, payload) VALUES ('notify', 'rc15-boot-notice', $1::jsonb)`,
    [JSON.stringify({ userId: 'rc15-commerce-user', title: 'rc15', body: 'rc15' })],
  );
  await pool.query(
    `INSERT INTO identity_notice_outbox (event_id, user_id, payload) VALUES ('rc15-boot-identity', 'rc15-notice-user', $1::jsonb)`,
    [JSON.stringify({ userId: 'rc15-notice-user', title: 'rc15', body: 'rc15', eventId: 'rc15-boot-identity' })],
  );
  await pool.end();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc15-boot-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({ users: {}, messages: [], videos: {} }));
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    commerceDatabaseUrl: ISOLATED,
    identityDatabaseUrl: ISOLATED,
    domainDatabaseUrl: ISOLATED,
  });
  const handle = startServer(runtime);
  let commerce = null;
  let notice = null;
  try {
    await handle.whenListening;
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const check = new Pool({ connectionString: ISOLATED, max: 1 });
    commerce = await check.query(`SELECT delivered_at IS NOT NULL AS delivered FROM commerce_outbox WHERE event_id = 'rc15-boot-notice'`);
    notice = await check.query(`SELECT delivered_at IS NOT NULL AS delivered FROM identity_notice_outbox WHERE event_id = 'rc15-boot-identity'`);
    const messages = await check.query(`SELECT count(*)::int AS n FROM domain_messages WHERE id = 'notice:rc15-boot-identity'`);
    await check.query(`DELETE FROM commerce_notifications WHERE event_id = 'rc15-boot-notice'`);
    await check.query(`DELETE FROM commerce_outbox WHERE event_id = 'rc15-boot-notice'`);
    await check.query(`DELETE FROM identity_notice_outbox WHERE event_id = 'rc15-boot-identity'`);
    await check.query(`DELETE FROM domain_messages WHERE id = 'notice:rc15-boot-identity'`);
    await check.end();
    return {
      trigger: 'startServer after listen, without an HTTP request',
      commerceDelivered: Boolean(commerce.rows[0] && commerce.rows[0].delivered),
      noticeDelivered: Boolean(notice.rows[0] && notice.rows[0].delivered),
      domainMessage: messages.rows[0].n,
      cleanupWorkerStarted: Boolean(handle.resources && handle.resources.cleanupWorker) || 'see shutdown diagnostics',
    };
  } finally {
    await handle.shutdown();
  }
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
