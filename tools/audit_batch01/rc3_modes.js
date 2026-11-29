'use strict';

const fs = require('fs');
const path = require('path');

async function modeMailAbsent(outFile, deps) {
  const ctx = await deps.boot(deps.seedStore(), { mailer: null });
  try {
    const res = await deps.request(ctx.port, 'POST', '/auth/forgot-password', { body: { email: 'b01-buyer@example.test' } });
    const artifact = Boolean(ctx.runtime.store.passwordResets && ctx.runtime.store.passwordResets.size);
    const actual = { status: res.status, code: res.json && res.json.code, artifact };
    deps.writeJson(outFile, {
      actual,
      pass: res.status === 503 && res.json && res.json.code === 'MAIL_NOT_CONFIGURED' && !artifact,
      productDefect: res.status === 200,
    });
  } finally {
    await ctx.close();
  }
}

async function modeMailFail(outFile, deps) {
  const ctx = await deps.boot(deps.seedStore(), {
    mailer: { async sendPasswordReset() { throw new Error('delivery failed'); } },
  });
  try {
    const res = await deps.request(ctx.port, 'POST', '/auth/forgot-password', { body: { email: 'b01-buyer@example.test' } });
    const artifact = Boolean(ctx.runtime.store.passwordResets && ctx.runtime.store.passwordResets.size);
    const actual = { status: res.status, code: res.json && res.json.code, artifact };
    deps.writeJson(outFile, {
      actual,
      pass: res.status === 503 && res.json && res.json.code === 'MAIL_DELIVERY_FAILED' && !artifact,
      productDefect: artifact || res.status === 200,
    });
  } finally {
    await ctx.close();
  }
}

async function modeUploadFault(outFile, deps) {
  let fault = false;
  const ctx = await deps.boot(deps.seedStore(), {
    options: {
      beforePersist() {
        if (!fault) return;
        const err = new Error('forced');
        err.code = 'STORE_PERSIST_FAILED';
        throw err;
      },
    },
  });
  try {
    const login = await deps.request(ctx.port, 'POST', '/auth/login', {
      body: { email: 'b01-merchant@example.test', password: deps.USER_PASS },
    });
    const token = login.json && login.json.idToken;
    const first = await deps.request(ctx.port, 'POST', '/verification/documents', { token, ...deps.multipart('keep.jpg') });
    const before = deps.fileCount(path.join(ctx.dir, 'verification'));
    fault = true;
    const second = await deps.request(ctx.port, 'POST', '/verification/documents', { token, ...deps.multipart('drop.jpg') });
    const after = deps.fileCount(path.join(ctx.dir, 'verification'));
    const saved = ctx.runtime.store.users.get('b01-merchant');
    const docs = saved && Array.isArray(saved.verificationDocuments) ? saved.verificationDocuments.length : 0;
    const actual = { first: first.status, second: second.status, filesBefore: before, filesAfter: after, docs };
    deps.writeJson(outFile, {
      actual,
      pass: first.status === 201 && second.status >= 500 && after === before && docs === 1,
      productDefect: after > before,
    });
  } finally {
    await ctx.close();
  }
}

