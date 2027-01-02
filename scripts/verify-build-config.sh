#!/usr/bin/env bash
#
# Build config regression guard — fails if:
#   1. ignoreBuildErrors: true is re-enabled in next.config.ts
#   2. tsconfig.json uses broad globs (**/*.ts, **/*.tsx) in include
#   3. src/ is not included in tsconfig.json
#   4. non-production directories are not excluded
#
# Run: bun run verify:config  (or: bash scripts/verify-build-config.sh)
#
set -euo pipefail
cd "$(dirname "$0")/.."

ERRORS=0

# ─── 1. Check next.config.ts does NOT contain ignoreBuildErrors ───────────
if grep -q "ignoreBuildErrors:\s*true" next.config.ts 2>/dev/null; then
  echo "❌ FAIL: ignoreBuildErrors: true is present in next.config.ts"
  echo "   This silences TypeScript errors during the production build."
  echo "   Remove the 'typescript.ignoreBuildErrors' option."
  ERRORS=$((ERRORS + 1))
else
  echo "✓ next.config.ts does not enable ignoreBuildErrors"
fi

# ─── 2. Check tsconfig.json does NOT use broad globs ──────────────────────
if grep -q '"\*\*/\*\.ts"' tsconfig.json 2>/dev/null || grep -q '"\*\*/\*\.tsx"' tsconfig.json 2>/dev/null; then
  echo "❌ FAIL: tsconfig.json uses broad glob patterns (**/*.ts or **/*.tsx)"
  echo "   These pull non-production files (examples/, skills/, etc.) into the build."
  echo "   Use scoped patterns like 'src/**/*.ts' instead."
  ERRORS=$((ERRORS + 1))
else
  echo "✓ tsconfig.json does not use broad glob patterns"
fi

# ─── 3. Check src/ IS included ────────────────────────────────────────────
if grep -q '"src/\*\*/\*\.ts"' tsconfig.json 2>/dev/null && grep -q '"src/\*\*/\*\.tsx"' tsconfig.json 2>/dev/null; then
  echo "✓ tsconfig.json includes src/**/*.ts and src/**/*.tsx"
else
  echo "❌ FAIL: tsconfig.json does not include src/**/*.ts and src/**/*.tsx"
  echo "   Production application code must be type-checked."
  ERRORS=$((ERRORS + 1))
fi

# ─── 4. Check non-production directories are excluded ─────────────────────
NON_PROD_DIRS=("examples" "skills" "sdk" "cli" "tool-results" "download" "agent-ctx" "mini-services")
for dir in "${NON_PROD_DIRS[@]}"; do
  if grep -q "\"$dir\"" tsconfig.json 2>/dev/null; then
    echo "✓ tsconfig.json excludes: $dir"
  else
    echo "⚠ WARN: tsconfig.json does not explicitly exclude: $dir"
    echo "  (not blocking — but recommended to prevent accidental inclusion)"
  fi
done

# ─── 5. Check no committed git conflict markers ───────────────────────────
CONFLICT_MARKERS=$(git grep -nP '^<<<<<<<\s|^=======$|^>>>>>>>\s' 2>/dev/null || true)
if [ -n "$CONFLICT_MARKERS" ]; then
  echo "❌ FAIL: git conflict markers found in tracked files:"
  echo "$CONFLICT_MARKERS"
  ERRORS=$((ERRORS + 1))
else
  echo "✓ No git conflict markers in tracked files"
fi

