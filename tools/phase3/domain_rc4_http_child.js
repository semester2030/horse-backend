'use strict';

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createApp } = require('../../index.js');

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
        try { json = JSON.parse(text); } catch (_) { json = text || null; }
        resolve({ status: res.statusCode, json });
      });
    });
    req.on('error', reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

async function main() {
  const url = process.env.COMMERCE_TEST_DATABASE_URL;
  const runtime = createApp({
    dataDir: process.env.RC11_DATA_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-rc4-')),
    loadFromDisk: process.env.RC11_JSON === '1' || process.env.RC13_MIXED === '1',
    rebuildGeo: false,
    persistGeo: false,
    seedAdmin: false,
    enableMdns: false,
    domainDatabaseUrl: process.env.RC11_JSON === '1' || process.env.RC11_NO_DOMAIN === '1' ? undefined : url,
    identityDatabaseUrl: process.env.RC10_IDENTITY === '1' ? url : undefined,
    commerceDatabaseUrl: process.env.RC5_COMMERCE === '1' ? url : undefined,
    domainFault: process.env.DOMAIN_FAULT || null,
    beforePersist() {
      const file = process.env.RC13_PERSIST_FILE;
      if (!file) return;
      let text = '';
      try { text = fs.readFileSync(file, 'utf8'); } catch (_) { return; }
      if (String(text).trim() === 'fail') {
        const err = new Error('forced persist failure');
        err.code = 'STORE_PERSIST_FAILED';
        throw err;
      }
    },
  });
  const userId = process.env.RC4_USER || 'rc4-user';
  if (process.env.RC11_KEEP_USER !== '1' || !runtime.store.users.get(userId)) {
  runtime.store.users.set(userId, {
    id: userId,
    name: userId,
    accountRole: process.env.RC4_ROLE || 'heritage_advertiser',
    verificationStatus: process.env.RC13_USER_STATUS || 'approved',
  });
  }
  runtime.store.accessTokens.set('tok-rc4', { userId });
  if (process.env.RC6_CATALOG === '1') {
    const sellerId = process.env.RC6_SELLER || 'seller-rc6';
    runtime.store.users.set(sellerId, { id: sellerId, name: 'بائع', accountRole: 'feed_merchant', verificationStatus: 'approved' });
    runtime.store.catalogItems.set('item-rc6', {
      id: 'item-rc6', sellerId, category: 'feed', name: 'علف', status: 'active',
    });
  }
  let headers = { authorization: 'Bearer tok-rc4' };
  if (process.env.RC7_ADMIN === '1') {
    runtime.store.adminUsers.set('admin-rc7', {
      id: 'admin-rc7',
      email: 'admin-rc7@nomas.test',
      name: 'مراجع',
      role: 'super_admin',
      active: true,
      permissions: [
        'content:moderate', 'videos:read', 'videos:moderate', 'audit:read',
        'users:read', 'users:verify', 'bookings:read', 'bookings:write',
        'catalog:moderate', 'orders:read', 'orders:write', 'entities:admin',
      ],
    });
    if (process.env.RC7_ADMIN_AUTH === '1') {
      const secret = process.env.ADMIN_JWT_SECRET || process.env.ADMIN_SECRET || '';
      const token = require('../../admin/auth').signToken({ sub: 'admin-rc7' }, secret);
      headers = { authorization: `Bearer ${token}` };
    }
  }
  if (process.env.RC4_IDEMPOTENCY) headers['idempotency-key'] = process.env.RC4_IDEMPOTENCY;
  if (process.env.RC12_START_SERVER === '1') {
    process.env.ENABLE_AUCTIONS = 'false';
    const { startServer } = require('../../src/bootstrap/startServer');
    runtime.PORT = 0;
    runtime.HOST = '127.0.0.1';
    const applyControl = () => {
      if (!process.env.RC12_CONTROL) return;
      let text = '';
      try { text = fs.readFileSync(process.env.RC12_CONTROL, 'utf8'); } catch (_) { text = ''; }
      if (runtime.domainStore) {
        if (text.startsWith('only:')) runtime.domainStore.setFault({ only: text.slice(5).trim() });
        else if (text.trim() === 'commit') runtime.domainStore.setFault('commit');
        else runtime.domainStore.setFault(null);
      }
      if (runtime.identityStore) {
        runtime.identityStore.setFault(text.trim() === 'mark-fail' ? 'mark-deliver-fail' : null);
      }
    };
    applyControl();
    if (process.env.RC12_CONTROL) {
      const timer = setInterval(applyControl, 40);
      if (typeof timer.unref === 'function') timer.unref();
    }
    const handle = startServer(runtime);
    const listening = await handle.whenListening;
    console.log(JSON.stringify({ pid: process.pid, port: listening.port, ready: true }));
    await new Promise((resolve) => {
      process.once('SIGTERM', resolve);
      process.once('SIGINT', resolve);
    });
    await handle.shutdown();
    return;
  }
  const server = http.createServer(runtime.app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  if (process.env.RC11_DRAIN === '1') {
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  const drain = process.env.RC11_DRAIN === '1' && runtime.deliverIdentityNotices
    ? await runtime.deliverIdentityNotices()
    : null;
  if (process.env.RC5_FAULT_AFTER_READY === '1' && runtime.domainStore) {
    await request(server.address().port, 'GET', '/health', null, {});
    runtime.domainStore.setFault('commit');
  }
  const first = await request(
    server.address().port,
    process.env.RC4_METHOD || 'GET',
    process.env.RC4_PATH || '/services',
    process.env.RC4_BODY ? JSON.parse(process.env.RC4_BODY) : null,
    headers,
  );
  if (runtime.domainStore && (process.env.DOMAIN_FAULT || process.env.RC5_FAULT_AFTER_READY === '1')) {
    runtime.domainStore.setFault(null);
  }
  const second = process.env.RC4_SECOND_PATH
    ? await request(
      server.address().port,
      process.env.RC4_SECOND_METHOD || process.env.RC4_METHOD || 'GET',
      process.env.RC4_SECOND_PATH,
      process.env.RC4_SECOND_BODY ? JSON.parse(process.env.RC4_SECOND_BODY) : null,
      headers,
    )
    : null;
  console.log(JSON.stringify({ pid: process.pid, first, second, drain }));
  await new Promise((resolve) => server.close(resolve));
  await runtime.closeCommerce();
}

main().catch((err) => {
  console.error(err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
