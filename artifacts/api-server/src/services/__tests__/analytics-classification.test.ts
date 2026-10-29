import { describe, expect, test, vi } from "vitest";
import { AnalyticsService, isValidScanResult } from "../analytics-service";

vi.mock("@workspace/db", () => ({ db: {} }));

// The FPY classification boundary: incorrect and false screens (mismatch / not-found / error)
// count as failures, successful reads count as passes, and reads that never verify anything
// (free-scan `pass_free_scan`, legacy NULL, `unvalidated`) stay out of the denominator
// entirely — a free-scan success used to land in the FAIL bucket and drag reports down.
describe("scan result classification", () => {
  test("only real verification attempts join the denominator", () => {
    expect(isValidScanResult("pass")).toBe(true);
    expect(isValidScanResult("mismatch")).toBe(true);
    expect(isValidScanResult("feeder_not_found")).toBe(true);
    expect(isValidScanResult("pass_free_scan")).toBe(false);
    expect(isValidScanResult("unvalidated")).toBe(false);
    expect(isValidScanResult(null)).toBe(false);
  });

  test("mismatch is a fail, free-scan success is neither pass nor fail", () => {
    const fpy = AnalyticsService.calculateFPY([
      { validationResult: "pass" },
      { validationResult: "mismatch" }, // incorrect screen -> fail
      { validationResult: "pass_free_scan" }, // successful but not a verification
      { validationResult: null }, // legacy row without a verdict
    ]);
    // valid = pass + mismatch only; passing = 1/2 -> 50%
    expect(fpy).toBe(50);
  });

  test("alternate and manual overrides still count as passes", () => {
    const fpy = AnalyticsService.calculateFPY([
      { validationResult: "alternate_pass" },
      { validationResult: "manual_pass" },
      { validationResult: "mismatch" },
    ]);
    expect(fpy).toBe(66.7);
  });

  test("KPI mirror the same exclusions", () => {
    const kpi = AnalyticsService.calculateKPI([
      { validationResult: "pass", scannedAt: new Date() },
      { validationResult: "pass_free_scan", scannedAt: new Date() },
      { validationResult: "mismatch", scannedAt: new Date() },
    ]);
    expect(kpi.validScans).toBe(2);
    expect(kpi.passRate).toBe(50);
  });
});
