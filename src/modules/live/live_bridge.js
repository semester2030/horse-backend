'use strict';

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const { URL } = require('url');

const DEFAULT_TIMEOUT_MS = 8000;

function env(name) {
  return String(process.env[name] || '').trim();
}

function bridgeEnabled() {
  return env('NOMAS_LIVE_BRIDGE_ENABLED') === '1';
}

function liveOrigin() {
  return env('LIVE_PLATFORM_API_ORIGIN').replace(/\/+$/, '');
}

function publicOrigins() {
  // Public media origins stay separate from the private federation origin.
  return {
    apiOrigin: env('LIVE_PUBLIC_API_ORIGIN'),
    playbackOrigin: env('LIVE_PUBLIC_HLS_ORIGIN'),
    publishOrigin: env('LIVE_PUBLIC_RTMPS_ORIGIN'),
  };
}

function bridgeSecret() {
  // Only the dedicated bridge secret. The platform-internal federation secret must never be a fallback.
  return env('NOMAS_LIVE_BRIDGE_SECRET');
}

const PRIVATE_ROLES = new Set(['PUBLISHER', 'VIEWER']);
const refreshOwners = new Map();

/**
 * Server-only private-trial restriction. Identity comes from the protected NOMAS session
 * (req.authUserId); roles and the channel scope come from server env, never from the client.
 * Any missing/invalid/conflicting config denies everyone (fail closed).
 */
function privateConfig() {
  try {
    const accounts = JSON.parse(env('NOMAS_LIVE_PRIVATE_ACCOUNTS') || 'null');
    const scope = JSON.parse(env('NOMAS_LIVE_PRIVATE_SCOPE') || 'null');
    if (!accounts || typeof accounts !== 'object' || Array.isArray(accounts)) return null;
    if (!scope || !scope.tenantId || !scope.applicationId || !scope.streamId) return null;
    const entries = Object.entries(accounts);
    if (entries.length < 2 || entries.length > 4) return null;
    if (!entries.every(([id, role]) => id && PRIVATE_ROLES.has(role))) return null;
    if (entries.filter(([, role]) => role === 'PUBLISHER').length !== 1) return null;
    return {
      accounts: new Map(entries),
      scope: {
        tenantId: String(scope.tenantId),
        applicationId: String(scope.applicationId),
        streamId: String(scope.streamId),
      },
    };
  } catch {
    return null;
  }
}

function privateRoleFor(userId) {
  const cfg = privateConfig();
  if (!cfg) return null;
  return cfg.accounts.get(String(userId)) || null;
}

function scopeAndRoleMatch(live, role) {
  const cfg = privateConfig();
  if (!cfg || !live) return false;
  return live.tenantId === cfg.scope.tenantId
    && live.applicationId === cfg.scope.applicationId
    && live.streamId === cfg.scope.streamId
    && live.role === role
    && (live.canPublish === true) === (role === 'PUBLISHER');
}

function rememberRefreshOwner(nomasUserId, live) {
  if (live?.refreshToken) {
    refreshOwners.set(crypto.createHash('sha256').update(String(live.refreshToken)).digest('hex'), String(nomasUserId));
    if (refreshOwners.size > 500) refreshOwners.delete(refreshOwners.keys().next().value);
  }
}

function refreshOwnedByOther(nomasUserId, refreshToken) {
  const owner = refreshOwners.get(crypto.createHash('sha256').update(String(refreshToken)).digest('hex'));
  return Boolean(owner) && owner !== String(nomasUserId);
}

function notAllowed(res) {
  return res.status(403).json({ message: 'البث المباشر غير متاح لهذا الحساب', code: 'LIVE_NOT_ALLOWED' });
}

function accountActive(user) {
  if (!user || typeof user !== 'object') return false;
  if (user.disabled === true || user.isDisabled === true || user.status === 'disabled') return false;
  if (user.accountDisabled === true) return false;
  return true;
}

function unavailable(cause) {
  const err = new Error('LIVE_UNAVAILABLE');
  err.status = 503;
  err.code = 'LIVE_UNAVAILABLE';
  if (cause) err.cause = cause;
  return err;
}

function readMtlsMaterial() {
  const caFile = env('LIVE_MTLS_CA_FILE');
  const certFile = env('LIVE_MTLS_CERT_FILE');
  const keyFile = env('LIVE_MTLS_KEY_FILE');
  if (!caFile || !certFile || !keyFile) return null;
  return {
    ca: fs.readFileSync(caFile),
    cert: fs.readFileSync(certFile),
    key: fs.readFileSync(keyFile),
    servername: env('LIVE_MTLS_SERVERNAME') || undefined,
  };
}

