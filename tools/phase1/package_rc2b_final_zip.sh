#!/bin/bash
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${PATH:-}"
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
BACKEND="$REPO/backend"
DOCS="$REPO/docs/backend-development"
NAME="NOMAS_BACKEND_RESTRUCTURE_P1P2_RC2B_FINAL"
STAGING="$(mktemp -d)"
PKG="$STAGING/$NAME"
UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$PKG"

rsync -a \
  --exclude node_modules --exclude '.git' --exclude '.env' --exclude '.env.*' \
  --exclude 'data/store.json' --exclude 'coverage' --exclude '.DS_Store' \
  --exclude 'index.js.bak_pre_rc2' --exclude '*.log' \
  "$BACKEND/" "$PKG/backend/"

mkdir -p "$PKG/docs/backend-development"
rsync -a --exclude node_modules --exclude '_zip' --exclude '.DS_Store' \
  "$DOCS/" "$PKG/docs/backend-development/"

mkdir -p "$PKG/evidence"
rsync -a "$BACKEND/evidence/phase1_restructure_20261008/" "$PKG/evidence/phase1_restructure_20261008/"

mkdir -p "$PKG/diffs"
( cd "$BACKEND" && git rev-parse HEAD > "$PKG/diffs/BASELINE_HEAD.txt" && git status -sb > "$PKG/diffs/WORKING_TREE_STATUS.txt" || true
  git diff HEAD -- index.js ws_hub.js src/bootstrap/startServer.js > "$PKG/diffs/rc2b_core.patch" || true )

cp "$BACKEND/evidence/phase1_restructure_20261008/RC2B_FINAL_REPORT_AR.txt" "$PKG/RC2B_FINAL_REPORT_AR.txt"

cat > "$PKG/README_AR.txt" <<READ
NOMAS — ${NAME}
UTC: ${UTC}

هذه حزمة تنفيذ الباك اند (ليست backend-development.zip).

إعادة الفحص:
  cd backend && npm ci
  node --test --test-isolation=none --test-force-exit \\
    src/bootstrap/createApp.smoke.test.js \\
    src/bootstrap/startServer.lifecycle.test.js \\
    src/modules/cart/cart_http.test.js \\
    src/modules/cart/cart_integration.test.js \\
    cart_intent.test.js \\
    tools/phase1/extract_routes_live.test.js
  node tools/phase1/extract_routes_live.js
  cd ../docs/backend-development && node tools/validate_reference.js && node tools/selftest_rc4_ref01.js

ملاحظة: --test-isolation=none لأن سجلات JSON المنظمة تكسر عزل subprocess.
READ

(
  cd "$PKG"
  find . -type f ! -name MANIFEST.sha256 ! -name VERIFY_LOG.txt | sed 's|^\./||' | sort | while IFS= read -r f; do
    if stat -f%z "$f" >/dev/null 2>&1; then sz=$(stat -f%z "$f"); else sz=$(stat -c%s "$f"); fi
    hash=$(shasum -a 256 "$f" | awk '{print $1}')
    printf '%s %s %s\n' "$f" "$sz" "$hash"
  done > MANIFEST.sha256
)

OUT_DIR="$HOME/Desktop"
ZIP="$OUT_DIR/${NAME}.zip"
rm -f "$ZIP"
( cd "$STAGING" && zip -rq "$ZIP" "$NAME" )

VERIFY="$(mktemp -d)"
unzip -q "$ZIP" -d "$VERIFY"
FAIL=0
while read -r path sz hash; do
  [ -z "${path:-}" ] && continue
  f="$VERIFY/$NAME/$path"
  h=$(shasum -a 256 "$f" | awk '{print $1}')
  if [ "$h" != "$hash" ]; then echo "MISMATCH $path"; FAIL=1; fi
done < "$VERIFY/$NAME/MANIFEST.sha256"

{
  echo "UTC=$UTC"
  echo "node=$(node -v)"
  echo "manifest_ok=$([ "$FAIL" -eq 0 ] && echo true || echo false)"
  echo "--- npm ci ---"
  cd "$VERIFY/$NAME/backend"
  npm ci --omit=dev 2>&1 | tail -15
  echo "npm_ci_exit=$?"
  echo "--- tests ---"
  set +e
  node --test --test-isolation=none --test-force-exit \
    src/bootstrap/createApp.smoke.test.js \
    src/bootstrap/startServer.lifecycle.test.js \
    src/modules/cart/cart_http.test.js \
    src/modules/cart/cart_integration.test.js \
    cart_intent.test.js \
    tools/phase1/extract_routes_live.test.js 2>&1 | tee /tmp/rc2b_verify_tests.txt | tail -25
  echo "tests_exit=${PIPESTATUS[0]}"
  set -e
  echo "--- extract ---"
  node tools/phase1/extract_routes_live.js 2>&1 | tail -8
  echo "--- validate ---"
  cd "$VERIFY/$NAME/docs/backend-development"
  node tools/validate_reference.js 2>&1 | tail -8
  node tools/selftest_rc4_ref01.js 2>&1 | tail -8
} > "$VERIFY/$NAME/VERIFY_LOG.txt"

cp "$VERIFY/$NAME/VERIFY_LOG.txt" "$PKG/VERIFY_LOG.txt"
(
  cd "$PKG"
  find . -type f ! -name MANIFEST.sha256 | sed 's|^\./||' | sort | while IFS= read -r f; do
    if stat -f%z "$f" >/dev/null 2>&1; then sz=$(stat -f%z "$f"); else sz=$(stat -c%s "$f"); fi
    hash=$(shasum -a 256 "$f" | awk '{print $1}')
    printf '%s %s %s\n' "$f" "$sz" "$hash"
  done > MANIFEST.sha256
)
rm -f "$ZIP"
( cd "$STAGING" && zip -rq "$ZIP" "$NAME" )

VERIFY2="$(mktemp -d)"
unzip -q "$ZIP" -d "$VERIFY2"
FAIL2=0
while read -r path sz hash; do
  [ -z "${path:-}" ] && continue
  h=$(shasum -a 256 "$VERIFY2/$NAME/$path" | awk '{print $1}')
  if [ "$h" != "$hash" ]; then echo "FINAL MISMATCH $path"; FAIL2=1; fi
done < "$VERIFY2/$NAME/MANIFEST.sha256"
[ "$FAIL2" -eq 0 ]

SHA=$(shasum -a 256 "$ZIP" | awk '{print $1}')
mkdir -p "$REPO/delivery" "$HOME/Desktop/ملف مراجع تطبيق نوماس"
cp -f "$ZIP" "$REPO/delivery/"
cp -f "$ZIP" "$HOME/Desktop/ملف مراجع تطبيق نوماس/"
# Do NOT zip backend-development alone
echo "ZIP=$ZIP"
echo "SHA256=$SHA"
echo "BYTES=$(stat -f%z "$ZIP")"
tail -30 "$PKG/VERIFY_LOG.txt" || true
rm -rf "$STAGING" "$VERIFY" "$VERIFY2"
