#!/usr/bin/env node
/**
 * Issue or renew a signed, device-bound licence — DEVELOPER MACHINE ONLY.
 *
 * Usage:
 *   node scripts/issue-licence.mjs \
 *     --client "UCAL Electronics" \
 *     --contact "operator@ucal.com" \
 *     --device-fingerprint "<64 hex chars from the client's licence error page>" \
 *     --months 6
 *
 * For a short test licence use `--days 2` instead of `--months 6`, or give an
 * explicit window with `--from 2026-10-18 --until 2026-10-19` (a bare date end
 * is the end of that local day).
 *
 * Options:
 *   --from <date>      explicit start (YYYY-MM-DD, DD-MM-YYYY or ISO 8601); requires --until
 *   --until <date>     explicit end (bare date = end of that local day)
 *   --days <n>         exact duration in days (mutually exclusive with --months)
 *   --months <n>       duration in months (default: 6)
 *   --out <path>       exact output path (e.g. ~/.smtverification/app.lic)
 *   --out-dir <dir>    directory for the generated file (default: dist-licences)
 *   --key-id <id>      reference printed by the admin portal (default: random 8 hex)
 *   --key <path>       signing key (default: ~/.smtverification/signing.key)
 *
 * The private key never leaves this machine. The .lic file is safe to send to the client; place it
 * at /etc/smtverification/app.lic (440 root:smt-app in a 750 directory), create the rollback anchor
 * (.last_verified, 664 root:smt-app) and restart.
 */
import { createSign, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^#!.*\n/, ""));
  process.exit(0);
}

const clientName = requireArg("client");
const clientContact = requireArg("contact");
const deviceFingerprint = requireArg("device-fingerprint");
const hasWindow = args.from !== undefined || args.until !== undefined;

if (hasWindow && (args.days !== undefined || args.months !== undefined)) {
  fail("Use --from/--until or --days/--months, not both.");
}
if (hasWindow && (args.from === undefined || args.until === undefined)) {
  fail("Use --from and --until together.");
}
if (args.days !== undefined && args.months !== undefined) {
  fail("Use --days or --months, not both.");
}
const days = args.days === undefined ? undefined : Number(args.days);
const months = args.months === undefined ? (hasWindow || days !== undefined ? 0 : 6) : Number(args.months);
const keyPath = resolve(args.key ?? join(homedir(), ".smtverification", "signing.key"));

if (!/^[a-f0-9]{64}$/i.test(deviceFingerprint)) {
  fail("--device-fingerprint must be the 64-character hex Device ID shown on the licence error page.");
}
if (!hasWindow) {
  if (days !== undefined) {
    if (!Number.isInteger(days) || days < 1 || days > 3650) {
      fail("--days must be a whole number between 1 and 3650.");
    }
  } else if (!Number.isInteger(months) || months < 1 || months > 120) {
    fail("--months must be a whole number between 1 and 120.");
  }
}
if (!existsSync(keyPath)) {
  fail(
    `Signing key not found at ${keyPath}.\n` +
      "Run `node scripts/generate-licence-key.mjs` on this machine first.",
  );
}

const privateKey = readFileSync(keyPath, "utf8");
const now = new Date();
const validFrom = hasWindow ? parseDate(args.from, false) : new Date(now);
const validUntil = hasWindow ? parseDate(args.until, true) : new Date(now);
if (hasWindow) {
  if (validFrom.getTime() > validUntil.getTime()) {
    fail("--from must not be after --until.");
  }
} else if (days !== undefined) {
  validUntil.setUTCDate(validUntil.getUTCDate() + days);
} else {
  validUntil.setUTCMonth(validUntil.getUTCMonth() + months);
}
const durationLabel = hasWindow
  ? `${args.from} → ${args.until}`
  : days !== undefined
    ? `${days} day${days === 1 ? "" : "s"}`
    : `${months} month${months === 1 ? "" : "s"}`;

const keyId = args["key-id"] ?? randomBytes(4).toString("hex").toUpperCase();

const payload = {
  version: 1,
  clientName,
  clientContact,
  deviceFingerprint: deviceFingerprint.toLowerCase(),
  validFrom: validFrom.toISOString(),
  validUntil: validUntil.toISOString(),
  issuedAt: now.toISOString(),
  keyId,
};

const payloadB64 = Buffer.from(JSON.stringify(payload)).toString("base64url");
const signer = createSign("SHA256");
signer.update(payloadB64);
const signatureB64 = signer.sign(privateKey).toString("base64url");

const safeName = clientName.replace(/[^a-z0-9._-]+/gi, "-").replace(/^-+|-+$/g, "") || "client";
const outputPath = args.out
  ? resolve(args.out)
  : resolve(args["out-dir"] ?? "dist-licences", `${safeName}-${now.toISOString().slice(0, 10)}.lic`);

mkdirSync(dirname(outputPath), { recursive: true });
writeFileSync(outputPath, `${payloadB64}.${signatureB64}`);

console.log("\nLicence issued\n");
console.log(`  Client:       ${clientName}`);
console.log(`  Device:       ${deviceFingerprint.slice(0, 16)}…`);
console.log(`  Valid from:   ${payload.validFrom}`);
console.log(`  Valid until:  ${payload.validUntil}  (${durationLabel})`);
console.log(`  Key id:       ${keyId}`);
console.log(`  Output:       ${outputPath}\n`);
console.log("Next steps:");
console.log("  1. Send the .lic file to the client (or copy it to the deployment machine).");
console.log("  2. Install it:  sudo mkdir -p /etc/smtverification");
console.log("                  sudo cp <file>.lic /etc/smtverification/app.lic");
console.log("                  sudo chown root:smt-app /etc/smtverification/app.lic");
console.log("                  sudo chmod 440 /etc/smtverification/app.lic");
console.log("                  sudo chown root:smt-app /etc/smtverification");
console.log("                  sudo chmod 750 /etc/smtverification");
console.log("                  sudo touch /etc/smtverification/.last_verified");
console.log("                  sudo chown root:smt-app /etc/smtverification/.last_verified");
console.log("                  sudo chmod 664 /etc/smtverification/.last_verified");
console.log("  3. Restart the service. The gate re-reads the file on boot.\n");

function requireArg(name) {
  const value = args[name];
  if (!value || String(value).startsWith("--")) fail(`--${name} is required.`);
  return String(value);
}

/** Bare dates are local calendar days; `--until` gets the end of its day, inclusive. */
function parseDate(value, endOfDay) {
  const normalized = /^\d{2}-\d{2}-\d{4}$/.test(value)
    ? value.split("-").reverse().join("-")
    : value;
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    const date = new Date(`${normalized}T${endOfDay ? "23:59:59.999" : "00:00:00"}`);
    if (Number.isNaN(date.getTime())) fail(`Invalid date: ${value}`);
    return date;
  }
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) {
    fail(`Invalid date: ${value} (use YYYY-MM-DD, DD-MM-YYYY or ISO 8601)`);
  }
  return date;
}

function parseArgs(argv) {
  const parsed = {};
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }
    if (!token.startsWith("--")) fail(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`--${key} needs a value.`);
    parsed[key] = value;
    i += 1;
  }
  return parsed;
}

function fail(message) {
  console.error(`\nError: ${message}\n`);
  process.exit(1);
}
