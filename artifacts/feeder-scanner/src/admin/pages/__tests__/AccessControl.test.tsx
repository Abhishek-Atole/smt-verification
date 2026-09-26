// @vitest-environment jsdom
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// F4 — the client half: an allow-everything device entry must actually render
// the amber "⚠ ALLOW ALL" badge, and an ordinary subnet must not.
//
// Paired with api-server/src/__tests__/integration/devices-allow-all-visibility.test.ts,
// which pins that the server returns `0.0.0.0/0` as VALID. The badge is gated on
// `allowedIpValid !== false && /\/0$/`, so both halves have to hold for the
// warning to appear on a live install.
//
// The rows below are the shape the API actually returns for those two entries.
// Without this test the badge code path is only ever exercised by reading it:
// no live install currently has a /0 row, so it has never fired against real data.
const ALLOW_ALL_ROW = {
  id: "11111111-1111-4111-8111-111111111111",
  deviceType: "end_device",
  deviceName: "F4 allow-all",
  allowedIp: "0.0.0.0/0",
  macAddress: null,
  status: "active",
  allowedIpValid: true,
};
const SUBNET_ROW = {
  id: "22222222-2222-4222-8222-222222222222",
  deviceType: "end_device",
  deviceName: "F4 subnet",
  allowedIp: "192.168.10.0/24",
  macAddress: null,
  status: "active",
  allowedIpValid: true,
};

const mocks = vi.hoisted(() => ({
  listDevices: vi.fn(),
  getSecuritySettings: vi.fn(),
  activeSessions: vi.fn(),
}));

vi.mock("../../api", () => ({
  adminApi: {
    listDevices: mocks.listDevices,
    getSecuritySettings: mocks.getSecuritySettings,
    activeSessions: mocks.activeSessions,
  },
  ApiError: class ApiError extends Error {},
}));

const AccessControl = (await import("../AccessControl")).default;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSecuritySettings.mockResolvedValue({
    settings: { deviceGuardEnabled: true, adminIpAllowlist: "" },
  });
  mocks.activeSessions.mockResolvedValue({ sessions: [] });
});

afterEach(cleanup);

describe("AccessControl device allow-list badges", () => {
  test("an entry ending in /0 renders the ALLOW ALL badge", async () => {
    mocks.listDevices.mockResolvedValue({ devices: [ALLOW_ALL_ROW] });

    render(<AccessControl />);

    await waitFor(() => expect(screen.getByText("0.0.0.0/0")).toBeTruthy());
    expect(screen.getByText(/ALLOW ALL/)).toBeTruthy();
  });

  test("an ordinary subnet renders NO badge — the same row, without the warning", async () => {
    mocks.listDevices.mockResolvedValue({ devices: [SUBNET_ROW] });

    render(<AccessControl />);

    await waitFor(() => expect(screen.getByText("192.168.10.0/24")).toBeTruthy());
    // Same row treatment otherwise: if this ever shows a badge, the /0 test
    // above proves nothing, because everything would be flagged.
    expect(screen.queryByText(/ALLOW ALL/)).toBeNull();
    expect(screen.queryByText(/Invalid IP entry/)).toBeNull();
  });

  test("both rows together: only the allow-all one is flagged", async () => {
    mocks.listDevices.mockResolvedValue({ devices: [ALLOW_ALL_ROW, SUBNET_ROW] });

    render(<AccessControl />);

    await waitFor(() => expect(screen.getByText("192.168.10.0/24")).toBeTruthy());
    expect(screen.getAllByText(/ALLOW ALL/)).toHaveLength(1);
  });

  test("an entry the server flagged invalid gets the invalid badge, not ALLOW ALL", async () => {
    // The two badges must not overlap; an unparseable entry is a different
    // problem from a deliberate allow-all and must not be reported as one.
    mocks.listDevices.mockResolvedValue({
      devices: [{ ...ALLOW_ALL_ROW, id: "33333333-3333-4333-8333-333333333333", allowedIp: "0.0.0.0/0junk", allowedIpValid: false }],
    });

    render(<AccessControl />);

    await waitFor(() => expect(screen.getByText("0.0.0.0/0junk")).toBeTruthy());
    expect(screen.getByText(/Invalid IP entry/)).toBeTruthy();
    expect(screen.queryByText(/ALLOW ALL/)).toBeNull();
  });
});
