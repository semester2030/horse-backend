-- Commerce checkout domain. Does not alter auction tables.

CREATE TABLE IF NOT EXISTS commerce_catalog_items (
  id TEXT PRIMARY KEY,
  seller_id TEXT NOT NULL,
  stock_quantity INTEGER CHECK (stock_quantity IS NULL OR stock_quantity >= 0),
  price NUMERIC(12, 2) NOT NULL CHECK (price > 0),
  status TEXT NOT NULL DEFAULT 'active',
  category TEXT NOT NULL,
  payload JSONB NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);

CREATE INDEX IF NOT EXISTS commerce_catalog_seller_idx
  ON commerce_catalog_items (seller_id);

CREATE TABLE IF NOT EXISTS commerce_carts (
  user_id TEXT PRIMARY KEY,
  items JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS commerce_orders (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  seller_id TEXT NOT NULL,
  total NUMERIC(12, 2) NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS commerce_orders_user_idx ON commerce_orders (user_id);
CREATE INDEX IF NOT EXISTS commerce_orders_seller_idx ON commerce_orders (seller_id);

CREATE TABLE IF NOT EXISTS commerce_checkout_attempts (
  user_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  order_ids TEXT[] NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, idempotency_key),
  CONSTRAINT commerce_checkout_state_chk CHECK (state IN ('pending', 'committed'))
);
