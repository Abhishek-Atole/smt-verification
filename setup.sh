#!/usr/bin/env bash
#
# setup.sh — Fully automated production deployment for SMT Verification
# Run this ON the client Ubuntu PC. No pre-filled .env needed — all secrets
# are generated automatically.
#
# Prerequisites:
#   1. Extract the release tarball: tar -xzf smt-verification-vX.Y.Z.tar.gz
#   2. cd into the extracted directory
#   3. Run: sudo ./setup.sh
#
set -euo pipefail

APP_DIR="$(pwd)"
APP_USER="smt-app"
DB_NAME="smtverification"
DB_USER="smtverify"
PORT=4000

# Colors
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
BLUE='\033[0;34m'
NC='\033[0m'

error() { echo -e "${RED}✗ ERROR: $*${NC}" >&2; exit 1; }
info() { echo -e "${GREEN}✓ $*${NC}"; }
warn() { echo -e "${YELLOW}⚠ $*${NC}"; }
step() { echo -e "${BLUE}═══ $*${NC}"; }

# Must run as root
[ "$EUID" -eq 0 ] || error "This script must be run as root (use: sudo ./setup.sh)"

# Sanity checks
[ -f "$APP_DIR/package.json" ] || error "package.json not found — run this from the extracted release directory"
[ -f "$APP_DIR/.env.example" ] || error ".env.example not found — is this a valid release?"

echo
step "SMT Verification — Automated Production Setup"
echo
info "Installation directory: $APP_DIR"
info "Target port: $PORT"
info "Database: $DB_NAME (user: $DB_USER)"
echo

# Disk space check — node_modules needs ~5 GB
AVAIL_KB=$(df -k "$APP_DIR" | awk 'NR==2 {print $4}')
REQUIRED_KB=$((6 * 1024 * 1024))
if [ "$AVAIL_KB" -lt "$REQUIRED_KB" ]; then
  error "Not enough disk space. Need at least 6 GB free, have $((AVAIL_KB / 1024 / 1024)) GB. Free up space and retry."
fi
info "Disk space OK ($(( AVAIL_KB / 1024 / 1024 )) GB available)"

# ============================================================================
# Phase 1: System dependencies
# ============================================================================
step "Phase 1/6: Installing system dependencies"

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq || error "apt-get update failed — check internet connection"
apt-get install -y -qq curl git postgresql postgresql-contrib ufw openssl

# Node.js 22 LTS
if ! command -v node >/dev/null || [ "$(node -v | cut -c2-3)" -lt 20 ]; then
  info "Installing Node.js 22 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
fi
info "Node: $(node -v)"

# Enable corepack and pin pnpm to the exact version the lockfile was built with
corepack enable
# Force the version matching packageManager field — prevents corepack grabbing pnpm 11+
corepack prepare pnpm@10.33.0 --activate
info "pnpm: $(pnpm -v)"

# System user
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  useradd -r -s /bin/false "$APP_USER"
  info "Created system user: $APP_USER"
fi

# Directories
mkdir -p /var/backups/"$DB_NAME"
mkdir -p "$APP_DIR/logs" "$APP_DIR/exports"
# ExportService resolves its output dir against process.cwd(), and the systemd
# unit's WorkingDirectory is artifacts/api-server — so CSV/XLSX exports land
# here, not in $APP_DIR/exports. Create it now so the lock step can make it
# service-writable; otherwise the first export fails on a read-only tree.
mkdir -p "$APP_DIR/artifacts/api-server/exports"
info "Created backup, log and export directories"

# ============================================================================
# Phase 2: Generate secrets and .env
# ============================================================================
step "Phase 2/6: Generating secrets and .env file"

# Generate all secrets
DB_PASS=$(openssl rand -hex 24)
JWT_SECRET=$(openssl rand -hex 32)
JWT_ADMIN_SECRET=$(openssl rand -hex 32)
AUDIT_HMAC_SECRET=$(openssl rand -hex 32)
QR_SIGNING_KEY=$(openssl rand -hex 32)
SEED_OP=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-12)
SEED_QA=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-12)
SEED_SV=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-12)
SEED_AD=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-12)
SEED_ST=$(openssl rand -base64 12 | tr -d '/+=' | cut -c1-12)

