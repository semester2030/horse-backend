'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { Pool } = require('pg');

const ROOT = path.join(__dirname, '../..');
const OUT = path.join(ROOT, 'evidence/audit_rc15');
const URL = 'postgresql://127.0.0.1:5432/nomas_p3_store_isolated';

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
      res.on('data', (c) => chunks.push(c));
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

async function main() {
  process.env.NODE_ENV = 'development';
  process.env.ADMIN_JWT_SECRET = 'rc15-audit-secret';
  process.env.ENABLE_AUCTIONS = 'false';
  delete process.env.DATABASE_URL;
  const pool = new Pool({ connectionString: URL, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('target mismatch');
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc15-mix-'));
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: { 'rc15-mix-user2': { id: 'rc15-mix-user2', name: 'rc15-mix-user2', accountRole: 'heritage_advertiser', verificationStatus: 'pending', status: 'pending', countryCode: 'SA' } },
    messages: [],
    verificationOps: { keys: {}, audits: [], notices: [] },
  }));
  let fail = false;
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    domainDatabaseUrl: URL,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
    beforePersist() {
      if (!fail) return;
      const err = new Error('forced');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    },
  });
  await runtime.ensureDomainReady();
  runtime.store.adminUsers.set('rc15-admin', { id: 'rc15-admin', email: 'rc15@example.test', name: 'RC15', role: 'super_admin', active: true });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const token = signToken({ sub: 'rc15-admin', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
  const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'rc15-mix-key' };
  const observed = { id: 'AUDIT-STORE-01', database: 'nomas_p3_store_isolated', rolledBack: false };
  try {
    fail = true;
    const first = await request(port, 'POST', '/admin/v2/users/rc15-mix-user2/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    const memory = runtime.store.users.get('rc15-mix-user2');
    const disk = JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8'));
    observed.firstStatus = first.status;
    observed.memoryStatus = memory && memory.verificationStatus;
    observed.memoryKey = Boolean(runtime.store.verificationOps && runtime.store.verificationOps.keys && runtime.store.verificationOps.keys['admin-verify:rc15-admin:rc15-mix-user2:rc15-mix-key']);
    observed.diskStatus = disk.users && disk.users['rc15-mix-user2'] && disk.users['rc15-mix-user2'].verificationStatus;
    observed.diskKey = Boolean(disk.verificationOps && disk.verificationOps.keys && disk.verificationOps.keys['admin-verify:rc15-admin:rc15-mix-user2:rc15-mix-key']);
    const second = await request(port, 'POST', '/admin/v2/users/rc15-mix-user2/verify', { body: { action: 'approve', note: 'قبول' }, headers });
    observed.secondStatus = second.status;
    observed.secondReplayed = Boolean(second.json && second.json.replayed);
    observed.secondUser = second.json && second.json.verificationStatus;
    observed.defectReproduced = observed.firstStatus === 503 && observed.memoryStatus === 'approved' && observed.secondReplayed === true;
    fs.writeFileSync(path.join(OUT, 'mixed-defect.json'), JSON.stringify(observed, null, 2));
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await runtime.closeCommerce();
    await pool.query(`DELETE FROM domain_messages WHERE id LIKE 'notice:%rc15-mix%' OR owner_id = 'rc15-mix-user2'`);
    await pool.query(`DELETE FROM domain_horses WHERE id LIKE 'rc15-%'`);
    await pool.end();
  }
  process.stdout.write(`${JSON.stringify(observed)}\n`);
}

main().catch((err) => {
  process.stderr.write(`${err.stack || err.message}\n`);
  process.exit(1);
});
