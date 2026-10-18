// @vitest-environment node
import { describe, expect, test } from "vitest";
import { createSign, generateKeyPairSync } from "node:crypto";
import { activationStatus } from "../status";

// The adapter is where ActivationGuard meets the rest of the app, so what matters is that EVERY
// outcome lands somewhere and that nothing falls through to "active". A failure mode that mapped to
// the wrong status would either lock a paying customer out or let an expired one in.
const PRODUCT = "smt-verification";
const { privateKey, publicKey } = generateKeyPairSync("ec", {
  namedCurve: "prime256v1",
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const b64url = (b: Buffer) => b.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
function derToRaw(der: Buffer) {
  let o = 2;
  if (der[1] & 0x80) o += der[1] & 0x7f;
  const r = der.subarray(o + 2, o + 2 + der[o + 1]);
  o = o + 2 + der[o + 1];
  const s = der.subarray(o + 2, o + 2 + der[o + 1]);
  const pad = (b: Buffer) => Buffer.concat([Buffer.alloc(Math.max(0, 32 - b.length)), b.subarray(-32)]);
  return Buffer.concat([pad(r), pad(s)]);
}
function issue(o: Record<string, unknown> = {}) {
  const payload = { product: PRODUCT, customer: "C", installId: "i1", validFrom: "2026-01-01", validTo: "2026-12-31", keyId: "k", ...o };
  const body = b64url(Buffer.from(JSON.stringify(payload)));
  return `${body}.${b64url(derToRaw(createSign("SHA256").update(body).sign(privateKey)))}`;
}
const base = { publicKeyPem: publicKey, installId: "i1", product: PRODUCT, now: new Date("2026-06-01T00:00:00Z") };

describe("activationStatus — every outcome maps, none falls through to active", () => {
  test("no key is not_activated, not an error", async () => {
    for (const k of [null, undefined, "", "   "]) {
      expect((await activationStatus(k, base)).status).toBe("not_activated");
    }
  });

  test("a good key is active and carries its payload", async () => {
    const res = await activationStatus(issue(), base);
    expect(res.status).toBe("active");
    expect(res.payload?.customer).toBe("C");
  });

  test("a key for another install is wrong_machine, matching the old binding", async () => {
    expect((await activationStatus(issue({ installId: "other" }), base)).status).toBe("wrong_machine");
  });

  test("expiry — and a future-dated key — are both expired, never active", async () => {
    // A key that is not yet valid must not unlock the app early.
    const early = await activationStatus(issue(), { ...base, now: new Date("2025-01-01T00:00:00Z") });
    expect(early.status).toBe("expired");
    const late = await activationStatus(issue(), { ...base, now: new Date("2027-06-01T00:00:00Z") });
    expect(late.status).toBe("expired");
  });

  test("unparseable input is invalid_schema, not a crash", async () => {
    for (const bad of ["junk", "a.b.c", "!!!.???"]) {
      expect((await activationStatus(bad, base)).status).toBe("invalid_schema");
    }
  });

  test("a forged key is invalid_signature", async () => {
    const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const [, sig] = issue().split(".");
    const forged = b64url(Buffer.from(JSON.stringify({ product: PRODUCT, customer: "X", installId: "i1", validFrom: "2026-01-01", validTo: "2099-12-31", keyId: "k" })));
    expect((await activationStatus(`${forged}.${sig}`, base)).status).toBe("invalid_signature");
    void other;
  });
});
