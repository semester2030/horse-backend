'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { openDomainStore } = require('./domain_repository');

const url = process.env.COMMERCE_TEST_DATABASE_URL || '';
const live = url
  ? assertIsolatedTestDatabase(url).database === 'nomas_p3_store_isolated'
  : false;

function spawnNode(env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '../../tools/phase3/domain_rc4_http_child.js')], {
      cwd: path.join(__dirname, '../..'),
      env: { ...process.env, COMMERCE_TEST_DATABASE_URL: url, ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr, pid: child.pid }));
  });
}

function parseChild(result) {
  assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
  const line = result.stdout.trim().split('\n').filter((item) => item.startsWith('{')).pop();
  const parsed = JSON.parse(line);
  assert.notEqual(parsed.pid, process.pid);
  return parsed;
}

async function resetDomain() {
  const admin = openDomainStore(url);
  await admin.ready();
  await admin.rollbackMigrations();
  await admin.close();
}

async function withDomain(fn) {
  const domain = openDomainStore(url);
  await domain.ready();
  try {
    return await fn(domain);
  } finally {
    await domain.close();
  }
}

function waitFor(file, text) {
  const start = Date.now();
  const gate = new Int32Array(new SharedArrayBuffer(4));
  while (Date.now() - start < 8000) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes(text)) return;
    Atomics.wait(gate, 0, 0, 20);
  }
  throw new Error(`barrier timeout ${file}`);
}

const entityBody = {
  displayName: 'إسطبل الاختبار',
  entityType: 'mixed',
  publicSlug: 'stable-rc7',
};

test('replace-media reads a video saved by another process and survives a commit fault', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('videos', 'vid-rc7', {
      id: 'vid-rc7',
      userId: 'owner-rc7',
      title: 'فيديو',
      status: 'published',
      comments: 4,
      views: 9,
      cloudflareVideoId: 'old-uid',
      hlsUrl: 'https://example.com/old.m3u8',
      pendingCleanupCloudflareVideoIds: ['older-uid'],
    }, null);
  });
  const replaced = parseChild(await spawnNode({
    RC4_USER: 'owner-rc7',
    RC4_METHOD: 'POST',
    RC4_PATH: '/videos/vid-rc7/replace-media',
    RC4_BODY: JSON.stringify({
      cloudflareVideoId: 'new-uid',
      hlsUrl: 'https://example.com/new.m3u8',
    }),
  }));
  assert.equal(replaced.first.status, 200, JSON.stringify(replaced.first.json));
  assert.equal(replaced.first.json.cloudflareVideoId, 'new-uid');
  assert.equal(replaced.first.json.comments, 4);
  await withDomain(async (domain) => {
    const row = await domain.getDoc('videos', 'vid-rc7');
    assert.equal(row.payload.cloudflareVideoId, 'new-uid');
    assert.equal(row.payload.comments, 4);
    assert.equal(row.payload.views, 9);
    assert.ok(row.payload.pendingCleanupCloudflareVideoIds.includes('old-uid'));
    assert.ok(row.payload.pendingCleanupCloudflareVideoIds.includes('older-uid'));
  });
  const fault = parseChild(await spawnNode({
    RC4_USER: 'owner-rc7',
    RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'POST',
    RC4_PATH: '/videos/vid-rc7/replace-media',
    RC4_BODY: JSON.stringify({
      cloudflareVideoId: 'failed-uid',
      hlsUrl: 'https://example.com/failed.m3u8',
    }),
    RC4_SECOND_METHOD: 'GET',
    RC4_SECOND_PATH: '/health',
  }));
  assert.ok(fault.first.status >= 500, JSON.stringify(fault.first.json));
  assert.equal(fault.second.status, 200);
  await withDomain(async (domain) => {
    const row = await domain.getDoc('videos', 'vid-rc7');
    assert.equal(row.payload.cloudflareVideoId, 'new-uid');
  });
  const retry = parseChild(await spawnNode({
    RC4_USER: 'owner-rc7',
    RC4_METHOD: 'POST',
    RC4_PATH: '/videos/vid-rc7/replace-media',
    RC4_BODY: JSON.stringify({
      cloudflareVideoId: 'retry-uid',
      hlsUrl: 'https://example.com/retry.m3u8',
    }),
  }));
  assert.equal(retry.first.status, 200, JSON.stringify(retry.first.json));
  assert.equal(retry.first.json.cloudflareVideoId, 'retry-uid');
  assert.notEqual(replaced.pid, fault.pid);
});

