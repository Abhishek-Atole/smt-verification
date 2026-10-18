#!/usr/bin/env bash
#
# update-client-v2.8.0.sh — In-place update of an EXISTING SMT Verification
# install to v2.8.0.
#
# SAFE ON A LIVE CLIENT. It preserves .env (all secrets + the license HMAC key),
# the database, node_modules, dist and CREDENTIALS.txt. It does NOT run setup.sh
# and never rotates any secret. This release adds NO new migration: it is code
# only (BOM import, report sections, splicing poll). The client is already at
# 0014 from the v2.7.0 deploy. The migrations step still runs, re-applying the
# 0006-0014 set — every file is idempotent, so this is a no-op, and it is kept
# wide on purpose so a missed migration cannot pass silently.
#
# WHAT IT DOES:
#   1. verify the package checksum        4. rebuild API + frontend (same key)
#   2. back up the database               5. restart + smoke-test
#   3. overlay the v2.8.0 source          6. print a 365-day license line to paste
#
# HOW TO RUN (on the client, as a normal user with sudo):
#   Put this script next to the two package files in the same folder:
#       smt-verification-v2.8.0.tar.gz
#       smt-verification-v2.8.0.tar.gz.sha256
#   then:
#       chmod +x update-client-v2.8.0.sh
#       sudo ./update-client-v2.8.0.sh
#
#   If it can't auto-find the install folder, pass it explicitly:
#       sudo ./update-client-v2.8.0.sh /opt/smt-verification
#
set -euo pipefail

SERVICE="smt-verification"
TARBALL="smt-verification-v2.8.0.tar.gz"
HERE="$(cd "$(dirname "$0")" && pwd)"

