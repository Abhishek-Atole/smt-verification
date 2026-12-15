#!/usr/bin/env bash
#
# update-client-v2.11.0.sh — in-place update of an EXISTING SMT Verification
# install to v2.11.0 (signed, device-bound file licence).
#
# SAFE ON A LIVE CLIENT, in a maintenance window. It preserves .env, the
# database, CREDENTIALS.txt and logs. It DOES NOT run setup.sh and never
# rotates a secret.
#
# Prerequisites, all in the same folder as this script:
#   smt-verification-v2.11.0.tar.gz
#   smt-verification-v2.11.0.tar.gz.sha256
#   ucal-v2.9.0.lic        (existing, still-valid licence file; no re-issue needed)
#
# Run as root:
#   sudo ./update-client-v2.11.0.sh [/home/ucalelectronics98/smt-verification]
#
# What it does:
#   1. checksum, DB backup
#   2. stop, overlay, install deps, rebuild
#   3. idempotent lib/db bootstraps + migrations/ops
#   4. re-lock, compute the NEW Device ID (machine-id), validate the .lic
#   5. install the .lic (440 root:smt-app) + rollback anchor, start, verify
#
set -euo pipefail

SERVICE="smt-verification"
TARBALL="smt-verification-v2.11.0.tar.gz"
DEFAULT_LICENCE="/home/ucalelectronics98/ucal-v2.9.0.lic"
HERE="$(cd "$(dirname "$0")" && pwd)"

say()  { printf '\n\033[1;34m== %s\033[0m\n' "$*"; }
ok()   { printf '\033[0;32m  ok: %s\033[0m\n' "$*"; }
die()  { printf '\033[0;31mERROR: %s\033[0m\n' "$*" >&2; exit 1; }

DONE=0
cleanup() {
  if [ -n "${PRECHECK_ANCHOR:-}" ]; then rm -f "$PRECHECK_ANCHOR"; fi
  [ "$DONE" -eq 1 ] && return
  printf '\n\033[0;31mUpdate did not finish.\033[0m\n' >&2
  if ! systemctl is-active --quiet "$SERVICE"; then
    printf 'Trying to bring the service back up (it may stay locked until a valid .lic is installed)...\n' >&2
    systemctl start "$SERVICE" 2>/dev/null || true
    systemctl is-active --quiet "$SERVICE" \
      && printf 'Service is running — check: sudo journalctl -u %s -n 50\n' "$SERVICE" >&2 \
      || printf 'Service is DOWN — check: sudo journalctl -u %s -n 50\n' "$SERVICE" >&2
  fi
}
trap cleanup EXIT

[ "$(id -u)" -eq 0 ] || die "Run with sudo:  sudo ./$(basename "$0")"
[ -f "$HERE/$TARBALL" ]        || die "$TARBALL not found next to this script."
[ -f "$HERE/$TARBALL.sha256" ] || die "$TARBALL.sha256 not found next to this script."

APP_DIR="${1:-${APP_DIR:-/home/ucalelectronics98/smt-verification}}"
[ -f "$APP_DIR/.env" ] && [ -f "$APP_DIR/package.json" ] \
  || die "Could not find the install dir. Pass it:  sudo ./$(basename "$0") /path/to/smt-verification"
BUILD_USER="${SUDO_USER:-ucalelectronics98}"
id "$BUILD_USER" >/dev/null 2>&1 || die "build user '$BUILD_USER' does not exist"
LICENCE_FILE="${LICENCE_FILE:-$DEFAULT_LICENCE}"
[ -f "$LICENCE_FILE" ] || die "Licence not found at $LICENCE_FILE. Set LICENCE_FILE=/path/to/app.lic"

say "Verifying package checksum"
( cd "$HERE" && sha256sum -c "$TARBALL.sha256" ) || die "Checksum FAILED — do not proceed."
ok "checksum verified"

# Existing .env only; never printed.
set -a; . "$APP_DIR/.env"; set +a
[ -n "${DATABASE_URL:-}" ] || die ".env has no DATABASE_URL"
PORT="${PORT:-4000}"
[ -d "$APP_DIR/node_modules" ] || die "node_modules missing — run 'corepack pnpm install --frozen-lockfile' in $APP_DIR first."

say "Backing up database (safety net; a full off-box backup was taken before the window)"
BK_DIR="${BACKUP_DIR:-/var/backups/smtverification}"; mkdir -p "$BK_DIR"
BACKUP="$BK_DIR/pre-v2.11.0-$(date +%Y%m%d-%H%M%S).sql"
pg_dump "$DATABASE_URL" > "$BACKUP" || die "pg_dump failed — aborting before any change."
grep -q 'PostgreSQL database dump complete' "$BACKUP" \
  || die "pg_dump output has no completion marker — do not proceed."
