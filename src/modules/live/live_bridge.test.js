'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../../../index.js');

function listen(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

function request(server, { method, path: route, token, body }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port: server.address().port,
        method,
        path: route,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          'content-type': 'application/json',
          'content-length': payload ? Buffer.byteLength(payload) : 0,
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : null;
          } catch {
            json = raw;
          }
          resolve({ status: res.statusCode, json, raw });
        });
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function startMockFederation({ secret, users, scope = {} }) {
  const calls = [];
  const server = http.createServer((req, res) => {
    calls.push(`${req.method} ${new URL(req.url, 'http://127.0.0.1').pathname}`);
    const url = new URL(req.url, 'http://127.0.0.1');
    const provided = String(req.headers['x-nomas-federation-secret'] || '');
    const send = (status, body) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (provided !== secret) {
      send(403, { code: 'FEDERATION_FORBIDDEN' });
      return;
    }
    if (req.method === 'GET' && url.pathname === '/api/v1/federation/nomas/status') {
      const user = users[url.searchParams.get('nomasUserId')] || {
        enabled: false,
        canPublish: false,
        role: null,
      };
      send(200, user);
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/federation/nomas/session') {
      let raw = '';
      req.on('data', (chunk) => {
        raw += chunk;
      });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        const user = users[body.nomasUserId];
        if (!user?.enabled) {
          send(403, { code: 'NOMAS_LIVE_FORBIDDEN', message: 'الحساب غير مربوط' });
          return;
        }
        send(200, {
          accessToken: 'live-access',
          refreshToken: `live-refresh-${body.nomasUserId}`,
          expiresIn: 900,
          tokenType: 'Bearer',
          tenantId: scope.tenantId || 'tenant-private',
          applicationId: 'app-private',
          streamId: 'stream-private',
          userId: 'live-user',
          canPublish: user.canPublish === true,
          role: user.role,
        });
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/federation/nomas/refresh') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = raw ? JSON.parse(raw) : {};
        const user = users[body.nomasUserId];
        if (!user?.enabled) return send(403, { code: 'NOMAS_LIVE_FORBIDDEN' });
        send(200, {
          accessToken: 'live-access-2', refreshToken: `live-refresh-${body.nomasUserId}`, expiresIn: 900, tokenType: 'Bearer',
          tenantId: scope.tenantId || 'tenant-private', applicationId: 'app-private', streamId: 'stream-private',
          userId: 'live-user', canPublish: user.canPublish === true, role: user.role,
        });
      });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/api/v1/federation/nomas/logout') {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => { server.logoutBodies.push(raw ? JSON.parse(raw) : {}); send(200, { ok: true }); });
      return;
    }
    send(404, { code: 'NOT_FOUND' });
  });
  server.calls = calls;
  server.logoutBodies = [];
  return listen(server).then(() => server);
}

async function register(server, email) {
  const created = await request(server, {
    method: 'POST',
    path: '/auth/register',
    body: { email, password: 'trial-pass-10a', name: 'حساب اختبار' },
  });
  assert.equal(created.status, 201);
  return { token: created.json.idToken, userId: created.json.user?.id || created.json.userId };
}

describe('NOMAS live bridge disabled', () => {
  const original = { ...process.env };
  let runtime;
  let server;
  let token;

  before(async () => {
    process.env.NOMAS_LIVE_BRIDGE_ENABLED = '0';
    runtime = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-live-off-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      enableMdns: false,
    });
    server = await listen(runtime.app);
    ({ token } = await register(server, 'trial-viewer@nomas.test'));
  });

  after(async () => {
    process.env = original;
    await new Promise((resolve) => server.close(resolve));
    if (runtime.closeCommerce) await runtime.closeCommerce();
  });

  it('keeps NOMAS login reachable when the live bridge is disabled', async () => {
    const me = await request(server, { method: 'GET', path: '/auth/me', token });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, 'trial-viewer@nomas.test');
  });

  it('returns disabled status without contacting a live origin', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status', token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.canPublish, false);
    assert.equal(status.json.reason, 'BRIDGE_DISABLED');
  });

  it('refuses session minting while the bridge is off', async () => {
    const session = await request(server, { method: 'POST', path: '/live/session', token, body: {} });
    assert.equal(session.status, 403);
    assert.equal(session.json.code, 'LIVE_DISABLED');
  });

  it('rejects live status without a NOMAS session', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status' });
    assert.equal(status.status, 401);
  });

  it('keeps unknown routes as missing, distinct from a disabled bridge', async () => {
    const missing = await request(server, { method: 'GET', path: '/live/missing-route', token });
    assert.equal(missing.status, 404);
  });
});

