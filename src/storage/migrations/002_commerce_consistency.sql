-- Consistency for commerce rows already created by 001.
-- Does not alter auction tables.

CREATE TABLE IF NOT EXISTS commerce_outbox (
  id BIGSERIAL PRIMARY KEY,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  delivered_at TIMESTAMPTZ
);

ALTER TABLE commerce_carts
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

ALTER TABLE commerce_orders
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS commerce_outbox_pending_idx
  ON commerce_outbox (id)
  WHERE delivered_at IS NULL;
