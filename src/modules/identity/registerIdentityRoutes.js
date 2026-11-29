'use strict';

/**
 * Account and session HTTP. PostgreSQL is the source of truth when identityStore is set.
 * OTP and setup tokens use PostgreSQL when domainStore is set, otherwise process memory.
 */

const crypto = require('crypto');
const { hashPassword, verifyPassword } = require('../../../admin/auth');
const access = require('../../../account_access');

function registerIdentityRoutes(app, ctx) {
  const {
    store,
    saveStore,
    identityStore,
    domainStore,
    id,
    token,
    roles,
    countries,
    otpCodes,
    setupTokens,
    otpRateLimit,
    smsOtp,
    otpDev,
    shouldExposeOtpCode,
    isProductionEnv,
    otpSixDigits,
    OTP_TTL_MS,
    SETUP_TTL_MS,
    auth,
    requireSessionUser,
    ADMIN_SECRET,
    mailer,
  } = ctx;

  function persistAuxiliary() {
    if (!identityStore) {
      saveStore();
      return;
    }
    try {
      saveStore();
    } catch (err) {
      console.error(
        '[identity] حفظ JSON المساند فشل بعد اعتماد القاعدة:',
        err && err.message ? err.message : err,
      );
    }
  }

  function rememberUser(user) {
    store.users.set(user.id, user);
  }

  function rememberAccess(accessToken, userId) {
    const now = new Date().toISOString();
    store.accessTokens.set(accessToken, {
      userId,
      issuedAt: now,
      expiresAt: access.expiresAt(access.ACCESS_TTL_MS),
    });
  }

  function rememberRefresh(refreshToken, user) {
    const now = new Date().toISOString();
    store.refreshTokens.set(refreshToken, {
      userId: user.id,
      phone: user.phone || '',
      email: user.email || '',
      issuedAt: now,
      expiresAt: access.expiresAt(access.REFRESH_TTL_MS),
    });
  }

  function passwordMatches(user, password) {
    if (!user || password == null) return false;
    if (user.passwordHash && user.passwordSalt) {
      try {
        return verifyPassword(password, user.passwordSalt, user.passwordHash);
      } catch (_) {
        return false;
      }
    }
    return typeof user.password === 'string' && user.password.length > 0 && user.password === password;
  }

  function applyPassword(user, password) {
    const hashed = hashPassword(password);
    user.passwordHash = hashed.hash;
    user.passwordSalt = hashed.salt;
    delete user.password;
  }

  function resetMap() {
    if (!store.passwordResets) store.passwordResets = new Map();
    return store.passwordResets;
  }

  function hashResetToken(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
  }

  function revokeJsonSessions(userId) {
    const uid = String(userId);
    for (const [tok, entry] of store.accessTokens.entries()) {
      if (entry && String(entry.userId) === uid) store.accessTokens.delete(tok);
    }
    for (const [tok, entry] of store.refreshTokens.entries()) {
      if (entry && String(entry.userId) === uid) store.refreshTokens.delete(tok);
    }
  }

  function approvePrivilegedExperts(user) {
    if (!user.isPrivileged || !store.experts) return;
    for (const [eid, expert] of store.experts.entries()) {
      if (String(expert.userId) !== String(user.id)) continue;
      if (expert.status === 'approved') continue;
      store.experts.set(eid, {
        ...expert,
        status: 'approved',
        verified: true,
        trustBadge: 'verified',
        approvedAt: expert.approvedAt || new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
    }
  }

  function authBody(user, idToken, refreshToken) {
    return {
      idToken,
      refreshToken,
      localId: user.id,
      userId: user.id,
      email: user.email || '',
      phone: user.phone || '',
      accountRole: user.accountRole,
      allowedSpecies: user.allowedSpecies || [],
      capabilities: user.capabilities || [],
      isPrivileged: Boolean(user.isPrivileged),
      needsOnboarding: !user.accountRole || !roles.isValidAccountRole(user.accountRole),
      expiresIn: Math.round(access.ACCESS_TTL_MS / 1000),
      user: roles.publicUser(user),
    };
  }

  const SELF_EDITABLE = new Set([
    'name',
    'displayName',
    'city',
    'bio',
    'avatar',
    'avatarUrl',
    'location',
    'countryCode',
  ]);

  function publicSafe(user) {
    const rest = roles.publicUser(user) || {};
    delete rest.passwordHash;
    delete rest.passwordSalt;
    return rest;
  }

  function applySelfEdit(existing, body) {
    const rejected = [];
    for (const key of Object.keys(body || {})) {
      if (key === 'id' || key === 'updatedAt' || key === 'createdAt') continue;
      if (SELF_EDITABLE.has(key)) continue;
      if (JSON.stringify(body[key]) !== JSON.stringify(existing[key])) rejected.push(key);
    }
    if (rejected.length) {
      const err = new Error('لا يمكن تعديل هذا الحقل');
      err.status = 400;
      err.code = 'PROFILE_FIELD_FORBIDDEN';
      err.fields = rejected;
      throw err;
    }
    const next = { ...existing, updatedAt: new Date().toISOString() };
    for (const key of SELF_EDITABLE) {
      if (Object.prototype.hasOwnProperty.call(body || {}, key)) next[key] = body[key];
    }
    return next;
  }

  async function issueForExisting(user) {
    if (access.isAccountDisabled(user)) {
      const err = new Error('الحساب معطّل');
      err.status = 403;
      err.code = 'ACCOUNT_DISABLED';
      throw err;
    }
    const idToken = token();
    const refreshToken = token();
    if (identityStore) {
      await identityStore.issueTokens({
        userId: user.id,
        accessToken: idToken,
        refreshToken,
        phone: user.phone || '',
        email: user.email || '',
      });
    }
    approvePrivilegedExperts(user);
    rememberUser(user);
    rememberAccess(idToken, user.id);
    rememberRefresh(refreshToken, user);
    persistAuxiliary();
    return authBody(user, idToken, refreshToken);
  }

  async function issueForNew(user) {
    const idToken = token();
    const refreshToken = token();
    let saved = user;
    if (identityStore) {
      const created = await identityStore.createAccountAndSession({
        user,
        accessToken: idToken,
        refreshToken,
      });
      saved = created.user;
    }
    approvePrivilegedExperts(saved);
    rememberUser(saved);
    rememberAccess(idToken, saved.id);
    rememberRefresh(refreshToken, saved);
    persistAuxiliary();
    return authBody(saved, idToken, refreshToken);
  }

  function conflictMessage(err, fallback) {
    if (!err || err.code !== 'IDENTITY_CONFLICT') return null;
    if (err.field === 'phone') return 'رقم الجوال مسجل مسبقاً';
    if (err.field === 'email') return 'البريد مستخدم مسبقاً';
    return fallback;
  }

  app.post('/auth/register', async (req, res, next) => {
    try {
      const { email, password } = req.body || {};
      if (!email || !password) {
        return res.status(400).json({ message: 'البريد وكلمة المرور مطلوبان' });
      }
      if (identityStore) {
        const existing = await identityStore.findUserByEmail(email);
        if (existing) return res.status(400).json({ message: 'البريد مستخدم مسبقاً' });
      } else {
        const existing = [...store.users.values()].find((u) => u.email === email);
        if (existing) return res.status(400).json({ message: 'البريد مستخدم مسبقاً' });
      }
      const accountRole = roles.isValidAccountRole(req.body?.accountRole)
        ? req.body.accountRole
        : roles.ACCOUNT_ROLES.buyer;
      const user = roles.buildUserFromOnboarding({
        phone: '',
        accountRole,
        name: req.body?.name || '',
        city: req.body?.city || '',
        allowedSpecies: req.body?.allowedSpecies,
        businessType: req.body?.businessType,
      });
      user.id = id();
      user.email = email;
      applyPassword(user, password);
      const migrated = roles.migrateLegacyUser(user);
      const body = await issueForNew(migrated);
      res.status(201).json(body);
    } catch (err) {
      const message = conflictMessage(err, 'البريد مستخدم مسبقاً');
      if (message && err.code === 'IDENTITY_CONFLICT') {
        return res.status(400).json({ message });
      }
      next(err);
    }
  });

  app.post('/auth/login', async (req, res, next) => {
    try {
      const { email, password } = req.body || {};
      if (!email || !password) {
        return res.status(400).json({ message: 'البريد وكلمة المرور مطلوبان' });
      }
      const found = identityStore
        ? await identityStore.findUserByEmail(email)
        : null;
      const user = identityStore
        ? found && found.user
        : [...store.users.values()].find((u) => u.email === email);
      if (!user || !passwordMatches(user, password)) {
        return res.status(401).json({ message: 'البريد أو كلمة المرور غير صحيحة' });
      }
      const migrated = roles.migrateLegacyUser({ ...user });
      const needsUpgrade = !migrated.passwordHash || Object.prototype.hasOwnProperty.call(migrated, 'password');
      if (needsUpgrade) applyPassword(migrated, password);
      if (access.isAccountDisabled(migrated)) {
        if (identityStore && found) {
          try { await identityStore.saveUser(migrated, found.version); } catch (err) {
            if (err.code !== 'IDENTITY_VERSION_CONFLICT') throw err;
          }
        } else {
          store.users.set(migrated.id, migrated);
          saveStore();
        }
        return res.status(403).json({ message: 'الحساب معطّل', code: 'ACCOUNT_DISABLED' });
      }
      if (identityStore) {
        try {
          await identityStore.saveUser(migrated, found.version);
        } catch (err) {
          if (err.code !== 'IDENTITY_VERSION_CONFLICT') throw err;
        }
      } else {
        store.users.set(migrated.id, migrated);
      }
      res.json(await issueForExisting(migrated));
    } catch (err) {
      next(err);
    }
  });

  app.get('/auth/countries', (_req, res) => {
    res.json({
      defaultCountry: countries.DEFAULT_COUNTRY,
      countries: countries.listCountries(),
    });
  });

  app.post('/auth/otp/send', async (req, res, next) => {
    try {
    const countryCode = String(req.body?.countryCode || countries.DEFAULT_COUNTRY).toUpperCase();
    const phone = roles.normalizePhone(req.body?.phone, countryCode);
    if (!phone) {
      const c = countries.getCountry(countryCode);
      return res.status(400).json({
        message: `رقم الجوال غير صالح (${c.placeholder})`,
      });
    }
    const rate = domainStore
      ? await sharedOtpSend(domainStore, req, phone)
      : otpRateLimit.checkOtpSend(req, phone);
    if (!rate.ok) {
      return res.status(rate.status).json({ message: rate.message, code: rate.code });
    }
    const devBypassCode = isProductionEnv() ? null : otpDev.codeForPhone(phone);
    const code = devBypassCode || otpSixDigits();
    if (domainStore) await domainStore.saveOtp(phone, code, OTP_TTL_MS);
    else otpCodes.set(phone, { code, expiresAt: Date.now() + OTP_TTL_MS });

    if (devBypassCode) {
      console.log(`[OTP/DEV] ${phone} => رمز مطوّر (بدون SMS)`);
      const payload = {
        ok: true,
        smsSent: false,
        devBypass: true,
        message: 'تم تجهيز رمز التحقق — أدخل الرمز المخصص لحساب المطوّر',
      };
      if (otpDev.shouldExposeDevCodeInResponse()) {
        payload.devCode = devBypassCode;
        payload.showDevCodeOnScreen = true;
      }
      return res.json(payload);
    }

    try {
      let smsSent = false;
      if (smsOtp.isConfigured()) {
        const messageId = await smsOtp.sendOtpSms(phone, code);
        smsSent = true;
        console.log(`[OTP/SMS] طلب إرسال إلى ${phone} MessageId=${messageId || '?'}`);
      } else if (!shouldExposeOtpCode()) {
        const smsStatus = smsOtp.status();
        return res.status(503).json({
          message:
            smsStatus.hint ||
            'خدمة الرسائل غير مفعّلة. أضف Taqnyat (TAQNYAT_BEARER_TOKEN + TAQNYAT_SENDER) على Render.',
        });
      }

      const payload = {
        ok: true,
        smsSent,
        message: smsSent
          ? 'تم إرسال رمز التحقق برسالة نصية إلى جوالك'
          : 'تم إرسال رمز التحقق',
      };
      if (shouldExposeOtpCode()) {
        payload.devCode = code;
        payload.showDevCodeOnScreen = true;
        console.log(`[OTP/DEV] ${phone} => ${code}`);
      }
      res.json(payload);
    } catch (e) {
      console.error('[OTP/SMS] فشل الإرسال:', e.message || e);
      otpCodes.delete(phone);
      res.status(503).json({
        message: e.message || 'تعذّر إرسال الرسالة النصية. تحقق من Taqnyat (الوثائق، اسم المرسل NOMAS، الرصيد).',
      });
    }
    } catch (err) {
      next(err);
    }
  });

  app.post('/auth/otp/verify', async (req, res, next) => {
    try {
      const countryCode = String(req.body?.countryCode || countries.DEFAULT_COUNTRY).toUpperCase();
      const phone = roles.normalizePhone(req.body?.phone, countryCode);
      const code = String(req.body?.code || '').trim();
      if (!phone || code.length < 4) {
        return res.status(400).json({ message: 'رقم الجوال ورمز التحقق مطلوبان' });
      }
      if (domainStore) {
        if (await domainStore.otpLocked(phone)) {
          return res.status(429).json({
            message: 'تم قفل التحقق مؤقتاً بعد محاولات فاشلة. حاول لاحقاً.',
            code: 'OTP_VERIFY_LOCKED',
          });
        }
        const consumed = await domainStore.consumeOtp(phone, code);
        if (!consumed) {
          await domainStore.recordOtpFailure(phone);
          return res.status(401).json({ message: 'رمز التحقق غير صحيح أو منتهي' });
        }
      } else {
      const lock = otpRateLimit.checkOtpVerifyAllowed(phone);
      if (!lock.ok) {
        return res.status(lock.status).json({ message: lock.message, code: lock.code });
      }
      const entry = otpCodes.get(phone);
      if (!entry || entry.expiresAt < Date.now() || entry.code !== code) {
        otpRateLimit.recordOtpVerifyFailure(phone);
        return res.status(401).json({ message: 'رمز التحقق غير صحيح أو منتهي' });
      }
      otpRateLimit.clearOtpVerifyFailures(phone);
      otpCodes.delete(phone);
      }
      const existing = identityStore
        ? await identityStore.findUserByPhone(phone)
        : null;
      const memoryUser = identityStore
        ? null
        : [...store.users.values()].find((u) => roles.normalizePhone(u.phone) === phone) || null;
      const row = identityStore ? existing : memoryUser ? { user: memoryUser, version: null } : null;
      if (row) {
        const migrated = roles.migrateLegacyUser({ ...row.user });
        if (!migrated.phone) migrated.phone = phone;
        if (identityStore) {
          try {
            await identityStore.saveUser(migrated, row.version);
          } catch (err) {
            if (err.code !== 'IDENTITY_VERSION_CONFLICT') throw err;
          }
        }
        return res.json(await issueForExisting(migrated));
      }
      const setupToken = token();
      const setupPayload = {
        phone,
        countryCode,
        expiresAt: Date.now() + SETUP_TTL_MS,
      };
      if (domainStore) await domainStore.saveSetup(setupToken, setupPayload, SETUP_TTL_MS);
      else setupTokens.set(setupToken, setupPayload);
      res.json({
        isNewUser: true,
        setupToken,
        phone,
        countryCode,
        message: 'اختر نوع الحساب لإكمال التسجيل',
      });
    } catch (err) {
      next(err);
    }
  });

  app.post('/auth/onboarding/complete', async (req, res, next) => {
    try {
      const setupToken = String(req.body?.setupToken || '').trim();
      const accountRole = String(req.body?.accountRole || '').trim();
      if (!setupToken || !roles.isValidAccountRole(accountRole)) {
        return res.status(400).json({ message: 'نوع الحساب مطلوب' });
      }
      const pending = domainStore
        ? await domainStore.consumeSetup(setupToken)
        : setupTokens.get(setupToken);
      if (!pending || (!domainStore && pending.expiresAt < Date.now())) {
        return res.status(401).json({ message: 'انتهت جلسة التسجيل — أعد إرسال الرمز' });
      }
      if (!domainStore) setupTokens.delete(setupToken);
      const taken = identityStore
        ? await identityStore.findUserByPhone(pending.phone)
        : [...store.users.values()].find((u) => roles.normalizePhone(u.phone) === pending.phone);
      if (taken) return res.status(400).json({ message: 'رقم الجوال مسجل مسبقاً' });
      const user = roles.buildUserFromOnboarding({
        phone: pending.phone,
        countryCode: pending.countryCode || countries.DEFAULT_COUNTRY,
        accountRole,
        name: req.body?.name,
        city: req.body?.city,
        allowedSpecies: req.body?.allowedSpecies,
        businessType: req.body?.businessType,
      });
      user.id = id();
      user.phone = pending.phone;
      const body = await issueForNew(roles.migrateLegacyUser(user));
      res.status(201).json(body);
    } catch (err) {
      const message = conflictMessage(err, 'رقم الجوال مسجل مسبقاً');
      if (message && err.code === 'IDENTITY_CONFLICT') {
        return res.status(400).json({ message });
      }
      next(err);
    }
  });

  app.get('/auth/me', auth, requireSessionUser, (req, res) => {
    res.json({ user: roles.publicUser(req.authUser) });
  });

  app.get('/auth/account-roles', (req, res) => {
    res.json({
      roles: Object.entries(roles.ROLE_LABELS_AR).map(([roleId, labelAr]) => ({ id: roleId, labelAr })),
    });
  });

  app.post('/auth/account-role/set', auth, requireSessionUser, async (req, res, next) => {
    try {
      const accountRole = String(req.body?.accountRole || '').trim();
      if (!roles.isValidAccountRole(accountRole)) {
        return res.status(400).json({ message: 'نوع الحساب غير صالح' });
      }
      const existing = identityStore
        ? (await identityStore.getUser(req.authUserId))
        : { user: req.authUser, version: null };
      if (!existing || !existing.user) {
        return res.status(401).json({ message: 'المستخدم غير موجود — أعد تسجيل الدخول' });
      }
      if (existing.user.accountRoleSetAt) {
        return res.status(403).json({ message: 'تم تعيين نوع الحساب مسبقاً — تواصل مع الدعم للتغيير' });
      }
      const updated = roles.buildUserFromOnboarding({
        phone: existing.user.phone,
        accountRole,
        name: req.body?.name || existing.user.name,
        city: req.body?.city || existing.user.city,
        allowedSpecies: req.body?.allowedSpecies || existing.user.allowedSpecies,
        businessType: req.body?.businessType,
      });
      updated.id = existing.user.id;
      updated.email = existing.user.email;
      updated.passwordHash = existing.user.passwordHash;
      updated.passwordSalt = existing.user.passwordSalt;
      if (existing.user.password) updated.password = existing.user.password;
      updated.active = existing.user.active;
      updated.accountState = existing.user.accountState;
      updated.phone = existing.user.phone || updated.phone;
      updated.accountRoleSetAt = new Date().toISOString();
      const migrated = roles.migrateLegacyUser(updated);
      if (identityStore) {
        const idToken = token();
        const refreshToken = token();
        const saved = await identityStore.saveUserAndIssueTokens({
          user: migrated,
          expectedVersion: existing.version,
          accessToken: idToken,
          refreshToken,
        });
        approvePrivilegedExperts(saved.user);
        rememberUser(saved.user);
        rememberAccess(idToken, saved.user.id);
        rememberRefresh(refreshToken, saved.user);
        persistAuxiliary();
        return res.json(authBody(saved.user, idToken, refreshToken));
      }
      res.json(await issueForExisting(migrated));
    } catch (err) {
      next(err);
    }
  });

  app.post('/auth/forgot-password', async (req, res, next) => {
    try {
      const { email } = req.body || {};
      if (!email) return res.status(400).json({ message: 'البريد الإلكتروني مطلوب' });
      const found = identityStore ? await identityStore.findUserByEmail(email) : null;
      const user = identityStore
        ? found && found.user
        : [...store.users.values()].find((u) => u.email === email);
      if (!user) return res.status(404).json({ message: 'البريد الإلكتروني غير مسجل' });
      if (!mailer || typeof mailer.sendPasswordReset !== 'function') {
        return res.status(503).json({
          message: 'إرسال البريد غير مهيأ',
          code: 'MAIL_NOT_CONFIGURED',
        });
      }
      const rawToken = crypto.randomBytes(32).toString('hex');
      const tokenHash = hashResetToken(rawToken);
      const resetExpires = access.expiresAt(access.RESET_TTL_MS);
      if (identityStore) {
        await identityStore.savePasswordReset({ tokenHash, userId: user.id, expiresAt: resetExpires });
      } else {
        resetMap().set(tokenHash, { userId: user.id, expiresAt: resetExpires, usedAt: null });
        saveStore();
      }
      try {
        await mailer.sendPasswordReset({ to: user.email, token: rawToken });
      } catch (err) {
        if (identityStore) {
          /* the unused hash expires; a failed send must not be reported as delivered */
        } else {
          resetMap().delete(tokenHash);
          saveStore();
        }
        return res.status(503).json({ message: 'تعذر تسليم رسالة الاستعادة', code: 'MAIL_DELIVERY_FAILED' });
      }
      res.json({ ok: true, message: 'إذا كان التسليم ناجحاً فستصل تعليمات الاستعادة' });
    } catch (err) {
      next(err);
    }
  });

  app.post('/auth/reset-password', async (req, res, next) => {
    try {
      const rawToken = String((req.body && req.body.token) || '');
      const password = req.body && req.body.password;
      if (!rawToken || !password) return res.status(400).json({ message: 'الرمز وكلمة المرور مطلوبان' });
      const tokenHash = hashResetToken(rawToken);
      const hashed = hashPassword(password);
      if (identityStore) {
        const consumed = await identityStore.consumePasswordReset({
          tokenHash,
          passwordHash: hashed.hash,
          passwordSalt: hashed.salt,
        });
        if (!consumed.ok) return res.status(401).json({ message: 'رمز الاستعادة غير صالح' });
        return res.json({ ok: true });
      }
      const record = resetMap().get(tokenHash);
      if (!record || record.usedAt || !access.stillValid(record.expiresAt, null, access.RESET_TTL_MS)) {
        return res.status(401).json({ message: 'رمز الاستعادة غير صالح' });
      }
      const current = store.users.get(record.userId);
      if (!current) return res.status(401).json({ message: 'رمز الاستعادة غير صالح' });
      applyPassword(current, password);
      record.usedAt = new Date().toISOString();
      revokeJsonSessions(current.id);
      store.users.set(current.id, current);
      saveStore();
      res.json({ ok: true });
    } catch (err) {
      next(err);
    }
  });

  app.post('/auth/refresh', async (req, res, next) => {
    try {
      const { refreshToken } = req.body || {};
      if (!refreshToken) return res.status(400).json({ message: 'refreshToken مطلوب' });
      const idToken = token();
      if (identityStore) {
        const granted = await identityStore.grantAccessToken({ refreshToken, accessToken: idToken });
        if (!granted) return res.status(401).json({ message: 'توكن غير صالح' });
        rememberAccess(idToken, granted.user_id);
        persistAuxiliary();
      } else {
        const data = store.refreshTokens.get(refreshToken);
        if (!data || !access.stillValid(data.expiresAt, data.issuedAt, access.REFRESH_TTL_MS)) {
          return res.status(401).json({ message: 'توكن غير صالح' });
        }
        const owner = store.users.get(String(data.userId));
        if (!owner || access.isAccountDisabled(owner)) {
          return res.status(403).json({ message: 'الحساب معطّل', code: 'ACCOUNT_DISABLED' });
        }
        rememberAccess(idToken, data.userId);
        saveStore();
      }
      res.json({
        accessToken: idToken,
        idToken,
        refreshToken,
        expiresIn: Math.round(access.ACCESS_TTL_MS / 1000),
        expires_in: Math.round(access.ACCESS_TTL_MS / 1000),
      });
    } catch (err) {
      next(err);
    }
  });

  app.get('/users', (req, res, next) => {
    if (!ADMIN_SECRET) return res.status(503).json({ message: 'ADMIN_SECRET غير مضبوط على الخادم' });
    const key = req.headers['x-admin-key'] || req.query.adminKey || '';
    if (key !== ADMIN_SECRET) return res.status(403).json({ message: 'صلاحية الإدارة مطلوبة' });
    const send = (list) => {
      res.json(list.map((u) => roles.publicUser(u)));
    };
    if (!identityStore) return send([...store.users.values()]);
    identityStore.listUsers().then((rows) => send(rows.map((row) => row.user))).catch(next);
  });

  app.get('/users/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      const isSelf = String(req.params.id) === String(req.authUserId);
      const adminKey = req.headers['x-admin-key'] || '';
      const isAdmin = Boolean(ADMIN_SECRET) && adminKey === ADMIN_SECRET;
      if (!isSelf && !isAdmin) {
        return res.status(403).json({ message: 'غير مسموح', code: 'USERS_FORBIDDEN' });
      }
      const row = identityStore
        ? await identityStore.getUser(req.params.id)
        : { user: store.users.get(req.params.id) };
      const u = row && row.user;
      if (!u) return res.status(404).json({ message: 'المستخدم غير موجود' });
      res.json(roles.publicUser(u));
    } catch (err) {
      next(err);
    }
  });

  app.put('/users/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (String(req.params.id) !== String(req.authUserId)) {
        return res.status(403).json({ message: 'غير مسموح بتعديل مستخدم آخر', code: 'USERS_FORBIDDEN' });
      }
      const existing = identityStore
        ? await identityStore.getUser(req.params.id)
        : { user: store.users.get(req.params.id), version: null };
      if (!existing || !existing.user) return res.status(404).json({ message: 'المستخدم غير موجود' });
      const next = applySelfEdit(existing.user, req.body || {});
      if (identityStore) {
        const saved = await identityStore.saveUser(next, existing.version);
        rememberUser(saved.user);
        persistAuxiliary();
        return res.json(publicSafe(saved.user));
      }
      store.users.set(req.params.id, next);
      saveStore();
      res.json(publicSafe(next));
    } catch (err) {
      next(err);
    }
  });

  app.patch('/users/:id', auth, requireSessionUser, async (req, res, next) => {
    try {
      if (String(req.params.id) !== String(req.authUserId)) {
        return res.status(403).json({ message: 'لا يمكنك تعديل حساب آخر' });
      }
      const existing = identityStore
        ? await identityStore.getUser(req.params.id)
        : { user: store.users.get(req.params.id), version: null };
      if (!existing || !existing.user) return res.status(404).json({ message: 'المستخدم غير موجود' });
      const updated = applySelfEdit(existing.user, req.body || {});
      if (identityStore) {
        const saved = await identityStore.saveUser(updated, existing.version);
        rememberUser(saved.user);
        persistAuxiliary();
        return res.json(publicSafe(saved.user));
      }
      store.users.set(req.params.id, updated);
      saveStore();
      res.json(publicSafe(updated));
    } catch (err) {
      next(err);
    }
  });
}

async function sharedOtpSend(domainStore, req, phone) {
  const ip = String(req.headers['x-forwarded-for'] || req.ip || 'unknown').split(',')[0].trim();
  const phoneOk = await domainStore.claimSend(`otp-phone:${phone}`, 15 * 60 * 1000, 5);
  if (!phoneOk) {
    return {
      ok: false,
      status: 429,
      message: 'تم تجاوز حد إرسال رمز التحقق لهذا الرقم. حاول لاحقاً.',
      code: 'OTP_SEND_RATE_PHONE',
    };
  }
  const ipOk = await domainStore.claimSend(`otp-ip:${ip}`, 15 * 60 * 1000, 20);
  if (!ipOk) {
    return {
      ok: false,
      status: 429,
      message: 'تم تجاوز حد إرسال رمز التحقق. حاول لاحقاً.',
      code: 'OTP_SEND_RATE_IP',
    };
  }
  return { ok: true };
}

module.exports = { registerIdentityRoutes };