LAN_IP=$(hostname -I | awk '{print $1}')

# ── TLS ─────────────────────────────────────────────────────────────────────
# A fresh install terminates TLS, because without it the session cookie has no
# security control left: browsers refuse the `Secure` flag over plain HTTP, so
# the only way to serve a LAN install over http:// is to turn that flag off —
# which is what this script used to do by default. That shipped session cookies
# in the clear on every install that had not set up TLS.
#
# An operator-supplied pair (a real CA cert, say) wins; otherwise we mint a
# self-signed one, which is fine for a LAN. Either way the install does not
# proceed without usable TLS material — it fails here rather than silently
# falling back to plaintext.
TLS_CERT_PATH="${TLS_CERT_PATH:-}"
TLS_KEY_PATH="${TLS_KEY_PATH:-}"
if [ -n "$TLS_CERT_PATH" ] && [ -n "$TLS_KEY_PATH" ]; then
  info "Using operator-supplied TLS certificate: $TLS_CERT_PATH"
else
  TLS_DIR="$APP_DIR/certs"
  TLS_CERT_PATH="$TLS_DIR/server.crt"
  TLS_KEY_PATH="$TLS_DIR/server.key"
  mkdir -p "$TLS_DIR"
  # -addext needs openssl >= 1.1.1; the CU later chmods the key, and a
  # self-signed cert is enough to keep the Secure cookie flag usable.
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -keyout "$TLS_KEY_PATH" -out "$TLS_CERT_PATH" \
    -subj "/CN=$LAN_IP" \
    -addext "subjectAltName=IP:$LAN_IP,IP:127.0.0.1,DNS:localhost" >/dev/null 2>&1 || true
  chmod 600 "$TLS_KEY_PATH" 2>/dev/null || true
fi

if [ ! -s "$TLS_CERT_PATH" ] || [ ! -s "$TLS_KEY_PATH" ]; then
  error "No usable TLS certificate. cert='$TLS_CERT_PATH' key='$TLS_KEY_PATH'"
  error "Refusing to install: without TLS the session cookie cannot carry the Secure"
  error "flag, so the server would serve sessions over plaintext HTTP."
  error "Install openssl, or point TLS_CERT_PATH and TLS_KEY_PATH at a valid key pair, and re-run."
fi
info "TLS certificate: $TLS_CERT_PATH"

# Write production .env
cat > "$APP_DIR/.env" <<ENV
# Production environment — generated $(date)
DATABASE_URL='postgresql://$DB_USER:$DB_PASS@localhost:5432/$DB_NAME'
JWT_SECRET='$JWT_SECRET'
JWT_ADMIN_SECRET='$JWT_ADMIN_SECRET'
QR_SIGNING_KEY='$QR_SIGNING_KEY'
ALLOWED_ORIGINS='https://$LAN_IP:$PORT'
PORT=$PORT
NODE_ENV=production
# Secure cookies require HTTPS, which the TLS pair below provides. This is no
# longer switchable to false by the installer — see the TLS block above.
COOKIE_SECURE=true
TLS_CERT_PATH='$TLS_CERT_PATH'
TLS_KEY_PATH='$TLS_KEY_PATH'
HOST=0.0.0.0
SERVE_STATIC=true
ANTHROPIC_API_KEY=
COMPANY_NAME=
COMPANY_LOGO_PATH=
AUDIT_HMAC_SECRET='$AUDIT_HMAC_SECRET'
ADMIN_PORTAL_PATH=/infizent-control-9f4a2e
# Includes the shop's own subnet, not just loopback: the admin portal is used from an
# operator PC, a different box from the server. Licence recovery does not depend on this
# list — the licence error page is served to every browser.
ADMIN_IP_ALLOWLIST=127.0.0.1,::1,$LAN_IP/32,${LAN_IP%.*}.0/24
BACKUP_DIR=/var/backups/$DB_NAME
BACKUP_RETENTION_DAYS=30
BACKUP_PG_DUMP_PATH=/usr/bin/pg_dump
SHIFT_A_NAME=Morning
SHIFT_A_START=06:00
SHIFT_A_END=14:00
SHIFT_B_NAME=Afternoon
SHIFT_B_START=14:00
SHIFT_B_END=22:00
SHIFT_C_NAME=Night
SHIFT_C_START=22:00
SHIFT_C_END=06:00
DB_MAX_SIZE_MB=10240
JOB_QUEUE_MAX_DEPTH=1000
SEED_OPERATOR_PASSWORD='$SEED_OP'
SEED_QA_PASSWORD='$SEED_QA'
SEED_SUPERVISOR_PASSWORD='$SEED_SV'
SEED_ADMIN_PASSWORD='$SEED_AD'
SEED_STORE_PASSWORD='$SEED_ST'
ENV