test('the same public slug is rejected for a second account', { skip: !live }, async () => {
  await resetDomain();
  const first = parseChild(await spawnNode({
    RC4_USER: 'owner-a',
    RC4_METHOD: 'POST',
    RC4_PATH: '/professional-entities',
    RC4_BODY: JSON.stringify(entityBody),
  }));
  assert.equal(first.first.status, 201, JSON.stringify(first.first.json));
  const second = parseChild(await spawnNode({
    RC4_USER: 'owner-b',
    RC4_METHOD: 'POST',
    RC4_PATH: '/professional-entities',
    RC4_BODY: JSON.stringify(entityBody),
  }));
  assert.equal(second.first.status, 409);
  assert.equal(second.first.json.code, 'SLUG_CONFLICT');
  const barrier = path.join(os.tmpdir(), `nomas-rc7-slug-${process.pid}`);
  try { fs.unlinkSync(barrier); } catch (_) { /* fresh */ }
  const leader = spawnNode({
    RC4_USER: 'race-a',
    DOMAIN_FLUSH_WAIT: '1',
    DOMAIN_FLUSH_BARRIER: barrier,
    RC4_METHOD: 'POST',
    RC4_PATH: '/professional-entities',
    RC4_BODY: JSON.stringify({ ...entityBody, publicSlug: 'race-rc7', displayName: 'سباق' }),
  });
  waitFor(barrier, 'waiting');
  const follower = spawnNode({
    RC4_USER: 'race-b',
    RC4_METHOD: 'POST',
    RC4_PATH: '/professional-entities',
    RC4_BODY: JSON.stringify({ ...entityBody, publicSlug: 'race-rc7', displayName: 'سباق' }),
  });
  const gate = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(gate, 0, 0, 300);
  fs.writeFileSync(barrier, 'go');
  const [leaderResult, followerResult] = await Promise.all([leader, follower]);
  const saved = [leaderResult, followerResult].map(parseChild);
  const statuses = saved.map((row) => row.first.status).sort();
  assert.deepEqual(statuses, [201, 409]);
  await withDomain(async (domain) => {
    const rows = [...(await domain.readMap('professionalEntities')).values()]
      .filter((row) => row.publicSlug === 'race-rc7');
    assert.equal(rows.length, 1);
  });
  assert.notEqual(saved[0].pid, saved[1].pid);
});

test('a stale owner edit does not undo an ownership transfer', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('professionalEntities', 'ent-rc7', {
      id: 'ent-rc7',
      ownerUserId: 'owner-a',
      publicSlug: 'ent-rc7',
      displayName: 'جهة',
      entityType: 'mixed',
      city: 'جدة',
      version: 1,
      publicationStatus: 'draft',
    }, null);
  });
  const barrier = path.join(os.tmpdir(), `nomas-rc7-owner-${process.pid}`);
  try { fs.unlinkSync(barrier); } catch (_) { /* fresh */ }
  const stale = spawnNode({
    RC4_USER: 'owner-a',
    DOMAIN_FLUSH_WAIT: '1',
    DOMAIN_FLUSH_BARRIER: barrier,
    RC4_METHOD: 'PATCH',
    RC4_PATH: '/professional-entities/me',
    RC4_BODY: JSON.stringify({ city: 'الرياض', version: 1 }),
  });
  waitFor(barrier, 'waiting');
  const transfer = parseChild(await spawnNode({
    RC4_USER: 'owner-b',
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'POST',
    RC4_PATH: '/admin/v2/professional-entities/ent-rc7/transfer-owner',
    RC4_BODY: JSON.stringify({ newOwnerUserId: 'owner-b', version: 1, reason: 'نقل رسمي' }),
  }));
  assert.equal(transfer.first.status, 200, JSON.stringify(transfer.first.json));
  assert.equal(transfer.first.json.entity.ownerUserId, 'owner-b');
  fs.writeFileSync(barrier, 'go');
  const staleResult = parseChild(await stale);
  assert.equal(staleResult.first.status, 403, JSON.stringify(staleResult.first.json));
  assert.equal(staleResult.first.json.code, 'ENTITY_FORBIDDEN');
  await withDomain(async (domain) => {
    const row = await domain.getDoc('professionalEntities', 'ent-rc7');
    assert.equal(row.payload.ownerUserId, 'owner-b');
    assert.equal(row.payload.city, 'جدة');
    const audit = [...(await domain.readMap('auditEvents')).values()];
    assert.equal(audit.filter((row) => row.action === 'professional_entity.transfer_owner' && row.meta.newOwnerUserId === 'owner-b').length, 1);
  });
  const denied = parseChild(await spawnNode({
    RC4_USER: 'owner-a',
    RC4_METHOD: 'PATCH',
    RC4_PATH: '/professional-entities/me',
    RC4_BODY: JSON.stringify({ city: 'مكة', version: 2 }),
  }));
  assert.equal(denied.first.status, 404, JSON.stringify(denied.first.json));
  assert.equal(denied.first.json.code, 'ENTITY_NOT_FOUND');
  assert.notEqual(staleResult.pid, transfer.pid);
});

