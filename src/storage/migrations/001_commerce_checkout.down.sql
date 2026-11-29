-- Rollback of 001_commerce_checkout. Drops only commerce checkout tables.

DROP TABLE IF EXISTS commerce_checkout_attempts;
DROP TABLE IF EXISTS commerce_orders;
DROP TABLE IF EXISTS commerce_carts;
DROP TABLE IF EXISTS commerce_catalog_items;
DROP TABLE IF EXISTS commerce_schema_migrations;
