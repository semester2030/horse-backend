#!/bin/bash
# Commerce checkout tests against nomas_p3_store_isolated only.
# Creates that database if it is missing. Does not drop databases and does not
# connect the suite to any other name.
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${PATH:-}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
URL="${COMMERCE_TEST_DATABASE_URL:-postgresql://127.0.0.1:5432/nomas_p3_store_isolated}"
node -e '
const { assertIsolatedTestDatabase } = require("./src/storage/isolated_database");
const target = assertIsolatedTestDatabase(process.argv[1]);
if (target.database !== "nomas_p3_store_isolated") {
  console.error("REFUSED reason=commerce suite is bound to nomas_p3_store_isolated");
  process.exit(3);
}
console.log("database=" + target.database);
' "$URL"
PGHOST="$(node -e 'const u=new URL(process.argv[1]); process.stdout.write(u.hostname||"127.0.0.1")' "$URL")"
PGPORT="$(node -e 'const u=new URL(process.argv[1]); process.stdout.write(u.port||"5432")' "$URL")"
PGUSER="$(node -e 'const u=new URL(process.argv[1]); process.stdout.write(decodeURIComponent(u.username||""))' "$URL")"
PGPASSWORD_FROM_URL="$(node -e 'const u=new URL(process.argv[1]); process.stdout.write(decodeURIComponent(u.password||""))' "$URL")"
if [ -n "$PGPASSWORD_FROM_URL" ]; then
  export PGPASSWORD="$PGPASSWORD_FROM_URL"
fi
unset PGPASSWORD_FROM_URL
PSQL=(psql -h "$PGHOST" -p "$PGPORT")
CREATEDB=(createdb -h "$PGHOST" -p "$PGPORT")
if [ -n "$PGUSER" ]; then
  PSQL+=(-U "$PGUSER")
  CREATEDB+=(-U "$PGUSER")
fi
EXISTS="$("${PSQL[@]}" -d postgres -tAc "SELECT 1 FROM pg_database WHERE datname = 'nomas_p3_store_isolated'" || true)"
if [ "$(printf '%s' "$EXISTS" | tr -d '[:space:]')" != "1" ]; then
  "${CREATEDB[@]}" nomas_p3_store_isolated
fi
export COMMERCE_TEST_DATABASE_URL="$URL"
echo "COMMAND=node --test --test-concurrency=1 src/storage/commerce_store.pg.test.js src/storage/commerce_store2.pg.test.js src/storage/commerce_store3.pg.test.js src/storage/commerce_store4.pg.test.js src/storage/identity_store.pg.test.js src/storage/identity_store5_rc2.pg.test.js src/storage/identity_store5_rc3.pg.test.js src/storage/domain_store_p3.pg.test.js src/storage/domain_closure_rc2.pg.test.js src/storage/domain_closure_rc3.pg.test.js src/storage/domain_closure_rc4.pg.test.js src/storage/domain_closure_rc5.pg.test.js src/storage/domain_closure_rc6.pg.test.js src/storage/domain_closure_rc7.pg.test.js src/storage/domain_closure_rc8.pg.test.js src/storage/domain_closure_rc9.pg.test.js src/storage/domain_closure_rc10.pg.test.js src/storage/domain_closure_rc11.pg.test.js"
echo "LABEL=LIVE-POSTGRES"
node --test --test-concurrency=1 src/storage/commerce_store.pg.test.js src/storage/commerce_store2.pg.test.js src/storage/commerce_store3.pg.test.js src/storage/commerce_store4.pg.test.js src/storage/identity_store.pg.test.js src/storage/identity_store5_rc2.pg.test.js src/storage/identity_store5_rc3.pg.test.js src/storage/domain_store_p3.pg.test.js src/storage/domain_closure_rc2.pg.test.js src/storage/domain_closure_rc3.pg.test.js src/storage/domain_closure_rc4.pg.test.js src/storage/domain_closure_rc5.pg.test.js src/storage/domain_closure_rc6.pg.test.js src/storage/domain_closure_rc7.pg.test.js src/storage/domain_closure_rc8.pg.test.js src/storage/domain_closure_rc9.pg.test.js src/storage/domain_closure_rc10.pg.test.js src/storage/domain_closure_rc11.pg.test.js
