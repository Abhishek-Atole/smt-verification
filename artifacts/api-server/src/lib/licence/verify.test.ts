import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyLicence, type LicencePayload } from "./verify";

// The global app-test setup mocks this module; this suite is the one that checks it for real.
vi.unmock("./verify");

const keys = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}) as { publicKey: string; privateKey: string };

const otherKeys = generateKeyPairSync("ec", {
  namedCurve: "P-256",
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
}) as { publicKey: string; privateKey: string };

const FINGERPRINT = "a".repeat(64);
const DAY = 86_400_000;

function payload(overrides: Partial<LicencePayload> = {}): LicencePayload {
  const now = Date.now();
  return {
    version: 1,
    clientName: "Test Client",
    clientContact: "test@example.com",
    deviceFingerprint: FINGERPRINT,
    validFrom: new Date(now - DAY).toISOString(),
    validUntil: new Date(now + 180 * DAY).toISOString(),
    issuedAt: new Date(now).toISOString(),
    keyId: "TEST0001",
    ...overrides,
  };
}

function encode(value: LicencePayload, privateKey = keys.privateKey): string {
  const payloadB64 = Buffer.from(JSON.stringify(value)).toString("base64url");
  const signature = sign("SHA256", Buffer.from(payloadB64), privateKey).toString("base64url");
  return `${payloadB64}.${signature}`;
}

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "smt-licence-"));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function check(content: string, extra: { now?: Date; fingerprint?: string } = {}) {
  const licenceFile = join(dir, "app.lic");
  writeFileSync(licenceFile, content);
  return verifyLicence({
    publicKey: keys.publicKey,
    licenceFile,
    fingerprint: FINGERPRINT,
    ...extra,
  });
}

describe("verifyLicence", () => {
  test("LICENCE_MISSING when the file does not exist", () => {
    const result = verifyLicence({
      publicKey: keys.publicKey,
      licenceFile: join(dir, "absent.lic"),
      fingerprint: FINGERPRINT,
    });
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_MISSING");
  });

  test("LICENCE_MALFORMED when the file is not payload.signature", () => {
    const result = check("not-a-licence");
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_MALFORMED");
  });

  test("LICENCE_SIGNATURE_INVALID when signed by a different key", () => {
    const result = check(encode(payload(), otherKeys.privateKey));
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_SIGNATURE_INVALID");
  });

  test("LICENCE_DEVICE_MISMATCH when the fingerprint differs", () => {
    const result = check(encode(payload({ deviceFingerprint: "b".repeat(64) })));
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_DEVICE_MISMATCH");
  });

  test("LICENCE_EXPIRED when validUntil has passed", () => {
    const now = Date.now();
    const result = check(
      encode(
        payload({
          validFrom: new Date(now - 30 * DAY).toISOString(),
          validUntil: new Date(now - DAY).toISOString(),
        }),
      ),
    );
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_EXPIRED");
  });

  test("LICENCE_NOT_YET_VALID when validFrom is in the future", () => {
    const now = Date.now();
    const result = check(
      encode(
        payload({
          validFrom: new Date(now + DAY).toISOString(),
          validUntil: new Date(now + 30 * DAY).toISOString(),
        }),
      ),
    );
    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_NOT_YET_VALID");
  });

  test("a signed, in-date, right-machine licence is valid and reports days remaining", () => {
    const result = check(encode(payload()));
    expect(result.valid).toBe(true);
    if (result.valid) {
      expect(result.payload.clientName).toBe("Test Client");
      expect(result.daysRemaining).toBeGreaterThan(0);
      expect(result.daysRemaining).toBeLessThanOrEqual(180);
    }
  });
});