ok "backup: $BACKUP ($(du -h "$BACKUP" | cut -f1))"

say "Stopping service and applying v2.11.0 source"
systemctl stop "$SERVICE"
tar -xzf "$HERE/$TARBALL" -C "$APP_DIR" --strip-components=1
# The overlay does not delete files. Remove dev-only workspace packages left by
# older releases; `artifacts/mockup-sandbox` is a workspace package not present
# in pnpm-lock.yaml's importers and makes --frozen-lockfile fail.
rm -rf "$APP_DIR/artifacts/mockup-sandbox" "$APP_DIR/lib/api-spec" "$APP_DIR/lib/shared"
chown -R "$BUILD_USER:$BUILD_USER" "$APP_DIR"
chown smt-app:smt-app "$APP_DIR/.env" 2>/dev/null || true
chmod 600 "$APP_DIR/.env"
chown -R smt-app:smt-app "$APP_DIR/logs" "$APP_DIR/exports" 2>/dev/null || true
ok "source updated"

say "Installing dependencies and rebuilding (a few minutes)"
sudo -u "$BUILD_USER" env APP_DIR="$APP_DIR" CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 bash <<'BUILD'
set -euo pipefail
cd "$APP_DIR"
# Corepack resolves pnpm@10.33.0 from package.json; the standalone /usr/bin/pnpm
# on the client is 11.x and is not the version that built this lockfile.
corepack pnpm install --frozen-lockfile
corepack pnpm --filter @workspace/api-server run build
corepack pnpm --filter infizent-technology-suite run build
BUILD
ok "build complete"

say "Applying lib/db bootstraps (idempotent) and migrations/ops"
sudo -u "$BUILD_USER" env APP_DIR="$APP_DIR" DATABASE_URL="$DATABASE_URL" bash <<'BOOTSTRAP'
set -euo pipefail
cd "$APP_DIR/lib/db"
for s in create-reels-table add-report-archive-record add-report-archive-destinations create-report-output-settings-table add-auto-submit-columns add-bom-revision-columns add-activation-enrollments create-master-lists-table create-approvers-table create-changeover-operators-table create-bypass-log-table create-daily-inspection-log-table create-document-control-table create-qa-inhouse-rejections-table add-audit-actor-role-column add-cavity-count-column add-changeover-skip-columns add-closure-columns add-notification-targeting add-rejection-detail-columns create-splicing-lock-state; do
  ./node_modules/.bin/tsx "src/$s.ts"
done
BOOTSTRAP
for mig in "$APP_DIR"/migrations/ops/000[3-9]_*.sql "$APP_DIR"/migrations/ops/001[0-9]_*.sql; do
  [ -f "$mig" ] || continue
  psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$mig" \
    || die "Migration $(basename "$mig") FAILED. The service is stopped; restore from $BACKUP if needed."
  ok "applied $(basename "$mig")"
done

say "Re-locking the app directory"
bash "$APP_DIR/scripts/lock-app-dir.sh" lock "$APP_DIR" || die "lock-app-dir.sh failed"

say "Computing the new Device ID (machine-id fingerprint)"
NEW_FP="$( cd "$APP_DIR/artifacts/api-server" && ./node_modules/.bin/tsx -e 'import { computeDeviceFingerprint } from "./src/lib/licence/device-id.ts"; console.log(computeDeviceFingerprint());' )"
printf '%s' "$NEW_FP" | grep -qE '^[a-f0-9]{64}$' || die "Could not compute the Device ID (got '$NEW_FP')"
printf '  NEW DEVICE ID: %s\n' "$NEW_FP"

say "Validating the supplied licence against this machine"
# A per-run anchor file: a fixed /tmp path is shared between overlapping runs and can be
# pre-created by another local user. The trap removes it on any exit path.
PRECHECK_ANCHOR="$(mktemp /tmp/smt-licence-precheck.XXXXXX)"
LICENCE_CHECK="$( cd "$APP_DIR/artifacts/api-server" && LICENCE_TO_CHECK="$LICENCE_FILE" ANCHOR="$PRECHECK_ANCHOR" ./node_modules/.bin/tsx -e "import { verifyLicence } from './src/lib/licence/verify.ts'; const r = verifyLicence({ licenceFile: process.env.LICENCE_TO_CHECK, lastSeenFile: process.env.ANCHOR }); console.log(JSON.stringify(r)); if (!r.valid) process.exit(1);" )" \
  || die "Licence is not valid for this machine. Device ID: $NEW_FP — issue a new .lic for it."