# ─── 6. Admin bootstrap placeholder guard ─────────────────────────────────
# The admin bootstrap code must reject the known repository placeholder/example
# admin credentials. RE-AUDIT A4: the placeholder EMAIL list's single source of
# truth is now src/lib/db/seed-guard.ts (PLACEHOLDER_ADMIN_EMAILS — imported by
# admin.ts for both the bootstrap refusal and the runtime disable sweep), so
# the guard checks the canonical list there; the placeholder PASSWORD list
# still lives in admin.ts (KNOWN_PLACEHOLDER_PASSWORDS).
SEED_GUARD_TS="src/lib/db/seed-guard.ts"
ADMIN_TS="src/lib/auth/admin.ts"
if [ -f "$SEED_GUARD_TS" ] && [ -f "$ADMIN_TS" ]; then
  if grep -q '"admin@nixify.dev"' "$SEED_GUARD_TS" && grep -q '"admin@mailguard.local"' "$SEED_GUARD_TS" && grep -q '"change-this-strong-password"' "$ADMIN_TS"; then
    echo "✓ admin bootstrap rejects known placeholder admin credentials (canonical seed-guard list)"
  else
    echo "❌ FAIL: bootstrap must reject 'admin@nixify.dev'/'admin@mailguard.local' (seed-guard.ts) and 'change-this-strong-password' (admin.ts) as admin credentials"
    ERRORS=$((ERRORS + 1))
  fi
else
  echo "⚠ WARN: seed-guard.ts or admin.ts not found — skipping admin placeholder guard"
fi

# ─── 7. Build-time production migration wiring ─────────────────────────────
# Production migrations run INSIDE the Vercel production build: package.json
# "build" must invoke scripts/migrate-production.mjs BEFORE `next build`, the
# runner must exist and gate on VERCEL_ENV=production, vercel.json must pin
# the build to the npm script, and committed migrations must exist.
# See DEPLOY.md § "Production migrations".
MIGRATE_SCRIPT="scripts/migrate-production.mjs"
BUILD_SCRIPT=$(node -p 'require("./package.json").scripts.build || ""' 2>/dev/null || echo "")
POS_MIGRATE=$(printf '%s' "$BUILD_SCRIPT" | grep -bo "node ${MIGRATE_SCRIPT}" | head -1 | cut -d: -f1 || true)
POS_NEXT=$(printf '%s' "$BUILD_SCRIPT" | grep -bo "next build" | head -1 | cut -d: -f1 || true)
WIRING_OK=1
if [ ! -f "$MIGRATE_SCRIPT" ]; then
  WIRING_OK=0
elif [ -z "$POS_MIGRATE" ] || [ -z "$POS_NEXT" ] || [ "$POS_MIGRATE" -ge "$POS_NEXT" ]; then
  WIRING_OK=0
elif ! grep -q 'VERCEL_ENV === "production"' "$MIGRATE_SCRIPT"; then
  WIRING_OK=0
elif [ "$(node -p 'JSON.stringify(require("./vercel.json"))' 2>/dev/null)" != "$(node -p 'JSON.stringify({buildCommand:"npm run build",crons:[{path:"/api/internal/imports/purge",schedule:"0 3 * * *"}]})' 2>/dev/null)" ]; then
  # RE-AUDIT round 2: vercel.json declares the DAILY import PII purge cron
  # (daily is compatible with the Vercel Hobby plan's cron limits — the
  # every-2-minute process cron REJECTED every deployment at config
  # validation). The imports queue drain rides the existing
  # /api/internal/jobs/process scheduler tick (external cron, 1-2 min).
  WIRING_OK=0
elif [ -z "$(ls -A prisma/migrations 2>/dev/null)" ]; then
  WIRING_OK=0
fi
if [ "$WIRING_OK" -eq 1 ]; then
  echo "✓ production build wires build-time migrations (migrate-production.mjs before next build)"
else
  echo "❌ FAIL: build-time production migration wiring is broken"
  echo "  Required: package.json 'build' runs 'node scripts/migrate-production.mjs' BEFORE 'next build'; the runner exists and gates on VERCEL_ENV === \"production\"; vercel.json is exactly {\"buildCommand\":\"npm run build\"}; prisma/migrations is non-empty. See DEPLOY.md."
  ERRORS=$((ERRORS + 1))
fi

# ─── Summary ──────────────────────────────────────────────────────────────
if [ "$ERRORS" -gt 0 ]; then
  echo ""
  echo "❌ $ERRORS error(s) found. Build config regression guard failed."
  exit 1
else
  echo ""
  echo "✅ Build config regression guard passed."
  exit 0
fi