describe('NOMAS live bridge enabled with mock federation', () => {
  const original = { ...process.env };
  let runtime;
  let server;
  let federation;
  let publisher;
  let viewer;
  let stranger;

  before(async () => {
    federation = await startMockFederation({
      secret: 'test-federation-secret',
      users: {},
    });
    process.env.NOMAS_LIVE_BRIDGE_ENABLED = '1';
    process.env.LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP = '1';
    process.env.LIVE_PLATFORM_API_ORIGIN = `http://127.0.0.1:${federation.address().port}`;
    process.env.LIVE_PUBLIC_API_ORIGIN = 'https://live-public.example';
    process.env.LIVE_PUBLIC_HLS_ORIGIN = 'https://live-public.example';
    process.env.LIVE_PUBLIC_RTMPS_ORIGIN = 'rtmps://live-public.example:1936';
    process.env.NOMAS_LIVE_BRIDGE_SECRET = 'test-federation-secret';
    runtime = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-live-on-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      enableMdns: false,
    });
    server = await listen(runtime.app);
    publisher = await register(server, 'publisher-live@nomas.test');
    viewer = await register(server, 'viewer-live@nomas.test');
    stranger = await register(server, 'stranger-live@nomas.test');
    federation.close();
    federation = await startMockFederation({
      secret: 'test-federation-secret',
      users: {
        [publisher.userId]: {
          enabled: true,
          canPublish: true,
          role: 'PUBLISHER',
          streamId: 'stream-private',
          applicationId: 'app-private',
          tenantId: 'tenant-private',
        },
        [viewer.userId]: {
          enabled: true,
          canPublish: false,
          role: 'VIEWER',
          streamId: 'stream-private',
          applicationId: 'app-private',
          tenantId: 'tenant-private',
        },
      },
    });
    process.env.LIVE_PLATFORM_API_ORIGIN = `http://127.0.0.1:${federation.address().port}`;
    process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID = publisher.userId;
    process.env.NOMAS_LIVE_PRIVATE_SCOPE = JSON.stringify({
      tenantId: 'tenant-private', applicationId: 'app-private', streamId: 'stream-private',
    });
  });

  after(async () => {
    process.env = original;
    await new Promise((resolve) => server.close(resolve));
    await new Promise((resolve) => federation.close(resolve));
    if (runtime.closeCommerce) await runtime.closeCommerce();
  });

  it('lets the mapped publisher read canPublish and mint a short session', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, true);
    assert.equal(status.json.canPublish, true);
    assert.equal(status.json.role, 'PUBLISHER');
    const session = await request(server, {
      method: 'POST',
      path: '/live/session',
      token: publisher.token,
      body: {},
    });
    assert.equal(session.status, 200);
    assert.equal(session.json.canPublish, true);
    assert.equal(session.json.apiOrigin, 'https://live-public.example');
    assert.notEqual(session.json.apiOrigin, process.env.LIVE_PLATFORM_API_ORIGIN);
    assert.equal(session.json.nomasUserId, publisher.userId);
  });

  it('blocks another account even if the platform maps it as a viewer', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status', token: viewer.token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.canPublish, false);
    assert.equal(status.json.reason, 'LIVE_NOT_ALLOWED');
    const session = await request(server, { method: 'POST', path: '/live/session', token: viewer.token, body: {} });
    assert.equal(session.status, 403);
    assert.equal(session.json.accessToken, undefined);
  });

  it('lets the single publisher hold a publish and a self-view session at the same time', async () => {
    const a = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    const b = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    for (const s of [a, b]) {
      assert.equal(s.status, 200);
      assert.equal(s.json.role, 'PUBLISHER');
      assert.equal(s.json.canPublish, true);
      assert.equal(s.json.nomasUserId, publisher.userId);
    }
  });

  it('rejects guest session minting', async () => {
    const session = await request(server, { method: 'POST', path: '/live/session', body: {} });
    assert.equal(session.status, 401);
  });

  it('blocks an unmapped authenticated user from publishing by direct request', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status', token: stranger.token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.canPublish, false);
    assert.equal(status.json.reason, 'LIVE_NOT_ALLOWED');
    assert.equal(status.json.streamId, undefined);
    const before = federation.calls.length;
    const session = await request(server, {
      method: 'POST',
      path: '/live/session',
      token: stranger.token,
      body: {},
    });
    assert.equal(session.status, 403);
    assert.equal(session.json.code, 'LIVE_NOT_ALLOWED');
    // A stranger never reaches the platform at all.
    assert.equal(federation.calls.length, before);
  });

  it('denies everyone when private config is missing or has an extra account, fail closed', async () => {
    const saved = process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID;
    delete process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID;
    const status = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.reason, 'LIVE_NOT_ALLOWED');
    const session = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    assert.equal(session.status, 403);
    process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID = saved;
    // A leftover multi-account variable invalidates the single-publisher config.
    process.env.NOMAS_LIVE_PRIVATE_ACCOUNTS = JSON.stringify({ [publisher.userId]: 'PUBLISHER', [viewer.userId]: 'VIEWER' });
    const extra = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(extra.json.enabled, false);
    delete process.env.NOMAS_LIVE_PRIVATE_ACCOUNTS;
    // Comma-separated or malformed ids are rejected.
    process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID = `${publisher.userId},${viewer.userId}`;
    const multi = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(multi.json.enabled, false);
    process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID = saved;
    const ok = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(ok.json.enabled, true);
  });

  it('denies when the platform role or channel scope differs from the configured one', async () => {
    const saved = process.env.NOMAS_LIVE_PRIVATE_SCOPE;
    process.env.NOMAS_LIVE_PRIVATE_SCOPE = JSON.stringify({ tenantId: 'other-tenant', applicationId: 'app-private', streamId: 'stream-private' });
    const status = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.reason, 'LIVE_SCOPE_DENIED');
    const session = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    assert.equal(session.status, 403);
    assert.equal(session.json.accessToken, undefined);
    process.env.NOMAS_LIVE_PRIVATE_SCOPE = saved;
    // Client-supplied identity, role, scope are ignored.
    const spoof = await request(server, {
      method: 'POST', path: '/live/session', token: viewer.token,
      body: { nomasUserId: publisher.userId, role: 'PUBLISHER', tenantId: 'x', streamId: 'y' },
    });
    assert.equal(spoof.status, 403);
    assert.equal(spoof.json.accessToken, undefined);
  });

  it('denies the publisher if the platform answers with a non-publisher role', async () => {
    const savedOrigin = process.env.LIVE_PLATFORM_API_ORIGIN;
    const demoted = await startMockFederation({
      secret: 'test-federation-secret',
      users: { [publisher.userId]: { enabled: true, canPublish: false, role: 'VIEWER', streamId: 'stream-private', applicationId: 'app-private', tenantId: 'tenant-private' } },
    });
    process.env.LIVE_PLATFORM_API_ORIGIN = `http://127.0.0.1:${demoted.address().port}`;
    const status = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.reason, 'LIVE_SCOPE_DENIED');
    const session = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    assert.equal(session.status, 403);
    assert.equal(session.json.accessToken, undefined);
    process.env.LIVE_PLATFORM_API_ORIGIN = savedOrigin;
    await new Promise((resolve) => demoted.close(resolve));
  });

  it('refresh works for the owner and is denied for a stranger or another owner token', async () => {
    const pubSession = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    const ok = await request(server, { method: 'POST', path: '/live/refresh', token: publisher.token, body: { refreshToken: pubSession.json.refreshToken } });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.canPublish, true);
    const crossed = await request(server, { method: 'POST', path: '/live/refresh', token: viewer.token, body: { refreshToken: pubSession.json.refreshToken } });
    assert.equal(crossed.status, 403);
    const stranger2 = await request(server, { method: 'POST', path: '/live/refresh', token: stranger.token, body: { refreshToken: pubSession.json.refreshToken } });
    assert.equal(stranger2.status, 403);
  });

  it('logout revokes only the callers own token and ignores a client liveUserId', async () => {
    const pubSession = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    const rt = pubSession.json.refreshToken;
    federation.logoutBodies.length = 0;
    const other = await request(server, { method: 'POST', path: '/live/logout', token: viewer.token, body: { refreshToken: rt, liveUserId: 'live-user' } });
    assert.equal(other.status, 200);
    assert.equal(federation.logoutBodies.length, 0);
    const own = await request(server, { method: 'POST', path: '/live/logout', token: publisher.token, body: { refreshToken: rt, liveUserId: 'victim-live-user' } });
    assert.equal(own.status, 200);
    assert.deepEqual(federation.logoutBodies, [{ refreshToken: rt }]);
    const guest = await request(server, { method: 'POST', path: '/live/logout', body: { refreshToken: rt } });
    assert.equal(guest.status, 401);
  });

  it('fails closed when only the internal federation secret exists and the bridge secret is missing', async () => {
    const savedBridge = process.env.NOMAS_LIVE_BRIDGE_SECRET;
    delete process.env.NOMAS_LIVE_BRIDGE_SECRET;
    process.env.NOMAS_LIVE_FEDERATION_SECRET = 'test-federation-secret';
    const before = federation.calls.length;
    const status = await request(server, { method: 'GET', path: '/live/status', token: publisher.token });
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.unavailable, true);
    const session = await request(server, { method: 'POST', path: '/live/session', token: publisher.token, body: {} });
    assert.equal(session.status, 503);
    assert.equal(federation.calls.length, before);
    delete process.env.NOMAS_LIVE_FEDERATION_SECRET;
    process.env.NOMAS_LIVE_BRIDGE_SECRET = savedBridge;
  });
});