rm -f "$PRECHECK_ANCHOR"
printf '  %s\n' "$LICENCE_CHECK"
KEY_ID="$(printf '%s' "$LICENCE_CHECK" | sed -n 's/.*"keyId":"\([^"]*\)".*/\1/p')"
VALID_UNTIL="$(printf '%s' "$LICENCE_CHECK" | sed -n 's/.*"validUntil":"\([^"]*\)".*/\1/p')"

say "Installing the licence and rollback anchor"
mkdir -p /etc/smtverification
cp "$LICENCE_FILE" /etc/smtverification/app.lic
chown root:smt-app /etc/smtverification/app.lic
chmod 440 /etc/smtverification/app.lic
chown root:smt-app /etc/smtverification
chmod 750 /etc/smtverification
touch /etc/smtverification/.last_verified
chown root:smt-app /etc/smtverification/.last_verified
chmod 664 /etc/smtverification/.last_verified

# The root-run verifier above imports the logger, which can create logs/app.log as root.
# The service also needs the report archive; ProtectSystem=strict blocks both unless listed.
say "Ensuring runtime dirs and the systemd sandbox allow the anchor/report archive"
for d in "$APP_DIR/logs" "$APP_DIR/exports" "$APP_DIR/artifacts/api-server/exports" "$APP_DIR/artifacts/api-server/report-archive" "$APP_DIR/report-archive"; do
  if [ -e "$d" ]; then
    chown -R smt-app:smt-app "$d"
    chmod -R u+rwX "$d"
  fi
done
mkdir -p /etc/systemd/system/smt-verification.service.d
cat > /etc/systemd/system/smt-verification.service.d/10-licence-runtime.conf <<EOF
[Service]
ReadWritePaths=-/etc/smtverification -$APP_DIR/artifacts/api-server/report-archive -$APP_DIR/report-archive
EOF
systemctl daemon-reload

say "Starting service and verifying"
systemctl start "$SERVICE"
sleep 3
systemctl is-active --quiet "$SERVICE" || die "service failed — check: sudo journalctl -u $SERVICE -n 50"
STATUS="$(curl -s "http://localhost:$PORT/api/licence/status" || true)"
printf '%s' "$STATUS" | grep -q '"valid":true' || die "licence status: $STATUS"
HEALTH="$(curl -s "http://localhost:$PORT/api/health" || true)"
printf '%s' "$HEALTH" | grep -q '"status":"ok"' || die "health: $HEALTH"
INDEX_HTML="$(curl -s "http://localhost:$PORT/" || true)"
printf '%s' "$INDEX_HTML" | grep -qi '<!doctype html' || die "SPA not being served"

# The old CREDENTIALS.txt still tells the operator to paste a localStorage activation
# string. Append the v2.11.0 procedure so the hand-over file is not misleading.
if [ -f "$APP_DIR/CREDENTIALS.txt" ]; then
  {
    echo
    echo "LICENCE (v2.11.0+, server-side signed file):"
    echo "  Device ID: $NEW_FP"
    echo "  Key id: ${KEY_ID:-unknown}"
    echo "  Valid until: ${VALID_UNTIL:-unknown}"
    echo "  Installed: /etc/smtverification/app.lic (440 root:smt-app)"
    echo "  Renewal: issue a new .lic on the vendor machine for this Device ID,"
    echo "           replace the file and restart. The old localStorage/activation"
    echo "           string instructions above are obsolete."
  } >> "$APP_DIR/CREDENTIALS.txt"
  chown root:root "$APP_DIR/CREDENTIALS.txt" 2>/dev/null || true
  chmod 600 "$APP_DIR/CREDENTIALS.txt" 2>/dev/null || true
fi

DONE=1
cat <<BANNER

============================================================================
 UPDATE COMPLETE  —  SMT Verification is now v2.11.0
============================================================================
 Device ID:  $NEW_FP
 Licence:    $LICENCE_FILE  (installed at /etc/smtverification/app.lic)

 Open the app from every operator PC (the LAN URL, not localhost):
     http://$(hostname -I | awk '{print $1}'):$PORT

 The signed licence is server-side now: there is no per-browser
 localStorage activation step. No trial. No admin activation.

 DB backup:  $BACKUP
============================================================================
BANNER
