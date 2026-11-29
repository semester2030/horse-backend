-- Retry metadata for identity notices, and verification idempotency.
-- Additive only. Existing rows stay pending and are retried.

ALTER TABLE identity_notice_outbox
  ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT NOT NULL DEFAULT '',
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS identity_request_idempotency (
  scope_key TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  admin_id TEXT NOT NULL DEFAULT '',
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
