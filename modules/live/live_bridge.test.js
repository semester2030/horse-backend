'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { spawn, execFileSync } = require('node:child_process');
const { liveFetch, bridgeEnabled } = require('./live_bridge');

const ROOT = path.join(__dirname, '..', '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close((err) => (err ? reject(err) : resolve(port)));
    });
    server.on('error', reject);
  });
}

function request(port, { method, path: route, token, body }) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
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

async function waitForHealth(port, child, timeoutMs = 20000) {
  const started = Date.now();
  let last = '';
  while (Date.now() - started < timeoutMs) {
    if (child.exitCode != null) {
      throw new Error(`staging server exited ${child.exitCode}: ${last}`);
    }
    try {
      const res = await request(port, { method: 'GET', path: '/health' });
      if (res.status === 200) return;
      last = `health ${res.status}`;
    } catch (err) {
      last = err.message;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`staging server did not become healthy: ${last}`);
}

async function startStaging(extraEnv) {
  const port = await freePort();
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-staging-live-'));
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DATA_DIR: dataDir,
    NODE_ENV: 'development',
    ENABLE_AUCTIONS: 'false',
    ENABLE_HARAJ: 'false',
    ...extraEnv,
  };
  const child = spawn(process.execPath, ['index.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString('utf8');
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString('utf8');
  });
  try {
    await waitForHealth(port, child);
  } catch (err) {
    child.kill('SIGTERM');
    err.message += `\n${logs.slice(-1500)}`;
    throw err;
  }
  return {
    port,
    dataDir,
    child,
    async stop() {
      if (child.exitCode == null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
      }
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function startMockFederation({ secret, users, hits, port = 0 }) {
  const server = http.createServer((req, res) => {
    hits.count += 1;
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
          refreshToken: 'live-refresh',
          expiresIn: 900,
          tokenType: 'Bearer',
          tenantId: 'tenant-private',
          applicationId: 'app-private',
          streamId: 'stream-private',
          userId: 'live-user',
          canPublish: user.canPublish === true,
          role: user.role,
        });
      });
      return;
    }
    send(404, { code: 'NOT_FOUND' });
  });
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}

async function register(port, email) {
  const created = await request(port, {
    method: 'POST',
    path: '/auth/register',
    body: { email, password: 'trial-pass-10a', name: 'حساب اختبار' },
  });
  assert.equal(created.status, 201);
  return { token: created.json.idToken, userId: created.json.userId || created.json.localId };
}

describe('staging bridge flag defaults', () => {
  const original = { ...process.env };
  after(() => {
    process.env = original;
  });

  it('treats a missing enable flag as disabled', () => {
    delete process.env.NOMAS_LIVE_BRIDGE_ENABLED;
    assert.equal(bridgeEnabled(), false);
  });

  it('treats flag 0 as disabled', () => {
    process.env.NOMAS_LIVE_BRIDGE_ENABLED = '0';
    assert.equal(bridgeEnabled(), false);
  });
});

