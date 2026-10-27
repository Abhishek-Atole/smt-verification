// @vitest-environment jsdom
import { afterEach, describe, expect, test, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import IntegrityCheckPage from "../IntegrityCheck";
import type { AuditIntegrity } from "../../use-admin-data";

// The page is a pure projection of the /admin/audit/integrity payload: counts,
// the mismatch list (full-walk verifier), and the legacy-server fallback shape.
// The admin context is mocked; nothing here needs a DB or fetch.

vi.mock("../../admin-context", () => ({
  useAdmin: () => useAdminValue,
}));

let useAdminValue: { auditIntegrity: AuditIntegrity | null; refreshAll: () => Promise<void> };

const baseResult: AuditIntegrity = {
  total: 2324,
  chained: 1576,
  okCount: 1572,
  brokenAt: { id: 463, createdAt: "2026-08-30T11:40:58.663Z" },
  mismatches: [
    { id: 463, action: "UNAUTHORIZED_ACCESS", createdAt: "2026-08-30T11:40:58.663Z" },
    { id: 464, action: "UNAUTHORIZED_ACCESS", createdAt: "2026-08-30T11:40:58.699Z" },
    { id: 470, action: "LOGIN_SUCCESS", createdAt: "2026-08-30T14:03:34.029Z" },
    { id: 2109, action: "LOGIN_SUCCESS", createdAt: "2026-10-22T10:48:40.753Z" },
  ],
};

describe("IntegrityCheck page", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  test("lists every mismatching row (full walk) with verified counts", () => {
    useAdminValue = {
      auditIntegrity: baseResult,
      refreshAll: () => Promise.resolve(),
    };
    render(<IntegrityCheckPage />);
    expect(screen.getByText("Chain break detected")).toBeTruthy();
    expect(screen.getByText(/1,572 of 1,576 chained rows verified · 748 legacy rows skipped/)).toBeTruthy();
    expect(screen.getByText(/4 rows whose stored hash no longer matches/)).toBeTruthy();
    expect(screen.getByText("#463")).toBeTruthy();
    expect(screen.getByText("#2109")).toBeTruthy();
  });

  test("renders intact state when the chain has no anomalies", () => {
    useAdminValue = {
      auditIntegrity: { ...baseResult, brokenAt: null, mismatches: [], okCount: 1576, chained: 1576, total: 2324 },
      refreshAll: () => Promise.resolve(),
    };
    render(<IntegrityCheckPage />);
    expect(screen.getByText("Chain intact")).toBeTruthy();
    expect(screen.getByText(/1,576 of 1,576 chained rows verified/)).toBeTruthy();
    expect(screen.queryByText(/rows whose stored hash no longer matches/)).toBeNull();
  });

  test("older server payload (no new fields) still renders the first-break copy", () => {
    useAdminValue = {
      auditIntegrity: { total: 2324, brokenAt: { id: 463, createdAt: "2026-08-30T11:40:58.663Z" } },
      refreshAll: () => Promise.resolve(),
    };
    render(<IntegrityCheckPage />);
    expect(screen.getByText("Chain break detected")).toBeTruthy();
    expect(screen.getByText(/2,324 audit rows walked/)).toBeTruthy();
    expect(screen.getByText(/First break at row/)).toBeTruthy();
  });

  test("unreachable endpoint shows the unavailable state", () => {
    useAdminValue = { auditIntegrity: null, refreshAll: () => Promise.resolve() };
    render(<IntegrityCheckPage />);
    expect(screen.getByText(/Integrity status unavailable/)).toBeTruthy();
  });
});