async function modeUploadPg(outFile, deps) {
  const { Pool } = require(path.join(deps.ROOT, 'node_modules/pg'));
  const pool = new Pool({ connectionString: deps.ISOLATED, max: 1 });
  const who = await pool.query('SELECT current_database() AS name');
  if (who.rows[0].name !== 'nomas_p3_store_isolated') throw new Error('target mismatch');
  const email = `rc3up-${Date.now()}@example.test`;
  const ctx = await deps.boot({ users: {}, adminUsers: {}, messages: [] }, {
    options: { identityDatabaseUrl: deps.ISOLATED },
  });
  try {
    await ctx.runtime.ensureIdentityReady();
    const created = await deps.request(ctx.port, 'POST', '/auth/register', {
      body: { email, password: deps.USER_PASS, name: 'رافع' },
    });
    const token = created.json && created.json.idToken;
    const userId = created.json && created.json.userId;
    await deps.request(ctx.port, 'POST', '/auth/account-role/set', {
      token, body: { accountRole: 'feed_merchant' },
    });
    const buyer = await deps.request(ctx.port, 'POST', '/auth/register', {
      body: { email: `rc3buy-${Date.now()}@example.test`, password: deps.USER_PASS, name: 'مشتري' },
    });
    const buyerToken = buyer.json && buyer.json.idToken;
    const buyerId = buyer.json && buyer.json.userId;
    const before = deps.fileCount(path.join(ctx.dir, 'verification'));
    const rejected = await deps.request(ctx.port, 'POST', '/verification/documents', { token: buyerToken, ...deps.multipart('buyer.jpg') });
    const afterReject = deps.fileCount(path.join(ctx.dir, 'verification'));
    const uploaded = await deps.request(ctx.port, 'POST', '/verification/documents', { token, ...deps.multipart('ok.jpg') });
    const afterSave = deps.fileCount(path.join(ctx.dir, 'verification'));
    const original = ctx.runtime.identityStore.saveUser.bind(ctx.runtime.identityStore);
    ctx.runtime.identityStore.saveUser = async () => {
      const err = new Error('save failed');
      err.code = 'SAVE_FAILED';
      throw err;
    };
    const failed = await deps.request(ctx.port, 'POST', '/verification/documents', { token, ...deps.multipart('fail.jpg') });
    ctx.runtime.identityStore.saveUser = original;
    const afterFail = deps.fileCount(path.join(ctx.dir, 'verification'));
    const stored = await pool.query(`SELECT jsonb_array_length(COALESCE(document->'verificationDocuments', '[]'::jsonb)) AS n FROM identity_users WHERE id = $1`, [userId]);
    const actual = {
      database: 'nomas_p3_store_isolated',
      rejected: rejected.status,
      orphanOnReject: afterReject - before,
      uploaded: uploaded.status,
      savedFiles: afterSave - afterReject,
      failed: failed.status,
      orphanOnFail: afterFail - afterSave,
      records: stored.rows[0] ? stored.rows[0].n : null,
    };
    deps.writeJson(outFile, {
      actual,
      pass: rejected.status === 400 && actual.orphanOnReject === 0 && uploaded.status === 201
        && actual.savedFiles === 1 && failed.status >= 500 && actual.orphanOnFail === 0 && actual.records === 1,
      productDefect: actual.orphanOnReject > 0 || actual.orphanOnFail > 0 || uploaded.status !== 201,
    });
    await pool.query('DELETE FROM identity_users WHERE id = ANY($1::text[])', [[userId, buyerId]]).catch(() => {});
  } finally {
    await ctx.close();
    await pool.end();
  }
}