describe('NOMAS live bridge disabled on staging index.js', () => {
  const hits = { count: 0 };
  let federation;
  let runtime;
  let token;

  before(async () => {
    federation = await startMockFederation({
      secret: 'test-federation-secret',
      users: {},
      hits,
    });
    runtime = await startStaging({
      NOMAS_LIVE_BRIDGE_ENABLED: '0',
      LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP: '1',
      LIVE_PLATFORM_API_ORIGIN: `http://127.0.0.1:${federation.address().port}`,
      NOMAS_LIVE_BRIDGE_SECRET: 'test-federation-secret',
    });
    ({ token } = await register(runtime.port, 'trial-viewer@nomas.test'));
  });

  after(async () => {
    if (runtime) await runtime.stop();
    if (federation) await new Promise((resolve) => federation.close(resolve));
  });

  it('keeps NOMAS login reachable when the live bridge is disabled', async () => {
    const me = await request(runtime.port, { method: 'GET', path: '/auth/me', token });
    assert.equal(me.status, 200);
    assert.equal(me.json.user.email, 'trial-viewer@nomas.test');
  });

  it('returns disabled status without contacting a live origin', async () => {
    const before = hits.count;
    const status = await request(runtime.port, { method: 'GET', path: '/live/status', token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.canPublish, false);
    assert.equal(status.json.reason, 'BRIDGE_DISABLED');
    assert.equal(hits.count, before);
  });

  it('refuses session minting while the bridge is off', async () => {
    const session = await request(runtime.port, {
      method: 'POST',
      path: '/live/session',
      token,
      body: {},
    });
    assert.equal(session.status, 403);
    assert.equal(session.json.code, 'LIVE_DISABLED');
    assert.equal(hits.count, 0);
  });

  it('rejects live status without a NOMAS session', async () => {
    const status = await request(runtime.port, { method: 'GET', path: '/live/status' });
    assert.equal(status.status, 401);
  });

  it('keeps video listing reachable while the bridge is off', async () => {
    const videos = await request(runtime.port, { method: 'GET', path: '/videos' });
    assert.equal(videos.status, 200);
  });

  it('keeps unknown routes as missing, distinct from a disabled bridge', async () => {
    const missing = await request(runtime.port, {
      method: 'GET',
      path: '/live/missing-route',
      token,
    });
    assert.equal(missing.status, 404);
  });

  it('does not expose federation control or revoke on the NOMAS staging app', async () => {
    const control = await request(runtime.port, {
      method: 'POST',
      path: '/api/v1/federation/nomas/control',
      token,
      body: { enabled: true },
    });
    const revoke = await request(runtime.port, {
      method: 'POST',
      path: '/api/v1/federation/nomas/revoke',
      token,
      body: { nomasUserId: 'x' },
    });
    assert.equal(control.status, 404);
    assert.equal(revoke.status, 404);
  });
});

describe('NOMAS live bridge missing flag on staging index.js', () => {
  const hits = { count: 0 };
  let federation;
  let runtime;
  let token;

  before(async () => {
    federation = await startMockFederation({
      secret: 'test-federation-secret',
      users: {},
      hits,
    });
    runtime = await startStaging({
      NOMAS_LIVE_BRIDGE_ENABLED: '',
      LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP: '1',
      LIVE_PLATFORM_API_ORIGIN: `http://127.0.0.1:${federation.address().port}`,
      NOMAS_LIVE_BRIDGE_SECRET: 'test-federation-secret',
    });
    ({ token } = await register(runtime.port, 'missing-flag@nomas.test'));
  });

  after(async () => {
    if (runtime) await runtime.stop();
    if (federation) await new Promise((resolve) => federation.close(resolve));
  });

  it('keeps the bridge disabled when the flag is absent', async () => {
    const status = await request(runtime.port, { method: 'GET', path: '/live/status', token });
    assert.equal(status.status, 200);
    assert.equal(status.json.reason, 'BRIDGE_DISABLED');
    assert.equal(hits.count, 0);
  });
});

describe('NOMAS live bridge enabled with mock federation', () => {
  let runtime;
  let federation;
  let publisher;
  let viewer;
  let stranger;
  const hits = { count: 0 };

  before(async () => {
    federation = await startMockFederation({
      secret: 'test-federation-secret',
      users: {},
      hits,
    });
    const federationPort = federation.address().port;
    runtime = await startStaging({
      NOMAS_LIVE_BRIDGE_ENABLED: '1',
      LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP: '1',
      LIVE_PLATFORM_API_ORIGIN: `http://127.0.0.1:${federationPort}`,
      LIVE_PUBLIC_API_ORIGIN: 'https://live-public.example',
      LIVE_PUBLIC_HLS_ORIGIN: 'https://live-public.example',
      LIVE_PUBLIC_RTMPS_ORIGIN: 'rtmps://live-public.example:1936',
      NOMAS_LIVE_BRIDGE_SECRET: 'test-federation-secret',
    });
    publisher = await register(runtime.port, 'publisher-live@nomas.test');
    viewer = await register(runtime.port, 'viewer-live@nomas.test');
    stranger = await register(runtime.port, 'stranger-live@nomas.test');
    await new Promise((resolve) => federation.close(resolve));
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
      hits,
      port: federationPort,
    });
  });

  after(async () => {
    if (runtime) await runtime.stop();
    if (federation) await new Promise((resolve) => federation.close(resolve));
  });

  it('lets the mapped publisher read canPublish and mint a short session', async () => {
    const status = await request(runtime.port, {
      method: 'GET',
      path: '/live/status',
      token: publisher.token,
    });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, true);
    assert.equal(status.json.canPublish, true);
    const session = await request(runtime.port, {
      method: 'POST',
      path: '/live/session',
      token: publisher.token,
      body: {},
    });
    assert.equal(session.status, 200);
    assert.equal(session.json.canPublish, true);
    assert.equal(session.json.apiOrigin, 'https://live-public.example');
    assert.notEqual(session.json.apiOrigin, `http://127.0.0.1:${federation.address().port}`);
  });

  it('blocks an authenticated viewer from publishing by direct session request', async () => {
    const session = await request(runtime.port, {
      method: 'POST',
      path: '/live/session',
      token: viewer.token,
      body: {},
    });
    assert.equal(session.status, 200);
    assert.equal(session.json.canPublish, false);
  });

  it('rejects guest session minting', async () => {
    const session = await request(runtime.port, { method: 'POST', path: '/live/session', body: {} });
    assert.equal(session.status, 401);
  });

  it('blocks an unmapped authenticated user from publishing by direct request', async () => {
    const session = await request(runtime.port, {
      method: 'POST',
      path: '/live/session',
      token: stranger.token,
      body: {},
    });
    assert.equal(session.status, 403);
  });
});

