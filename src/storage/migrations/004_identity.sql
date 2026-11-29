-- Identity and sessions. Separate from commerce tables.
-- App user passwords stay in the document, matching the existing account record.
-- Admin password hashes and salts stay in the document and are not regenerated.

CREATE TABLE IF NOT EXISTS identity_users (
  id TEXT PRIMARY KEY,
  phone TEXT,
  email TEXT,
  document JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS identity_users_phone_uidx
  ON identity_users (phone)
  WHERE phone IS NOT NULL AND phone <> '';

CREATE UNIQUE INDEX IF NOT EXISTS identity_users_email_uidx
  ON identity_users (lower(email))
  WHERE email IS NOT NULL AND email <> '';

CREATE TABLE IF NOT EXISTS identity_access_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES identity_users (id) ON DELETE CASCADE,
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS identity_access_tokens_user_idx
  ON identity_access_tokens (user_id);

CREATE TABLE IF NOT EXISTS identity_refresh_tokens (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES identity_users (id) ON DELETE CASCADE,
  phone TEXT NOT NULL DEFAULT '',
  email TEXT NOT NULL DEFAULT '',
  issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS identity_refresh_tokens_user_idx
  ON identity_refresh_tokens (user_id);

CREATE TABLE IF NOT EXISTS identity_admin_users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL,
  document JSONB NOT NULL,
  active BOOLEAN NOT NULL DEFAULT TRUE,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS identity_admin_users_email_uidx
  ON identity_admin_users (lower(email));