test('an admin in another process sees a stored content report and its resolution', { skip: !live }, async () => {
  await resetDomain();
  const created = parseChild(await spawnNode({
    RC4_USER: 'reporter-rc7',
    RC4_METHOD: 'POST',
    RC4_PATH: '/content-reports',
    RC4_BODY: JSON.stringify({ targetType: 'video', targetId: 'vid-x', reason: 'spam', details: 'تفاصيل' }),
  }));
  assert.equal(created.first.status, 201, JSON.stringify(created.first.json));
  const reportId = created.first.json.id;
  const listed = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/content-reports',
  }));
  assert.equal(listed.first.status, 200, JSON.stringify(listed.first.json));
  assert.equal(listed.first.json.total, 1);
  assert.equal(listed.first.json.items[0].id, reportId);
  const resolved = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'PATCH',
    RC4_PATH: `/admin/v2/content-reports/${reportId}`,
    RC4_BODY: JSON.stringify({ status: 'resolved', adminNote: 'تمت المراجعة' }),
  }));
  assert.equal(resolved.first.status, 200, JSON.stringify(resolved.first.json));
  const after = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/content-reports?status=resolved',
  }));
  assert.equal(after.first.json.total, 1);
  assert.equal(after.first.json.items[0].status, 'resolved');
  assert.notEqual(created.pid, listed.pid);
});

test('an expert request stores a durable notice visible to another process', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('experts', 'exp-rc7', {
      id: 'exp-rc7',
      userId: 'expert-rc7',
      displayName: 'خبير',
      status: 'approved',
      acceptingRequests: true,
      specialties: ['horse'],
      phone: '0500000000',
    }, null);
  });
  const created = parseChild(await spawnNode({
    RC4_USER: 'asker-rc7',
    RC4_METHOD: 'POST',
    RC4_PATH: '/experts/requests',
    RC4_BODY: JSON.stringify({ expertId: 'exp-rc7', listingId: 'list-1', message: 'ما رأيك؟' }),
  }));
  assert.equal(created.first.status, 201, JSON.stringify(created.first.json));
  const inbox = parseChild(await spawnNode({
    RC4_USER: 'expert-rc7',
    RC4_METHOD: 'GET',
    RC4_PATH: '/messages',
  }));
  assert.equal(inbox.first.status, 200, JSON.stringify(inbox.first.json));
  assert.equal(inbox.first.json.filter((row) => row.meta && row.meta.type === 'expert_request').length, 1);
  assert.notEqual(created.pid, inbox.pid);
});

