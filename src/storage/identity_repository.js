'use strict';

const { Pool } = require('pg');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { runIdentityMigrations, rollbackIdentityMigrations } = require('./identity_migrate');
const access = require('../../account_access');

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function blankToNull(value) {
  const text = value == null ? '' : String(value).trim();
  return text ? text : null;
}

function userFromRow(row) {
  const doc = row.document && typeof row.document === 'object' ? row.document : {};
  return {
    version: row.version,
    user: {
      ...doc,
      id: row.id,
      phone: row.phone || doc.phone || '',
      email: row.email || doc.email || '',
    },
  };
}

function adminFromRow(row) {
  const doc = row.document && typeof row.document === 'object' ? row.document : {};
  return {
    version: row.version,
    admin: {
      ...doc,
      id: row.id,
      email: row.email || doc.email,
      active: row.active !== false && doc.active !== false,
    },
  };
}

function openIdentityStore(connectionString, options = {}) {
  const target = assertIsolatedTestDatabase(connectionString);
  const pool = new Pool({
    connectionString,
    max: 8,
    connectionTimeoutMillis: 5000,
  });
  let readyPromise = null;
  let fault = options.fault || null;
  let readsBeforeFault = 0;
  const hooks = {
    beforeCreateInsert: null,
    beforeUserUpdate: null,
    beforeIssueTokens: null,
    beforeImportCommit: null,
    beforeNoticeDeliver: null,
  };

  async function assertLiveDatabase() {
    const current = await pool.query('SELECT current_database() AS name');
    const name = current.rows[0] && current.rows[0].name;
    if (name !== target.database) {
      throw fail(503, 'ISOLATED_DB_REFUSED', 'قاعدة الاتصال لا تطابق اسم الاختبار المعزول');
    }
  }

  function ready() {
    if (!readyPromise) {
      readyPromise = (async () => {
        if (fault === 'connect-fail') {
          const err = fail(503, 'IDENTITY_CONNECT_FAILED', 'تعذر الاتصال بقاعدة الهوية');
          err.causeCode = 'ECONNRESET';
          throw err;
        }
        if (fault === 'migrate-fail') {
          throw fail(503, 'IDENTITY_MIGRATE_FAILED', 'تعذر ترحيل الهوية');
        }
        await assertLiveDatabase();
        return runIdentityMigrations(pool);
      })().catch((err) => {
        readyPromise = null;
        throw err;
      });
    }
    return readyPromise;
  }

  function assertRead() {
    if (fault === 'identity-read-fail' || fault === 'connect-reset') {
      if (fault === 'connect-reset' && readsBeforeFault > 0) {
        readsBeforeFault -= 1;
        return;
      }
      const err = fail(503, 'IDENTITY_READ_FAILED', 'تعذر قراءة الهوية');
      if (fault === 'connect-reset') err.code = 'ECONNRESET';
      throw err;
    }
  }

  function assertWrite() {
    if (fault === 'identity-write-fail') {
      throw fail(503, 'IDENTITY_WRITE_FAILED', 'تعذر حفظ الهوية');
    }
  }

  async function withTransaction(fn) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch (_) {
        /* already closed */
      }
      throw err;
    } finally {
      client.release();
    }
  }

  async function insertUser(client, user) {
    if (hooks.beforeCreateInsert) await hooks.beforeCreateInsert();
    try {
      const inserted = await client.query(
        `INSERT INTO identity_users (id, phone, email, document, version)
         VALUES ($1, $2, $3, $4::jsonb, 1)
         RETURNING id, phone, email, document, version`,
        [String(user.id), blankToNull(user.phone), blankToNull(user.email), JSON.stringify(user)],
      );
      return userFromRow(inserted.rows[0]);
    } catch (err) {
      if (err && err.code === '23505') {
        const conflict = fail(400, 'IDENTITY_CONFLICT', 'الحساب موجود مسبقاً');
        conflict.field = String(err.constraint || '').includes('phone') ? 'phone' : 'email';
        throw conflict;
      }
      throw err;
    }
  }

  async function updateUser(client, user, expectedVersion) {
    if (hooks.beforeUserUpdate) await hooks.beforeUserUpdate();
    assertWrite();
    const updated = await client.query(
      `UPDATE identity_users
         SET phone = $2, email = $3, document = $4::jsonb, version = version + 1, updated_at = NOW()
       WHERE id = $1 AND version = $5
       RETURNING id, phone, email, document, version`,
      [
        String(user.id),
        blankToNull(user.phone),
        blankToNull(user.email),
        JSON.stringify({ ...user, id: String(user.id) }),
        expectedVersion,
      ],
    );
    if (!updated.rows.length) {
      const exists = await client.query('SELECT 1 FROM identity_users WHERE id = $1', [String(user.id)]);
      if (!exists.rows.length) throw fail(404, 'IDENTITY_NOT_FOUND', 'المستخدم غير موجود');
      throw fail(409, 'IDENTITY_VERSION_CONFLICT', 'تعارض في تحديث الحساب');
    }
    return userFromRow(updated.rows[0]);
  }

  async function insertAudit(client, audit) {
    await client.query(
      `INSERT INTO identity_audit_events
         (id, actor_id, action, entity_type, entity_id, note, document)
       VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
       ON CONFLICT (id) DO NOTHING`,
      [
        String(audit.id),
        String(audit.actorId || ''),
        String(audit.action || 'unknown'),
        String(audit.entityType || ''),
        String(audit.entityId || ''),
        String(audit.note || ''),
        JSON.stringify(audit),
      ],
    );
  }

  return {
    ready,
    setFault(next, skipReads) {
      fault = next || null;
      readsBeforeFault = Number(skipReads) || 0;
    },
    setHook(name, fn) {
      if (!Object.prototype.hasOwnProperty.call(hooks, name)) {
        throw fail(500, 'IDENTITY_HOOK', 'خطاف غير معروف');
      }
      hooks[name] = fn;
    },
    async migrate() {
      await assertLiveDatabase();
      readyPromise = null;
      return runIdentityMigrations(pool);
    },
    async rollbackMigrations() {
      await assertLiveDatabase();
      await rollbackIdentityMigrations(pool);
      readyPromise = null;
    },
    async close() {
      await pool.end();
    },
    async query(sql, params) {
      await ready();
      assertRead();
      return pool.query(sql, params);
    },
    async counts() {
      await ready();
      assertRead();
      const result = await pool.query(`
        SELECT
          (SELECT COUNT(*)::int FROM identity_users) AS users,
          (SELECT COUNT(*)::int FROM identity_access_tokens WHERE revoked_at IS NULL) AS access_tokens,
          (SELECT COUNT(*)::int FROM identity_refresh_tokens WHERE revoked_at IS NULL) AS refresh_tokens,
          (SELECT COUNT(*)::int FROM identity_admin_users) AS admins
      `);
      return result.rows[0];
    },
    async getUser(id) {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, phone, email, document, version FROM identity_users WHERE id = $1',
        [String(id)],
      );
      return result.rows[0] ? userFromRow(result.rows[0]) : null;
    },
    async findUserByPhone(phone) {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, phone, email, document, version FROM identity_users WHERE phone = $1',
        [blankToNull(phone)],
      );
      return result.rows[0] ? userFromRow(result.rows[0]) : null;
    },
    async findUserByEmail(email) {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, phone, email, document, version FROM identity_users WHERE lower(email) = lower($1)',
        [blankToNull(email)],
      );
      return result.rows[0] ? userFromRow(result.rows[0]) : null;
    },
    async listUsers() {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, phone, email, document, version FROM identity_users ORDER BY id',
      );
      return result.rows.map(userFromRow);
    },
    async createAccountAndSession({ user, accessToken, refreshToken }) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        const created = await insertUser(client, user);
        await client.query(
          'INSERT INTO identity_access_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
          [accessToken, created.user.id, access.expiresAt(access.ACCESS_TTL_MS)],
        );
        await client.query(
          'INSERT INTO identity_refresh_tokens (token, user_id, phone, email, expires_at) VALUES ($1, $2, $3, $4, $5)',
          [refreshToken, created.user.id, created.user.phone || '', created.user.email || '', access.expiresAt(access.REFRESH_TTL_MS)],
        );
        return created;
      });
    },
    async saveUser(user, expectedVersion, audit, notice, idempotency) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        if (idempotency && idempotency.scopeKey) {
          await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [idempotency.scopeKey]);
          const existing = await client.query(
            'SELECT fingerprint, response FROM identity_request_idempotency WHERE scope_key = $1',
            [idempotency.scopeKey],
          );
          if (existing.rows[0]) {
            if (existing.rows[0].fingerprint !== idempotency.fingerprint) {
              throw fail(409, 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'مفتاح إعادة المحاولة مستخدم بمحتوى مختلف');
            }
            return { replayed: true, response: existing.rows[0].response };
          }
        }
        const saved = await updateUser(client, user, expectedVersion);
        if (audit) await insertAudit(client, audit);
        if (notice && notice.eventId) {
          await client.query(
            `INSERT INTO identity_notice_outbox (event_id, user_id, payload)
             VALUES ($1, $2, $3::jsonb)
             ON CONFLICT (event_id) DO NOTHING`,
            [String(notice.eventId), String(user.id), JSON.stringify(notice)],
          );
        }
        if (idempotency && idempotency.scopeKey) {
          await client.query(
            `INSERT INTO identity_request_idempotency (scope_key, fingerprint, admin_id, response)
             VALUES ($1, $2, $3, $4::jsonb)`,
            [
              idempotency.scopeKey,
              idempotency.fingerprint,
              String(idempotency.adminId || ''),
              JSON.stringify(idempotency.response || {}),
            ],
          );
        }
        return saved;
      });
    },
    async getIdempotency(scopeKey) {
      await ready();
      const found = await pool.query(
        'SELECT fingerprint, response FROM identity_request_idempotency WHERE scope_key = $1',
        [String(scopeKey)],
      );
      return found.rows[0] || null;
    },
    async recordIdempotency({ scopeKey, fingerprint, adminId, response }) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(hashtext($1)::bigint)', [String(scopeKey)]);
        const existing = await client.query(
          'SELECT fingerprint, response FROM identity_request_idempotency WHERE scope_key = $1',
          [String(scopeKey)],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].fingerprint !== fingerprint) {
            throw fail(409, 'IDEMPOTENCY_PAYLOAD_MISMATCH', 'مفتاح إعادة المحاولة مستخدم بمحتوى مختلف');
          }
          return { replayed: true, response: existing.rows[0].response };
        }
        await client.query(
          `INSERT INTO identity_request_idempotency (scope_key, fingerprint, admin_id, response)
           VALUES ($1, $2, $3, $4::jsonb)`,
          [String(scopeKey), fingerprint, String(adminId || ''), JSON.stringify(response || {})],
        );
        return { replayed: false, response };
      });
    },
    async noticeStatus(eventId) {
      await ready();
      const found = await pool.query(
        'SELECT delivered_at FROM identity_notice_outbox WHERE event_id = $1',
        [String(eventId)],
      );
      if (!found.rows[0]) return 'missing';
      return found.rows[0].delivered_at ? 'delivered' : 'pending';
    },
    async noticeCounts() {
      await ready();
      const found = await pool.query(
        `SELECT
           count(*) FILTER (WHERE delivered_at IS NULL)::int AS pending,
           count(*) FILTER (WHERE delivered_at IS NULL AND attempts >= 3)::int AS stuck
         FROM identity_notice_outbox`,
      );
      return { pending: found.rows[0].pending || 0, stuck: found.rows[0].stuck || 0 };
    },
    async processPendingNotices(limit, handler, shouldStop) {
      await ready();
      const client = await pool.connect();
      const delivered = [];
      const failed = [];
      try {
        await client.query('BEGIN');
        const found = await client.query(
          `SELECT event_id, user_id, payload
             FROM identity_notice_outbox
            WHERE delivered_at IS NULL
              AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
            ORDER BY event_id
            FOR UPDATE SKIP LOCKED
            LIMIT $1`,
          [Math.max(1, Math.min(50, Number(limit) || 20))],
        );
        for (const row of found.rows) {
          if (typeof shouldStop === 'function' && shouldStop()) break;
          try {
            if (hooks.beforeNoticeDeliver) await hooks.beforeNoticeDeliver(row);
            await handler(row);
            if (fault === 'mark-deliver-fail') {
              fault = null;
              throw fail(503, 'NOTICE_MARK_FAILED', 'تعذر تثبيت التسليم');
            }
            const updated = await client.query(
              `UPDATE identity_notice_outbox
                  SET delivered_at = NOW()
                WHERE event_id = $1 AND delivered_at IS NULL`,
              [row.event_id],
            );
            if (updated.rowCount === 1) delivered.push(row.event_id);
          } catch (err) {
            failed.push(row.event_id);
            await client.query(
              `UPDATE identity_notice_outbox
                  SET attempts = attempts + 1,
                      last_error = $2,
                      next_attempt_at = NOW() + (attempts * INTERVAL '200 milliseconds')
                WHERE event_id = $1 AND delivered_at IS NULL`,
              [row.event_id, String(err && err.message ? err.message : err).slice(0, 300)],
            );
          }
        }
        await client.query('COMMIT');
        return { available: true, reason: '', delivered, failed };
      } catch (err) {
        try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
        throw err;
      } finally {
        client.release();
      }
    },
    async pendingNotices(limit = 20) {
      await ready();
      const found = await pool.query(
        `SELECT event_id, user_id, payload, attempts, last_error, next_attempt_at
         FROM identity_notice_outbox
         WHERE delivered_at IS NULL
           AND (next_attempt_at IS NULL OR next_attempt_at <= NOW())
         ORDER BY event_id
         LIMIT $1`,
        [Math.max(1, Math.min(50, Number(limit) || 20))],
      );
      return found.rows;
    },
    async markNoticeDelivered(eventId) {
      await ready();
      const updated = await pool.query(
        `UPDATE identity_notice_outbox
           SET delivered_at = NOW()
         WHERE event_id = $1 AND delivered_at IS NULL`,
        [String(eventId)],
      );
      return updated.rowCount === 1;
    },
    async recordNoticeFailure(eventId, message) {
      await ready();
      await pool.query(
        `UPDATE identity_notice_outbox
           SET attempts = attempts + 1,
               last_error = $2,
               next_attempt_at = NOW() + (attempts * INTERVAL '200 milliseconds')
         WHERE event_id = $1 AND delivered_at IS NULL`,
        [String(eventId), String(message || '').slice(0, 300)],
      );
    },
    async saveUserAndIssueTokens({ user, expectedVersion, accessToken, refreshToken }) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        const saved = await updateUser(client, user, expectedVersion);
        if (hooks.beforeIssueTokens) await hooks.beforeIssueTokens();
        await client.query(
          'INSERT INTO identity_access_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
          [accessToken, saved.user.id, access.expiresAt(access.ACCESS_TTL_MS)],
        );
        await client.query(
          'INSERT INTO identity_refresh_tokens (token, user_id, phone, email, expires_at) VALUES ($1, $2, $3, $4, $5)',
          [refreshToken, saved.user.id, saved.user.phone || '', saved.user.email || '', access.expiresAt(access.REFRESH_TTL_MS)],
        );
        return saved;
      });
    },
    async issueTokens({ userId, accessToken, refreshToken, phone, email }) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        const existing = await client.query('SELECT id FROM identity_users WHERE id = $1', [String(userId)]);
        if (!existing.rows.length) throw fail(404, 'IDENTITY_NOT_FOUND', 'المستخدم غير موجود');
        await client.query(
          'INSERT INTO identity_access_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
          [accessToken, String(userId), access.expiresAt(access.ACCESS_TTL_MS)],
        );
        await client.query(
          'INSERT INTO identity_refresh_tokens (token, user_id, phone, email, expires_at) VALUES ($1, $2, $3, $4, $5)',
          [refreshToken, String(userId), phone || '', email || '', access.expiresAt(access.REFRESH_TTL_MS)],
        );
      });
    },
    async readSession(token) {
      await ready();
      assertRead();
      if (!token) return null;
      const result = await pool.query(
        `SELECT u.id, u.phone, u.email, u.document, u.version, t.expires_at, t.issued_at
           FROM identity_access_tokens t
           JOIN identity_users u ON u.id = t.user_id
          WHERE t.token = $1 AND t.revoked_at IS NULL`,
        [String(token)],
      );
      if (!result.rows.length) return null;
      const raw = result.rows[0];
      if (!access.stillValid(raw.expires_at, raw.issued_at, access.ACCESS_TTL_MS)) return null;
      const row = userFromRow(raw);
      return { userId: row.user.id, user: row.user, version: row.version };
    },
    async readRefresh(token) {
      await ready();
      assertRead();
      const result = await pool.query(
        `SELECT token, user_id, phone, email, expires_at, issued_at
           FROM identity_refresh_tokens
          WHERE token = $1 AND revoked_at IS NULL`,
        [String(token || '')],
      );
      const row = result.rows[0];
      if (!row || !access.stillValid(row.expires_at, row.issued_at, access.REFRESH_TTL_MS)) return null;
      return row;
    },
    async grantAccessToken({ refreshToken, accessToken }) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        const found = await client.query(
          `SELECT user_id, phone, email, expires_at, issued_at
             FROM identity_refresh_tokens
            WHERE token = $1 AND revoked_at IS NULL`,
          [String(refreshToken)],
        );
        if (!found.rows.length) return null;
        if (!access.stillValid(found.rows[0].expires_at, found.rows[0].issued_at, access.REFRESH_TTL_MS)) return null;
        const owner = await client.query('SELECT document FROM identity_users WHERE id = $1', [found.rows[0].user_id]);
        const document = owner.rows[0] && owner.rows[0].document;
        if (!document || access.isAccountDisabled(document)) return null;
        await client.query(
          'INSERT INTO identity_access_tokens (token, user_id, expires_at) VALUES ($1, $2, $3)',
          [accessToken, found.rows[0].user_id, access.expiresAt(access.ACCESS_TTL_MS)],
        );
        return found.rows[0];
      });
    },
    async revokeUserTokens(userId) {
      await ready();
      assertWrite();
      await pool.query(
        `UPDATE identity_access_tokens SET revoked_at = NOW()
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [String(userId)],
      );
      await pool.query(
        `UPDATE identity_refresh_tokens SET revoked_at = NOW()
          WHERE user_id = $1 AND revoked_at IS NULL`,
        [String(userId)],
      );
    },
    async savePasswordReset({ tokenHash, userId, expiresAt }) {
      await ready();
      assertWrite();
      await pool.query(
        `INSERT INTO identity_password_resets (token_hash, user_id, expires_at)
         VALUES ($1, $2, $3)
         ON CONFLICT (token_hash) DO NOTHING`,
        [String(tokenHash), String(userId), expiresAt],
      );
    },
    async consumePasswordReset({ tokenHash, passwordHash, passwordSalt }) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        const found = await client.query(
          `SELECT user_id, expires_at, used_at
             FROM identity_password_resets
            WHERE token_hash = $1
            FOR UPDATE`,
          [String(tokenHash)],
        );
        const row = found.rows[0];
        if (!row || row.used_at) return { ok: false, reason: 'invalid' };
        if (Date.parse(row.expires_at) <= Date.now()) return { ok: false, reason: 'expired' };
        const user = await client.query(
          'SELECT id, phone, email, document, version FROM identity_users WHERE id = $1 FOR UPDATE',
          [row.user_id],
        );
        if (!user.rows[0]) return { ok: false, reason: 'invalid' };
        const current = userFromRow(user.rows[0]);
        const next = {
          ...current.user,
          passwordHash,
          passwordSalt,
          updatedAt: new Date().toISOString(),
        };
        delete next.password;
        await updateUser(client, next, current.version);
        await client.query(
          'UPDATE identity_password_resets SET used_at = NOW() WHERE token_hash = $1',
          [String(tokenHash)],
        );
        await client.query(
          'UPDATE identity_access_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [row.user_id],
        );
        await client.query(
          'UPDATE identity_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [row.user_id],
        );
        return { ok: true, userId: row.user_id };
      });
    },
    async deleteUser(userId) {
      await ready();
      assertWrite();
      await withTransaction(async (client) => {
        await client.query(
          'UPDATE identity_access_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [String(userId)],
        );
        await client.query(
          'UPDATE identity_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [String(userId)],
        );
        await client.query('DELETE FROM identity_users WHERE id = $1', [String(userId)]);
        await client.query(
          `INSERT INTO identity_deleted_users (user_id) VALUES ($1)
           ON CONFLICT (user_id) DO NOTHING`,
          [String(userId)],
        );
      });
    },
    async beginDeletion(user, audit) {
      await ready();
      assertWrite();
      const snapshot = {
        id: String(user.id),
        phone: String(user.phone || ''),
        audit: audit || null,
      };
      await pool.query(
        `INSERT INTO identity_account_deletions (user_id, phase, snapshot)
         VALUES ($1, 'content', $2::jsonb)
         ON CONFLICT (user_id) DO UPDATE
           SET snapshot = CASE
             WHEN identity_account_deletions.phase = 'done' THEN identity_account_deletions.snapshot
             ELSE jsonb_set(
               EXCLUDED.snapshot,
               '{audit}',
               COALESCE(identity_account_deletions.snapshot->'audit', EXCLUDED.snapshot->'audit', 'null'::jsonb),
               true
             )
           END,
           phase = CASE
             WHEN identity_account_deletions.phase = 'done' THEN identity_account_deletions.phase
             ELSE 'content'
           END,
           updated_at = NOW()`,
        [snapshot.id, JSON.stringify(snapshot)],
      );
    },
    async listPendingDeletions() {
      await ready();
      assertRead();
      const result = await pool.query(
        `SELECT user_id, phase, snapshot FROM identity_account_deletions WHERE phase <> 'done'`,
      );
      return result.rows.map((row) => ({
        userId: row.user_id,
        phase: row.phase,
        snapshot: row.snapshot,
      }));
    },
    async getDeletion(userId) {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT user_id, phase, snapshot FROM identity_account_deletions WHERE user_id = $1',
        [String(userId)],
      );
      if (!result.rows.length) return null;
      return {
        userId: result.rows[0].user_id,
        phase: result.rows[0].phase,
        snapshot: result.rows[0].snapshot,
      };
    },
    async finishDeletion(userId, audit) {
      await ready();
      assertWrite();
      await withTransaction(async (client) => {
        if (audit) await insertAudit(client, audit);
        await client.query(
          'UPDATE identity_access_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [String(userId)],
        );
        await client.query(
          'UPDATE identity_refresh_tokens SET revoked_at = NOW() WHERE user_id = $1 AND revoked_at IS NULL',
          [String(userId)],
        );
        await client.query('DELETE FROM identity_users WHERE id = $1', [String(userId)]);
        await client.query(
          `INSERT INTO identity_deleted_users (user_id) VALUES ($1)
           ON CONFLICT (user_id) DO NOTHING`,
          [String(userId)],
        );
        await client.query(
          `UPDATE identity_account_deletions
             SET phase = 'done',
                 snapshot = jsonb_build_object('id', user_id),
                 updated_at = NOW()
           WHERE user_id = $1`,
          [String(userId)],
        );
      });
    },
    async getAdmin(id) {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, email, document, active, version FROM identity_admin_users WHERE id = $1',
        [String(id)],
      );
      return result.rows[0] ? adminFromRow(result.rows[0]) : null;
    },
    async findAdminByEmail(email) {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, email, document, active, version FROM identity_admin_users WHERE lower(email) = lower($1)',
        [blankToNull(email)],
      );
      return result.rows[0] ? adminFromRow(result.rows[0]) : null;
    },
    async listAdmins() {
      await ready();
      assertRead();
      const result = await pool.query(
        'SELECT id, email, document, active, version FROM identity_admin_users ORDER BY email',
      );
      return result.rows.map(adminFromRow);
    },
    async createAdmin(admin, audit) {
      await ready();
      assertWrite();
      try {
        return await withTransaction(async (client) => {
          const inserted = await client.query(
            `INSERT INTO identity_admin_users (id, email, document, active, version)
             VALUES ($1, $2, $3::jsonb, $4, 1)
             RETURNING id, email, document, active, version`,
            [
              String(admin.id),
              String(admin.email || '').toLowerCase(),
              JSON.stringify(admin),
              admin.active !== false,
            ],
          );
          if (audit) await insertAudit(client, audit);
          return adminFromRow(inserted.rows[0]);
        });
      } catch (err) {
        if (err && err.code === '23505') {
          throw fail(400, 'IDENTITY_CONFLICT', 'البريد مستخدم');
        }
        throw err;
      }
    },
    async saveAdmin(admin, expectedVersion, audit) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        const updated = await client.query(
          `UPDATE identity_admin_users
             SET email = $2, document = $3::jsonb, active = $4, version = version + 1, updated_at = NOW()
           WHERE id = $1 AND version = $5
           RETURNING id, email, document, active, version`,
          [
            String(admin.id),
            String(admin.email || '').toLowerCase(),
            JSON.stringify({ ...admin, id: String(admin.id) }),
            admin.active !== false,
            expectedVersion,
          ],
        );
        if (!updated.rows.length) {
          throw fail(409, 'IDENTITY_VERSION_CONFLICT', 'تعارض في تحديث حساب الإدارة');
        }
        if (audit) await insertAudit(client, audit);
        return adminFromRow(updated.rows[0]);
      });
    },
    async bootstrapAdmin(admin) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(482013)');
        const existing = await client.query('SELECT COUNT(*)::int AS n FROM identity_admin_users');
        if (existing.rows[0].n > 0) return { created: false };
        await client.query(
          `INSERT INTO identity_admin_users (id, email, document, active, version)
           VALUES ($1, $2, $3::jsonb, TRUE, 1)`,
          [String(admin.id), String(admin.email).toLowerCase(), JSON.stringify(admin)],
        );
        return { created: true };
      });
    },
    async importFromMemory(source) {
      await ready();
      assertWrite();
      return withTransaction(async (client) => {
        await client.query('SELECT pg_advisory_xact_lock(482015)');
        const state = await client.query(
          `SELECT status, report FROM identity_import_state WHERE id = 'store-json'`,
        );
        if (state.rows[0] && state.rows[0].status === 'complete') {
          return { status: 'complete', skipped: [], alreadyImported: true, report: state.rows[0].report };
        }
        const tombstones = await client.query('SELECT user_id FROM identity_deleted_users');
        const deleted = new Set(tombstones.rows.map((row) => row.user_id));
        const excludedDeleted = [];
        const excludedDeletedIds = [];
        const users = [...(source.users ? source.users.values() : [])].filter((user) => user && user.id);
        let insertedUsers = 0;
        let alreadyPresentUsers = 0;
        for (const user of users) {
          if (deleted.has(String(user.id))) {
            excludedDeleted.push({ id: String(user.id), reason: 'deleted_user', action: 'excluded' });
            excludedDeletedIds.push(String(user.id));
            continue;
          }
          try {
            const inserted = await client.query(
              `INSERT INTO identity_users (id, phone, email, document, version)
               VALUES ($1, $2, $3, $4::jsonb, 1)
               ON CONFLICT (id) DO NOTHING
               RETURNING id`,
              [String(user.id), blankToNull(user.phone), blankToNull(user.email), JSON.stringify(user)],
            );
            if (inserted.rowCount === 1) insertedUsers += 1;
            else alreadyPresentUsers += 1;
          } catch (err) {
            if (err && err.code === '23505') {
              const conflict = fail(409, 'IDENTITY_IMPORT_CONFLICT', 'تعارض أثناء ترحيل الهوية');
              conflict.userId = String(user.id);
              throw conflict;
            }
            throw err;
          }
        }
        const accessReport = await importSessions(client, 'identity_access_tokens', source.accessTokens, deleted, false);
        const refreshReport = await importSessions(client, 'identity_refresh_tokens', source.refreshTokens, deleted, true);
        let insertedAdmins = 0;
        let alreadyPresentAdmins = 0;
        const admins = [...(source.adminUsers ? source.adminUsers.values() : [])].filter((admin) => admin && admin.id && admin.email);
        for (const admin of admins) {
          const inserted = await client.query(
            `INSERT INTO identity_admin_users (id, email, document, active, version)
             VALUES ($1, $2, $3::jsonb, $4, 1)
             ON CONFLICT (id) DO NOTHING
             RETURNING id`,
            [String(admin.id), String(admin.email).toLowerCase(), JSON.stringify(admin), admin.active !== false],
          );
          if (inserted.rowCount === 1) insertedAdmins += 1;
          else alreadyPresentAdmins += 1;
        }
        const expectedIds = users
          .map((user) => String(user.id))
          .filter((id) => !deleted.has(id))
          .sort();
        const savedIds = (await client.query('SELECT id FROM identity_users ORDER BY id')).rows.map((row) => row.id);
        const missingUsers = expectedIds.filter((id) => !savedIds.includes(id));
        const unresolved = [
          ...accessReport.unresolved,
          ...refreshReport.unresolved,
          ...missingUsers.map((id) => ({ kind: 'user', id, reason: 'not_saved' })),
        ];
        const report = {
          users: {
            source: users.length,
            inserted: insertedUsers,
            alreadyPresent: alreadyPresentUsers,
            excludedDeleted,
          },
          accessTokens: accessReport,
          refreshTokens: refreshReport,
          admins: {
            source: admins.length,
            inserted: insertedAdmins,
            alreadyPresent: alreadyPresentAdmins,
          },
          savedIds,
          sourceIds: users.map((user) => String(user.id)).sort(),
          unresolved,
        };
        if (unresolved.length || insertedUsers + alreadyPresentUsers + excludedDeletedIds.length !== users.length) {
          const incomplete = fail(409, 'IDENTITY_IMPORT_INCOMPLETE', 'ترحيل الهوية غير مكتمل');
          incomplete.report = report;
          throw incomplete;
        }
        if (hooks.beforeImportCommit) await hooks.beforeImportCommit();
        await client.query(
          `INSERT INTO identity_import_state (id, status, report, finished_at)
           VALUES ('store-json', 'complete', $1::jsonb, NOW())
           ON CONFLICT (id) DO UPDATE
             SET status = 'complete', report = EXCLUDED.report, finished_at = NOW()`,
          [JSON.stringify(report)],
        );
        return { status: 'complete', skipped: excludedDeletedIds, excludedDeleted: excludedDeletedIds, report };
      });
    },
    async recordAudit(audit) {
      await ready();
      assertWrite();
      await withTransaction((client) => insertAudit(client, audit));
    },
    async importStatus() {
      await ready();
      assertRead();
      const result = await pool.query(
        `SELECT status, report FROM identity_import_state WHERE id = 'store-json'`,
      );
      return result.rows[0] || null;
    },
  };
}

async function importSessions(client, table, tokens, deleted, refresh) {
  const report = {
    source: 0,
    inserted: 0,
    alreadyPresent: 0,
    excludedDeleted: [],
    unresolved: [],
  };
  const entries = tokens ? [...tokens.entries()] : [];
  for (const [token, entry] of entries) {
    if (!entry || !entry.userId || !token) {
      report.unresolved.push({ kind: table, token: String(token || ''), reason: 'invalid_session', action: 'rejected' });
      continue;
    }
    report.source += 1;
    const userId = String(entry.userId);
    if (deleted.has(userId)) {
      report.excludedDeleted.push({ token: String(token), userId, reason: 'deleted_user', action: 'excluded' });
      continue;
    }
    const inserted = refresh
      ? await client.query(
        `INSERT INTO identity_refresh_tokens (token, user_id, phone, email, expires_at)
         SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM identity_users WHERE id = $2)
         ON CONFLICT (token) DO NOTHING
         RETURNING token`,
        [String(token), userId, entry.phone || '', entry.email || '', entry.expiresAt || null],
      )
      : await client.query(
        `INSERT INTO identity_access_tokens (token, user_id, expires_at)
         SELECT $1, $2, $3 WHERE EXISTS (SELECT 1 FROM identity_users WHERE id = $2)
         ON CONFLICT (token) DO NOTHING
         RETURNING token`,
        [String(token), userId, entry.expiresAt || null],
      );
    if (inserted.rowCount === 1) {
      report.inserted += 1;
      continue;
    }
    const existing = await client.query(`SELECT token, user_id FROM ${table} WHERE token = $1`, [String(token)]);
    if (existing.rowCount === 1) {
      if (String(existing.rows[0].user_id) !== userId) {
        report.unresolved.push({
          kind: table,
          token: String(token),
          userId,
          existingUserId: String(existing.rows[0].user_id),
          reason: 'owner_mismatch',
          action: 'rejected',
        });
        continue;
      }
      report.alreadyPresent += 1;
      continue;
    }
    report.unresolved.push({
      kind: table,
      token: String(token),
      userId,
      reason: 'missing_user',
      action: 'not_imported',
    });
  }
  return report;
}

module.exports = { openIdentityStore };