async function modeMigrate(outFile, deps) {
  const { Pool } = require(path.join(deps.ROOT, 'node_modules/pg'));
  const { runIdentityMigrations, rollbackIdentityMigrations } = require(path.join(deps.ROOT, 'src/storage/identity_migrate'));
  const admin = new Pool({ connectionString: 'postgresql://127.0.0.1:5432/postgres', max: 1 });
  const name = 'nomas_rc3_migrate_probe';
  await admin.query(`DROP DATABASE IF EXISTS ${name}`);
  await admin.query(`CREATE DATABASE ${name}`);
  const pool = new Pool({ connectionString: `postgresql://127.0.0.1:5432/${name}`, max: 1 });
  const upgradeName = 'nomas_rc4_upgrade_probe';
  let upgradePool = null;
  try {
    const applied = await runIdentityMigrations(pool);
    await pool.query(`INSERT INTO identity_users (id, email, document) VALUES ('rc3-old', 'rc3-old@example.test', '{"id":"rc3-old","name":"قديم"}')`);
    await pool.query(`INSERT INTO identity_password_resets (token_hash, user_id, expires_at) VALUES ('hash', 'rc3-old', NOW() + interval '10 minutes')`);
    let rollbackError = null;
    try { await rollbackIdentityMigrations(pool); }
    catch (err) { rollbackError = err.message; }
    const afterDown = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename LIKE 'identity%'`);
    const reapplied = await runIdentityMigrations(pool);
    const afterUp = await pool.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = 'identity_password_resets'`);
    const kept = await pool.query(`SELECT COUNT(*)::int AS n FROM identity_users WHERE id = 'rc3-old'`).catch(() => ({ rows: [{ n: null }] }));
    await admin.query(`DROP DATABASE IF EXISTS ${upgradeName}`);
    await admin.query(`CREATE DATABASE ${upgradeName}`);
    upgradePool = new Pool({ connectionString: `postgresql://127.0.0.1:5432/${upgradeName}`, max: 1 });
    const oldSql = fs.readFileSync(path.join(deps.ROOT, 'src/storage/migrations/004_identity.sql'), 'utf8');
    await upgradePool.query(oldSql);
    await upgradePool.query(
      `INSERT INTO identity_users (id, email, document)
       VALUES ('kept-user', 'kept@example.test', '{"id":"kept-user","name":"باقي","email":"kept@example.test"}')`,
    );
    await upgradePool.query(`INSERT INTO identity_access_tokens (token, user_id) VALUES ('kept-token', 'kept-user')`);
    const upgradedFromOld = await runIdentityMigrations(upgradePool);
    const keptRow = await upgradePool.query(`SELECT email, document->>'name' AS name FROM identity_users WHERE id = 'kept-user'`);
    const keptToken = await upgradePool.query(`SELECT token, expires_at FROM identity_access_tokens WHERE token = 'kept-token'`);
    const actual = {
      database: name,
      upgraded: applied.includes('010_identity_session_expiry'),
      rollbackError,
      tablesAfterRollback: afterDown.rows.length,
      reupgraded: reapplied.includes('010_identity_session_expiry'),
      resetsTable: afterUp.rows.length,
      oldUserAfterReupgrade: kept.rows[0].n,
      upgradeApplied: upgradedFromOld.includes('010_identity_session_expiry'),
      keptName: Boolean(keptRow.rows[0] && keptRow.rows[0].name === 'باقي'),
      keptEmail: Boolean(keptRow.rows[0] && keptRow.rows[0].email === 'kept@example.test'),
      keptToken: Boolean(keptToken.rows[0] && keptToken.rows[0].token === 'kept-token'),
      oldExpiryNull: Boolean(keptToken.rows[0] && keptToken.rows[0].expires_at == null),
    };
    deps.writeJson(outFile, {
      actual,
      pass: actual.upgraded === true && rollbackError == null && actual.tablesAfterRollback === 0
        && actual.reupgraded === true && actual.resetsTable === 1 && actual.oldUserAfterReupgrade === 0
        && actual.upgradeApplied === true && actual.keptName === true && actual.keptEmail === true
        && actual.keptToken === true && actual.oldExpiryNull === true,
      productDefect: rollbackError != null || actual.keptName !== true,
    });
  } finally {
    await pool.end();
    if (upgradePool) await upgradePool.end();
    await admin.query(`DROP DATABASE IF EXISTS ${name}`).catch(() => {});
    await admin.query(`DROP DATABASE IF EXISTS ${upgradeName}`).catch(() => {});
    await admin.end();
  }
}

