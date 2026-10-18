// @vitest-environment jsdom
import { render, screen, cleanup } from "@testing-library/react";
import { afterEach, describe, expect, test, vi } from "vitest";

// The licence page used to print `license.licenseKey` — which now holds the raw activation string.
// A screenshot of the admin panel was therefore a working credential. The page must show only the
// keyId fingerprint; the raw key must never reach the DOM.
const RAW_KEY = "eyJwcm9kdWN0Ijoic210LXZlcmlmaWNhdGlvbiJ9.c2lnbmF0dXJl";

const ctx = vi.hoisted(() => ({
  value: {} as Record<string, unknown>,
}));

vi.mock("../../../licensing/license-context", () => ({
  useLicenseContext: () => ctx.value,
}));

vi.mock("../../../activation/installId", () => ({
  getInstallId: () => "install-test",
}));

const LicensePage = (await import("../License")).default;

function setLicense(overrides: Record<string, unknown>) {
  ctx.value = {
    license: {
      licenseType: "standard",
      status: "active",
      customerName: "UCAL Electronics",
      expiresAt: new Date("2027-10-17T23:59:59.999Z").toISOString(),
      daysRemaining: 365,
      licenseKey: RAW_KEY,
      signature: "b76d9a0a-346a-4dad-ad3e-92830a2654d8",
      ...overrides,
    },
    customer: { id: "UCAL", name: "UCAL Electronics" },
    status: "active",
    activateLicense: vi.fn(),
    updateCustomer: vi.fn(),
  };
}

afterEach(cleanup);

describe("licence page never exposes the raw key", () => {
  test("a licensed install shows the fingerprint and NOT the raw key", () => {
    setLicense({});
    render(<LicensePage />);

    expect(screen.getByText(/B76D9A0A••••/)).toBeTruthy();
    expect(document.body.textContent).not.toContain(RAW_KEY);
    // The payload half alone is enough to rebuild nothing, but showing it is still a leak.
    expect(document.body.textContent).not.toContain(RAW_KEY.split(".")[0]);
  });

  test("a trial has no keyId in `signature` — it shows a marker, not an HMAC prefix", () => {
    setLicense({
      licenseType: "trial",
      licenseKey: "e3b0c442-98fc-4f05-8c2f-8c4a8b3e6d1f",
      signature: "9f86d081884c7d659a2feaa0c55ad015",
    });
    render(<LicensePage />);

    expect(screen.getByText("trial marker")).toBeTruthy();
    expect(screen.queryByText(/9F86D081••/)).toBeNull();
    expect(document.body.textContent).not.toContain("e3b0c442");
  });
});