function loopbackHttpAllowed(url) {
  if (env('LIVE_BRIDGE_ALLOW_LOOPBACK_HTTP') !== '1') return false;
  return url.hostname === '127.0.0.1' || url.hostname === 'localhost';
}

function parseJsonBody(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

function tlsServername(url, configured) {
  if (configured) return configured;
  if (net.isIP(url.hostname)) return undefined;
  return url.hostname;
}

function requestJson(url, { method, headers, body, timeoutMs, tls: tlsMaterial }) {
  const payload = body ? JSON.stringify(body) : null;
  const lib = url.protocol === 'https:' ? https : http;
  const options = {
    protocol: url.protocol,
    hostname: url.hostname,
    port: url.port || (url.protocol === 'https:' ? 443 : 80),
    path: `${url.pathname}${url.search}`,
    method,
    headers: {
      ...headers,
      ...(payload ? { 'content-length': Buffer.byteLength(payload) } : {}),
    },
    timeout: timeoutMs,
  };
  if (url.protocol === 'https:') {
    options.ca = tlsMaterial.ca;
    options.cert = tlsMaterial.cert;
    options.key = tlsMaterial.key;
    options.rejectUnauthorized = true;
    const servername = tlsServername(url, tlsMaterial.servername);
    if (servername) options.servername = servername;
    options.checkServerIdentity = (hostname, cert) => {
      const expected = servername || hostname;
      return tls.checkServerIdentity(expected, cert);
    };
  }
  return new Promise((resolve, reject) => {
    const req = lib.request(options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('end', () => {
        const status = res.statusCode || 0;
        if (status >= 300 && status < 400) {
          reject(unavailable(new Error('LIVE_REDIRECT_BLOCKED')));
          return;
        }
        resolve({ status, json: parseJsonBody(Buffer.concat(chunks).toString('utf8')) });
      });
    });
    req.on('timeout', () => {
      req.destroy();
      reject(unavailable(new Error('LIVE_TIMEOUT')));
    });
    req.on('error', (err) => reject(unavailable(err)));
    if (payload) req.write(payload);
    req.end();
  });
}

