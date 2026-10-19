// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// The old page could display a raw activation string and activate a licence from the running app.
// The new page is read-only: it shows the server's licence status, the device id needed for a
// renewal request, and contact details. It must never render any credential-like value.
const RAW_ACTIVATION = "eyJwcm9kdWN0Ijoic210LXZlcmlmaWNhdGlvbiJ9.c2lnbmF0dXJl";
const DEVICE_ID = "a3f2c1b8d4e9f2a1".padEnd(64, "0");

const licenceStatus = vi.hoisted(() => vi.fn());

vi.mock("../../api", () => ({
  adminApi: { licenceStatus },
}));

const LicensePage = (await import("../License")).default;

beforeEach(() => {
  licenceStatus.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      json: async () => ({ fingerprint: DEVICE_ID }),
    })),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function mockStatus(overrides: Record<string, unknown> = {}) {
  licenceStatus.mockResolvedValue({
    valid: true,
    clientName: "UCAL Electronics",
    clientContact: "operator@ucal.com",
    validFrom: new Date("2026-10-19T00:00:00Z").toISOString(),
    validUntil: new Date("2027-10-19T00:00:00Z").toISOString(),
    issuedAt: new Date("2026-10-19T00:00:00Z").toISOString(),
    keyId: "B76D9A0A",
    daysRemaining: 365,
    ...overrides,
  });
}

describe("read-only licence page", () => {
  test("shows the key reference and device id, never a raw activation string", async () => {
    mockStatus();
    render(<LicensePage />);

    await waitFor(() => expect(screen.getByText("B76D9A0A")).toBeTruthy());
    expect(screen.getByText(DEVICE_ID)).toBeTruthy();
    expect(document.body.textContent).not.toContain(RAW_ACTIVATION);
    expect(document.body.textContent).not.toContain(RAW_ACTIVATION.split(".")[0]);
  });

  test("offers renewal contact details but no activation controls", async () => {
    mockStatus();
    render(<LicensePage />);

    await waitFor(() => expect(screen.getByText("abhiatole17@gmail.com")).toBeTruthy());
    expect(screen.queryByText(/ACTIVATE LICENSE/i)).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByText(/cannot issue, extend or revoke/i)).toBeTruthy();
  });

  test("shows the failure reason when the server reports an invalid licence", async () => {
    mockStatus({ valid: false, reason: "LICENCE_EXPIRED", message: "Licence expired on 2026-01-01." });
    render(<LicensePage />);

    await waitFor(() => expect(screen.getByText("LICENCE_EXPIRED")).toBeTruthy());
    expect(screen.getByText("Licence expired on 2026-01-01.")).toBeTruthy();
  });
});
