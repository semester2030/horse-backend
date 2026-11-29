'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { Pool } = require('pg');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore, COLLECTION } = require('./domain_repository');
const { openIdentityStore } = require('./identity_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function spawnNode(script, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function appOptions(extra) {
  return {
    dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-p3rc3-')),
    loadFromDisk: false,
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: url,
    ...extra,
  };
}

function listen(app) {
  const server = http.createServer(app);
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

function request(port, method, reqPath, body, headers) {
  const payload = body == null ? null : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: {
        ...(headers || {}),
        ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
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
    if (payload) req.end(payload);
    else req.end();
  });
}

async function closeAll(server, runtime) {
  if (server && server.listening) await new Promise((resolve) => server.close(resolve));
  if (runtime) await runtime.closeCommerce();
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

function seller(runtime, id, token) {
  runtime.store.users.set(id, { id, name: id, accountRole: 'heritage_advertiser' });
  runtime.store.accessTokens.set(token, { userId: id });
}

test('POST /horses answers once, keeps the process alive, and stores the listing relation', { skip: !live }, async () => {
  await resetDomain();
  const child = await spawnNode(path.join(__dirname, '../../tools/phase3/domain_horse_post_child.js'), {
    COMMERCE_TEST_DATABASE_URL: url,
  });
  assert.equal(child.code, 0, child.stderr);
  assert.equal(child.stderr.includes('ERR_HTTP_HEADERS_SENT'), false);
  const line = child.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  const reported = JSON.parse(line);
  assert.equal(reported.first, 201);
  assert.equal(reported.second, 200);
  const { createApp } = require('../../index.js');
  const reader = createApp(appOptions());
  const server = await listen(reader.app);
  try {
    const seen = await request(server.address().port, 'GET', `/horses/${reported.horseId}`);
    assert.equal(seen.status, 200);
    assert.equal(seen.json.name, 'إعلان RC3');
    assert.equal(seen.json.id, reported.horseId);
  } finally {
    await closeAll(server, reader);
  }
});

test('a failed horse write does not kill the server', { skip: !live }, async () => {
  await resetDomain();
  const child = await spawnNode(path.join(__dirname, '../../tools/phase3/domain_horse_post_child.js'), {
    COMMERCE_TEST_DATABASE_URL: url,
    DOMAIN_FAULT: 'commit',
  });
  assert.equal(child.code, 0, child.stderr);
  assert.equal(child.stderr.includes('unhandledRejection'), false);
  const line = child.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  const reported = JSON.parse(line);
  assert.equal(reported.first >= 500, true);
  assert.equal(reported.second, 200);
  const probe = openDomainStore(url);
  await probe.ready();
  const horses = await probe.readMap('horses');
  assert.equal(horses.size, 0);
  await probe.close();
});

test('favorites and admin listing edits survive a second process', { skip: !live }, async () => {
  await resetDomain();
  process.env.ADMIN_SECRET = 'rc3-admin-secret';
  const { createApp } = require('../../index.js');
  const writer = createApp(appOptions());
  seller(writer, 'seller-fav', 'tok-fav');
  writer.store.professionalEntities.set('pe-1', { id: 'pe-1', ownerUserId: 'seller-fav', publicSlug: 'pe-1' });
  const server = await listen(writer.app);
  try {
    const created = await request(server.address().port, 'POST', '/horses', {
      id: 'client-horse-id',
      name: 'قبل التعديل',
      price: 20,
      species: 'horse',
    }, { authorization: 'Bearer tok-fav' });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    assert.notEqual(created.json.id, 'client-horse-id');
    const fav = await request(server.address().port, 'PATCH', '/favorites/seller-fav', { horseIds: [created.json.id] }, { authorization: 'Bearer tok-fav' });
    assert.equal(fav.status, 200);
    const edited = await request(server.address().port, 'PATCH', `/admin/horses/${created.json.id}`, { name: 'بعد التعديل' }, { 'x-admin-key': 'rc3-admin-secret' });
    assert.equal(edited.status, 200);
    const reader = createApp(appOptions());
    const other = await listen(reader.app);
    try {
      const horse = await request(other.address().port, 'GET', `/horses/${created.json.id}`);
      assert.equal(horse.status, 200);
      assert.equal(horse.json.name, 'بعد التعديل');
      const favorites = await request(other.address().port, 'GET', '/favorites/seller-fav', null, { authorization: 'Bearer tok-fav' });
      assert.equal(favorites.status, 401);
      reader.store.users.set('seller-fav', { id: 'seller-fav', accountRole: 'heritage_advertiser' });
      reader.store.accessTokens.set('tok-fav', { userId: 'seller-fav' });
      const favoritesAgain = await request(other.address().port, 'GET', '/favorites/seller-fav', null, { authorization: 'Bearer tok-fav' });
      assert.deepEqual(favoritesAgain.json.horseIds, [created.json.id]);
      const relations = await (await openAndRead(reader)).read;
      assert.equal(relations.some((row) => row.listingId === created.json.id), true);
    } finally {
      await closeAll(other, reader);
    }
    const removed = await request(server.address().port, 'DELETE', `/admin/horses/${created.json.id}`, null, { 'x-admin-key': 'rc3-admin-secret' });
    assert.equal(removed.status, 200);
    const after = createApp(appOptions());
    const afterServer = await listen(after.app);
    try {
      const gone = await request(afterServer.address().port, 'GET', `/horses/${created.json.id}`);
      assert.equal(gone.status, 404);
    } finally {
      await closeAll(afterServer, after);
    }
  } finally {
    await closeAll(server, writer);
  }
});

async function openAndRead() {
  const probe = openDomainStore(url);
  await probe.ready();
  const rows = [...(await probe.readMap('entityListingRelations')).values()];
  await probe.close();
  return { read: rows };
}

test('booking creation ignores a foreign id and rejects conflicting quantity', { skip: !live }, async () => {
  await resetDomain();
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions());
  runtime.store.users.set('owner-a', { id: 'owner-a', name: 'أ' });
  runtime.store.users.set('owner-b', { id: 'owner-b', name: 'ب' });
  runtime.store.accessTokens.set('tok-a', { userId: 'owner-a' });
  runtime.store.accessTokens.set('tok-b', { userId: 'owner-b' });
  runtime.store.services.set('feed-rc3', {
    id: 'feed-rc3',
    providerId: 'provider-rc3',
    type: 'feed',
    products: [{ id: 'p1', availableQuantity: 5, active: true }],
  });
  const server = await listen(runtime.app);
  try {
    const body = { type: 'feed', serviceId: 'feed-rc3', productId: 'p1', quantity: 2, details: { productId: 'p1', quantity: 2 } };
    const first = await request(server.address().port, 'POST', '/bookings', body, { authorization: 'Bearer tok-a', 'idempotency-key': 'rc3-feed' });
    assert.equal(first.status, 201, JSON.stringify(first.json));
    const replay = await request(server.address().port, 'POST', '/bookings', body, { authorization: 'Bearer tok-a', 'idempotency-key': 'rc3-feed' });
    assert.equal(replay.status, 200);
    assert.equal(replay.json.id, first.json.id);
    const conflict = await request(server.address().port, 'POST', '/bookings', {
      ...body,
      quantity: 1,
      details: { productId: 'p1', quantity: 3 },
    }, { authorization: 'Bearer tok-a', 'idempotency-key': 'rc3-feed' });
    assert.equal(conflict.status, 400);
    assert.equal(conflict.json.code, 'FIELD_CONFLICT');
    const stolen = await request(server.address().port, 'POST', '/bookings', {
      ...body,
      id: first.json.id,
    }, { authorization: 'Bearer tok-b', 'idempotency-key': 'rc3-other' });
    assert.equal(stolen.status, 201, JSON.stringify(stolen.json));
    assert.notEqual(stolen.json.id, first.json.id);
    const probe = openDomainStore(url);
    await probe.ready();
    const original = await probe.getDoc('bookings', first.json.id);
    assert.equal(original.payload.userId, 'owner-a');
    const stock = await probe.getDoc('services', 'feed-rc3');
    assert.equal(stock.payload.products[0].availableQuantity, 1);
    await probe.close();
  } finally {
    await closeAll(server, runtime);
  }
});

