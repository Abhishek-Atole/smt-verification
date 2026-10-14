#!/usr/bin/env bash
#
# Everything CI runs, in one command, against a THROWAWAY database.
#
# WHY THIS EXISTS. .github/workflows/ci.yml already runs typecheck -> push-force -> seed:users ->
# test:integration, so the enforcement is real. The gap was local: the integration suite is gated on
# DATABASE_URL_TEST and skips SILENTLY without it, so a run that forgets to set it reports a clean
# suite while running almost nothing. That is how a batch of regressions survived a round of
# "tests pass" — the unit suite and the specific files ran, and the 35 integration files did not.
#
# So: one command, no remembered incantations. `pnpm verify`.
#
# The scratch database is created and dropped by this script. It is NEVER the dev database:
# DATABASE_URL is overridden for every command that writes. seed:users in particular prefers
# DATABASE_URL over DATABASE_URL_TEST, so overriding DATABASE_URL is what keeps it off dev — see
# the note in the integration-test recipe.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

if [ ! -f .env ]; then
  echo "No .env found — copy .env.example and fill it in." >&2
  exit 1
fi

set -a; . ./.env >/dev/null 2>&1; set +a

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL is not set in .env — this script needs it to create the scratch database." >&2
  exit 1
fi

SCRATCH_NAME="smtverify_verify_$$"
SCRATCH="${DATABASE_URL%/*}/${SCRATCH_NAME}"

cleanup() {
  psql "$DATABASE_URL" -qc "DROP DATABASE IF EXISTS ${SCRATCH_NAME}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo "==> scratch database: ${SCRATCH_NAME} (dropped on exit)"
psql "$DATABASE_URL" -qc "DROP DATABASE IF EXISTS ${SCRATCH_NAME}" >/dev/null 2>&1 || true
psql "$DATABASE_URL" -qc "CREATE DATABASE ${SCRATCH_NAME}"

echo "==> schema + seed"
DATABASE_URL="$SCRATCH" pnpm --filter @workspace/db run push-force
DATABASE_URL="$SCRATCH" pnpm --filter @workspace/api-server run seed:users >/dev/null

echo "==> typecheck"
pnpm run typecheck:libs
pnpm --filter @workspace/api-server exec tsc --noEmit -p tsconfig.json

echo "==> api-server unit"
pnpm --filter @workspace/api-server exec vitest run

echo "==> api-server integration (DATABASE_URL_TEST set — these do not skip)"
DATABASE_URL_TEST="$SCRATCH" pnpm --filter @workspace/api-server run test:integration

echo "==> frontend"
pnpm --filter infizent-technology-suite exec vitest run

echo
echo "All suites green."
