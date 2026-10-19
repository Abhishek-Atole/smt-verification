import { vi } from "vitest";

/**
 * The API suite mounts the real Express app, and the licence gate is fail-closed: without a valid
 * signed file every `/api` request would 403 before reaching the route under test. Tests are not a
 * deployment, so the verifier is mocked here for app-level suites.
 *
 * The real verifier — signature, fingerprint and date checks — is exercised directly in
 * `src/lib/licence/verify.test.ts`, which calls `vi.unmock("./verify")`.
 */
vi.mock("../lib/licence/verify", () => ({
  verifyLicence: () => ({
    valid: true,
    daysRemaining: 365,
    payload: {
      version: 1,
      clientName: "Test Client",
      clientContact: "test@example.com",
      deviceFingerprint: "0".repeat(64),
      validFrom: new Date(0).toISOString(),
      validUntil: new Date("2099-01-01T00:00:00.000Z").toISOString(),
      issuedAt: new Date(0).toISOString(),
      keyId: "TEST0001",
    },
  }),
  invalidateLicenceCache: () => {},
}));
