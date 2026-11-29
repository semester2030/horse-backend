'use strict';

const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 30 * 60 * 1000;

function isAccountDisabled(user) {
  if (!user || typeof user !== 'object') return true;
  if (user.active === false) return true;
  if (user.accountState === 'disabled') return true;
  return false;
}

function expiresAt(ttlMs, now = Date.now()) {
  return new Date(now + ttlMs).toISOString();
}

function stillValid(expiresAtValue, issuedAtValue, ttlMs, now = Date.now()) {
  if (expiresAtValue) {
    const at = Date.parse(expiresAtValue);
    return Number.isFinite(at) && at > now;
  }
  if (!issuedAtValue) return false;
  const issued = Date.parse(issuedAtValue);
  return Number.isFinite(issued) && issued + ttlMs > now;
}

module.exports = {
  ACCESS_TTL_MS,
  REFRESH_TTL_MS,
  RESET_TTL_MS,
  isAccountDisabled,
  expiresAt,
  stillValid,
};