describe('NOMAS live bridge when the platform is down', () => {
  const original = { ...process.env };
  let runtime;
  let server;
  let token;

  before(async () => {
    process.env.NOMAS_LIVE_BRIDGE_ENABLED = '1';
    process.env.LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP = '1';
    process.env.LIVE_PLATFORM_API_ORIGIN = 'http://127.0.0.1:1';
    process.env.NOMAS_LIVE_BRIDGE_SECRET = 'test-federation-secret';
    runtime = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-live-down-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      enableMdns: false,
    });
    server = await listen(runtime.app);
    const first = await register(server, 'down-live@nomas.test');
    token = first.token;
    process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID = first.userId;
    process.env.NOMAS_LIVE_PRIVATE_SCOPE = JSON.stringify({ tenantId: 't', applicationId: 'a', streamId: 's' });
  });

  after(async () => {
    process.env = original;
    await new Promise((resolve) => server.close(resolve));
    if (runtime.closeCommerce) await runtime.closeCommerce();
  });

  it('marks live status unavailable without breaking login or video listing', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status', token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.unavailable, true);
    assert.equal(status.json.reason, 'FEDERATION_UNAVAILABLE');
    const me = await request(server, { method: 'GET', path: '/auth/me', token });
    assert.equal(me.status, 200);
    const videos = await request(server, { method: 'GET', path: '/videos' });
    assert.equal(videos.status, 200);
    const session = await request(server, { method: 'POST', path: '/live/session', token, body: {} });
    assert.equal(session.status, 503);
    assert.equal(session.json.code, 'LIVE_UNAVAILABLE');
  });
});

