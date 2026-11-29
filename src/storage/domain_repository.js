'use strict';

const fs = require('fs');
const { Pool } = require('pg');
const { assertIsolatedTestDatabase } = require('./isolated_database');
const { runDomainMigrations, rollbackDomainMigrations } = require('./domain_migrate');

const COLLECTION = {
  horses: 'horses',
  favorites: 'favorites',
  bookings: 'bookings',
  transportRequests: 'transport_requests',
  negotiations: 'negotiations',
  offers: 'offers',
  negotiationEvents: 'negotiation_events',
  trips: 'trips',
  tripEvents: 'trip_events',
  drivers: 'drivers',
  vehicles: 'vehicles',
  trackingSessions: 'tracking_sessions',
  trackingHistory: 'tracking_history',
  trackingEvents: 'tracking_events',
  evidenceRecords: 'evidence_records',
  evidenceEvents: 'evidence_events',
  services: 'services',
  videos: 'videos',
  videoComments: 'video_comments',
  imageAssets: 'image_assets',
  messages: 'messages',
  contentReports: 'content_reports',
  experts: 'experts',
  expertRequests: 'expert_requests',
  expertRatings: 'expert_ratings',
  contactLeads: 'contact_leads',
  professionalEntities: 'professional_entities',
  entityListingRelations: 'entity_listing_relations',
  entityWeeklyCollections: 'entity_weekly_collections',
  servicePlaces: 'service_places',
  idempotencyKeys: 'idempotency_keys',
  storeOfferAttempts: 'store_offer_attempts',
  cartMutations: 'cart_mutations',
  auditEvents: 'audit_events',
};

const MAP_KEYS = [
  'horses', 'favorites', 'bookings', 'transportRequests', 'negotiations', 'offers',
  'trips', 'drivers', 'vehicles', 'trackingSessions', 'evidenceRecords', 'services',
  'videos', 'imageAssets', 'experts', 'expertRequests', 'expertRatings', 'contactLeads',
  'professionalEntities', 'entityListingRelations', 'entityWeeklyCollections', 'servicePlaces',
  'idempotencyKeys', 'storeOfferAttempts', 'cartMutations',
];

const LIST_KEYS = [
  'negotiationEvents', 'tripEvents', 'trackingHistory', 'trackingEvents',
  'evidenceEvents', 'messages', 'contentReports', 'auditEvents',
];

const ALL_KEYS = [...MAP_KEYS, ...LIST_KEYS, 'videoComments'];

function tableName(storeKey) {
  const suffix = COLLECTION[storeKey];
  if (!suffix || !/^[a-z_]+$/.test(suffix)) {
    throw fail(500, 'DOMAIN_COLLECTION', 'مجموعة تخزين غير معروفة');
  }
  return `domain_${suffix}`;
}

function ownerOf(value) {
  if (!value || typeof value !== 'object') return null;
  return value.userId || value.ownerUserId || value.ownerId || value.sellerId || value.customerId || null;
}

function statusOf(value) {
  if (!value || typeof value !== 'object' || value.status == null) return null;
  return String(value.status);
}

function fail(status, code, message) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key]);
    return out;
  }
  return value;
}

function samePayload(left, right) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