say()  { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
ok()   { printf '\033[0;32m  ok: %s\033[0m\n' "$*"; }
die()  { printf '\033[0;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

# If we abort after stopping the service, bring the PREVIOUS build back up so
# the client isn't left down. The old dist/ survives (it is not in the tarball).
DONE=0
cleanup() {
  [ "$DONE" -eq 1 ] && return
  printf '\n\033[0;31mUpdate did not finish.\033[0m\n' >&2
  if ! systemctl is-active --quiet "$SERVICE"; then
    printf 'Trying to bring the service back on the previous build...\n' >&2
    systemctl start "$SERVICE" 2>/dev/null || true
    systemctl is-active --quiet "$SERVICE" \
      && printf 'Service restarted on the PREVIOUS version — investigate before retrying.\n' >&2 \
      || printf 'Service is DOWN — check: sudo journalctl -u %s -n 50\n' "$SERVICE" >&2
  fi
}
trap cleanup EXIT

[ "$(id -u)" -eq 0 ] || die "Run with sudo:  sudo ./update-client-v2.8.0.sh"
[ -f "$HERE/$TARBALL" ]          || die "$TARBALL not found next to this script."
[ -f "$HERE/$TARBALL.sha256" ]   || die "$TARBALL.sha256 not found next to this script."

# ---- 0. Locate the existing install ---------------------------------------
say "Locating existing install"
APP_DIR="${1:-${APP_DIR:-}}"
if [ -z "$APP_DIR" ]; then
  envfile="$(systemctl show -p EnvironmentFiles --value "$SERVICE" 2>/dev/null | awk '{print $1}')"
  [ -n "$envfile" ] && APP_DIR="$(dirname "$envfile")"
fi
{ [ -n "$APP_DIR" ] && [ -f "$APP_DIR/.env" ] && [ -f "$APP_DIR/package.json" ]; } \
  || die "Could not find the install dir. Re-run and pass it, e.g.:  sudo ./update-client-v2.8.0.sh /opt/smt-verification"
ok "install dir: $APP_DIR"

BUILD_USER="${SUDO_USER:-$(logname 2>/dev/null || echo root)}"
id "$BUILD_USER" >/dev/null 2>&1 || die "build user '$BUILD_USER' does not exist"
ok "build user: $BUILD_USER"

# ---- 1. Verify the package ------------------------------------------------
say "Verifying package checksum"
( cd "$HERE" && sha256sum -c "$TARBALL.sha256" ) \
  || die "Checksum FAILED — do not proceed. Re-copy the tarball to this machine."
ok "checksum verified"

# ---- read secrets from the EXISTING .env (never printed) ------------------
set -a; . "$APP_DIR/.env"; set +a
[ -n "${DATABASE_URL:-}" ]          || die ".env has no DATABASE_URL"
[ -n "${VITE_LICENSE_HMAC_KEY:-}" ] || die ".env has no VITE_LICENSE_HMAC_KEY (needed to keep the license valid)"
PORT="${PORT:-4000}"
[ -d "$APP_DIR/node_modules" ] \
  || die "node_modules missing — as $BUILD_USER run 'pnpm install --frozen-lockfile' in $APP_DIR, then re-run."

# ---- 2. Back up the database ----------------------------------------------
say "Backing up database (safety net)"
BK_DIR="${BACKUP_DIR:-/var/backups/smtverification}"; mkdir -p "$BK_DIR"
BACKUP="$BK_DIR/pre-v2.8.0-$(date +%Y%m%d-%H%M%S).sql"
pg_dump "$DATABASE_URL" > "$BACKUP" || die "pg_dump failed — aborting before any change."
ok "backup: $BACKUP ($(du -h "$BACKUP" | cut -f1))"

# ---- 3. Stop, overlay new source, fix ownership ---------------------------
say "Stopping service and applying v2.8.0 source"
systemctl stop "$SERVICE"
# tar overlays tracked source only; it never deletes .env, node_modules, dist,
# CREDENTIALS.txt, logs/ or exports/ (none are in the archive).
tar -xzf "$HERE/$TARBALL" -C "$APP_DIR" --strip-components=1
# Source owned by the build user so the rebuild can write dist/ ...
chown -R "$BUILD_USER":"$BUILD_USER" "$APP_DIR"
# ... but runtime-writable dirs + the secret file go back to the service account.
chown -R smt-app:smt-app "$APP_DIR/logs" "$APP_DIR/exports" 2>/dev/null || true
chown smt-app:smt-app "$APP_DIR/.env" 2>/dev/null || true
chmod 600 "$APP_DIR/.env"
ok "source updated to v2.8.0"

# ---- 4. Rebuild BOTH bundles (frontend re-bakes the SAME license key) -----
say "Rebuilding API + frontend (a few minutes)"
sudo -u "$BUILD_USER" env APP_DIR="$APP_DIR" CI=true \
     VITE_LICENSE_HMAC_KEY="$VITE_LICENSE_HMAC_KEY" bash <<'BUILD'
set -euo pipefail
cd "$APP_DIR"
pnpm --filter @workspace/api-server run build
pnpm --filter infizent-technology-suite run build
BUILD
ok "build complete"

# ---- 5. Database migrations ----------------------------------------------
# This release changes the schema, so the migration must land BEFORE the new API starts.
# migrations/ops/*.sql are idempotent, so re-applying ones already in place is a no-op.
#
# drizzle-kit push is deliberately NOT used: push makes the database match the schema, i.e.
# it DROPS whatever the schema does not declare — and a live install carries legacy and
# audit-backup tables this schema has never described. Applying named migrations only ever
# adds. The pg_dump above is the rollback if one fails.
say "Applying database migrations"
[ -n "${DATABASE_URL:-}" ] || die "DATABASE_URL missing from .env — cannot migrate"
# The glob stays wide even though v2.8.0 adds no migration. The client was at
# 0003-0005 until v2.7.0 applied 0006-0014; re-applying that whole set here is a
# no-op because every file is idempotent. Keeping it wide is the point — the
# older pattern (000[78]) matched only two files and skipped the rest silently,
# because [ -f ] || continue means a missing migration is not an error. Only
# narrow this if you have verified the client's actual schema version.
for mig in "$APP_DIR"/migrations/ops/000[6-9]_*.sql "$APP_DIR"/migrations/ops/001[0-9]_*.sql; do
  [ -f "$mig" ] || continue
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$mig" \
    || die "Migration $(basename "$mig") FAILED. The database is unchanged by it (see the pg_dump above), the service is still stopped — fix and re-run."
  ok "applied $(basename "$mig")"
done

# ---- 5d. Re-lock the app directory (REQUIRED before the service starts) ----
# The overlay and rebuild above chown the tree to the BUILD USER so it can write.
# That leaves the SERVICE account (smt-app) with no access to its own working
# directory, and the unit then fails with:
#
#   Changing to the requested working directory failed: Permission denied
#   Failed at step CHDIR spawning /usr/bin/node
#
# lock-app-dir.sh restores root:smt-app with the runtime-writable carve-outs and
# makes the ancestors traversable. Its own header states the required order for
# an in-place upgrade — unlock -> rebuild -> lock — and this step is the lock.
#
# (The failure is umask-dependent: with root's umask at 027 the extracted tree
# lands at 750, so smt-app is "other" and is denied. A permissive umask would
# hide the bug until a machine with a stricter one ran this script.)
if [ -x "$APP_DIR/scripts/lock-app-dir.sh" ]; then
  say "Re-locking the app directory (required before the service starts)"
  "$APP_DIR/scripts/lock-app-dir.sh" lock "$APP_DIR" \
    || die "lock-app-dir.sh failed — the service will not start until the tree is locked"
else
  die "scripts/lock-app-dir.sh not found in $APP_DIR — cannot restore service permissions"
fi

# ---- 6. Start + smoke test ------------------------------------------------
say "Restarting service"
systemctl start "$SERVICE"
sleep 3
systemctl is-active --quiet "$SERVICE" || die "service failed — check: sudo journalctl -u $SERVICE -n 50"
code="$(curl -s -o /dev/null -w '%{http_code}' "http://localhost:$PORT/api/health" || true)"
[ "$code" = "200" ] || die "health check returned '$code' — check: sudo journalctl -u $SERVICE -n 50"
index_html="$(curl -s "http://localhost:$PORT/")"
printf '%s' "$index_html" | grep -qi '<!doctype html' || die "SPA not being served"
ok "service healthy on port $PORT"

# ---- 5b. Verify the browser can actually load the JS/CSS ------------------
# Vite marks its asset tags crossorigin, so the browser sends an Origin header
# even for these same-origin files. Replay that exact request: it catches a
# broken build (asset served with the wrong MIME type) AND a stale
# ALLOWED_ORIGINS (CORS rejects the Origin -> 500 on every asset -> blank app).
say "Checking browser-facing assets"
LAN_IP="$(hostname -I | awk '{print $1}')"
ORIGIN="http://$LAN_IP:$PORT"
ASSET_WARN=""
check_asset() {  # $1=path  $2=expected content-type substring
  local path="$1" want="$2" code ct
  [ -n "$path" ] || return 0
  code="$(curl -s -o /dev/null -w '%{http_code}'   -H "Origin: $ORIGIN" "http://localhost:$PORT$path" || true)"
  ct="$(  curl -s -o /dev/null -w '%{content_type}' -H "Origin: $ORIGIN" "http://localhost:$PORT$path" || true)"
  if [ "$code" = "200" ] && printf '%s' "$ct" | grep -qi "$want"; then
    ok "asset ${path##*/} -> $code ${ct%%;*}"
  else
    ASSET_WARN="asset ${path##*/} returned '$code' as '${ct:-none}' for Origin $ORIGIN"
    printf '\033[1;33m  warn: %s\033[0m\n' "$ASSET_WARN" >&2
  fi
}
css_path="$(printf '%s' "$index_html" | grep -oiE 'href="[^"]+\.css"' | head -1 | sed -E 's/.*href="([^"]+)".*/\1/' || true)"
js_path="$( printf '%s' "$index_html" | grep -oiE 'src="[^"]+\.js"'   | head -1 | sed -E 's/.*src="([^"]+)".*/\1/'  || true)"
check_asset "$css_path" "text/css"
check_asset "$js_path"  "javascript"

