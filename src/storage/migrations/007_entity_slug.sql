-- Unique public slug for professional entities.
-- Existing duplicate slugs stop the migration and are left unchanged.

DO $$
DECLARE
  dup_count int;
BEGIN
  SELECT COUNT(*) INTO dup_count FROM (
    SELECT lower(payload->>'publicSlug') AS slug
    FROM domain_professional_entities
    WHERE COALESCE(payload->>'publicSlug', '') <> ''
    GROUP BY 1
    HAVING COUNT(*) > 1
  ) conflicts;
  IF dup_count > 0 THEN
    RAISE EXCEPTION 'SLUG_CONFLICT_EXISTING count=% — resolve duplicate publicSlug values before adding the unique index', dup_count;
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS domain_professional_entities_public_slug
  ON domain_professional_entities (lower(payload->>'publicSlug'))
  WHERE COALESCE(payload->>'publicSlug', '') <> '';