describe('NOMAS live bridge HTTPS origin requirements', () => {
  const original = { ...process.env };
  let runtime;
  let server;
  let token;

  before(async () => {
    process.env.NOMAS_LIVE_BRIDGE_ENABLED = '1';
    process.env.LIVE_PLATFORM_API_ORIGIN = 'https://127.0.0.1:9';
    process.env.NOMAS_LIVE_BRIDGE_SECRET = 'test-bridge-secret';
    delete process.env.LIVE_MTLS_CA_FILE;
    delete process.env.LIVE_MTLS_CERT_FILE;
    delete process.env.LIVE_MTLS_KEY_FILE;
    runtime = createApp({
      dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-live-https-')),
      loadFromDisk: false,
      rebuildGeo: false,
      persistGeo: false,
      seedAdmin: false,
      enableMdns: false,
    });
    server = await listen(runtime.app);
    const first = await register(server, 'https-live@nomas.test');
    token = first.token;
    process.env.NOMAS_LIVE_PRIVATE_PUBLISHER_ID = first.userId;
    process.env.NOMAS_LIVE_PRIVATE_SCOPE = JSON.stringify({ tenantId: 't', applicationId: 'a', streamId: 's' });
  });

  after(async () => {
    process.env = original;
    await new Promise((resolve) => server.close(resolve));
    if (runtime.closeCommerce) await runtime.closeCommerce();
  });

  it('fails closed when an HTTPS federation origin has no client certificate files', async () => {
    const status = await request(server, { method: 'GET', path: '/live/status', token });
    assert.equal(status.status, 200);
    assert.equal(status.json.unavailable, true);
    assert.equal(status.json.reason, 'FEDERATION_UNAVAILABLE');
    const session = await request(server, { method: 'POST', path: '/live/session', token, body: {} });
    assert.equal(session.status, 503);
    assert.equal(session.json.code, 'LIVE_UNAVAILABLE');
  });
});