chmod 600 "$APP_DIR/.env"
info "Generated .env with fresh secrets"

# LICENCE IS NOT ISSUED AT INSTALL TIME. The licence is a signed file
# (/etc/smtverification/app.lic) verified by the server against a public key compiled into the
# app. Only the vendor's private key can issue one, and it never exists on this machine, so the
# installer cannot license itself. There is no trial: the app is locked until a valid file is
# installed.
#
# The licence error page shows THIS machine's Device ID. Send it to the vendor, who returns a .lic
# file (see scripts/issue-licence.mjs on the vendor machine). Install it as root and restart.
info "No licence issued at install time (by design) — the app is locked until a signed .lic is installed."
info "To license it: open the app, copy the Device ID from the licence error page, and send it to the vendor."

# Save credentials for hand-over
cat > "$APP_DIR/CREDENTIALS.txt" <<CREDS
SMT Verification — Initial Credentials
Generated: $(date)
=====================================

App URL: https://$LAN_IP:$PORT
Admin Portal: https://$LAN_IP:$PORT/infizent-control-9f4a2e

SEEDED USER ACCOUNTS (change passwords on first login):
  operator1 / operator2 : $SEED_OP
  qa1                   : $SEED_QA
  engineer1 (supervisor): $SEED_SV
  admin1                : $SEED_AD
  storekeeper1          : $SEED_ST

Database: $DB_NAME (localhost:5432)
DB User: $DB_USER
DB Password: $DB_PASS

Backups: /var/backups/$DB_NAME (runs daily at 02:00)

LICENCE (the app is locked until this is installed):
  The app shows a licence error page with a Device ID. Send that Device ID to the
  vendor. The vendor returns a .lic file; install it on this machine as root:

    sudo mkdir -p /etc/smtverification
    sudo cp <file>.lic /etc/smtverification/app.lic
    sudo chown root:$APP_USER /etc/smtverification/app.lic
    sudo chmod 440 /etc/smtverification/app.lic
    sudo chown root:$APP_USER /etc/smtverification
    sudo chmod 750 /etc/smtverification
    sudo touch /etc/smtverification/.last_verified
    sudo chown root:$APP_USER /etc/smtverification/.last_verified
    sudo chmod 664 /etc/smtverification/.last_verified
    sudo systemctl restart smt-verification

  There is no activation screen, trial or local key entry: the server verifies the
  signed file on every request, and no dashboard (admin included) is reachable
  without it.

⚠ SECURITY:
- Change all user passwords immediately after first login
- Keep this file secure — delete after passwords are changed
- Set a static IP for this machine before go-live
CREDS

chmod 600 "$APP_DIR/CREDENTIALS.txt"
info "Saved credentials to CREDENTIALS.txt"

# ============================================================================
# Phase 3: Database setup
# ============================================================================
step "Phase 3/6: Setting up PostgreSQL"

systemctl enable --now postgresql

# Create role and database
sudo -u postgres psql -v ON_ERROR_STOP=1 <<SQL
DO \$\$ BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$DB_USER') THEN
    CREATE ROLE $DB_USER LOGIN PASSWORD '$DB_PASS';
  ELSE
    ALTER ROLE $DB_USER PASSWORD '$DB_PASS';
  END IF;
END \$\$;
SELECT 'CREATE DATABASE $DB_NAME OWNER $DB_USER'
WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = '$DB_NAME')\gexec
SQL

info "Database ready"