test('message writes are visible to a second process', { skip: !live }, async () => {
  await resetDomain();
  const { createApp } = require('../../index.js');
  const writer = createApp(appOptions());
  writer.store.users.set('from-rc3', { id: 'from-rc3', name: 'مرسل' });
  writer.store.users.set('to-rc3', { id: 'to-rc3', name: 'مستقبل' });
  writer.store.accessTokens.set('tok-from', { userId: 'from-rc3' });
  const server = await listen(writer.app);
  try {
    const sent = await request(server.address().port, 'POST', '/messages', {
      toUserId: 'to-rc3',
      text: 'رسالة محفوظة',
    }, { authorization: 'Bearer tok-from' });
    assert.equal(sent.status, 201, JSON.stringify(sent.json));
    const reader = createApp(appOptions());
    reader.store.users.set('from-rc3', { id: 'from-rc3', name: 'مرسل' });
    reader.store.accessTokens.set('tok-from', { userId: 'from-rc3' });
    const other = await listen(reader.app);
    try {
      const list = await request(other.address().port, 'GET', '/messages', null, { authorization: 'Bearer tok-from' });
      assert.equal(list.status, 200, JSON.stringify(list.json));
      assert.equal(list.json.some((row) => row.text === 'رسالة محفوظة'), true);
    } finally {
      await closeAll(other, reader);
    }
  } finally {
    await closeAll(server, writer);
  }
});

