#!/usr/bin/env bash
#
# package-release.sh — Build the hand-over package for client deployment.
# Run from the repo root on the developer's machine.
#
# Produces:
#   smt-verification-vX.Y.Z.tar.gz   — extract onto client and run setup.sh
#
# Usage:
#   ./scripts/package-release.sh [tag]
#   ./scripts/package-release.sh v2.2.0
#   ./scripts/package-release.sh          (uses latest git tag)
#
set -euo pipefail

REPO="$(cd "$(dirname "$0")/.." && pwd)"
TAG="${1:-$(git -C "$REPO" describe --tags --abbrev=0 2>/dev/null || echo "")}"

[ -n "$TAG" ] || { echo "Usage: $0 <tag>  (e.g. v2.2.0)"; exit 1; }

git -C "$REPO" rev-parse "$TAG" >/dev/null 2>&1 || { echo "Tag $TAG not found"; exit 1; }

OUT="$REPO/smt-verification-${TAG}.tar.gz"

echo "Packaging release $TAG → $OUT"

# Export the tagged tree into a staging dir (.env is gitignored so never
# included), prune dev-only files (client-deploy hygiene), then re-pack. The only
# sample kept under docs/samples is BOM_IMPORT_EXAMPLE.csv — the import template
# clients actually use.
STAGE="$(mktemp -d)"
trap 'rm -rf "$STAGE"' EXIT
git -C "$REPO" archive --format=tar --prefix="smt-verification/" "$TAG" | tar -x -C "$STAGE"

ROOT="$STAGE/smt-verification"

# --- Prune: nothing the client install does not need ---------------------------
# Rule: a path stays only if setup.sh, the systemd service, or one of the two
# builds (`pnpm --filter @workspace/api-server run build`,
# `pnpm --filter infizent-technology-suite run build`) actually reads it.
# Removing a workspace package is safe: pnpm-workspace.yaml uses globs, so an
# unmatched glob is simply skipped and `pnpm install --frozen-lockfile` still
# succeeds (verified — 8 projects instead of 10, exit 0).

# Internal documentation and CI — never client-facing.
rm -rf "$ROOT/.dev-docs" \
       "$ROOT/.github" \
       "$ROOT/docs/reports" \
       "$ROOT/docs/internal" \
       "$ROOT/docs/VERIFICATION_16_FIELD_IMPLEMENTATION.sh" \
       "$ROOT/README.md"

# Runtime report archive — generated per deployment; may contain customer data.
rm -rf "$ROOT/report-archive" "$ROOT/artifacts/api-server/report-archive"

# Dev-only design sandbox. It is a workspace package (`artifacts/*`) whose
# package.json is not represented in pnpm-lock.yaml's importers, so shipping it
# makes `pnpm install --frozen-lockfile` fail on the client. Nothing imports it.
rm -rf "$ROOT/artifacts/mockup-sandbox"

# Prisma leftovers from that prototype. Nothing in the runtime imports Prisma —
# build.mjs only names @prisma/client in its esbuild `external` list.
rm -rf "$ROOT/prisma" "$ROOT/prisma.config.ts"

# Load/perf test harness and its recorded past results.
rm -rf "$ROOT/testing"

# Developer tooling inside scripts/. Kept: add-indexes.sql (setup.sh applies it),
# lock-app-dir.sh (setup.sh calls it, and the client needs it to unlock/relock for
# an upgrade), and package.json + tsconfig.json (workspace member).
rm -rf "$ROOT/scripts/acceptance" \
       "$ROOT/scripts/bench" \
       "$ROOT/scripts/ci" \
       "$ROOT/scripts/reports" \
       "$ROOT/scripts/src" \
       "$ROOT/scripts/package-release.sh" \
       "$ROOT/scripts/seed-stress-test.ts" \
       "$ROOT/scripts/test-full-system.sh" \
       "$ROOT/scripts/test-sprint-09.sh" \
       "$ROOT/scripts/migrate-users-to-uuid.sh" \
       "$ROOT/scripts/post-merge.sh"

