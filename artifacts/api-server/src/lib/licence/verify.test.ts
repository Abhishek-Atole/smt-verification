import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function check(content: string, extra: { now?: Date; fingerprint?: string; lastSeenFile?: string } = {}) {
  const licenceFile = join(dir, "app.lic");
  writeFileSync(licenceFile, content);
  return verifyLicence({
    publicKey: keys.publicKey,
    licenceFile,
    fingerprint: FINGERPRINT,
    lastSeenFile: join(dir, ".last_verified"),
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

describe("clock-rollback anchor", () => {
  function writeLicence(content: string): string {
    const licenceFile = join(dir, "clock.lic");
    writeFileSync(licenceFile, content);
    return licenceFile;
  }

  function anchorFile(name: string): string {
    return join(dir, name);
  }

  function verifyWith(anchor: string, now: Date) {
    const licenceFile = writeLicence(
      encode(
        payload({
          validFrom: new Date(now.getTime() - DAY).toISOString(),
          validUntil: new Date(now.getTime() + 30 * DAY).toISOString(),
        }),
      ),
    );
    return verifyLicence({
      publicKey: keys.publicKey,
      licenceFile,
      fingerprint: FINGERPRINT,
      now,
      lastSeenFile: anchor,
    });
  }

  test("LICENCE_CLOCK_ROLLBACK when now is more than 5 minutes before the anchor", () => {
    const base = Date.now();
    const anchor = anchorFile("future");
    writeFileSync(anchor, new Date(base + 10 * 60_000).toISOString());

    const result = verifyWith(anchor, new Date(base));

    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_CLOCK_ROLLBACK");
  });

  test("a backward correction within 5 minutes is allowed and does not lower the anchor", () => {
    const base = Date.now();
    const future = new Date(base + 3 * 60_000).toISOString();
    const anchor = anchorFile("near-future");
    writeFileSync(anchor, future);

    const result = verifyWith(anchor, new Date(base));

    expect(result.valid).toBe(true);
    // Monotonic high-water mark: the within-tolerance correction must not ratchet it down.
    expect(readFileSync(anchor, "utf-8").trim()).toBe(future);
  });

  test("a missing anchor is allowed on first run and is created", () => {
    const base = Date.now();
    const anchor = anchorFile("first-run");
    const now = new Date(base);

    const result = verifyWith(anchor, now);

    expect(result.valid).toBe(true);
    expect(readFileSync(anchor, "utf-8").trim()).toBe(now.toISOString());
  });

  test("an expired licence with the clock rolled back into its window is still rejected", () => {
    const base = Date.now();
    const anchor = anchorFile("rollback-expired");
    writeFileSync(anchor, new Date(base).toISOString());
    const rolledBack = new Date(base - 7 * DAY);
    const licenceFile = writeLicence(
      encode(
        payload({
          validFrom: new Date(base - 30 * DAY).toISOString(),
          validUntil: new Date(base - DAY).toISOString(),
        }),
      ),
    );

    const result = verifyLicence({
      publicKey: keys.publicKey,
      licenceFile,
      fingerprint: FINGERPRINT,
      now: rolledBack,
      lastSeenFile: anchor,
    });

    expect(result.valid).toBe(false);
    if (!result.valid) expect(result.reason).toBe("LICENCE_CLOCK_ROLLBACK");
  });
});