# ---- 5c. Backfill BOM snapshots -------------------------------------------
# Freezes each existing changeover against the BOM it ran on, so editing a BOM
# afterwards can no longer rewrite the report of a changeover that already ran.
# Idempotent (only touches rows with no snapshot) and additive.
#
# Deliberately AFTER the smoke test: a backfill failure must not take down a
# deploy that is otherwise healthy. It is safe to re-run on its own.
say "Backfilling BOM snapshots"
# ROOT, not $BUILD_USER: the re-lock above handed the tree to root:smt-app at 750/640, so the
# build user can no longer even `cd` into it — this step silently did nothing on v2.6.0 AND on
# v2.7.0 ("can't cd to ..."). Root reads a locked tree. tsx is invoked directly because it lives
# in the api-server's own node_modules, and pnpm would need corepack to find a cache.
if ( cd "$APP_DIR/artifacts/api-server" && DATABASE_URL="$DATABASE_URL" ./node_modules/.bin/tsx scripts/backfill-bom-snapshots.ts --apply ); then
  ok "BOM snapshots backfilled"
else
  printf '\033[1;33m  warn: backfill did not run. The app is up and healthy; only the\n' >&2
  printf '        historical-report freeze is missing. Re-run AS ROOT:\n' >&2
  printf '        cd %s/artifacts/api-server && DATABASE_URL=<url> ./node_modules/.bin/tsx scripts/backfill-bom-snapshots.ts --apply\033[0m\n' "$APP_DIR" >&2
