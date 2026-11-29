'use strict';

const fs = require('fs');
const path = require('path');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');
const UP = [
  { id: '001_commerce_checkout', file: '001_commerce_checkout.sql' },
  { id: '002_commerce_consistency', file: '002_commerce_consistency.sql' },
  { id: '003_commerce_cart_notify', file: '003_commerce_cart_notify.sql' },
];
const DOWN = [
  '003_commerce_cart_notify.down.sql',
  '002_commerce_consistency.down.sql',
  '001_commerce_checkout.down.sql',
];

async function ensureMigrationsTable(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS commerce_schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function runCommerceMigrations(pool) {
  await ensureMigrationsTable(pool);
  const applied = [];
  for (const migration of UP) {
    const existing = await pool.query(
      'SELECT id FROM commerce_schema_migrations WHERE id = $1',
      [migration.id],
    );
    if (existing.rows.length) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, migration.file), 'utf8');
    await pool.query('BEGIN');
    try {
      await pool.query(sql);
      await pool.query('INSERT INTO commerce_schema_migrations (id) VALUES ($1)', [
        migration.id,
      ]);
      await pool.query('COMMIT');
      applied.push(migration.id);
    } catch (err) {
      await pool.query('ROLLBACK');
      throw err;
    }
  }
  return applied;
}

async function rollbackCommerceMigrations(pool) {
  for (const file of DOWN) {
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    await pool.query(sql);
  }
}

module.exports = {
  runCommerceMigrations,
  rollbackCommerceMigrations,
};