async function waitBarrier() {
  if (process.env.DOMAIN_FLUSH_WAIT !== '1') return;
  const file = process.env.DOMAIN_FLUSH_BARRIER;
  if (!file) return;
  fs.writeFileSync(file, 'waiting');
  const started = Date.now();
  while (true) {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('go')) return;
    if (Date.now() - started > 8000) {
      throw fail(503, 'DOMAIN_BARRIER_TIMEOUT', 'انتهت مهلة حاجز الاختبار');
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function openDomainStore(databaseUrl) {
  const target = assertIsolatedTestDatabase(databaseUrl);
  if (target.database !== 'nomas_p3_store_isolated') {
    throw fail(500, 'DOMAIN_DATABASE_REFUSED', 'قاعدة المجال غير مسموحة');
  }
  const pool = new Pool({ connectionString: databaseUrl, max: 8 });
  let readyPromise = null;
  let closed = false;
  let fault = null;

  function assertOpen() {
    if (closed) throw fail(503, 'DOMAIN_CLOSED', 'اتصال المجال مغلق');
  }

  function commitBlocked(meta) {
    if (fault === 'commit') return true;
    if (fault && typeof fault === 'object' && fault.only) {
      const locks = [...(meta.locks || []), ...(meta.lock ? [meta.lock] : [])];
      return locks.includes(fault.only);
    }
    return false;
  }

  async function withTransaction(fn, meta = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      if (commitBlocked(meta)) {
        throw fail(503, 'DOMAIN_COMMIT_FAILED', 'تعذر اعتماد معاملة المجال');
      }
      await client.query('COMMIT');
      return result;
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
      throw err;
    } finally {
      client.release();
    }
  }

  async function ready() {
    assertOpen();
    if (!readyPromise) {
      readyPromise = runDomainMigrations(pool).catch((err) => {
        readyPromise = null;
        throw err;
      });
    }
    return readyPromise;
  }

  async function readRows(client, storeKey) {
    const result = await client.query(
      `SELECT id, owner_id, status, version, payload FROM ${tableName(storeKey)} ORDER BY id`,
    );
    return result.rows;
  }

  function materialize(keys, rowsByKey) {
    const local = {};
    const originals = new Map();
    for (const key of keys) {
      const rows = rowsByKey.get(key) || [];
      if (key === 'videoComments') {
        const grouped = {};
        for (const row of rows) {
          const payload = row.payload;
          const videoId = String(payload.videoId || 'unknown');
          if (!grouped[videoId]) grouped[videoId] = [];
          grouped[videoId].push(payload);
          originals.set(`videoComments\0${row.id}`, { version: row.version, json: JSON.stringify(payload) });
        }
        local.videoComments = grouped;
      } else if (LIST_KEYS.includes(key)) {
        local[key] = rows.map((row) => {
          originals.set(`${key}\0${row.id}`, { version: row.version, json: JSON.stringify(row.payload) });
          return row.payload;
        });
      } else {
        local[key] = new Map(rows.map((row) => {
          originals.set(`${key}\0${row.id}`, { version: row.version, json: JSON.stringify(row.payload) });
          return [row.id, row.payload];
        }));
      }
    }
    local.rowVersion = (key, id) => {
      const prev = originals.get(`${key}\0${id}`);
      return prev ? Number(prev.version) : null;
    };
    return { local, originals };
  }

  async function writeDoc(client, key, id, payload, prev) {
    const table = tableName(key);
    const json = JSON.stringify(payload);
    if (!prev) {
      const inserted = await client.query(
        `INSERT INTO ${table} (id, owner_id, status, version, payload)
         VALUES ($1, $2, $3, 1, $4::jsonb)
         ON CONFLICT (id) DO NOTHING
         RETURNING version`,
        [String(id), ownerOf(payload), statusOf(payload), json],
      );
      if (inserted.rowCount !== 1) {
        throw fail(409, 'DOMAIN_VERSION_CONFLICT', 'تعارض أثناء إدخال سجل المجال');
      }
      return;
    }
    if (prev.json === json) return;
    const updated = await client.query(
      `UPDATE ${table}
         SET owner_id = $3, status = $4, payload = $5::jsonb, version = version + 1, updated_at = NOW()
       WHERE id = $1 AND version = $2
       RETURNING version`,
      [String(id), prev.version, ownerOf(payload), statusOf(payload), json],
    );
    if (updated.rowCount !== 1) {
      throw fail(409, 'DOMAIN_VERSION_CONFLICT', 'تعارض إصدار في سجل المجال');
    }
  }

  async function deleteDocRow(client, key, id, version) {
    const removed = await client.query(
      `DELETE FROM ${tableName(key)} WHERE id = $1 AND version = $2`,
      [String(id), version],
    );
    if (removed.rowCount !== 1) {
      throw fail(409, 'DOMAIN_VERSION_CONFLICT', 'تعارض أثناء حذف سجل المجال');
    }
  }

  function listDocs(key, local) {
    if (key === 'videoComments') {
      const docs = [];
      const grouped = local.videoComments && typeof local.videoComments === 'object' ? local.videoComments : {};
      for (const [videoId, list] of Object.entries(grouped)) {
        if (!Array.isArray(list)) continue;
        list.forEach((value, index) => {
          if (!value || typeof value !== 'object') return;
          if (!value.id) value.id = `${videoId}:${index}`;
          if (!value.videoId) value.videoId = videoId;
          docs.push({ id: String(value.id), payload: value });
        });
      }
      return docs;
    }
    if (LIST_KEYS.includes(key)) {
      return (Array.isArray(local[key]) ? local[key] : []).filter((value) => value && value.id).map((value) => ({
        id: String(value.id),
        payload: value,
      }));
    }
    const map = local[key];
    if (!map || typeof map.entries !== 'function') return [];
    return [...map.entries()].map(([id, payload]) => ({ id: String(id), payload }));
  }

  async function flush(client, keys, local, originals) {
    for (const key of keys) {
      const seen = new Set();
      for (const doc of listDocs(key, local)) {
        seen.add(doc.id);
        await writeDoc(client, key, doc.id, doc.payload, originals.get(`${key}\0${doc.id}`));
      }
      for (const [docKey, prev] of originals.entries()) {
        if (!docKey.startsWith(`${key}\0`)) continue;
        const id = docKey.slice(key.length + 1);
        if (seen.has(id)) continue;
        await deleteDocRow(client, key, id, prev.version);
      }
    }
  }

  async function withUnit(keys, fn, options = {}) {
    await ready();
    if (fault === 'purge' && options.purpose === 'purge') {
      throw fail(503, 'DOMAIN_PURGE_FAILED', 'تعذر حفظ حذف المحتوى');
    }
    return withTransaction(async (client) => {
      const locks = [...new Set([...(options.locks || []), ...(options.lock ? [options.lock] : [])].map(String))].sort();
      for (const lock of locks) {
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1)::bigint)`, [lock]);
      }
      const rowsByKey = new Map();
      for (const key of keys) rowsByKey.set(key, await readRows(client, key));
      const { local, originals } = materialize(keys, rowsByKey);
      const result = await fn(local, client);
      if (options.barrier) await waitBarrier();
      await flush(client, keys, local, originals);
      return result;
    }, { lock: options.lock, locks: options.locks });
  }

  async function getDoc(storeKey, id) {
    await ready();
    const result = await pool.query(
      `SELECT id, version, payload FROM ${tableName(storeKey)} WHERE id = $1`,
      [String(id)],
    );
    return result.rows[0] ? { id: result.rows[0].id, version: result.rows[0].version, payload: result.rows[0].payload } : null;
  }

  async function readMap(storeKey) {
    await ready();
    const result = await pool.query(`SELECT id, payload FROM ${tableName(storeKey)}`);
    return new Map(result.rows.map((row) => [row.id, row.payload]));
  }

  async function saveDoc(storeKey, id, payload, expectedVersion) {
    await ready();
    return withTransaction(async (client) => {
      await waitBarrier();
      const json = JSON.stringify(payload);
      if (expectedVersion == null) {
        const inserted = await client.query(
          `INSERT INTO ${tableName(storeKey)} (id, owner_id, status, version, payload)
           VALUES ($1, $2, $3, 1, $4::jsonb)
           ON CONFLICT (id) DO NOTHING
           RETURNING version`,
          [String(id), ownerOf(payload), statusOf(payload), json],
        );
        if (inserted.rowCount !== 1) {
          throw fail(409, 'DOMAIN_VERSION_CONFLICT', 'السجل موجود ولا يمكن إدخاله من جديد');
        }
        return inserted.rows[0].version;
      }
      const updated = await client.query(
        `UPDATE ${tableName(storeKey)}
           SET owner_id = $3, status = $4, payload = $5::jsonb, version = version + 1, updated_at = NOW()
         WHERE id = $1 AND version = $2
         RETURNING version`,
        [String(id), expectedVersion, ownerOf(payload), statusOf(payload), json],
      );
      if (updated.rowCount !== 1) {
        throw fail(409, 'DOMAIN_VERSION_CONFLICT', 'تعارض إصدار في سجل المجال');
      }
      return updated.rows[0].version;
    });
  }

  async function deleteDoc(storeKey, id, expectedVersion) {
    await ready();
    return withTransaction(async (client) => {
      const removed = await client.query(
        `DELETE FROM ${tableName(storeKey)} WHERE id = $1 AND ($2::int IS NULL OR version = $2)`,
        [String(id), expectedVersion == null ? null : expectedVersion],
      );
      if (removed.rowCount !== 1) {
        throw fail(409, 'DOMAIN_VERSION_CONFLICT', 'تعارض أثناء حذف سجل المجال');
      }
    });
  }

  function collect(store) {
    const docs = [];
    const seen = new Set();
    const reject = [];
    function push(key, id, payload) {
      if (!id) {
        reject.push({ key, reason: 'missing_id' });
        return;
      }
      const mark = `${key}\0${id}`;
      if (seen.has(mark)) {
        reject.push({ key, id: String(id), reason: 'duplicate_in_source' });
        return;
      }
      seen.add(mark);
      docs.push({ key, id: String(id), payload });
    }
    for (const key of MAP_KEYS) {
      const map = store[key];
      if (!map || typeof map.entries !== 'function') continue;
      for (const [id, value] of map.entries()) push(key, id, value);
    }
    for (const key of LIST_KEYS) {
      const list = Array.isArray(store[key]) ? store[key] : [];
      list.forEach((value, index) => {
        if (!value || typeof value !== 'object') {
          reject.push({ key, reason: 'invalid_row', index });
          return;
        }
        push(key, value.id || value.eventId || '', value);
      });
    }
    const comments = store.videoComments && typeof store.videoComments === 'object' ? store.videoComments : {};
    for (const [videoId, list] of Object.entries(comments)) {
      if (!Array.isArray(list)) {
        reject.push({ key: 'videoComments', videoId, reason: 'invalid_row' });
        continue;
      }
      list.forEach((value, index) => {
        if (!value || typeof value !== 'object') {
          reject.push({ key: 'videoComments', videoId, index, reason: 'invalid_row' });
          return;
        }
        const id = value.id || `${videoId}:${index}`;
        push('videoComments', id, { ...value, id, videoId: value.videoId || videoId });
      });
    }
    return { docs, reject, groups: [...MAP_KEYS, ...LIST_KEYS, 'videoComments'] };
  }

  async function importFromMemory(store) {
    await ready();
    return withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(482017)');
      const state = await client.query(`SELECT status, report FROM domain_import_state WHERE id = 'store-json'`);
      if (state.rows[0] && state.rows[0].status === 'complete') {
        return { status: 'complete', alreadyImported: true, report: state.rows[0].report };
      }
      const { docs, reject } = collect(store);
      const unresolved = [...reject];
      let inserted = 0;
      let alreadyPresent = 0;
      let excludedDeleted = 0;
      const deleted = new Set();
      const tomb = await client.query(`SELECT to_regclass('public.identity_deleted_users') AS name`);
      if (tomb.rows[0] && tomb.rows[0].name) {
        const rows = await client.query('SELECT user_id FROM identity_deleted_users');
        for (const row of rows.rows) deleted.add(String(row.user_id));
      }
      const sourceIds = new Map();
      for (const doc of docs) {
        if (!sourceIds.has(doc.key)) sourceIds.set(doc.key, new Set());
        sourceIds.get(doc.key).add(doc.id);
      }
      for (const doc of docs) {
        const owner = ownerOf(doc.payload);
        if (owner && deleted.has(String(owner))) {
          excludedDeleted += 1;
          continue;
        }
        if (doc.key === 'videoComments' && doc.payload && doc.payload.videoId) {
          const videoId = String(doc.payload.videoId);
          const inSource = sourceIds.get('videos') && sourceIds.get('videos').has(videoId);
          if (!inSource) {
            const found = await client.query(`SELECT id FROM ${tableName('videos')} WHERE id = $1`, [videoId]);
            if (found.rowCount !== 1) {
              unresolved.push({ key: doc.key, id: doc.id, reason: 'missing_video', videoId });
              continue;
            }
          }
        }
        if (doc.key === 'bookings' && doc.payload && doc.payload.serviceId) {
          const serviceId = String(doc.payload.serviceId);
          const inSource = sourceIds.get('services') && sourceIds.get('services').has(serviceId);
          if (!inSource) {
            const found = await client.query(`SELECT id FROM ${tableName('services')} WHERE id = $1`, [serviceId]);
            if (found.rowCount !== 1) {
              unresolved.push({ key: doc.key, id: doc.id, reason: 'missing_service', serviceId });
              continue;
            }
          }
        }
        const row = await client.query(
          `INSERT INTO ${tableName(doc.key)} (id, owner_id, status, version, payload)
           VALUES ($1, $2, $3, 1, $4::jsonb)
           ON CONFLICT (id) DO NOTHING
           RETURNING id`,
          [doc.id, owner, statusOf(doc.payload), JSON.stringify(doc.payload)],
        );
        if (row.rowCount === 1) {
          inserted += 1;
          continue;
        }
        const existing = await client.query(
          `SELECT owner_id, payload FROM ${tableName(doc.key)} WHERE id = $1`,
          [doc.id],
        );
        if (existing.rowCount === 1 && String(existing.rows[0].owner_id || '') === String(owner || '') && samePayload(existing.rows[0].payload, doc.payload)) {
          alreadyPresent += 1;
          continue;
        }
        unresolved.push({
          key: doc.key,
          id: doc.id,
          reason: 'owner_or_payload_mismatch',
          existingOwnerId: existing.rows[0] ? existing.rows[0].owner_id : null,
        });
      }
      const report = {
        source: docs.length + reject.length,
        collected: docs.length,
        inserted,
        alreadyPresent,
        excludedDeleted,
        rejected: unresolved.length,
        collections: [...new Set(docs.map((doc) => doc.key))],
        unresolved,
      };
      if (unresolved.length || inserted + alreadyPresent + excludedDeleted !== docs.length) {
        const err = fail(409, 'DOMAIN_IMPORT_INCOMPLETE', 'ترحيل المجال غير مكتمل');
        err.report = report;
        throw err;
      }
      await client.query(
        `INSERT INTO domain_import_state (id, status, report, finished_at)
         VALUES ('store-json', 'complete', $1::jsonb, NOW())
         ON CONFLICT (id) DO UPDATE
           SET status = 'complete', report = EXCLUDED.report, finished_at = NOW()`,
        [JSON.stringify(report)],
      );
      return { status: 'complete', report };
    });
  }

  async function purgeUserContent(userId, extras = {}) {
    const { deleteUserAccount } = require('../../account_lifecycle');
    return withUnit(ALL_KEYS, (local) => {
      local.users = new Map([[String(userId), { id: String(userId), phone: extras.phone || '' }]]);
      local.catalogItems = new Map();
      local.carts = new Map();
      local.orders = new Map();
      local.accessTokens = new Map();
      local.refreshTokens = new Map();
      local.checkoutAttempts = new Map();
      return deleteUserAccount(local, userId, {
        allowMissingUser: true,
        user: { id: String(userId), phone: extras.phone || '' },
        otpCodes: new Map(),
        setupTokens: new Map(),
      });
    }, { lock: `account-delete:${userId}`, purpose: 'purge' });
  }

  async function acceptOfferDurable(input) {
    await ready();
    const preview = await getDoc('offers', input.offerId);
    if (!preview) return { ok: false, status: 404, message: 'العرض غير موجود' };
    const requestId = preview.payload && preview.payload.requestId;
    const negotiation = require('../modules/negotiation/negotiation_engine');
    return withUnit(
      ['offers', 'negotiations', 'negotiationEvents', 'transportRequests', 'bookings', 'trips', 'tripEvents', 'idempotencyKeys', 'services'],
      (local) => {
        const result = negotiation.acceptOffer({
          store: local,
          offerId: input.offerId,
          userId: input.userId,
          idFn: input.idFn,
          idempotencyKey: input.idempotencyKey,
          lockProvider: { tryAcquire() { return true; }, release() {} },
        });
        if (!result || result.ok === false) {
          throw fail(result && result.status ? result.status : 409, result && result.code ? result.code : 'OFFER_REJECTED', result && result.message ? result.message : 'تعذر قبول العرض');
        }
        return result;
      },
      { lock: `transport-request:${requestId || input.offerId}` },
    );
  }

  async function saveOtp(phone, code, ttlMs) {
    await ready();
    await pool.query(
      `INSERT INTO auth_otp_codes (phone, code, expires_at, attempts, consumed_at, locked_until)
       VALUES ($1, $2, NOW() + ($3 || ' milliseconds')::interval, 0, NULL, NULL)
       ON CONFLICT (phone) DO UPDATE
         SET code = EXCLUDED.code, expires_at = EXCLUDED.expires_at, attempts = 0, consumed_at = NULL, locked_until = NULL`,
      [String(phone), String(code), String(ttlMs)],
    );
  }

  async function consumeOtp(phone, code) {
    await ready();
    const result = await pool.query(
      `UPDATE auth_otp_codes
         SET consumed_at = NOW()
       WHERE phone = $1 AND code = $2 AND consumed_at IS NULL AND expires_at > NOW()
         AND (locked_until IS NULL OR locked_until <= NOW())
       RETURNING phone`,
      [String(phone), String(code)],
    );
    return result.rowCount === 1;
  }

  async function recordOtpFailure(phone) {
    await ready();
    await pool.query(
      `UPDATE auth_otp_codes
         SET attempts = attempts + 1,
             locked_until = CASE WHEN attempts + 1 >= 5 THEN NOW() + interval '15 minutes' ELSE locked_until END
       WHERE phone = $1 AND consumed_at IS NULL`,
      [String(phone)],
    );
  }

  async function otpLocked(phone) {
    await ready();
    const result = await pool.query(
      `SELECT locked_until FROM auth_otp_codes
       WHERE phone = $1 AND locked_until IS NOT NULL AND locked_until > NOW()`,
      [String(phone)],
    );
    return result.rowCount === 1;
  }

  async function claimSend(bucket, windowMs, max) {
    await ready();
    const result = await pool.query(
      `INSERT INTO auth_rate_buckets (bucket, count, reset_at)
       VALUES ($1, 1, NOW() + ($2 || ' milliseconds')::interval)
       ON CONFLICT (bucket) DO UPDATE
         SET count = CASE WHEN auth_rate_buckets.reset_at <= NOW() THEN 1 ELSE auth_rate_buckets.count + 1 END,
             reset_at = CASE
               WHEN auth_rate_buckets.reset_at <= NOW() THEN NOW() + ($2 || ' milliseconds')::interval
               ELSE auth_rate_buckets.reset_at
             END
       RETURNING count`,
      [String(bucket), String(windowMs)],
    );
    return Number(result.rows[0].count) <= max;
  }

  async function saveSetup(token, payload, ttlMs) {
    await ready();
    await pool.query(
      `INSERT INTO auth_setup_tokens (token, payload, expires_at)
       VALUES ($1, $2::jsonb, NOW() + ($3 || ' milliseconds')::interval)
       ON CONFLICT (token) DO NOTHING`,
      [String(token), JSON.stringify(payload), String(ttlMs)],
    );
  }

  async function consumeSetup(token) {
    await ready();
    const result = await pool.query(
      `UPDATE auth_setup_tokens
         SET consumed_at = NOW()
       WHERE token = $1 AND consumed_at IS NULL AND expires_at > NOW()
       RETURNING payload`,
      [String(token)],
    );
    return result.rows[0] ? result.rows[0].payload : null;
  }

  return {
    collectionKeys: () => ALL_KEYS,
    ready,
    withUnit,
    getDoc,
    readMap,
    saveDoc,
    deleteDoc,
    importFromMemory,
    purgeUserContent,
    acceptOfferDurable,
    saveOtp,
    consumeOtp,
    recordOtpFailure,
    otpLocked,
    claimSend,
    saveSetup,
    consumeSetup,
    setFault(name) { fault = name || null; },
    async commitOps(ops) {
      const list = Array.isArray(ops) ? ops.filter((op) => op && COLLECTION[op.key] && op.id) : [];
      if (!list.length) return;
      await ready();
      await withTransaction(async (client) => {
        for (const op of list) {
          if (op.op === 'delete') {
            await client.query(`DELETE FROM ${tableName(op.key)} WHERE id = $1`, [String(op.id)]);
            continue;
          }
          const existing = await client.query(
            `SELECT version FROM ${tableName(op.key)} WHERE id = $1 FOR UPDATE`,
            [String(op.id)],
          );
          const json = JSON.stringify(op.payload);
          if (existing.rows[0]) {
            await client.query(
              `UPDATE ${tableName(op.key)}
               SET owner_id = $2, status = $3, version = version + 1, payload = $4::jsonb, updated_at = NOW()
               WHERE id = $1`,
              [String(op.id), ownerOf(op.payload), statusOf(op.payload), json],
            );
          } else {
            await client.query(
              `INSERT INTO ${tableName(op.key)} (id, owner_id, status, version, payload)
               VALUES ($1, $2, $3, 1, $4::jsonb)`,
              [String(op.id), ownerOf(op.payload), statusOf(op.payload), json],
            );
          }
        }
      });
    },
    appendDoc: async (client, storeKey, id, payload) => {
      await client.query(
        `INSERT INTO ${tableName(storeKey)} (id, owner_id, status, version, payload)
         VALUES ($1, $2, $3, 1, $4::jsonb)
         ON CONFLICT (id) DO NOTHING`,
        [String(id), ownerOf(payload), statusOf(payload), JSON.stringify(payload)],
      );
    },
    query: (sql, params) => pool.query(sql, params),
    rollbackMigrations: async () => {
      assertOpen();
      await rollbackDomainMigrations(pool);
      readyPromise = null;
    },
    migrate: () => ready(),
    close: async () => {
      if (closed) return;
      closed = true;
      await pool.end();
    },
  };
}

module.exports = { openDomainStore, COLLECTION };