# Superseded install paths. setup.sh is the ONLY supported client install, and
# these do not merely duplicate it — they conflict with it:
#   setup-boot-autostart.sh installs scripts/smt-verification.service under the
#     SAME unit name setup.sh writes, but with User=root and DB_NAME=smt_verification
#     (the real database is smtverification). Running it after setup.sh replaces a
#     working, sandboxed unit with a root-running one pointed at a nonexistent DB.
#   system-restart-recovery.sh exists only to be driven by that unit.
#   install-local.sh / deploy-client.sh / setup-db.sh are older installers that
#     write their own competing unit file.
#   secure-env.sh targets the developer's four-.env layout, and its --harden forces
#     .env to 600 — stripping the root:smt-app 640 group-read the service reads it
#     through (see scripts/lock-app-dir.sh), which stops the service on next start.
rm -f "$ROOT/setup-db.sh" \
      "$ROOT/scripts/install-local.sh" \
      "$ROOT/scripts/deploy-client.sh" \
      "$ROOT/scripts/setup-boot-autostart.sh" \
      "$ROOT/scripts/system-restart-recovery.sh" \
      "$ROOT/scripts/smt-verification.service" \
      "$ROOT/scripts/secure-env.sh"

# Windows launchers — the client is Ubuntu, started by systemd.
rm -f "$ROOT/infizent-start-server.bat" "$ROOT/infizent-stop-server.bat"

# Licence issuance is vendor-only. The client receives a signed .lic file, never the tooling
# (and never the private key, which is not in the repo in the first place).
rm -rf "$ROOT/tools" \
       "$ROOT/scripts/issue-licence.mjs" \
       "$ROOT/scripts/generate-licence-key.mjs"

# Adversarial audit harnesses — dev-only; the white-box one reads the signing key at runtime.
rm -f "$ROOT/licence-browser-audit.mjs" \
      "$ROOT/scripts/licence-bypass-audit.ts" \
      "$ROOT/scripts/licence-http-audit.mjs"

# Per-version client hand-over updaters are tracked in git (the F3 re-lock fix
# lives in them) but must not ship inside a release tarball: an old updater in
# the tree only confuses whoever is installing.
rm -f "$ROOT"/update-client-v*.sh

# Workspace packages nothing depends on. api-server declares @workspace/{api-zod,db}
# and feeder-scanner declares @workspace/api-client-react, so those three must stay
# (a missing workspace dep fails `pnpm install --frozen-lockfile`). api-spec is
# orval codegen input (openapi.yaml + configs, a dev-time step) and shared is a
# single unimported stageOrder.ts; no manifest lists either as a dependency.
rm -rf "$ROOT/lib/api-spec" "$ROOT/lib/shared"

# lib/db dev leftovers. setup.sh Phase 5 runs `pnpm push`, i.e.
# `drizzle-kit push --config ./drizzle.config.ts`, which diffs the Drizzle schema
# against the live database — it never reads the out/ dir that holds these 31
# historical migration snapshots. Verified against a scratch DB with drizzle/
# removed: 39 tables created, exit 0. drizzle.config.js is a stale duplicate of
# the .ts the push script names explicitly; query.sql and seed-master-lists.ts are
# dev scratch files no script references.
rm -rf "$ROOT/lib/db/drizzle"
rm -f "$ROOT/lib/db/drizzle.config.js" \
      "$ROOT/lib/db/query.sql" \
      "$ROOT/lib/db/seed-master-lists.ts"

# Electron desktop packaging and Replit preview metadata. The client build is
# `PORT=5173 vite build` (web target — vite.config only branches on
# BUILD_TARGET=electron, which nothing on the client sets); electron/ is read only
# by build:electron*, and .replit-artifact only by Replit's preview harness.
rm -rf "$ROOT/artifacts/feeder-scanner/electron" \
       "$ROOT/artifacts/feeder-scanner/.replit-artifact"

# One-off data scripts and the test-runner config orphaned by the suite prune
# below. Kept: seed-users.ts (setup.sh runs it via `pnpm run seed:users`).
# rebase-audit-chain.ts rewrites every audit_logs HMAC — a support tool that must
# never be a double-click away on a shop-floor PC. If it is ever needed, unlock
# the tree and copy it in.
rm -f "$ROOT/artifacts/api-server/scripts/insert-buzzer-bom.ts" \
      "$ROOT/artifacts/api-server/scripts/insert-buzzer-bom.js" \
      "$ROOT/artifacts/api-server/scripts/rebase-audit-chain.ts" \
      "$ROOT/artifacts/api-server/vitest.config.ts"