async function insertIdentityUser(identity, id, token) {
  await identity.query(
    `INSERT INTO identity_users (id, phone, email, document, version)
     VALUES ($1, $2, $3, $4::jsonb, 1)`,
    [id, `05${id.slice(0, 6)}`, `${id}@example.com`, JSON.stringify({
      id,
      phone: `05${id.slice(0, 6)}`,
      email: `${id}@example.com`,
      password: 'secret-rc3',
      accountRole: 'heritage_advertiser',
      name: id,
    })],
  );
  await identity.query(
    `INSERT INTO identity_access_tokens (token, user_id) VALUES ($1, $2)`,
    [token, id],
  );
}

test('HTTP account deletion removes durable listings and resumes a failed purge', { skip: !live }, async () => {
  await resetDomain();
  const identity = openIdentityStore(url);
  await identity.ready();
  await identity.rollbackMigrations();
  await identity.migrate();
  await insertIdentityUser(identity, 'self-del', 'tok-self-del');
  await insertIdentityUser(identity, 'admin-del', 'tok-admin-del');
  await identity.close();
  process.env.ADMIN_SECRET = 'rc3-admin-secret';
  const { createApp } = require('../../index.js');
  const runtime = createApp(appOptions({
    identityDatabaseUrl: url,
    commerceDatabaseUrl: url,
    domainFault: 'purge',
  }));
  const server = await listen(runtime.app);
  let horseId = '';
  try {
    const created = await request(server.address().port, 'POST', '/horses', {
      name: 'يبقى إن فشل الحذف',
      price: 5,
      species: 'horse',
    }, { authorization: 'Bearer tok-self-del' });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    horseId = created.json.id;
    const failed = await request(server.address().port, 'DELETE', '/users/me', { confirm: 'DELETE' }, { authorization: 'Bearer tok-self-del' });
    assert.equal(failed.status >= 500, true);
  } finally {
    await closeAll(server, runtime);
  }
  const during = openDomainStore(url);
  await during.ready();
  assert.equal((await during.getDoc('horses', horseId)).payload.name, 'يبقى إن فشل الحذف');
  await during.close();
  const resumed = createApp(appOptions({ identityDatabaseUrl: url, commerceDatabaseUrl: url }));
  const resumeServer = await listen(resumed.app);
  try {
    const ping = await request(resumeServer.address().port, 'GET', `/horses/${horseId}`);
    assert.equal(ping.status, 404);
    const ident = openIdentityStore(url);
    await ident.ready();
    const audits = await ident.query(`SELECT id FROM identity_audit_events WHERE id = 'user.delete:self-del'`);
    assert.equal(audits.rowCount, 1);
    const user = await ident.getUser('self-del');
    assert.equal(user, null);
    await ident.close();
  } finally {
    await closeAll(resumeServer, resumed);
  }

  const adminApp = createApp(appOptions({ identityDatabaseUrl: url, commerceDatabaseUrl: url }));
  const adminServer = await listen(adminApp.app);
  try {
    const created = await request(adminServer.address().port, 'POST', '/horses', {
      name: 'حذف إداري',
      price: 6,
      species: 'horse',
    }, { authorization: 'Bearer tok-admin-del' });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const removed = await request(adminServer.address().port, 'DELETE', '/admin/users/admin-del', null, { 'x-admin-key': 'rc3-admin-secret' });
    assert.equal(removed.status, 200, JSON.stringify(removed.json));
    const reader = createApp(appOptions({ identityDatabaseUrl: url, commerceDatabaseUrl: url }));
    const other = await listen(reader.app);
    try {
      const gone = await request(other.address().port, 'GET', `/horses/${created.json.id}`);
      assert.equal(gone.status, 404);
    } finally {
      await closeAll(other, reader);
    }
  } finally {
    await closeAll(adminServer, adminApp);
  }
});

