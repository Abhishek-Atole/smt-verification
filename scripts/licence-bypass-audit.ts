/**
 * Dev-only adversarial audit of the file licence verifier. Never ships (pruned from releases).
 *
 * Run:
 *   pnpm --filter @workspace/api-server exec tsx ../../scripts/licence-bypass-audit.ts
 *
 * It reads the vendor signing key solely to produce VALID signatures for adversarial payload
 * shapes (tamper, wrong version, bad dates). It never prints the key or the .lic contents.
 */
import { createSign, generateKeyPairSync } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, chmodSync, mkdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { verifyLicence, type LicencePayload } from "../artifacts/api-server/src/lib/licence/verify";

const SIGNING_KEY = process.env.SIGNING_KEY_PATH ?? join(homedir(), ".smtverification", "signing.key");
if (!existsSync(SIGNING_KEY)) {
  console.error(`Signing key not found at ${SIGNING_KEY}`);
  process.exit(1);
}
const privateKey = readFileSync(SIGNING_KEY, "utf8");
const attacker = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
const oldKeyPath = join(process.cwd(), "..", "..", "tools", "keygen", "private-key.pem");

const dir = mkdtempSync(join(tmpdir(), "smt-licence-audit-"));
const FINGERPRINT = "a".repeat(64);
const NOW = new Date("2026-10-20T12:00:00Z");

function base(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    clientName: "Audit Client",
    clientContact: "audit@example.com",
    deviceFingerprint: FINGERPRINT,
    validFrom: "2026-10-19T00:00:00.000Z",
    validUntil: "2027-10-19T00:00:00.000Z",
    issuedAt: "2026-10-19T00:00:00.000Z",
    keyId: "AUDIT001",
    ...overrides,
  };
}

function sign(value: unknown, key = privateKey): string {
  const payloadB64 = Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
  const signer = createSign("SHA256");
  signer.update(payloadB64);
  return `${payloadB64}.${signer.sign(key).toString("base64url")}`;
}

let counter = 0;
const results: Array<{ name: string; expected: string; actual: string; ok: boolean }> = [];

function run(
  name: string,
  content: string | null,
  expected: string,
  options: { now?: Date; fingerprint?: string; lastSeenFile?: string } = {},
): void {
  const file = join(dir, `case-${counter++}.lic`);
  if (content !== null) writeFileSync(file, content);
  const result = verifyLicence({
    licenceFile: content === null ? join(dir, "absent.lic") : file,
    fingerprint: FINGERPRINT,
    now: NOW,
    ...options,
  });
  const actual = result.valid ? "VALID" : result.reason;
  const ok = actual === expected;
  results.push({ name, expected, actual, ok });
  console.log(`${ok ? "PASS" : "FAIL"} | ${name} | expected ${expected} | got ${actual}`);
}

console.log("\n=== White-box verifier bypass matrix ===\n");

