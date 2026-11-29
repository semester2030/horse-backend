'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const UP = [
  { id: '004_identity', file: '004_identity.sql' },
  { id: '005_identity_lifecycle', file: '005_identity_lifecycle.sql' },
  { id: '008_identity_notice_outbox', file: '008_identity_notice_outbox.sql' },
  { id: '009_identity_notice_retry', file: '009_identity_notice_retry.sql' },
  { id: '010_identity_session_expiry', file: '010_identity_session_expiry.sql' },
];
const DOWN = '004_identity.down.sql';

async function runIdentityMigrations(pool) {
  const client = await pool.connect();
  const applied = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(482014)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS identity_schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const migration of UP) {
      const existing = await client.query(
        'SELECT id FROM identity_schema_migrations WHERE id = $1',
        [migration.id],
      );
      if (existing.rows.length) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, migration.file), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO identity_schema_migrations (id) VALUES ($1)', [
        migration.id,
      ]);
      applied.push(migration.id);
    }
    await client.query('COMMIT');
    return applied;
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

async function rollbackIdentityMigrations(pool) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, DOWN), 'utf8');
  await pool.query(sql);
}

module.exports = {
  runIdentityMigrations,
  rollbackIdentityMigrations,
};