test('import keeps video comments and every domain collection', { skip: !live }, async () => {
  await resetDomain();
  const store = { videoComments: {}, messages: [], negotiationEvents: [], tripEvents: [], trackingHistory: [], trackingEvents: [], evidenceEvents: [], contentReports: [], auditEvents: [] };
  for (const key of Object.keys(COLLECTION)) {
    if (Array.isArray(store[key]) || key === 'videoComments') continue;
    store[key] = new Map();
  }
  for (const key of Object.keys(COLLECTION)) {
    if (store[key] instanceof Map && store[key].size === 0 && key !== 'services' && key !== 'videos' && key !== 'bookings') {
      store[key].set(`${key}-1`, { id: `${key}-1`, userId: 'u-imp', name: key });
    }
  }
  store.services.set('services-1', { id: 'services-1', userId: 'u-imp', type: 'feed' });
  store.videos.set('videos-1', { id: 'videos-1', userId: 'u-imp', title: 'فيديو' });
  store.bookings.set('bookings-1', { id: 'bookings-1', userId: 'u-imp', serviceId: 'services-1', status: 'pending' });
  store.messages.push({ id: 'messages-1', fromUserId: 'u-imp', toUserId: 'u-2', text: 'مستورد' });
  store.videoComments['videos-1'] = [{ id: 'comment-1', videoId: 'videos-1', userId: 'u-imp', text: 'تعليق مستورد' }];
  for (const key of ['negotiationEvents', 'tripEvents', 'trackingHistory', 'trackingEvents', 'evidenceEvents', 'contentReports', 'auditEvents']) {
    store[key].push({ id: `${key}-1`, userId: 'u-imp' });
  }
  const domain = openDomainStore(url);
  await domain.ready();
  const report = await domain.importFromMemory(store);
  assert.equal(report.status, 'complete');
  assert.equal(report.report.collections.includes('videoComments'), true);
  for (const key of Object.keys(COLLECTION)) {
    assert.equal(report.report.collections.includes(key), true, key);
  }
  await domain.close();
  const again = openDomainStore(url);
  await again.ready();
  const comment = await again.getDoc('videoComments', 'comment-1');
  assert.equal(comment.payload.text, 'تعليق مستورد');
  assert.equal(comment.payload.videoId, 'videos-1');
  await again.close();
  await resetDomain();
  const orphanStore = openDomainStore(url);
  await orphanStore.ready();
  const orphan = {
    videos: new Map(),
    videoComments: { missing: [{ id: 'comment-missing', videoId: 'missing-video', userId: 'u-imp', text: 'يتيم' }] },
    messages: [],
  };
  await assert.rejects(() => orphanStore.importFromMemory(orphan));
  assert.equal(await orphanStore.getDoc('videoComments', 'comment-missing'), null);
  const state = await orphanStore.query(`SELECT status FROM domain_import_state WHERE id = 'store-json'`);
  assert.equal(state.rowCount, 0);
  await orphanStore.close();
});