# Another customer's BOM. Real production data — it must not ship to a different
# site, and dashboard-indexes.sql is a dev note superseded by
# scripts/add-indexes.sql (which setup.sh actually applies).
rm -f "$ROOT/docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1).csv" \
      "$ROOT/docs/samples/bom-intbuz-r1.1.json" \
      "$ROOT/docs/samples/dashboard-indexes.sql"

# Git metadata: the client extracts a tarball, not a clone. .gitignore also names
# dev-only paths (internal spec docs, DB snapshot and hand-over filenames) that
# have no business being read off a client PC. backups/ is a placeholder — the
# generated .env points BACKUP_DIR at /var/backups/$DB_NAME, which setup.sh creates.
rm -f "$ROOT/.gitattributes" "$ROOT/.gitignore"
rm -rf "$ROOT/backups"

# Editor / lint tool configs.
rm -f "$ROOT/opencode.json" "$ROOT/.markdownlintrc.json"

# Test suites. The client never runs vitest, and these files name internal
# routes, mocked secrets and fixtures that only add noise on a shop-floor PC.
find "$ROOT" -type d -name '__tests__' -prune -exec rm -rf {} + 2>/dev/null || true
find "$ROOT" -type f \( -name '*.test.ts' -o -name '*.test.tsx' \
        -o -name '*.spec.ts' -o -name '*.spec.tsx' \) -delete 2>/dev/null || true

# --- Guard: the pruning above must not have removed anything setup.sh needs ----
# Every path here is read by setup.sh, the systemd unit, or a build. If a future
# prune line is too broad this fails loudly at packaging time instead of on the
# client PC at 2 a.m.
echo "Verifying the release still has everything setup.sh needs…"
missing=""
for req in \
  setup.sh .env.example package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc \
  scripts/add-indexes.sql scripts/package.json scripts/lock-app-dir.sh \
  migrations/ops/0003_add_constraints_and_indexes.sql \
  migrations/ops/0004_manage_analytics_views.sql \
  artifacts/api-server/package.json artifacts/api-server/build.mjs \
  artifacts/api-server/scripts/seed-users.ts artifacts/api-server/src/index.ts \
  artifacts/feeder-scanner/package.json artifacts/feeder-scanner/vite.config.ts \
  artifacts/feeder-scanner/index.html \
  lib/db/package.json lib/db/drizzle.config.ts lib/db/src/index.ts \
  lib/db/src/schema/index.ts lib/db/src/create-reels-table.ts \
  lib/db/src/add-report-archive-record.ts \
  lib/db/src/add-report-archive-destinations.ts \
  lib/db/src/add-bom-revision-columns.ts \
  lib/db/src/add-activation-enrollments.ts \
  lib/db/src/add-auto-submit-columns.ts \
  lib/db/src/create-report-output-settings-table.ts \
  lib/api-zod/package.json lib/api-client-react/package.json \
  lib/api-client-react/src/index.ts \
  docs/samples/BOM_IMPORT_EXAMPLE.csv
do
  [ -e "$ROOT/$req" ] || missing+="  - $req"$'\n'
done
if [ -n "$missing" ]; then
  echo "ABORTING — the prune list removed files the client install needs:" >&2
  printf '%s' "$missing" >&2
  exit 1
fi
echo "Release contents: complete."

# --- Migration-runner guard ---------------------------------------------------
# A lib/db bootstrap can be KEPT and never RUN. That is how `add-auto-submit-columns` first
# shipped: the file was in the keep-list above, but the two "installers" it was wired into
# (install-local.sh, deploy-client.sh) are deleted from the tarball further down, and setup.sh —
# the only installer left — has a HARDCODED loop that did not name it. The result on a client PC
# would be an API that refuses to boot (lib/schemaGuard.ts) with the migration sitting unrun.
#
# This runs AFTER the prune, so the files it sees are exactly the ones that ship.
echo "Verifying every shipped lib/db bootstrap is run by setup.sh…"
# Scope the search to setup.sh's actual `for s in …; do` bootstrap LINE. Grepping the whole file
# would match a name that appears only in a comment above it — which is precisely the false pass
# this guard produced on its first draft.
bootstrap_line="$(grep -oE 'for s in [^;]*; do' "$ROOT/setup.sh" | head -1)"
if [ -z "$bootstrap_line" ]; then
  echo "ABORTING — could not find setup.sh's bootstrap loop to verify against." >&2
  exit 1
