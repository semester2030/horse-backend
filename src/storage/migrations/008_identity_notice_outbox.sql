-- Durable notice intent committed with the identity change.
-- Delivery to domain_messages happens afterwards and can be retried.

CREATE TABLE IF NOT EXISTS identity_notice_outbox (
  event_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  delivered_at TIMESTAMPTZ
);
