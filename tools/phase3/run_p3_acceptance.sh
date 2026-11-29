#!/bin/bash
# Phase 3 acceptance. Fails when PostgreSQL or a required suite is missing.
# Does not treat a skipped PostgreSQL file as success.
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${PATH:-}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
if [ -z "${COMMERCE_TEST_DATABASE_URL:-}" ]; then
  export COMMERCE_TEST_DATABASE_URL="postgresql://127.0.0.1:5432/nomas_p3_store_isolated"
fi
bash tools/phase3/run_isolated_commerce_store.sh
export AUCTIONS_TEST_DATABASE_URL="${AUCTIONS_TEST_DATABASE_URL:-postgresql://127.0.0.1:5432/nomas_p2_rc2c_isolated}"
node -e '
const { assertIsolatedTestDatabase } = require("./src/storage/isolated_database");
const target = assertIsolatedTestDatabase(process.argv[1]);
if (target.database !== "nomas_p2_rc2c_isolated") process.exit(3);
' "$AUCTIONS_TEST_DATABASE_URL"
PGHOST="$(node -e 'const u=new URL(process.argv[1]); process.stdout.write(u.hostname||"127.0.0.1")' "$AUCTIONS_TEST_DATABASE_URL")"
PGPORT="$(node -e 'const u=new URL(process.argv[1]); process.stdout.write(u.port||"5432")' "$AUCTIONS_TEST_DATABASE_URL")"
EXISTS="$(psql -h "$PGHOST" -p "$PGPORT" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'nomas_p2_rc2c_isolated'" || true)"
if [ "$(printf '%s' "$EXISTS" | tr -d '[:space:]')" != "1" ]; then
  createdb -h "$PGHOST" -p "$PGPORT" nomas_p2_rc2c_isolated
fi
node --test --test-concurrency=1 auctions/auction_core.test.js
npm run test:p2
