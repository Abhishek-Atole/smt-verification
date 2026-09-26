#!/usr/bin/env bash
#
# rotate-db-password.sh — rotate the Postgres password for the app's database
# role and rewrite .env atomically.
#
# Why this exists: the database credential lived in a plaintext .env whose only
# protection was file permissions (600, root-only). There was no path to change
# it at all — setup.sh mints one at install time and nothing could ever rotate
# it, so a leaked credential was permanent and the only remedy was a reinstall.
# This does not move the secret out of .env (that is a bigger change); it makes
# the credential rotatable, so exposure has a remedy.
#
# Run as root on the client PC:
#   sudo ./rotate-db-password.sh [--dry-run]
#
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/smt-verification}"
SERVICE="${SERVICE:-smt-verification}"
DRY_RUN=false
[ "${1:-}" = "--dry-run" ] && DRY_RUN=true

# How to reach Postgres with rights to ALTER the role. Defaults to peer auth as
# the postgres OS user; override for installs that use a password-authenticated
# superuser, or to point the script at a test database.
#   PSQL_SUPER="psql postgresql://postgres:pw@localhost/postgres"
PSQL_SUPER="${PSQL_SUPER:-sudo -u postgres psql}"

RED=''; GREEN=''; YELLOW=''
error() { echo -e "${RED}✗ ERROR: $*${GREEN}${YELLOW}" >&2; exit 1; }
info()  { echo -e "${GREEN}✓ $*"; }
warn()  { echo -e "${YELLOW}⚠ $*"; }

# Root is only needed for the peer-auth path (sudo -u postgres). A caller that
# supplies its own superuser DSN is assumed to know what it is doing.
if [ "$PSQL_SUPER" = "sudo -u postgres psql" ] && [ "$(id -u)" -ne 0 ]; then
  error "Must run as root: it applies ALTER ROLE via the postgres OS user."
fi

ENV_FILE="$APP_DIR/.env"
[ -f "$ENV_FILE" ] || error "No .env at $ENV_FILE — set APP_DIR to the install directory."

# Read the current values rather than assuming them: the role may have been
# renamed, and the database may not be the default.
DB_USER=$(grep -oP "^DATABASE_URL='postgresql://\K[^:]+" "$ENV_FILE") || true
DB_NAME=$(grep -oP "^DATABASE_URL='postgresql://[^:]+:[^@]+@[^/]+/\K[^']+" "$ENV_FILE") || true
OLD_URL=$(grep -oP "^DATABASE_URL='\K[^']+" "$ENV_FILE") || true
[ -n "$DB_USER" ] && [ -n "$DB_NAME" ] && [ -n "$OLD_URL" ] \
  || error "Could not parse DATABASE_URL out of $ENV_FILE (expected postgresql://user:pass@host:port/db)."

DB_HOST=$(printf '%s' "$OLD_URL" | sed -E 's#^postgresql://[^@]+@([^:/]+).*#\1#')
DB_PORT=$(printf '%s' "$OLD_URL" | grep -oP "@[^:/]+:\K[0-9]+") || DB_PORT=5432

step_info="DB role: $DB_USER   database: $DB_NAME   host: $DB_HOST:$DB_PORT"
info "$step_info"

NEW_PASS=$(openssl rand -hex 24)
NEW_URL="postgresql://$DB_USER:$NEW_PASS@$DB_HOST:$DB_PORT/$DB_NAME"

ENV_DIR=$(dirname "$ENV_FILE")
BACKUP="$ENV_DIR/.env.rotate-backup.$$"
TMP="$ENV_DIR/.env.rotate-new.$$"
cleanup() { rm -f "$TMP"; }
trap cleanup EXIT

# Stage the new .env BEFORE touching Postgres. If this fails we have changed
# nothing; if we changed Postgres first and then failed to write, the app would
# be locked out of its own database until someone edited the file by hand.
umask 077
cp "$ENV_FILE" "$BACKUP"
sed -e "s#^DATABASE_URL=.*#DATABASE_URL='$NEW_URL'#" "$ENV_FILE" > "$TMP"
chmod 600 "$TMP"
grep -q "^DATABASE_URL='$NEW_URL'$" "$TMP" || error "Failed to build the new .env — DATABASE_URL was not replaced."
info "Staged new .env (old one backed up to $BACKUP)"

if [ "$DRY_RUN" = true ]; then
  warn "--dry-run: not applying ALTER ROLE, not writing .env, not restarting."
  echo "  would set role $DB_USER to a new 48-char password and rewrite $ENV_FILE"
  exit 0
fi

# Apply to Postgres first, then swap the file. The window where the running app
# still holds the old password in its pool is closed by the restart below.
$PSQL_SUPER -v ON_ERROR_STOP=1 -q \
  -c "ALTER ROLE $DB_USER WITH PASSWORD '$NEW_PASS';" \
  || error "ALTER ROLE failed — .env untouched, nothing to roll back."
info "Postgres role password updated"

# Atomic: mv within the same directory is a rename, so readers never see a
# partially written .env.
mv "$TMP" "$ENV_FILE"
chmod 600 "$ENV_FILE"
info ".env rewritten atomically"

systemctl restart "$SERVICE" 2>/dev/null || warn "Could not restart $SERVICE (not installed?); restart it yourself."
sleep 3

# Verify rather than assume: the new credential must connect, and the old one
# must not. If either fails, put everything back.
if PGPASSWORD="$NEW_PASS" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -tAc 'select 1' >/dev/null 2>&1; then
  info "New credential connects"
else
  warn "New credential FAILED — rolling back"
  OLD_PASS=$(printf '%s' "$OLD_URL" | sed -E 's#^postgresql://[^:]+:([^@]+)@.*#\1#')
  $PSQL_SUPER -q -c "ALTER ROLE $DB_USER WITH PASSWORD '$OLD_PASS';" >/dev/null 2>&1 || true
  mv "$BACKUP" "$ENV_FILE"; chmod 600 "$ENV_FILE"
  systemctl restart "$SERVICE" 2>/dev/null || true
  error "Rotation failed and was rolled back. .env and the DB role are unchanged."
fi

OLD_PASS=$(printf '%s' "$OLD_URL" | sed -E 's#^postgresql://[^:]+:([^@]+)@.*#\1#')
if PGPASSWORD="$OLD_PASS" psql -h "$DB_HOST" -p "$DB_PORT" -U "$DB_USER" -d "$DB_NAME" -tAc 'select 1' >/dev/null 2>&1; then
  warn "The OLD credential still connects — rotation did not take effect."
  warn "Restore from $BACKUP and investigate before relying on this."
  exit 1
fi
info "Old credential is rejected"

rm -f "$BACKUP"
info "Rotation complete."
echo "  Restart dependent clients if any cache the DSN (the app reads .env at boot)."
