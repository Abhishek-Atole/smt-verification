// @vitest-environment node
import { describe, expect, test } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import { isWithinGrace, verifyActivationKey } from "../verify";

// ActivationGuard's whole claim is that the app can CHECK a key but not MAKE one. These tests are
// the proof of the round trip: sign with the developer-side algorithm, verify with the app-side one.
// If the two ever disagree — DER vs raw, a different curve, a different digest — the first test
// fails, which is the failure that would otherwise reach a customer as "Invalid activation key".
const PRODUCT = "smt-verification";

const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

function b64url(buf: Buffer) {
  return buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The same DER->raw conversion keygen.js does; duplicated here so a change to either is caught. */
function derToRaw(der: Buffer) {
  let offset = 2;
  if (der[1] & 0x80) offset += der[1] & 0x7f;
  const rLen = der[offset + 1];
  const r = der.subarray(offset + 2, offset + 2 + rLen);
  offset = offset + 2 + rLen;
  const sLen = der[offset + 1];
  const s = der.subarray(offset + 2, offset + 2 + sLen);
  const pad = (b: Buffer) => Buffer.concat([Buffer.alloc(Math.max(0, 32 - b.length)), b.subarray(-32)]);
  return Buffer.concat([pad(r), pad(s)]);
}

function issue(overrides: Record<string, unknown> = {}, signWith = privateKey) {
  const payload = {
    product: PRODUCT,
    customer: "Test Co",
    installId: "install-abc",
    validFrom: "2026-01-01",
    validTo: "2026-12-31",
    keyId: "k1",
    ...overrides,
  };
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  const sig = createSign("SHA256").update(body).sign(signWith);
  return `${body}.${b64url(derToRaw(sig))}`;
}

const opts = { publicKeyPem: publicKey, installId: "install-abc", product: PRODUCT };
const inRange = new Date("2026-06-01T00:00:00Z");

describe("a key the generator issues, the app verifies", () => {
  test("the round trip succeeds", async () => {
    const res = await verifyActivationKey(issue(), { ...opts, now: inRange });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.payload.customer).toBe("Test Co");
      expect(res.payload.validTo).toBe("2026-12-31");
    }
  });

  test("a key for another install is refused", async () => {
    const res = await verifyActivationKey(issue({ installId: "someone-else" }), { ...opts, now: inRange });
    expect(res).toEqual({ ok: false, reason: "wrong_install" });
  });

  test("a key for another product is refused", async () => {
    const res = await verifyActivationKey(issue({ product: "other-product" }), { ...opts, now: inRange });
    expect(res).toEqual({ ok: false, reason: "wrong_product" });
  });

  test("a key signed by a different private key is refused", async () => {
    const other = generateKeyPairSync("ec", {
      namedCurve: "prime256v1",
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const res = await verifyActivationKey(issue({}, other.privateKey), { ...opts, now: inRange });
    expect(res).toEqual({ ok: false, reason: "bad_signature" });
  });

  test("a tampered payload is refused — the signature covers what the checks read", async () => {
    const key = issue();
    const [, sig] = key.split(".");
    const forged = b64url(
      Buffer.from(JSON.stringify({ product: PRODUCT, customer: "Attacker", installId: "install-abc", validFrom: "2026-01-01", validTo: "2099-12-31", keyId: "k1" }))
    );
    const res = await verifyActivationKey(`${forged}.${sig}`, { ...opts, now: inRange });
    expect(res).toEqual({ ok: false, reason: "bad_signature" });
  });

  test("expiry is reported on the day after validTo", async () => {
    const key = issue();
    const after = new Date("2027-01-01T00:00:00Z");
    expect(await verifyActivationKey(key, { ...opts, now: after })).toEqual({ ok: false, reason: "expired" });
  });

  test("a not-yet-valid key is refused rather than silently accepted", async () => {
    const key = issue();
    const before = new Date("2025-12-31T00:00:00Z");
    expect(await verifyActivationKey(key, { ...opts, now: before })).toEqual({ ok: false, reason: "not_yet_valid" });
  });

  test("garbage, empty, and truncated keys are malformed, not crashes", async () => {
    for (const bad of ["", "   ", "not-a-key", "abc.", ".abc", "a.b.c", "!!!.???"]) {
      const res = await verifyActivationKey(bad, { ...opts, now: inRange });
      expect(res.ok, JSON.stringify(bad)).toBe(false);
      expect((res as { reason: string }).reason, JSON.stringify(bad)).toBe("malformed");
    }
  });
});

describe("grace period is separate from expiry", () => {
  test("a key past validTo is inside grace until graceDays after", async () => {
    const key = issue();
    const res = await verifyActivationKey(key, { ...opts, now: new Date("2027-01-01T00:00:00Z") });
    expect(res.ok).toBe(false); // hard fact: expired
    if (res.ok) return;
    expect(isWithinGrace(res.payload ?? ({} as never), new Date("2027-01-05T00:00:00Z"), 7)).toBe(true);
  });

  test("grace ends when it ends", async () => {
    const payload = { validTo: "2026-12-31" } as never;
    expect(isWithinGrace(payload, new Date("2027-01-07T00:00:00Z"), 7)).toBe(true);
    expect(isWithinGrace(payload, new Date("2027-01-08T00:00:00Z"), 7)).toBe(false);
  });

  test("a zero or negative grace means no grace at all", async () => {
    const payload = { validTo: "2026-12-31" } as never;
    expect(isWithinGrace(payload, new Date("2026-12-31T00:00:00Z"), 0)).toBe(false);
    expect(isWithinGrace(payload, new Date("2026-12-31T00:00:00Z"), -1)).toBe(false);
  });
});
