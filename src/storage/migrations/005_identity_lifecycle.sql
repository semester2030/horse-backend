-- Deletion tombstones, import state, and durable admin audit.
-- A completed import is not run again. A deleted user id is not restored.

CREATE TABLE IF NOT EXISTS identity_deleted_users (
  user_id TEXT PRIMARY KEY,
  deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS identity_import_state (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  report JSONB NOT NULL,
  finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS identity_audit_events (
  id TEXT PRIMARY KEY,
  at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor_id TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL DEFAULT '',
  entity_id TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  document JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS identity_account_deletions (
  user_id TEXT PRIMARY KEY,
  phase TEXT NOT NULL,
  snapshot JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