describe('NOMAS live bridge when the platform is down', () => {
  let runtime;
  let token;

  before(async () => {
    runtime = await startStaging({
      NOMAS_LIVE_BRIDGE_ENABLED: '1',
      LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP: '1',
      LIVE_PLATFORM_API_ORIGIN: 'http://127.0.0.1:1',
      NOMAS_LIVE_BRIDGE_SECRET: 'test-federation-secret',
    });
    ({ token } = await register(runtime.port, 'down-live@nomas.test'));
  });

  after(async () => {
    if (runtime) await runtime.stop();
  });

  it('marks live status unavailable without breaking login or video listing', async () => {
    const status = await request(runtime.port, { method: 'GET', path: '/live/status', token });
    assert.equal(status.status, 200);
    assert.equal(status.json.enabled, false);
    assert.equal(status.json.unavailable, true);
    const me = await request(runtime.port, { method: 'GET', path: '/auth/me', token });
    assert.equal(me.status, 200);
    const videos = await request(runtime.port, { method: 'GET', path: '/videos' });
    assert.equal(videos.status, 200);
  });
});

describe('NOMAS live bridge HTTPS and mTLS negatives', () => {
  const original = { ...process.env };
  let certDir;
  let server;
  let port;

  before(async () => {
    certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nomas-staging-mtls-'));
    execFileSync('sh', [path.join(__dirname, 'gen-temp-certs.sh'), certDir], { stdio: 'ignore' });
    const tls = {
      key: fs.readFileSync(path.join(certDir, 'gateway.key')),
      cert: fs.readFileSync(path.join(certDir, 'gateway.crt')),
      ca: fs.readFileSync(path.join(certDir, 'client-ca.crt')),
      requestCert: true,
      rejectUnauthorized: true,
    };
    server = https.createServer(tls, (req, res) => {
      const secret = String(req.headers['x-nomas-federation-secret'] || '');
      if (!req.client.authorized) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'CLIENT_CERT_REQUIRED' }));
        return;
      }
      if (secret !== 'test-bridge-secret') {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'FEDERATION_FORBIDDEN' }));
        return;
      }
      if (req.url.startsWith('/api/v1/federation/nomas/control') || req.url.startsWith('/api/v1/federation/nomas/revoke')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ code: 'FEDERATION_ROUTE_DENIED' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ enabled: false, canPublish: false }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });

  after(async () => {
    process.env = original;
    if (server) await new Promise((resolve) => server.close(resolve));
    if (certDir) fs.rmSync(certDir, { recursive: true, force: true });
  });

  function applyTrustedEnv() {
    process.env.LIVE_PLATFORM_API_ORIGIN = `https://127.0.0.1:${port}`;
    process.env.NOMAS_LIVE_BRIDGE_SECRET = 'test-bridge-secret';
    process.env.LIVE_MTLS_CA_FILE = path.join(certDir, 'gateway-ca.crt');
    process.env.LIVE_MTLS_CERT_FILE = path.join(certDir, 'client.crt');
    process.env.LIVE_MTLS_KEY_FILE = path.join(certDir, 'client.key');
    delete process.env.LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP;
    delete process.env.NOMAS_LIVE_FEDERATION_SECRET;
  }

  it('fails closed when an HTTPS federation origin has no client certificate files', async () => {
    process.env.LIVE_PLATFORM_API_ORIGIN = `https://127.0.0.1:${port}`;
    process.env.NOMAS_LIVE_BRIDGE_SECRET = 'test-bridge-secret';
    delete process.env.LIVE_MTLS_CA_FILE;
    delete process.env.LIVE_MTLS_CERT_FILE;
    delete process.env.LIVE_MTLS_KEY_FILE;
    await assert.rejects(() => liveFetch('/api/v1/federation/nomas/status?nomasUserId=nomas-10a-bind-probe'));
  });

  it('accepts a trusted client certificate and dedicated bridge secret', async () => {
    applyTrustedEnv();
    const result = await liveFetch('/api/v1/federation/nomas/status?nomasUserId=nomas-10a-bind-probe');
    assert.equal(result.status, 200);
    assert.equal(result.json.enabled, false);
    assert.equal(result.json.canPublish, false);
  });

  it('rejects an untrusted client certificate', async () => {
    applyTrustedEnv();
    process.env.LIVE_MTLS_CERT_FILE = path.join(certDir, 'untrusted.crt');
    process.env.LIVE_MTLS_KEY_FILE = path.join(certDir, 'untrusted.key');
    await assert.rejects(() => liveFetch('/api/v1/federation/nomas/status?nomasUserId=nomas-10a-bind-probe'));
  });

  it('rejects a wrong bridge secret even with a valid client certificate', async () => {
    applyTrustedEnv();
    process.env.NOMAS_LIVE_BRIDGE_SECRET = 'wrong-bridge-secret';
    const result = await liveFetch('/api/v1/federation/nomas/status?nomasUserId=nomas-10a-bind-probe');
    assert.equal(result.status, 403);
  });

  it('does not let the NOMAS bridge call control or revoke successfully', async () => {
    applyTrustedEnv();
    const control = await liveFetch('/api/v1/federation/nomas/control', {
      method: 'POST',
      body: { enabled: true },
    });
    const revoke = await liveFetch('/api/v1/federation/nomas/revoke', {
      method: 'POST',
      body: { nomasUserId: 'nomas-10a-bind-probe' },
    });
    assert.equal(control.status, 404);
    assert.equal(revoke.status, 404);
  });
});