fi

# ---- 6. Generate a fresh 365-day license activation string ----------------
say "Generating license activation string"
CUSTOMER="${CUSTOMER:-Infizent Client}"
# ROOT for the same reason as the backfill: the tree is locked by this point, so running this as
# the build user produced an empty string and `die "license generation failed"` — the deploy
# reported failure with the app already up and healthy.
ACT="$(env LICENSE_HMAC_KEY="$VITE_LICENSE_HMAC_KEY" \
       node "$APP_DIR/artifacts/license-issuer/generate-license.js" \
       --customer "$CUSTOMER" --type professional \
       --machine dev-mode-no-machine-binding --days 365 2>/dev/null \
       | awk '/ACTIVATION STRING/{getline; print; exit}')"
[ -n "$ACT" ] || die "license generation failed"

DONE=1
cat <<BANNER

============================================================================
 UPDATE COMPLETE  —  SMT Verification is now v2.8.0
============================================================================
 Open the app on EVERY device using this URL (incl. this PC):

     http://$LAN_IP:$PORT

 Do NOT use http://localhost:$PORT — that is a separate browser storage
 bucket, which is why the license "worked on localhost but not the IP".

 TO LICENSE / RENEW EACH DEVICE (365 days):
 On that device, open the URL above, press F12 -> Console tab, paste this
 ONE line, press Enter (the page reloads, licensed):

   localStorage.setItem('lic_info', atob('$ACT')); location.reload()

 The SAME line works on every operator PC (the web build shares one
 machine id). Repeat once per device / browser.

 Database backup: $BACKUP
============================================================================
BANNER

if [ -n "$ASSET_WARN" ]; then
cat >&2 <<WARN

----------------------------------------------------------------------------
 HEADS-UP: the update succeeded, but a browser on $ORIGIN may see a blank
 page because the JS/CSS did not load cleanly during the smoke test:
   $ASSET_WARN
 The usual cause is that this PC's IP changed and .env's ALLOWED_ORIGINS no
 longer lists the address people open in the browser. Fix (no rebuild):
   sudo sed -i 's|^ALLOWED_ORIGINS=.*|ALLOWED_ORIGINS=$ORIGIN|' "$APP_DIR/.env"
   sudo systemctl restart $SERVICE
 (If you open the app from more than one address, use a comma-separated list.)
----------------------------------------------------------------------------
WARN
fi