async function liveFetch(path, { method = 'GET', body, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const origin = liveOrigin();
  const secret = bridgeSecret();
  if (!origin || !secret) throw unavailable();
  let url;
  try {
    url = new URL(`${origin}${path}`);
  } catch (err) {
    throw unavailable(err);
  }
  const headers = {
    accept: 'application/json',
    'content-type': 'application/json',
    'x-nomas-federation-secret': secret,
  };
  if (url.protocol === 'https:') {
    const tls = readMtlsMaterial();
    if (!tls) throw unavailable(new Error('LIVE_MTLS_UNCONFIGURED'));
    return requestJson(url, { method, headers, body, timeoutMs, tls });
  }
  if (url.protocol === 'http:' && loopbackHttpAllowed(url)) {
    return requestJson(url, { method, headers, body, timeoutMs, tls: null });
  }
  throw unavailable(new Error('LIVE_ORIGIN_REJECTED'));
}

function mapLiveError(result) {
  const code = result.json?.error?.code || result.json?.code || 'LIVE_DENIED';
  const message = result.json?.error?.message || result.json?.message || 'تعذّر فتح البث المباشر';
  return { status: result.status >= 400 ? result.status : 502, body: { message, code } };
}

function sessionPayload(nomasUserId, live) {
  const origins = publicOrigins();
  return {
    accessToken: live.accessToken,
    refreshToken: live.refreshToken,
    expiresIn: live.expiresIn,
    tokenType: live.tokenType || 'Bearer',
    tenantId: live.tenantId,
    applicationId: live.applicationId,
    streamId: live.streamId,
    userId: live.userId,
    canPublish: live.canPublish === true,
    role: live.role,
    nomasUserId,
    ...origins,
  };
}

async function respondSession(res, nomasUserId, role, live) {
  if (!scopeAndRoleMatch(live, role)) {
    // Platform answer does not match the configured role/scope: never hand out tokens; revoke best-effort.
    if (live?.refreshToken) {
      try { await liveFetch('/api/v1/federation/nomas/logout', { method: 'POST', body: { refreshToken: live.refreshToken } }); } catch { /* ignore */ }
    }
    return res.status(403).json({ message: 'البث المباشر غير متاح لهذا الحساب', code: 'LIVE_SCOPE_DENIED' });
  }
  rememberRefreshOwner(nomasUserId, live);
  return res.json(sessionPayload(String(nomasUserId), live));
}

function registerLiveRoutes(app, { auth, requireSessionUser }) {
  app.get('/live/status', auth, requireSessionUser, async (req, res) => {
    if (!bridgeEnabled()) {
      return res.json({ enabled: false, canPublish: false, reason: 'BRIDGE_DISABLED' });
    }
    const role = privateRoleFor(req.authUserId);
    if (!role) {
      return res.json({ enabled: false, canPublish: false, reason: 'LIVE_NOT_ALLOWED' });
    }
    try {
      const result = await liveFetch(
        `/api/v1/federation/nomas/status?nomasUserId=${encodeURIComponent(req.authUserId)}`,
      );
      if (result.status >= 400) {
        return res.json({
          enabled: false,
          canPublish: false,
          unavailable: true,
          reason: result.status >= 500 ? 'FEDERATION_HTTP' : 'FEDERATION_DENIED',
        });
      }
      if (result.json?.enabled !== true || !scopeAndRoleMatch(result.json, role)) {
        return res.json({ enabled: false, canPublish: false, reason: 'LIVE_SCOPE_DENIED' });
      }
      return res.json({
        enabled: true,
        canPublish: role === 'PUBLISHER',
        role,
        streamId: result.json.streamId,
        applicationId: result.json.applicationId,
        tenantId: result.json.tenantId,
      });
    } catch {
      return res.json({
        enabled: false,
        canPublish: false,
        unavailable: true,
        reason: 'FEDERATION_UNAVAILABLE',
      });
    }
  });

  app.post('/live/session', auth, requireSessionUser, async (req, res) => {
    if (!bridgeEnabled()) {
      return res.status(403).json({ message: 'البث المباشر غير مفعّل', code: 'LIVE_DISABLED' });
    }
    if (!accountActive(req.authUser)) {
      return res.status(403).json({ message: 'الحساب معطّل', code: 'ACCOUNT_DISABLED' });
    }
    const role = privateRoleFor(req.authUserId);
    if (!role) return notAllowed(res);
    try {
      const result = await liveFetch('/api/v1/federation/nomas/session', {
        method: 'POST',
        body: { nomasUserId: String(req.authUserId), accountActive: true },
      });
      if (result.status >= 400 || !result.json?.accessToken) {
        const mapped = mapLiveError(result);
        return res.status(mapped.status).json(mapped.body);
      }
      return respondSession(res, req.authUserId, role, result.json);
    } catch {
      return res.status(503).json({ message: 'خدمة البث غير متاحة حاليًا', code: 'LIVE_UNAVAILABLE' });
    }
  });

  app.post('/live/refresh', auth, requireSessionUser, async (req, res) => {
    if (!bridgeEnabled()) {
      return res.status(403).json({ message: 'البث المباشر غير مفعّل', code: 'LIVE_DISABLED' });
    }
    const refreshToken = String(req.body?.refreshToken || '').trim();
    if (!refreshToken) {
      return res.status(400).json({ message: 'رمز التجديد مطلوب', code: 'REFRESH_REQUIRED' });
    }
    if (!accountActive(req.authUser)) {
      return res.status(403).json({ message: 'الحساب معطّل', code: 'ACCOUNT_DISABLED' });
    }
    const role = privateRoleFor(req.authUserId);
    if (!role) return notAllowed(res);
    if (refreshOwnedByOther(req.authUserId, refreshToken)) return notAllowed(res);
    try {
      const result = await liveFetch('/api/v1/federation/nomas/refresh', {
        method: 'POST',
        body: {
          nomasUserId: String(req.authUserId),
          refreshToken,
          accountActive: true,
        },
      });
      if (result.status >= 400 || !result.json?.accessToken) {
        const mapped = mapLiveError(result);
        return res.status(mapped.status).json(mapped.body);
      }
      return respondSession(res, req.authUserId, role, result.json);
    } catch {
      return res.status(503).json({ message: 'خدمة البث غير متاحة حاليًا', code: 'LIVE_UNAVAILABLE' });
    }
  });

  app.post('/live/logout', auth, requireSessionUser, async (req, res) => {
    // Ownership: only the caller's own refresh token is revoked. A client-supplied liveUserId is ignored.
    const refreshToken = String(req.body?.refreshToken || '').trim();
    try {
      if (bridgeEnabled() && refreshToken && privateRoleFor(req.authUserId)
        && !refreshOwnedByOther(req.authUserId, refreshToken)) {
        await liveFetch('/api/v1/federation/nomas/logout', {
          method: 'POST',
          body: { refreshToken },
        });
        refreshOwners.delete(crypto.createHash('sha256').update(refreshToken).digest('hex'));
      }
    } catch {
      // Logout of NOMAS must succeed even if the live platform is down.
    }
    return res.json({ ok: true });
  });
}

module.exports = {
  registerLiveRoutes,
  bridgeEnabled,
  accountActive,
  liveFetch,
};
