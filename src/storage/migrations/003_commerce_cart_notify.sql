-- Cart mutation identity and durable notification delivery.
-- Does not alter auction tables.

CREATE TABLE IF NOT EXISTS commerce_cart_mutations (
  user_id TEXT NOT NULL,
  mutation_id TEXT NOT NULL,
  catalog_item_id TEXT NOT NULL,
  quantity INTEGER NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, mutation_id)
);

CREATE TABLE IF NOT EXISTS commerce_notifications (
  event_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  meta JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE commerce_outbox
  ADD COLUMN IF NOT EXISTS event_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS commerce_outbox_event_id_idx
  ON commerce_outbox (event_id);