run("missing file", null, "LICENCE_MISSING");
run("empty file", "", "LICENCE_MALFORMED");
run("no separator", "abc", "LICENCE_MALFORMED");
run("two separators", "a.b.c", "LICENCE_MALFORMED");
run("empty payload", ".c2ln", "LICENCE_MALFORMED");
run("empty signature", "cGF5bG9hZA.", "LICENCE_MALFORMED");
run("valid licence (control)", sign(base()), "VALID");
run("tampered validUntil, original signature", sign(base()).replace("eyJ", "ezJ"), "LICENCE_SIGNATURE_INVALID");
run("wrong signing key", sign(base(), attacker.privateKey), "LICENCE_SIGNATURE_INVALID");
run("truncated signature", sign(base()).slice(0, -8), "LICENCE_SIGNATURE_INVALID");
run("non-JSON payload with a VALID signature", sign("hello"), "LICENCE_MALFORMED");
run("JSON null with a VALID signature", sign(null), "LICENCE_MALFORMED");
run("JSON array with a VALID signature", sign([]), "LICENCE_MALFORMED");
run("version 2", sign(base({ version: 2 })), "LICENCE_MALFORMED");
run("version string \"1\"", sign(base({ version: "1" })), "LICENCE_MALFORMED");
{
  const payload = base();
  delete payload.clientName;
  run("missing clientName", sign(payload), "LICENCE_MALFORMED");
}
run("empty clientName", sign(base({ clientName: "" })), "LICENCE_MALFORMED");
run("invalid validFrom", sign(base({ validFrom: "not-a-date" })), "LICENCE_MALFORMED");
run("invalid validUntil", sign(base({ validUntil: "not-a-date" })), "LICENCE_MALFORMED");
run("validFrom after validUntil", sign(base({ validFrom: "2027-10-19T00:00:00Z", validUntil: "2026-10-19T00:00:00Z" })), "LICENCE_MALFORMED");
run("expired", sign(base({ validFrom: "2026-01-01T00:00:00Z", validUntil: "2026-10-19T00:00:00Z" })), "LICENCE_EXPIRED");
run("not yet valid", sign(base({ validFrom: "2026-10-21T00:00:00Z", validUntil: "2027-10-19T00:00:00Z" })), "LICENCE_NOT_YET_VALID");
run("wrong device fingerprint", sign(base({ deviceFingerprint: "b".repeat(64) })), "LICENCE_DEVICE_MISMATCH");
run("extra unsigned-looking fields (still signed)", sign(base({ admin: true, role: "admin" })), "VALID");
run("uppercase fingerprint (same bytes)", sign(base({ deviceFingerprint: FINGERPRINT.toUpperCase() })), "VALID");
run("leading/trailing whitespace", `\n  ${sign(base())}  \n`, "VALID");
{
  const file = join(dir, "unreadable.lic");
  writeFileSync(file, sign(base()));
  chmodSync(file, 0o000);
  const result = verifyLicence({ licenceFile: file, fingerprint: FINGERPRINT, now: NOW });
  const ok = !result.valid && result.reason === "LICENCE_MISSING";
  results.push({ name: "unreadable file", expected: "LICENCE_MISSING", actual: result.valid ? "VALID" : result.reason, ok });
  console.log(`${ok ? "PASS" : "FAIL"} | unreadable file | expected LICENCE_MISSING | got ${result.valid ? "VALID" : result.reason}`);
  chmodSync(file, 0o600);
}
{
  const directory = join(dir, "licence-dir");
  mkdirSync(directory);
  const result = verifyLicence({ licenceFile: directory, fingerprint: FINGERPRINT, now: NOW });
  const ok = !result.valid && result.reason === "LICENCE_MISSING";
  results.push({ name: "directory as licence path", expected: "LICENCE_MISSING", actual: result.valid ? "VALID" : result.reason, ok });
  console.log(`${ok ? "PASS" : "FAIL"} | directory as licence path | expected LICENCE_MISSING | got ${result.valid ? "VALID" : result.reason}`);
}
{
  const file = join(dir, "bom.lic");
  writeFileSync(file, `﻿${sign(base())}`);
  const result = verifyLicence({ licenceFile: file, fingerprint: FINGERPRINT, now: NOW });
  console.log(`INFO | BOM prefix | got ${result.valid ? "VALID" : result.reason}`);
}

console.log("\n=== Time and binding limitations ===\n");
{
  const anchor = join(dir, "rollback-anchor");
  writeFileSync(anchor, NOW.toISOString());
  run(
    "clock rollback (mitigated): expired licence, server clock before validUntil",
    sign(base({ validFrom: "2026-01-01T00:00:00Z", validUntil: "2026-10-19T00:00:00Z" })),
    "LICENCE_CLOCK_ROLLBACK",
    { now: new Date("2026-10-18T12:00:00Z"), lastSeenFile: anchor },
  );
}

if (existsSync(oldKeyPath)) {
  const oldKey = readFileSync(oldKeyPath, "utf8");
  const oldFormat = {
    product: "smt-verification",
    customer: "Old Activation",
    installId: "old-install",
    validFrom: "2026-01-01",
    validTo: "2027-01-01",
    keyId: "OLDKEY",
  };
  run("retired activation-key format (old private key)", sign(oldFormat, oldKey), "LICENCE_SIGNATURE_INVALID");
} else {
  console.log("SKIP | retired activation-key format | old key not present");
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== ${results.length - failed.length}/${results.length} cases matched the expected security outcome ===`);
if (failed.length) {
  console.log("Unexpected outcomes:");
  for (const failure of failed) console.log(`  - ${failure.name}: expected ${failure.expected}, got ${failure.actual}`);
}
rmSync(dir, { recursive: true, force: true });