async function modeUi(outFile, deps) {
  const { runUiDocDownload } = require('./ui_doc_download');
  const ctx = await deps.boot(deps.seedStore());
  try {
    const admin = await deps.request(ctx.port, 'POST', '/admin/v2/auth/login', {
      body: { email: 'b01-super@example.test', password: deps.ADMIN_PASS },
    });
    const merchant = await deps.request(ctx.port, 'POST', '/auth/login', {
      body: { email: 'b01-merchant@example.test', password: deps.USER_PASS },
    });
    const uploaded = await deps.request(ctx.port, 'POST', '/verification/documents', {
      token: merchant.json && merchant.json.idToken,
      ...deps.multipart('panel.jpg'),
    });
    const docId = uploaded.json && uploaded.json.document && uploaded.json.document.id;
    const samples = require(path.join(deps.ROOT, 'verification_samples'));
    const crypto = require('crypto');
    const expectedSha = crypto.createHash('sha256').update(samples.jpeg).digest('hex');
    const fetched = await deps.request(ctx.port, 'GET', `/admin/v2/users/b01-merchant/documents/${docId}`, {
      token: admin.json && admin.json.token,
    });
    const actual = await runUiDocDownload({
      baseUrl: `http://127.0.0.1:${ctx.port}`,
      email: 'b01-super@example.test',
      password: deps.ADMIN_PASS,
      userId: 'b01-merchant',
      expectedSha,
    });
    actual.upload = uploaded.status;
    actual.docReady = Boolean(docId);
    actual.adminLogin = admin.status;
    actual.apiContent = fetched.status === 200 && fetched.sha256 === expectedSha;
    const bundle = fs.readdirSync(path.join(deps.ROOT, 'public/admin-console/assets')).find((name) => name.startsWith('index-') && name.endsWith('.js'));
    const source = bundle ? fs.readFileSync(path.join(deps.ROOT, 'public/admin-console/assets', bundle), 'utf8') : '';
    actual.bundleHasQueryToken = /documents\/[^`'"]{0,60}\?t=/.test(source);
    deps.writeJson(outFile, {
      actual,
      pass: actual.downloaded === true && actual.contentMatch === true && actual.apiContent === true
        && actual.queryHasCredential === false && actual.queryStatus === 401
        && actual.invalidSessionLeftUserPage === true && actual.bundleHasQueryToken === false && uploaded.status === 201,
      productDefect: actual.bundleHasQueryToken === true || actual.queryHasCredential === true,
    });
  } finally {
    await ctx.close();
  }
}

async function modeDeleteDocs(outFile, deps) {
  let fail = false;
  const ctx = await deps.boot({
    users: {}, adminUsers: {}, horses: {}, bookings: {}, messages: [],
  }, {
    options: {
      beforePersist() {
        if (!fail) return;
        const err = new Error('forced');
        err.code = 'STORE_PERSIST_FAILED';
        throw err;
      },
    },
  });
  const countIn = (dir, userId) => deps.fileCount(path.join(dir, 'verification', userId));
  async function openMerchant(port, email) {
    const created = await deps.request(port, 'POST', '/auth/register', {
      body: { email, password: deps.USER_PASS, name: 'حذف' },
    });
    const firstToken = created.json && created.json.idToken;
    const role = await deps.request(port, 'POST', '/auth/account-role/set', {
      token: firstToken, body: { accountRole: 'feed_merchant' },
    });
    const token = (role.json && (role.json.idToken || role.json.accessToken)) || firstToken;
    const uploaded = await deps.request(port, 'POST', '/verification/documents', { token, ...deps.multipart('doc.jpg') });
    return { token, userId: created.json && created.json.userId, uploaded: uploaded.status };
  }
  let restarted = null;
  let pg = null;
  let pgRestart = null;
  const pgIds = [];
  try {
    const stamp = Date.now();
    const a = await openMerchant(ctx.port, `del-a-${stamp}@example.test`);
    const b = await openMerchant(ctx.port, `del-b-${stamp}@example.test`);
    ctx.runtime.store.horses.set('horse-a', { id: 'horse-a', userId: a.userId, name: 'خيل' });
    ctx.runtime.store.bookings.set('book-a', { id: 'book-a', userId: a.userId, customerName: 'عميل' });
    ctx.runtime.saveStore();
    const removed = await deps.request(ctx.port, 'DELETE', '/users/me', { token: a.token, body: { confirm: 'DELETE' } });
    const c = await openMerchant(ctx.port, `del-c-${stamp}@example.test`);
    fail = true;
    const fault = await deps.request(ctx.port, 'DELETE', '/users/me', { token: c.token, body: { confirm: 'DELETE' } });
    const faultFiles = countIn(ctx.dir, c.userId);
    const faultUser = Boolean(ctx.runtime.store.users.get(c.userId));
    fail = false;
    await deps.request(ctx.port, 'DELETE', '/users/me', { token: c.token, body: { confirm: 'DELETE' } });
    const dataDir = ctx.dir;
    await ctx.close();
    restarted = await deps.boot(null, { dataDir });
    const pgCtx = await deps.boot({ users: {}, adminUsers: {}, messages: [] }, {
      options: { identityDatabaseUrl: deps.ISOLATED },
    });
    pg = pgCtx;
    await pg.runtime.ensureIdentityReady();
    const pa = await openMerchant(pg.port, `del-pg-a-${stamp}@example.test`);
    const pb = await openMerchant(pg.port, `del-pg-b-${stamp}@example.test`);
    pgIds.push(pa.userId, pb.userId);
    const pgRemoved = await deps.request(pg.port, 'DELETE', '/users/me', { token: pa.token, body: { confirm: 'DELETE' } });
    const pgDir = pg.dir;
    await pg.close();
    pg = null;
    pgRestart = await deps.boot(null, {
      dataDir: pgDir,
      options: { identityDatabaseUrl: deps.ISOLATED },
    });
    await pgRestart.runtime.ensureIdentityReady();
    const pgLogin = await deps.request(pgRestart.port, 'POST', '/auth/login', {
      body: { email: `del-pg-a-${stamp}@example.test`, password: deps.USER_PASS },
    });
    const restartedBooking = restarted.runtime.store.bookings.get('book-a');
    const actual = {
      jsonStatus: removed.status,
      jsonFiles: countIn(dataDir, a.userId),
      jsonOtherFiles: countIn(dataDir, b.userId),
      jsonHorse: Boolean(restarted.runtime.store.horses.get('horse-a')),
      jsonBookingRetained: Boolean(restartedBooking && String(restartedBooking.userId).startsWith('deleted_')),
      uploads: [a.uploaded, b.uploaded, c.uploaded, pa.uploaded, pb.uploaded].every((status) => status === 201),
      faultStatus: fault.status,
      faultFiles,
      faultUser,
      retryFiles: countIn(dataDir, c.userId),
      pgStatus: pgRemoved.status,
      pgFiles: countIn(pgDir, pa.userId),
      pgOtherFiles: countIn(pgDir, pb.userId),
      pgLoginAfterRestart: pgLogin.status,
      pgFilesAfterRestart: countIn(pgDir, pa.userId),
    };
    const pass = actual.uploads === true && actual.jsonStatus === 200 && actual.jsonFiles === 0 && actual.jsonOtherFiles === 1
      && actual.jsonHorse === false && actual.jsonBookingRetained === true
      && actual.faultStatus === 503 && actual.faultFiles === 1 && actual.faultUser === true && actual.retryFiles === 0
      && actual.pgStatus === 200 && actual.pgFiles === 0 && actual.pgOtherFiles === 1
      && actual.pgLoginAfterRestart === 401 && actual.pgFilesAfterRestart === 0;
    deps.writeJson(outFile, { actual, pass, productDefect: actual.jsonFiles !== 0 || actual.pgFiles !== 0 || actual.faultFiles !== 1 });
  } finally {
    if (!restarted) await ctx.close().catch(() => {});
    else await restarted.close().catch(() => {});
    if (pg) await pg.close().catch(() => {});
    if (pgRestart) await pgRestart.close().catch(() => {});
    if (pgIds.length) {
      const { Pool } = require(path.join(deps.ROOT, 'node_modules/pg'));
      const pool = new Pool({ connectionString: deps.ISOLATED, max: 1 });
      await pool.query('DELETE FROM identity_users WHERE id = ANY($1::text[])', [pgIds]).catch(() => {});
      await pool.end();
    }
  }
}

module.exports = {
  modeMailAbsent, modeMailFail, modeUploadFault, modeUploadPg, modeMigrate, modeUi, modeDeleteDocs,
};
