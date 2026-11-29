#!/bin/bash
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:$PATH"
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
UTC="$(date -u +%Y%m%dT%H%M%SZ)"
NAME="NOMAS_BACKEND_RESTRUCTURE_EXEC_P1P2_${UTC}"
STAGING="$(mktemp -d)"
PKG="$STAGING/$NAME"
mkdir -p "$PKG/backend/src/bootstrap" "$PKG/backend/src/modules/cart" "$PKG/backend/tools/phase1" \
  "$PKG/evidence" "$PKG/docs/backend-development/data" "$PKG/docs/backend-development/tools" \
  "$PKG/docs/backend-development/evidence"

cp "$REPO/backend/index.js" "$REPO/backend/cart_intent.js" "$PKG/backend/"
cp "$REPO/backend/src/bootstrap/"* "$PKG/backend/src/bootstrap/"
cp "$REPO/backend/src/modules/cart/"* "$PKG/backend/src/modules/cart/"
cp "$REPO/backend/tools/phase1/extract_routes_live.js" "$PKG/backend/tools/phase1/"
cp -R "$REPO/backend/evidence/phase1_restructure_20261008" "$PKG/evidence/"
cp "$REPO/docs/backend-development/data/backend-reference.json" \
   "$REPO/docs/backend-development/data/backend-reference.data.js" \
   "$PKG/docs/backend-development/data/"
cp "$REPO/docs/backend-development/tools/apply_rc4_ref_fixes.js" \
   "$REPO/docs/backend-development/tools/selftest_rc4_ref01.js" \
   "$REPO/docs/backend-development/tools/validate_reference.js" \
   "$REPO/docs/backend-development/tools/sync_embedded_data.js" \
   "$PKG/docs/backend-development/tools/"
cp -R "$REPO/docs/backend-development/evidence/phase1_restructure_20261008" \
   "$PKG/docs/backend-development/evidence/"
cp "$REPO/docs/backend-development/README.md" \
   "$REPO/docs/backend-development/UPDATE_RULE.md" \
   "$PKG/docs/backend-development/"

cat > "$PKG/EXECUTION_REPORT_AR.txt" <<EOF
NOMAS backend restructure execution — P1 outputs + P2 first slice
UTC: ${UTC}
HEAD: 4060e60f15a5caac89fc8da63e863c30990529b4
Branch: main
Dirty tree protected (no reset).

1) Backend code changed: YES
2) Separated: createApp vs listen/workers/shutdown; cart HTTP out of index
3) Module moved: cart (src/modules/cart + cart_intent)
4) Tests: baseline_related_tests.txt — 33 pass / 0 fail
5) Phase1 batch outputs: DONE. Phase2: bootstrap+cart DONE; other domains pending
6) Next: next domain module; mount-prefix composition; saveStore persist-or-fail (P3)

No secrets / no node_modules / no .env / no store.json.
EOF

(
  cd "$PKG"
  find . -type f ! -name MANIFEST.sha256 | sed 's|^\./||' | sort | while IFS= read -r f; do
    sz=$(stat -f%z "$f")
    hash=$(shasum -a 256 "$f" | awk '{print $1}')
    printf '%s %s %s\n' "$f" "$sz" "$hash"
  done > MANIFEST.sha256
)

ZIP="$HOME/Desktop/${NAME}.zip"
rm -f "$ZIP"
( cd "$STAGING" && zip -rq "$ZIP" "$NAME" )
SHA=$(shasum -a 256 "$ZIP" | awk '{print $1}')
printf '%s\n' "$SHA" > "${ZIP}.sha256"

VERIFY=$(mktemp -d)
unzip -q "$ZIP" -d "$VERIFY"
FAIL=0
while read -r path sz hash; do
  [ -z "${path:-}" ] && continue
  f="$VERIFY/$NAME/$path"
  h=$(shasum -a 256 "$f" | awk '{print $1}')
  if [ "$h" != "$hash" ]; then echo "MISMATCH $path"; FAIL=1; fi
done < "$VERIFY/$NAME/MANIFEST.sha256"
if [ "$FAIL" -ne 0 ]; then echo "VERIFY FAILED"; exit 1; fi

mkdir -p "$HOME/Desktop/ملف مراجع تطبيق نوماس" "$REPO/delivery"
cp -f "$ZIP" "${ZIP}.sha256" "$HOME/Desktop/ملف مراجع تطبيق نوماس/"
cp -f "$ZIP" "${ZIP}.sha256" "$REPO/delivery/"
rsync -a --exclude .DS_Store --exclude '_zip' \
  "$REPO/docs/backend-development/" "$HOME/Desktop/backend-development/"
echo "ZIP=$ZIP"
echo "SHA=$SHA"
rm -rf "$STAGING" "$VERIFY"
