/**
 * ActivationGuard — the verification half.
 *
 * The app holds ONLY the public key, so it can check a key but never mint one. That asymmetry is the
 * entire protection: a leaked app copy gives an attacker nothing they can sign with.
 *
 * WHAT THIS IS AND IS NOT (the spec's own §9, restated where the code lives). This runs in a browser,
 * against localStorage, so anyone with dev tools can patch it out. It reliably stops casual use after
 * expiry and stops a key from one install being pasted into another. It is not a defence against a
 * determined user, and nothing here should be used to decide whether money is owed.
 *
 * Pure and dependency-free: the public key, the install id and "now" are all passed in, so the whole
 * decision is testable without a browser, a clock, or a build.
 */

export interface ActivationPayload {
  product: string;
  customer: string;
  installId: string;
  validFrom: string; // YYYY-MM-DD
  validTo: string; // YYYY-MM-DD
  keyId: string;
  features?: string[];
}

export type ActivationFailure =
  | "malformed"
  | "bad_signature"
  | "wrong_product"
  | "wrong_install"
  | "not_yet_valid"
  | "expired";

export type ActivationResult =
  | { ok: true; payload: ActivationPayload }
  | { ok: false; reason: ActivationFailure };

function base64urlToBytes(value: string): Uint8Array<ArrayBuffer> {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Compare as YYYY-MM-DD strings: same width, so lexicographic order is date order. */
function today(now: Date): string {
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

export async function verifyActivationKey(
  key: string,
  opts: { publicKeyPem: string; installId: string; product: string; now: Date }
): Promise<ActivationResult> {
  const parts = String(key ?? "").trim().split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "malformed" };

  let payload: ActivationPayload;
  try {
    payload = JSON.parse(new TextDecoder().decode(base64urlToBytes(parts[0])));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!payload || typeof payload !== "object") return { ok: false, reason: "malformed" };
  for (const field of ["product", "customer", "installId", "validFrom", "validTo", "keyId"] as const) {
    if (typeof payload[field] !== "string" || !payload[field]) return { ok: false, reason: "malformed" };
  }

  // SIGNATURE FIRST. Every other check reads data the signature covers, so a forged payload must be
  // rejected before anything is interpreted — otherwise a tampered key could be made to look valid by
  // tampering with the very fields the later checks read.
  let signatureValid = false;
  try {
    const keyHandle = await crypto.subtle.importKey(
      "spki",
      base64urlToBytes(pemBody(opts.publicKeyPem)),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"]
    );
    signatureValid = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      keyHandle,
      base64urlToBytes(parts[1]),
      new TextEncoder().encode(parts[0])
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return { ok: false, reason: "bad_signature" };

  if (payload.product !== opts.product) return { ok: false, reason: "wrong_product" };
  if (payload.installId !== opts.installId) return { ok: false, reason: "wrong_install" };

  const day = today(opts.now);
  if (day < payload.validFrom) return { ok: false, reason: "not_yet_valid" };
  if (day > payload.validTo) return { ok: false, reason: "expired" };

  return { ok: true, payload };
}

/** Strip the PEM armour down to base64 for WebCrypto's `spki` import. */
function pemBody(pem: string): string {
  return pem.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "");
}

/**
 * Grace: how long AFTER validTo the app keeps working with a visible warning.
 *
 * Deliberately separate from `verifyActivationKey`, which reports `expired` the moment the date
 * passes. Keeping the hard fact and the policy apart means the banner and the lock screen can never
 * disagree about which day it is.
 */
export function isWithinGrace(payload: ActivationPayload, now: Date, graceDays: number): boolean {
  if (graceDays <= 0) return false;
  const expiry = new Date(`${payload.validTo}T00:00:00Z`);
  expiry.setUTCDate(expiry.getUTCDate() + graceDays);
  return today(now) <= today(expiry);
}

/** Human text for the lock screen. The spec fixes the expired wording; the rest is ours. */
export function activationMessage(reason: ActivationFailure): string {
  if (reason === "expired" || reason === "not_yet_valid") {
    return "Your activation has expired. Please contact the administrator.";
  }
  return "Invalid activation key.";
}
