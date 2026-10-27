import { describe, expect, test } from "vitest";
import { TERMINAL_SESSION_STATUSES, isSessionInFlight } from "../session-status";

// The dashboard Active list must count every swing a changeover session can
// still go through — a splicing-phase session (active_splicing / qa_confirmed)
// must not disappear from "currently running" just because feeder scanning
// finished — while terminal ones drop off.
describe("isSessionInFlight", () => {
  test("every non-terminal status is in flight", () => {
    for (const s of [
      "active",
      "active_splicing",
      "pending_qa",
      "qa_in_review",
      "qa_confirmed",
      "splicing_pending_qa",
      "handed_over",
    ]) {
      expect(isSessionInFlight(s), s).toBe(true);
    }
  });

  test("terminal statuses are not", () => {
    for (const s of TERMINAL_SESSION_STATUSES) {
      expect(isSessionInFlight(s), s).toBe(false);
    }
    expect(isSessionInFlight("")).toBe(false);
    expect(isSessionInFlight(null)).toBe(false);
    expect(isSessionInFlight(undefined)).toBe(false);
    expect(isSessionInFlight("weird_future_status")).toBe(true);
  });
});