fi
unrun=""
for f in "$ROOT"/lib/db/src/add-*.ts "$ROOT"/lib/db/src/create-*.ts; do
  [ -e "$f" ] || continue
  base="$(basename "$f" .ts)"
  echo "$bootstrap_line" | grep -qE "(^|[[:space:]])$base([[:space:];]|$)" \
    || unrun+="  - $base (shipped but absent from setup.sh's bootstrap loop)"$'\n'
done
if [ -n "$unrun" ]; then
  echo "ABORTING — these lib/db scripts ship but setup.sh never runs them:" >&2
  printf '%s' "$unrun" >&2
  echo "Add each to setup.sh's 'for s in …' bootstrap list, or drop it from the keep-list." >&2
  exit 1
fi
echo "Every shipped bootstrap is wired to a runner."

# --- Secret-leak guard (security audit Item 4) --------------------------------
# The tree came from `git archive` of the tag, so a gitignored .env can never be
# in it — this is a belt-and-suspenders scan that ABORTS packaging if a real
# secret slipped into a committed file. It intentionally ignores .env.example and
# the hyphenated / "change-me" placeholders used throughout the docs, flagging
# only real artifacts: a non-example .env, key/cert material, a shipped
# CREDENTIALS.txt, an npm auth token, or a high-entropy hex secret value.
echo "Scanning staged tree for bundled secrets…"
violations=""
rel() { echo "$1" | sed "s#$ROOT/##" | tr '\n' ' '; }

hits=$(find "$ROOT" -type f -name '.env*' ! -name '.env.example' 2>/dev/null || true)
[ -n "$hits" ] && violations+="  - real .env file(s): $(rel "$hits")"$'\n'

hits=$(find "$ROOT" -type f \( -iname '*.pem' -o -iname '*.key' -o -iname '*.pfx' \
        -o -iname '*.p12' -o -iname '*.jks' -o -iname '*.keystore' \
        -o -name 'id_rsa' -o -name 'id_ed25519' -o -name 'id_dsa' \) 2>/dev/null || true)
[ -n "$hits" ] && violations+="  - key/cert file(s): $(rel "$hits")"$'\n'

hits=$(find "$ROOT" -type f -name 'CREDENTIALS.txt' 2>/dev/null || true)
[ -n "$hits" ] && violations+="  - CREDENTIALS.txt present: $(rel "$hits")"$'\n'

hits=$(grep -rlaiE '(_authToken|_password|_auth)=' "$ROOT" --include='.npmrc' 2>/dev/null || true)
[ -n "$hits" ] && violations+="  - .npmrc with auth token: $(rel "$hits")"$'\n'

# 40+ contiguous hex chars after a secret-ish key never matches the hyphenated
# placeholders the docs and .env.example use; it does match `openssl rand -hex`.
hits=$(grep -rlaE '(SECRET|_KEY|TOKEN|PASSWORD)=[0-9a-fA-F]{40,}' "$ROOT" 2>/dev/null || true)
[ -n "$hits" ] && violations+="  - high-entropy hex secret in: $(rel "$hits")"$'\n'

if [ -n "$violations" ]; then
  echo "ABORTING — possible secret(s) in the release tree:" >&2
  printf '%s' "$violations" >&2
  echo "These must never ship. Remove from the tagged tree and re-tag." >&2
  exit 1
fi
echo "Secret scan: clean."

tar -czf "$OUT" -C "$STAGE" smt-verification
# The client update scripts verify this beside the tarball.
( cd "$(dirname "$OUT")" && sha256sum "$(basename "$OUT")" > "$(basename "$OUT").sha256" )

echo "Done: $OUT ($(du -sh "$OUT" | cut -f1))"
echo
echo "Client runs:"
echo "  tar -xzf $(basename "$OUT")"
echo "  cd smt-verification"
echo "  sudo ./setup.sh"
echo "  # then follow CREDENTIALS.txt (login passwords + license activation)"