# ============================================================================
# Phase 4: Build application
# ============================================================================
step "Phase 4/6: Building application"

# Install and build as the original user (not root)
ORIG_USER=$(logname 2>/dev/null || echo "ubuntu")
chown -R "$ORIG_USER":"$ORIG_USER" "$APP_DIR"

sudo -u "$ORIG_USER" env APP_DIR="$APP_DIR" bash <<'BUILD'
set -euo pipefail
cd "$APP_DIR"
export CI=true
pnpm install --frozen-lockfile
pnpm --filter @workspace/api-server run build
pnpm --filter infizent-technology-suite run build
BUILD

info "Builds complete"

# ============================================================================
# Phase 5: Database schema and seed
# ============================================================================
step "Phase 5/6: Applying database schema"

set -a; source "$APP_DIR/.env"; set +a

# Drizzle push
sudo -u "$ORIG_USER" env APP_DIR="$APP_DIR" DATABASE_URL="$DATABASE_URL" bash <<'SCHEMA'
set -euo pipefail
cd "$APP_DIR"
set -a; source .env; set +a
cd lib/db
pnpm push < /dev/null
SCHEMA
info "Drizzle schema pushed"

# Create UserRole enum
sudo -u postgres psql "$DB_NAME" -v ON_ERROR_STOP=1 <<'ENUM' 2>/dev/null || true
DO $$ BEGIN
  CREATE TYPE "UserRole" AS ENUM ('operator','qa','supervisor','admin','storekeeper');
EXCEPTION
  WHEN duplicate_object THEN null;
END $$;
ENUM
info "UserRole enum created"

# Ops migrations
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$APP_DIR/migrations/ops/0003_add_constraints_and_indexes.sql" >/dev/null
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$APP_DIR/migrations/ops/0004_manage_analytics_views.sql" >/dev/null
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f "$APP_DIR/scripts/add-indexes.sql" >/dev/null
info "Ops migrations applied"

# Idempotent table bootstraps. drizzle-kit push above already created these
# tables from the schema, but these scripts also add the pieces push does not
# generate — the single-row CHECK on report_output_settings and its seed row, so
# the settings endpoints never return null on a fresh install.
#
# This loop is also where a NEW add-* column migration must be listed. push is a DIFF against the
# schema, and on a database with drift a non-interactive push (`< /dev/null`) is exactly where a
# column silently does not get added — which is why `add-auto-submit-columns` is here. Miss it and
# the API refuses to boot (lib/schemaGuard.ts) with the migration unrun: a hard outage rather than a
# silent gap. scripts/package-release.sh now verifies this list against its keep-list.
#
# NOTE: install-local.sh and deploy-client.sh are NOT the shipped installers —
# package-release.sh deletes both from the tarball. Wiring a migration into them does nothing for a
# client deploy.
sudo -u "$ORIG_USER" env APP_DIR="$APP_DIR" DATABASE_URL="$DATABASE_URL" bash <<'BOOTSTRAP'
set -euo pipefail
cd "$APP_DIR/lib/db"
for s in create-reels-table add-report-archive-record add-report-archive-destinations create-report-output-settings-table add-auto-submit-columns add-bom-revision-columns add-activation-enrollments create-master-lists-table create-approvers-table create-changeover-operators-table create-bypass-log-table create-daily-inspection-log-table create-document-control-table create-qa-inhouse-rejections-table add-audit-actor-role-column add-cavity-count-column add-changeover-skip-columns add-closure-columns add-notification-targeting add-rejection-detail-columns create-splicing-lock-state; do
  npx --no-install tsx "src/$s.ts"
done
BOOTSTRAP
info "Table bootstraps and column migrations applied (reels, archive/output settings, master data, approvers, changeover operators, bypass/inspection/document/QA tables, auto-submit/revision/closure/notification/audit columns)"

# Seed users
pnpm --filter @workspace/api-server run seed:users 2>&1 | grep -E "(created user|updated existing|Done)" || true
info "Users seeded"

# ============================================================================
# Phase 6: systemd service + firewall
# ============================================================================
step "Phase 6/6: Installing service and firewall"

cat > /etc/systemd/system/smt-verification.service <<UNIT
[Unit]
Description=SMT Verification API + SPA
After=network.target postgresql.service
Wants=postgresql.service

