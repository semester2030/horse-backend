#!/bin/bash
# Re-run auction_core against an isolated Postgres database only.
# Refuses the primary nomas_auctions database. Does not create or drop databases.
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${PATH:-}"
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
URL="${AUCTIONS_TEST_DATABASE_URL:-}"
if [ -z "$URL" ]; then
  echo "NOT_RUN reason=AUCTIONS_TEST_DATABASE_URL is unset"
  echo "Set it to an isolated database, for example:"
  echo "  AUCTIONS_TEST_DATABASE_URL=postgresql://127.0.0.1:5432/nomas_p2_rc2c_isolated $0"
  exit 2
fi
cd "$ROOT"
if ! node -e '
const { assertIsolatedTestDatabase } = require("./src/storage/isolated_database");
try {
  const target = assertIsolatedTestDatabase(process.argv[1]);
  console.log("database=" + target.database);
  console.log("host=" + target.host);
} catch (err) {
  console.error("REFUSED reason=" + (err && err.message ? err.message : "invalid database url"));
  process.exit(3);
}
' "$URL"; then
  exit 3
fi
export ENABLE_AUCTIONS=true
export AUCTIONS_TEST_DATABASE_URL="$URL"
echo "COMMAND=node --test --test-concurrency=1 auctions/auction_core.test.js"
echo "DATABASE_URL_HOST_ONLY=$(printf '%s' "$URL" | sed -E 's#//[^@]*@#//***@#')"
set +e
node --test --test-concurrency=1 --test-reporter=tap auctions/auction_core.test.js > /tmp/nomas_auction_core.tap
CODE=$?
set -e
node -e '
const fs = require("fs");
const tap = fs.readFileSync("/tmp/nomas_auction_core.tap","utf8");
const pick = (name) => {
  const m = tap.match(new RegExp("^# " + name + " (\\d+)$", "m"));
  return m ? Number(m[1]) : null;
};
console.log(JSON.stringify({
  tests: pick("tests"),
  pass: pick("pass"),
  fail: pick("fail"),
  skipped: pick("skipped"),
  exitCode: Number(process.argv[1]),
}, null, 2));
' "$CODE"
exit "$CODE"
