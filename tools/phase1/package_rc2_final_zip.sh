#!/bin/bash
# Package NOMAS_BACKEND_RESTRUCTURE_P1P2_RC2_FINAL.zip — full backend source for retest.
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${PATH:-}"
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
BACKEND="$REPO/backend"
DOCS="$REPO/docs/backend-development"
NAME="NOMAS_BACKEND_RESTRUCTURE_P1P2_RC2_FINAL"
STAGING="$(mktemp -d)"
PKG="$STAGING/$NAME"
UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

mkdir -p "$PKG"

# Full backend needed to npm ci + test (exclude secrets, user data, junk)
rsync -a \
  --exclude node_modules \
  --exclude '.git' \
  --exclude '.env' \
  --exclude '.env.*' \
  --exclude 'data/store.json' \
  --exclude 'data/*.json.bak' \
  --exclude 'coverage' \
  --exclude '.DS_Store' \
  --exclude 'index.js.bak_pre_rc2' \
  --exclude '*.log' \
  "$BACKEND/" "$PKG/backend/"

# Reference site (updated)
mkdir -p "$PKG/docs/backend-development"
rsync -a \
  --exclude node_modules \
  --exclude '_zip' \
  --exclude '.DS_Store' \
  "$DOCS/" "$PKG/docs/backend-development/"

# Evidence mirror at package root
mkdir -p "$PKG/evidence"
rsync -a "$BACKEND/evidence/phase1_restructure_20261008/" "$PKG/evidence/phase1_restructure_20261008/"

# Diffs vs baseline commit (backend git)
mkdir -p "$PKG/diffs"
(
  cd "$BACKEND"
  git rev-parse HEAD > "$PKG/diffs/BASELINE_HEAD.txt"
  git status -sb > "$PKG/diffs/WORKING_TREE_STATUS.txt" || true
  git diff HEAD -- index.js > "$PKG/diffs/index.js.vs_HEAD.patch" || true
  # New untracked sources in this batch
  if [ -d src ]; then
    tar -cf - src tools/phase1 2>/dev/null | tar -xf - -C "$PKG/diffs/" 2>/dev/null || true
  fi
)

# Pre-change note
cp "$BACKEND/evidence/phase1_restructure_20261008/PRE_CHANGE_BASELINE.txt" \
  "$PKG/diffs/PRE_CHANGE_BASELINE.txt" 2>/dev/null || true

cat > "$PKG/README_AR.txt" <<EOF
NOMAS — حزمة اعتماد RC2_FINAL لأول دفعة تنفيذ باك اند
الاسم: ${NAME}.zip
UTC التحزيم: ${UTC}

المحتويات
---------
backend/     مصدر الباك اند الحالي (كامل بما يلزم npm ci والاختبارات)
docs/backend-development/   موقع المرجع المحدّث
evidence/phase1_restructure_20261008/  الجرد والعقود وسجلات الاختبار
diffs/       فرق مقابل HEAD الأساس + حالة الشجرة
RC2_FINAL_REPORT_AR.txt
VERIFY_LOG.txt (بعد التحقق من الاستخراج)
MANIFEST.sha256

استبعاد: node_modules، .env، data/store.json، أسرار

إعادة الفحص من استخراج نظيف
---------------------------
1) unzip إلى مجلد فارغ
2) cd backend && npm ci
3) node --test src/bootstrap/createApp.smoke.test.js \\
         src/modules/cart/cart_http.test.js \\
         src/modules/cart/cart_integration.test.js \\
         cart_intent.test.js
4) node tools/phase1/extract_routes_live.js
5) cd ../docs/backend-development && node tools/validate_reference.js
6) node tools/selftest_rc4_ref01.js

حدود: لا تغلق RC2-STORE-*؛ P1 ليست DONE كاملة؛ انظر التقرير.
EOF

cp "$BACKEND/evidence/phase1_restructure_20261008/RC2_FINAL_REPORT_AR.txt" \
  "$PKG/RC2_FINAL_REPORT_AR.txt"

# Manifest
(
  cd "$PKG"
  find . -type f ! -name MANIFEST.sha256 ! -name VERIFY_LOG.txt | sed 's|^\./||' | sort | while IFS= read -r f; do
    if stat -f%z "$f" >/dev/null 2>&1; then
      sz=$(stat -f%z "$f")
    else
      sz=$(stat -c%s "$f")
    fi
    hash=$(shasum -a 256 "$f" | awk '{print $1}')
    printf '%s %s %s\n' "$f" "$sz" "$hash"
  done > MANIFEST.sha256
)

OUT_DIR="$HOME/Desktop/ملف مراجع تطبيق نوماس"
mkdir -p "$OUT_DIR" "$REPO/delivery"
ZIP="$OUT_DIR/${NAME}.zip"
rm -f "$ZIP"
( cd "$STAGING" && zip -rq "$ZIP" "$NAME" )

# Clean-extract verify: manifest + npm ci + tests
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
  npm ci --omit=dev 2>&1 | tail -20
  echo "npm_ci_exit=$?"
  echo "--- tests ---"
  set +e
  node --test src/bootstrap/createApp.smoke.test.js \
    src/modules/cart/cart_http.test.js \
    src/modules/cart/cart_integration.test.js \
    cart_intent.test.js 2>&1 | tee /tmp/rc2_final_verify_tests.txt | tail -30
  TEST_EXIT=${PIPESTATUS[0]}
  set -e
  echo "tests_exit=$TEST_EXIT"
  echo "--- extract routes ---"
  node tools/phase1/extract_routes_live.js 2>&1 | tail -15
  echo "extract_exit=$?"
  echo "--- validate reference ---"
  cd "$VERIFY/$NAME/docs/backend-development"
  node tools/validate_reference.js 2>&1 | tail -10
  echo "validate_exit=$?"
  node tools/selftest_rc4_ref01.js 2>&1 | tail -10
  echo "rc4_ref01_exit=$?"
} > "$VERIFY/$NAME/VERIFY_LOG.txt"

# Rebuild ZIP including VERIFY_LOG (final)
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

# Final manifest check on final zip
VERIFY2="$(mktemp -d)"
unzip -q "$ZIP" -d "$VERIFY2"
FAIL2=0
while read -r path sz hash; do
  [ -z "${path:-}" ] && continue
  f="$VERIFY2/$NAME/$path"
  h=$(shasum -a 256 "$f" | awk '{print $1}')
  if [ "$h" != "$hash" ]; then echo "FINAL MISMATCH $path"; FAIL2=1; fi
done < "$VERIFY2/$NAME/MANIFEST.sha256"
if [ "$FAIL2" -ne 0 ]; then echo "FINAL VERIFY FAILED"; exit 1; fi

SHA=$(shasum -a 256 "$ZIP" | awk '{print $1}')
cp -f "$ZIP" "$REPO/delivery/"
# Also mirror site
rsync -a --exclude .DS_Store --exclude '_zip' \
  "$DOCS/" "$HOME/Desktop/backend-development/" 2>/dev/null || true

echo "ZIP=$ZIP"
echo "SHA256=$SHA"
# Print verify summary
tail -40 "$PKG/VERIFY_LOG.txt" || true
rm -rf "$STAGING" "$VERIFY" "$VERIFY2"
