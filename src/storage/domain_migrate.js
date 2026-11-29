'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const UP = [
  { id: '006_domain', file: '006_domain.sql' },
  { id: '007_entity_slug', file: '007_entity_slug.sql' },
];
const DOWN = '006_domain.down.sql';

async function runDomainMigrations(pool) {
  const client = await pool.connect();
  const applied = [];
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(482016)');
    await client.query(`
      CREATE TABLE IF NOT EXISTS domain_schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    for (const migration of UP) {
      const existing = await client.query(
        'SELECT id FROM domain_schema_migrations WHERE id = $1',
        [migration.id],
      );
      if (existing.rows.length) continue;
      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, migration.file), 'utf8');
      await client.query(sql);
      await client.query('INSERT INTO domain_schema_migrations (id) VALUES ($1)', [migration.id]);
      applied.push(migration.id);
    }
    await client.query('COMMIT');
    return applied;
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) { /* already closed */ }
    throw err;
  } finally {
    client.release();
  }
}

async function rollbackDomainMigrations(pool) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, DOWN), 'utf8');
  await pool.query(sql);
}

module.exports = { runDomainMigrations, rollbackDomainMigrations };