function pgTarget(databaseUrl) {
  const parsed = new URL(databaseUrl);
  const env = { ...process.env };
  if (parsed.password) env.PGPASSWORD = decodeURIComponent(parsed.password);
  const args = ['-h', parsed.hostname || '127.0.0.1', '-p', parsed.port || '5432'];
  if (parsed.username) args.push('-U', decodeURIComponent(parsed.username));
  args.push('-d', parsed.pathname.replace(/^\//, ''));
  return { env, args };
}

function runBinary(command, args, env) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test('a restored database boots the app for login, read, write, and pending deletion', { skip: !live }, async () => {
  await resetDomain();
  const identity = openIdentityStore(url);
  await identity.ready();
  await identity.rollbackMigrations();
  await identity.migrate();
  await insertIdentityUser(identity, 'restore-user', 'tok-restore-user');
  await identity.query(
    `INSERT INTO identity_users (id, phone, email, document, version)
     VALUES ('pending-user', '0500000099', 'pending-user@example.com', '{"id":"pending-user","phone":"0500000099"}'::jsonb, 1)`,
  );
  await identity.query(
    `INSERT INTO identity_account_deletions (user_id, phase, snapshot)
     VALUES ('pending-user', 'content', $1::jsonb)`,
    [JSON.stringify({
      id: 'pending-user',
      phone: '0500000099',
      audit: {
        id: 'user.delete:pending-user',
        actorId: 'restore',
        action: 'user.delete',
        entityType: 'user',
        entityId: 'pending-user',
        note: 'pending',
      },
    })],
  );
  await identity.close();
  const domain = openDomainStore(url);
  await domain.ready();
  await domain.saveDoc('horses', 'horse-restore', {
    id: 'horse-restore',
    name: 'قبل النسخة',
    userId: 'restore-user',
    price: 11,
    species: 'horse',
  }, null);
  await domain.saveDoc('horses', 'horse-pending', {
    id: 'horse-pending',
    name: 'معلق',
    userId: 'pending-user',
    price: 4,
    species: 'horse',
  }, null);
  await domain.close();
  const target = pgTarget(url);
  const dumpPath = path.join(os.tmpdir(), `nomas-rc3-restore-${process.pid}.dump`);
  const schemaPath = path.join(os.tmpdir(), `nomas-rc3-schema-${process.pid}.sql`);
  const dumped = await runBinary('pg_dump', [...target.args, '-Fc', '-f', dumpPath], target.env);
  assert.equal(dumped.code, 0, dumped.stderr);
  const schema = await runBinary('pg_dump', [...target.args, '--schema-only', '-f', schemaPath], target.env);
  assert.equal(schema.code, 0, schema.stderr);
  const schemaSql = fs.readFileSync(schemaPath, 'utf8');
  for (const needle of ['commerce_schema_migrations', 'identity_schema_migrations', 'domain_schema_migrations', 'CREATE INDEX', 'CONSTRAINT']) {
    assert.equal(schemaSql.includes(needle), true, needle);
  }
  const admin = new Pool({ connectionString: url });
  const bytes = await admin.query(`SELECT COUNT(*)::int AS n FROM information_schema.columns WHERE table_schema = 'public' AND data_type = 'bytea'`);
  assert.equal(bytes.rows[0].n, 0);
  await admin.query(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()`);
  await admin.query('DROP SCHEMA public CASCADE');
  await admin.query('CREATE SCHEMA public');
  await admin.end();
  const restored = await runBinary('pg_restore', [...target.args, '--no-owner', '--exit-on-error', dumpPath], target.env);
  assert.equal(restored.code, 0, restored.stderr);
  const child = await spawnNode(path.join(__dirname, '../../tools/phase3/domain_restore_boot_child.js'), {
    COMMERCE_TEST_DATABASE_URL: url,
    RESTORE_EMAIL: 'restore-user@example.com',
    RESTORE_PASSWORD: 'secret-rc3',
    RESTORE_HORSE_ID: 'horse-restore',
    RESTORE_PENDING_HORSE_ID: 'horse-pending',
  });
  assert.equal(child.code, 0, child.stderr);
  const line = child.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  const reported = JSON.parse(line);
  assert.equal(reported.login, 200);
  assert.equal(reported.horse, 200);
  assert.equal(reported.horseName, 'قبل النسخة');
  assert.equal(reported.pending, 404);
  assert.equal(reported.created, 201);
  fs.rmSync(dumpPath, { force: true });
  fs.rmSync(schemaPath, { force: true });
});
