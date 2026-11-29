'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { hashPassword } = require('../../admin/auth');
const { assertIsolatedTestDatabase } = require('../../src/storage/isolated_database');

const PG_URL = 'postgresql://127.0.0.1:5432/nomas_p3_auctions_isolated';
const OUT = path.join(__dirname, '../../evidence/audit_batch03');
const ADMIN_PASS = 'Batch03-Admin-Pass';

process.env.ADMIN_JWT_SECRET = 'batch03-admin-jwt';
process.env.ADMIN_SECRET = 'batch03-admin-key';
process.env.ENABLE_AUCTIONS = 'true';
process.env.AUCTIONS_DATABASE_URL = PG_URL;
delete process.env.COMMERCE_DATABASE_URL;
delete process.env.COMMERCE_TEST_DATABASE_URL;
delete process.env.DATABASE_URL;

function request(port, method, urlPath, { token, body } = {}) {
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
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (_) { json = null; }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const identity = assertIsolatedTestDatabase(PG_URL);
  if (identity.database !== 'nomas_p3_auctions_isolated') {
    throw new Error('unexpected database');
  }
  fs.mkdirSync(OUT, { recursive: true });
  const db = require('../../auctions/db');
  const migrated = await db.runMigrations();
  const applied = await db.getPool().query('SELECT id FROM auction_schema_migrations ORDER BY id');
  const tables = await db.getPool().query(
    `SELECT to_regclass('public.haraj_categories') AS categories`,
  );

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-b03-repro-'));
  const hashed = hashPassword(ADMIN_PASS);
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: {},
    adminUsers: {
      'b03-super': {
        id: 'b03-super',
        email: 'b03-super@example.test',
        name: 'b03-super',
        role: 'super_admin',
        active: true,
        passwordSalt: hashed.salt,
        passwordHash: hashed.hash,
      },
    },
    messages: [],
    auditEvents: [],
    horses: {},
    bookings: {},
    orders: {},
    videos: {},
    catalogItems: {},
  }));
  const { createApp } = require('../../index.js');
  const runtime = createApp({
    dataDir: dir,
    loadFromDisk: true,
    seedAdmin: false,
    enableMdns: false,
    rebuildGeo: false,
    persistGeo: false,
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const login = await request(port, 'POST', '/admin/v2/auth/login', {
      body: { email: 'b03-super@example.test', password: ADMIN_PASS },
    });
    const token = login.json && login.json.token;
    const categories = await request(port, 'GET', '/admin/v2/haraj/categories', { token });
    const badId = await request(port, 'GET', '/admin/v2/auctions/not-a-uuid', { token });
    const leak = /invalid input syntax|haraj_categories|syntax error|relation/i.test(
      `${categories.text}\n${badId.text}`,
    );
    const evidence = {
      database: identity.database,
      host: identity.host,
      migratedIds: migrated.ids,
      appliedIds: applied.rows.map((row) => row.id),
      harajCategoriesRegclass: tables.rows[0].categories,
      loginStatus: login.status,
      categoriesStatus: categories.status,
      categoriesBody: categories.json,
      badIdStatus: badId.status,
      badIdBody: badId.json,
      databaseTextLeaked: leak,
    };
    fs.writeFileSync(path.join(OUT, 'repro-before.json'), JSON.stringify(evidence, null, 2));
    process.stdout.write(`${JSON.stringify({
      categoriesStatus: categories.status,
      badIdStatus: badId.status,
      databaseTextLeaked: leak,
      applied: applied.rows.map((row) => row.id),
      harajCategories: tables.rows[0].categories,
    })}\n`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await db.closePool();
  }
}

main().catch((err) => {
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
});