test('admin video moderation stores its audit with the change', { skip: !live }, async () => {
  await resetDomain();
  await withDomain(async (domain) => {
    await domain.saveDoc('videos', 'vid-mod', {
      id: 'vid-mod',
      userId: 'owner-rc7',
      title: 'للمراجعة',
      status: 'published',
    }, null);
  });
  const failed = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC5_FAULT_AFTER_READY: '1',
    RC4_METHOD: 'PATCH',
    RC4_PATH: '/admin/v2/videos/vid-mod/moderate',
    RC4_BODY: JSON.stringify({ status: 'hidden' }),
    RC4_SECOND_METHOD: 'GET',
    RC4_SECOND_PATH: '/health',
  }));
  assert.ok(failed.first.status >= 500, JSON.stringify(failed.first.json));
  assert.equal(failed.second.status, 200);
  await withDomain(async (domain) => {
    const row = await domain.getDoc('videos', 'vid-mod');
    assert.equal(row.payload.status, 'published');
    assert.equal([...(await domain.readMap('auditEvents')).values()].length, 0);
  });
  const ok = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'PATCH',
    RC4_PATH: '/admin/v2/videos/vid-mod/moderate',
    RC4_BODY: JSON.stringify({ status: 'hidden' }),
  }));
  assert.equal(ok.first.status, 200, JSON.stringify(ok.first.json));
  const audit = parseChild(await spawnNode({
    RC7_ADMIN: '1',
    RC7_ADMIN_AUTH: '1',
    RC4_METHOD: 'GET',
    RC4_PATH: '/admin/v2/audit',
  }));
  assert.equal(audit.first.status, 200, JSON.stringify(audit.first.json));
  assert.ok(audit.first.json.total >= 1);
  assert.equal(audit.first.json.items.some((row) => row.action === 'video.moderate' && row.entityId === 'vid-mod'), true);
});

test('otp is consumed once across two processes and locks after failed attempts', { skip: !live }, async () => {
  await resetDomain();
  const countries = require('../../countries');
  const phone = countries.normalizePhone('0551112233', 'SA');
  const expiredPhone = countries.normalizePhone('0551112244', 'SA');
  const lockedPhone = countries.normalizePhone('0551112255', 'SA');
  await withDomain(async (domain) => {
    await domain.saveOtp(phone, '654321', 5 * 60 * 1000);
    await domain.saveOtp(expiredPhone, '111111', 1);
    await domain.saveOtp(lockedPhone, '222222', 5 * 60 * 1000);
  });
  const gate = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(gate, 0, 0, 30);
  const expired = parseChild(await spawnNode({
    RC4_METHOD: 'POST',
    RC4_PATH: '/auth/otp/verify',
    RC4_BODY: JSON.stringify({ phone: '0551112244', countryCode: 'SA', code: '111111' }),
  }));
  assert.equal(expired.first.status, 401, JSON.stringify(expired.first.json));
  const first = parseChild(await spawnNode({
    RC4_METHOD: 'POST',
    RC4_PATH: '/auth/otp/verify',
    RC4_BODY: JSON.stringify({ phone: '0551112233', countryCode: 'SA', code: '654321' }),
  }));
  assert.equal(first.first.status, 200, JSON.stringify(first.first.json));
  const reuse = parseChild(await spawnNode({
    RC4_METHOD: 'POST',
    RC4_PATH: '/auth/otp/verify',
    RC4_BODY: JSON.stringify({ phone: '0551112233', countryCode: 'SA', code: '654321' }),
  }));
  assert.equal(reuse.first.status, 401, JSON.stringify(reuse.first.json));
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const wrong = parseChild(await spawnNode({
      RC4_METHOD: 'POST',
      RC4_PATH: '/auth/otp/verify',
      RC4_BODY: JSON.stringify({ phone: '0551112255', countryCode: 'SA', code: '000000' }),
    }));
    assert.equal(wrong.first.status, 401, JSON.stringify(wrong.first.json));
  }
  const locked = parseChild(await spawnNode({
    RC4_METHOD: 'POST',
    RC4_PATH: '/auth/otp/verify',
    RC4_BODY: JSON.stringify({ phone: '0551112255', countryCode: 'SA', code: '222222' }),
  }));
  assert.equal(locked.first.status, 429, JSON.stringify(locked.first.json));
  assert.equal(locked.first.json.code, 'OTP_VERIFY_LOCKED');
  assert.notEqual(first.pid, reuse.pid);
});
