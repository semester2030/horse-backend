'use strict';

const access = require('../../account_access');

/**
 * Shared session auth + resource-owner checks.
 * Messages and status codes match the previous inline middleware in index.js.
 * Does not grant extra roles.
 *
 * @param {{ getStore: () => { accessTokens: Map, users: Map }, migrateUser: (raw: object) => object }} deps
 */
function createSessionGuards(deps) {
  const { getStore, migrateUser } = deps;

  function auth(req, res, next) {
    const h = req.headers.authorization;
    const t = h && h.startsWith('Bearer ') ? h.slice(7) : null;
    if (!t) {
      return res.status(401).json({ message: 'المصادقة مطلوبة' });
    }
    req.token = t;
    next();
  }

  function requireSessionUser(req, res, next) {
    const identity = typeof deps.getIdentity === 'function' ? deps.getIdentity() : null;
    if (identity) {
      identity.readSession(req.token).then((session) => {
        if (!session || !session.userId || !session.user) {
          return res.status(401).json({
            message: 'توكن الجلسة غير معروف — أعد تسجيل الدخول لاستخدام الرسائل أو تحديث الحجوزات',
          });
        }
        if (access.isAccountDisabled(session.user)) {
          return res.status(403).json({ message: 'الحساب معطّل', code: 'ACCOUNT_DISABLED' });
        }
        req.authUserId = String(session.userId);
        req.authUser = migrateUser(session.user);
        req.authUserVersion = session.version;
        next();
      }).catch((err) => next(err));
      return;
    }
    const store = getStore();
    const entry = store.accessTokens.get(req.token);
    if (!entry || !entry.userId || !access.stillValid(entry.expiresAt, entry.issuedAt, access.ACCESS_TTL_MS)) {
      return res.status(401).json({
        message: 'توكن الجلسة غير معروف — أعد تسجيل الدخول لاستخدام الرسائل أو تحديث الحجوزات',
      });
    }
    req.authUserId = String(entry.userId);
    const raw = store.users.get(req.authUserId);
    if (!raw) {
      return res.status(401).json({ message: 'المستخدم غير موجود — أعد تسجيل الدخول' });
    }
    if (access.isAccountDisabled(raw)) {
      return res.status(403).json({ message: 'الحساب معطّل', code: 'ACCOUNT_DISABLED' });
    }
    req.authUser = migrateUser(raw);
    store.users.set(req.authUserId, req.authUser);
    next();
  }

  /**
   * 403 when the session user is not the resource owner.
   * Same user is allowed. No privilege escalation.
   */
  function requireResourceOwner(paramOrGetter, { code, message }) {
    return function resourceOwner(req, res, next) {
      if (!req.authUserId) {
        return res.status(401).json({ message: 'مطلوب تسجيل الدخول' });
      }
      const resourceUserId =
        typeof paramOrGetter === 'function'
          ? paramOrGetter(req)
          : req.params[paramOrGetter];
      if (String(resourceUserId) !== String(req.authUserId)) {
        return res.status(403).json({ message, code });
      }
      next();
    };
  }

  return { auth, requireSessionUser, requireResourceOwner };
}

module.exports = { createSessionGuards };
