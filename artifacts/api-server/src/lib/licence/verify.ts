import { createVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { LICENCE_PUBLIC_KEY } from "./public-key";
import { computeDeviceFingerprint } from "./device-id";

export interface LicencePayload {
  version: 1;
  clientName: string;
  clientContact: string;
  deviceFingerprint: string;
  validFrom: string;
  validUntil: string;
  issuedAt: string;
  keyId: string;
}

export type LicenceErrorCode =
  | "LICENCE_MISSING"
  | "LICENCE_MALFORMED"
  | "LICENCE_SIGNATURE_INVALID"
  | "LICENCE_DEVICE_MISMATCH"
  | "LICENCE_NOT_YET_VALID"
  | "LICENCE_EXPIRED";

export type LicenceStatus =
  | { valid: true; payload: LicencePayload; daysRemaining: number }
  | { valid: false; reason: LicenceErrorCode; message: string };

export interface VerifyOptions {
  /** Test seam: a throwaway public key. Production calls verifyLicence() with no arguments. */
  publicKey?: string;
  /** Test/ops seam: path override. Defaults to $LICENCE_FILE or /etc/smtverification/app.lic. */
  licenceFile?: string;
  /** Test seam: fingerprint override. */
  fingerprint?: string;
  /** Test seam: fixed clock. */
  now?: Date;
}

const DEFAULT_LICENCE_FILE = "/etc/smtverification/app.lic";
const CACHE_TTL_MS = 60_000;

let cache: { ts: number; result: LicenceStatus } | null = null;

/**
 * Verify the deployment licence. Cached for 60s so a request never pays for disk + ECDSA more than
 * once a minute; a replaced file therefore takes up to a minute to take effect (a restart clears it).
 */
export function verifyLicence(options: VerifyOptions = {}): LicenceStatus {
  const useCache = Object.keys(options).length === 0;
  if (useCache && cache && Date.now() - cache.ts < CACHE_TTL_MS) return cache.result;

  const result = verifyUncached(options);
  if (useCache) cache = { ts: Date.now(), result };
  return result;
}

/** Force the next verifyLicence() to re-read the file (tests, and tools that install a licence). */
export function invalidateLicenceCache(): void {
  cache = null;
}

function verifyUncached(options: VerifyOptions): LicenceStatus {
  const file = options.licenceFile ?? process.env.LICENCE_FILE ?? DEFAULT_LICENCE_FILE;

  let raw: string;
  try {
    raw = readFileSync(file, "utf-8").trim();
  } catch {
    return err("LICENCE_MISSING", "Licence file not found. Contact your administrator.");
  }

  const parts = raw.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return err("LICENCE_MALFORMED", "Licence file is corrupt.");
  }
  const [payloadB64, signatureB64] = parts;

  // SIGNATURE FIRST. Everything below reads data the signature covers, so a forged file must be
  // rejected before any of it is interpreted. The payload is attacker-controlled until this passes.
  let signatureValid = false;
  try {
    const verify = createVerify("SHA256");
    verify.update(payloadB64);
    signatureValid = verify.verify(
      options.publicKey ?? LICENCE_PUBLIC_KEY,
      Buffer.from(signatureB64, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return err("LICENCE_SIGNATURE_INVALID", "Licence file signature is invalid. The file may have been tampered with.");
  }

  let payload: LicencePayload;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf-8"));
    if (!isLicencePayload(parsed)) {
      return err("LICENCE_MALFORMED", "Licence file is corrupt or from an incompatible version.");
    }
    payload = parsed;
  } catch {
    return err("LICENCE_MALFORMED", "Licence file is corrupt or from an incompatible version.");
  }

  const validFrom = new Date(payload.validFrom);
  const validUntil = new Date(payload.validUntil);
  if (
    Number.isNaN(validFrom.getTime()) ||
    Number.isNaN(validUntil.getTime()) ||
    validFrom.getTime() > validUntil.getTime()
  ) {
    return err("LICENCE_MALFORMED", "Licence file is corrupt or from an incompatible version.");
  }

  const localFingerprint = (options.fingerprint ?? computeDeviceFingerprint()).toLowerCase();
  if (payload.deviceFingerprint.toLowerCase() !== localFingerprint) {
    return err(
      "LICENCE_DEVICE_MISMATCH",
      "This licence was issued for a different machine. Contact your administrator for a new licence.",
    );
  }

  const now = options.now ?? new Date();
  if (now.getTime() < validFrom.getTime()) {
    return err(
      "LICENCE_NOT_YET_VALID",
      `Licence is not yet valid. Valid from: ${validFrom.toISOString().slice(0, 10)}.`,
    );
  }
  if (now.getTime() > validUntil.getTime()) {
    return err(
      "LICENCE_EXPIRED",
      `Licence expired on ${validUntil.toISOString().slice(0, 10)}. Contact your administrator to renew.`,
    );
  }

  const daysRemaining = Math.max(
    0,
    Math.ceil((validUntil.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)),
  );
  return { valid: true, payload, daysRemaining };
}

function isLicencePayload(value: unknown): value is LicencePayload {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return false;
  for (const field of [
    "clientName",
    "clientContact",
    "deviceFingerprint",
    "validFrom",
    "validUntil",
    "issuedAt",
    "keyId",
  ] as const) {
    if (typeof record[field] !== "string" || !record[field]) return false;
  }
  return true;
}

function err(reason: LicenceErrorCode, message: string): LicenceStatus {
  return { valid: false, reason, message };
}
