-- Business documents that were still process memory or store.json.
-- One table per collection. Flexible fields stay in payload.
-- Critical identity of each row is id, owner_id, status, and version.

DO $$
DECLARE
  name text;
  names text[] := ARRAY[
    'horses', 'favorites', 'bookings',
    'transport_requests', 'negotiations', 'offers', 'negotiation_events',
    'trips', 'trip_events', 'drivers', 'vehicles',
    'tracking_sessions', 'tracking_history', 'tracking_events',
    'evidence_records', 'evidence_events',
    'services', 'videos', 'video_comments', 'image_assets',
    'messages', 'content_reports',
    'experts', 'expert_requests', 'expert_ratings', 'contact_leads',
    'professional_entities', 'entity_listing_relations', 'entity_weekly_collections',
    'service_places',
    'idempotency_keys', 'store_offer_attempts', 'cart_mutations',
    'audit_events'
  ];
BEGIN
  FOREACH name IN ARRAY names LOOP
    EXECUTE format(
      'CREATE TABLE IF NOT EXISTS domain_%I (
         id TEXT PRIMARY KEY,
         owner_id TEXT,
         status TEXT,
         version INTEGER NOT NULL DEFAULT 1,
         payload JSONB NOT NULL,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )',
      name
    );
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS domain_%I_owner ON domain_%I (owner_id)',
      name, name
    );
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS domain_import_state (
  id TEXT PRIMARY KEY,
  status TEXT NOT NULL,
  report JSONB NOT NULL,
  finished_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS auth_otp_codes (
  phone TEXT PRIMARY KEY,
  code TEXT NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  consumed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS auth_setup_tokens (
  token TEXT PRIMARY KEY,
  payload JSONB NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS auth_rate_buckets (
  bucket TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  reset_at TIMESTAMPTZ NOT NULL
);
