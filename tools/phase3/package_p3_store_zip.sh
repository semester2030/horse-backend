#!/bin/bash
# One review ZIP for the P3 commerce slice. Does not deploy and does not print secrets.
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:${PATH:-}"
REPO="$(cd "$(dirname "$0")/../../.." && pwd)"
BACKEND="$REPO/backend"
DOCS="$REPO/docs/backend-development"
NAME="NOMAS_BACKEND_P3_FULL_CLOSURE_RC13"
STAGING="$(mktemp -d)"
PKG="$STAGING/$NAME"
UTC="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
mkdir -p "$PKG/backend" "$PKG/docs/backend-development" "$PKG/app/lib/shared/constants" "$PKG/diffs"

rsync -a \
  --exclude node_modules --exclude '.git' --exclude '.env' --exclude '.env.*' \
  --exclude 'data/store.json' --exclude 'coverage' --exclude '.DS_Store' \
  --exclude 'index.js.bak_pre_rc2' --exclude '*.log' \
  "$BACKEND/" "$PKG/backend/"
rsync -a --exclude node_modules --exclude '_zip' --exclude '.DS_Store' --exclude '*.zip' \
  "$DOCS/" "$PKG/docs/backend-development/"

node -e '
const fs = require("fs");
const src = process.argv[1];
const dest = process.argv[2];
let text = fs.readFileSync(src, "utf8");
text = text.replace(
  /googleMapsApiKey\s*=\s*'\''[^'\'']*'\''/g,
  "googleMapsApiKey = '\''REDACTED_NOT_IN_REVIEW_ZIP'\''",
);
fs.writeFileSync(dest, text);
' "$REPO/app/lib/shared/constants/app_config.dart" "$PKG/app/lib/shared/constants/app_config.dart"

NEEDLE="$(printf 'AI%s' 'zaSy')"
if grep -R -l -F "$NEEDLE" "$PKG" >/dev/null 2>&1; then
  echo "REFUSING ZIP: a maps key is still present" >&2
  exit 4
fi

(
  cd "$BACKEND"
  git rev-parse HEAD > "$PKG/diffs/BASELINE_HEAD.txt" || true
  git status -sb > "$PKG/diffs/WORKING_TREE_STATUS.txt" || true
  git diff HEAD --stat > "$PKG/diffs/p3_tracked.stat.txt" || true
  git diff HEAD -- index.js experts.js journey_routes.js tracking_routes.js evidence_routes.js evidence_engine.js negotiation_routes.js professional_entity.js professional_entity_listings.js content_moderation.js geo_discovery admin/routes.js admin/audit.js src/storage tools/phase3 > "$PKG/diffs/p3_tracked.patch" || true
  git diff HEAD -- src/storage/identity_repository.js src/storage/identity_migrate.js src/storage/migrations >> "$PKG/diffs/p3_tracked.patch" || true
)
cp "$DOCS/evidence/phase1_restructure_20261008/P3_FULL_CLOSURE_RC13_REPORT_AR.txt" "$PKG/P3_FULL_CLOSURE_RC13_REPORT_AR.txt"
cp "$DOCS/data/rc13-routes.json" "$PKG/RC13_ROUTES.json"

cat > "$PKG/README_AR.txt" <<READ
NOMAS — ${NAME}
UTC: ${UTC}

حزمة دفعة إغلاق التخزين P3. المرحلة غير مكتملة وغير جاهزة للرابعة.
P3 غير مكتملة. P1 تبقى ناقصة. لا نشر. لا مرحلة جديدة.

إعادة الفحص:
  cd backend && npm ci
  npm run test:p2
  COMMERCE_TEST_DATABASE_URL=postgresql://127.0.0.1:5432/nomas_p3_store_isolated bash tools/phase3/run_isolated_commerce_store.sh
  cd ../docs/backend-development && node tools/validate_reference.js && node tools/selftest_rc4_ref01.js
READ

python3 - << PY
import hashlib, os
root = "$PKG"
rows = []
for dirpath, dirnames, filenames in os.walk(root):
    dirnames[:] = [d for d in dirnames if d != ".DS_Store"]
    for name in filenames:
        if name in ("MANIFEST.sha256", "VERIFY_LOG.txt"):
            continue
        path = os.path.join(dirpath, name)
        rel = os.path.relpath(path, root)
        data = open(path, "rb").read()
        rows.append((rel, len(data), hashlib.sha256(data).hexdigest()))
rows.sort()
with open(os.path.join(root, "MANIFEST.sha256"), "w") as out:
    for rel, size, digest in rows:
        out.write(f"{rel} {size} {digest}\n")
print("files", len(rows))
PY

OUT="$HOME/Desktop/${NAME}.zip"
rm -f "$OUT"
( cd "$STAGING" && zip -rq "$OUT" "$NAME" )
echo "ZIP=$OUT"
shasum -a 256 "$OUT"
