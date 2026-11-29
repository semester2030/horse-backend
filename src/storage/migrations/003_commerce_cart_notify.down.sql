DROP INDEX IF EXISTS commerce_outbox_event_id_idx;
ALTER TABLE IF EXISTS commerce_outbox DROP COLUMN IF EXISTS event_id;
DROP TABLE IF EXISTS commerce_notifications;
DROP TABLE IF EXISTS commerce_cart_mutations;