[Service]
Type=simple
User=$APP_USER
WorkingDirectory=$APP_DIR/artifacts/api-server
EnvironmentFile=$APP_DIR/.env
ExecStart=/usr/bin/node --enable-source-maps $APP_DIR/artifacts/api-server/dist/index.mjs
Restart=always
RestartSec=10
StandardOutput=journal
StandardError=journal

# Security hardening
# ProtectHome is intentionally omitted — APP_DIR may be under /home and
# ProtectHome=true makes the entire /home tree invisible to the service.
# smt-app is a no-shell system user, so this protection adds no value.
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=strict
# $APP_DIR itself is deliberately NOT writable: the tree is root-owned (see
# scripts/lock-app-dir.sh) and the service only needs to read it. Listing just
# the four directories it writes means a compromised process cannot rewrite
# dist/index.mjs even if the file permissions were ever loosened by hand.
ReadWritePaths=$APP_DIR/logs $APP_DIR/exports $APP_DIR/artifacts/api-server/exports /var/backups/$DB_NAME
# Signed-licence rollback anchor + runtime report/audit archive. ProtectSystem=strict makes
# both read-only unless listed; the "-" keeps the unit valid before the directories exist.
ReadWritePaths=-/etc/smtverification -$APP_DIR/artifacts/api-server/report-archive -$APP_DIR/report-archive
# Admin-configurable report archive (Admin Portal > Report Output). ProtectSystem=strict
# makes every other path read-only, so an archive root outside this list silently
# fails to write. The leading "-" keeps the unit valid when the dir does not exist;
# point the admin setting here, or add the chosen root and re-run daemon-reload.
ReadWritePaths=-/srv/smt-reports

[Install]
WantedBy=multi-user.target
UNIT

# Lock the install directory: root owns the whole tree, the service account gets
# group-read, and only the four runtime dirs stay service-writable. An operator
# sitting at this PC must not be able to edit dist/index.mjs or a .ts file and
# thereby change verification logic, the audit chain or the license check.
# Everything above this point had to be writable by the build user; from here on
# it takes sudo. To upgrade later:
#   sudo ./scripts/lock-app-dir.sh unlock "$APP_DIR" <user>  →  rebuild  →  lock
APP_USER="$APP_USER" DB_NAME="$DB_NAME" \
  bash "$APP_DIR/scripts/lock-app-dir.sh" lock "$APP_DIR"

systemctl daemon-reload
systemctl enable smt-verification
systemctl start smt-verification

sleep 3
if systemctl is-active --quiet smt-verification; then
  info "Service started"
else
  error "Service failed to start — check: sudo journalctl -u smt-verification -n 50"
fi

# Firewall
ufw allow OpenSSH >/dev/null
ufw allow "$PORT"/tcp >/dev/null
ufw --force enable >/dev/null
info "Firewall configured"

# ============================================================================
# Summary
# ============================================================================
echo
step "Installation Complete!"
echo
info "App URL: https://$LAN_IP:$PORT"
info "Service: sudo systemctl status smt-verification"
info "Logs: sudo journalctl -u smt-verification -f"
echo
warn "NEXT STEPS:"
warn "1. Read credentials:  sudo cat $APP_DIR/CREDENTIALS.txt  (root-only by design)"
warn "2. Open https://$LAN_IP:$PORT in a browser"
warn "   Self-signed certificate: the browser will warn once. Accept it (or trust"
warn "   $TLS_CERT_PATH on the client PCs) — HTTPS is required for secure cookies."
warn "3. Licence the app: open it, copy the Device ID from the licence error page, and install the vendor-issued .lic at /etc/smtverification/app.lic (root:$APP_USER 440; see CREDENTIALS.txt)"
warn "4. Change all user passwords on first login"
warn "5. Set a STATIC IP for this machine"
warn "6. Copy daily backups from /var/backups/$DB_NAME to a NAS"
echo
info "This folder is LOCKED (root-owned). Editing it needs sudo — that is intentional."
info "Check state:  sudo ./scripts/lock-app-dir.sh status $APP_DIR"
echo
