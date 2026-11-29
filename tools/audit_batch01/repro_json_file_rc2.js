'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '../..');
process.env.ENABLE_AUCTIONS = 'false';
process.env.ADMIN_JWT_SECRET = 'batch01-admin-jwt';
process.env.ADMIN_SECRET = 'batch01-admin-secret';
process.env.NODE_ENV = 'test';
delete process.env.DATA_DIR;

function request(port, method, urlPath, { body, headers } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: '127.0.0.1', port, method, path: urlPath,
      headers: { ...(payload ? { 'content-type': 'application/json', 'content-length': payload.length } : {}), ...(headers || {}) },
      timeout: 8000,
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
    req.on('timeout', () => req.destroy(new Error('timeout')));
    if (payload) req.write(payload);
    req.end();
  });
}

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-json-file-'));
  const user = {
    id: 'b01-file-user', email: 'b01-file@example.test', phone: '+966500000099',
    password: 'not-used', accountRole: 'heritage_advertiser', verificationStatus: 'pending',
    name: 'ملف', city: 'الرياض', createdAt: '2026-01-01T00:00:00.000Z',
  };
  fs.writeFileSync(path.join(dir, 'store.json'), JSON.stringify({
    users: { 'b01-file-user': user },
    adminUsers: {},
    messages: [],
  }));
  const { createApp } = require(path.join(ROOT, 'index.js'));
  const { signToken } = require(path.join(ROOT, 'admin/auth'));
  const { hashPassword } = require(path.join(ROOT, 'admin/auth'));
  const hashed = hashPassword('Batch01-Admin-Pass');
  let fail = false;
  const runtime = createApp({
    dataDir: dir, loadFromDisk: true, seedAdmin: false, enableMdns: false,
    rebuildGeo: false, persistGeo: false,
    beforePersist() {
      if (!fail) return;
      const err = new Error('forced');
      err.code = 'STORE_PERSIST_FAILED';
      throw err;
    },
  });
  runtime.store.adminUsers.set('b01-super', {
    id: 'b01-super', email: 'b01-super@example.test', role: 'super_admin',
    passwordHash: hashed.hash, passwordSalt: hashed.salt, active: true,
  });
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const token = signToken({ sub: 'b01-super', role: 'super_admin' }, process.env.ADMIN_JWT_SECRET);
    fail = true;
    const headers = { authorization: `Bearer ${token}`, 'idempotency-key': 'b01-file-key' };
    const first = await request(port, 'POST', '/admin/v2/users/b01-file-user/verify', {
      body: { action: 'approve', note: 'قبول' }, headers,
    });
    const live = runtime.store.users.get('b01-file-user');
    const afterFirst = {
      memoryStatus: live && live.verificationStatus,
      diskStatus: JSON.parse(fs.readFileSync(path.join(dir, 'store.json'), 'utf8')).users['b01-file-user'].verificationStatus,
    };
    const second = await request(port, 'POST', '/admin/v2/users/b01-file-user/verify', {
      body: { action: 'approve', note: 'قبول' }, headers,
    });
    const afterSecondReadOfFirstRef = live && live.verificationStatus;
    const result = {
      independentAfterFirst: afterFirst,
      secondStatus: second.status,
      secondReplayed: Boolean(second.json && second.json.replayed),
      liveRefAfterSecond: afterSecondReadOfFirstRef,
      conclusion: afterFirst.memoryStatus === 'pending' && afterFirst.diskStatus === 'pending' && second.status === 503
        ? 'RETRACTED_TEST_ERROR'
        : 'REPRODUCED',
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    if (runtime.closeCommerce) await runtime.closeCommerce().catch(() => {});
  }
}

main().catch((err) => {
  process.stderr.write(`${err && err.stack ? err.stack : err}\n`);
  process.exit(1);
});
