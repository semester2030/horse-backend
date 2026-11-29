-- Drops the domain and shared-auth tables created by 006_domain.sql.
-- Commerce and identity tables are not touched.
-- Irreversible without a backup of these rows.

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
    EXECUTE format('DROP TABLE IF EXISTS domain_%I', name);
  END LOOP;
END $$;

DROP TABLE IF EXISTS domain_import_state;
DROP TABLE IF EXISTS auth_otp_codes;
DROP TABLE IF EXISTS auth_setup_tokens;
DROP TABLE IF EXISTS auth_rate_buckets;
DROP TABLE IF EXISTS domain_schema_migrations;
