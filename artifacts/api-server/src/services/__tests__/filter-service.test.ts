import { describe, expect, test } from "vitest";
import { FilterService } from "../filter-service";

// Custom ranges used to be rejected outright ("Cannot use dateFilter with startDate/endDate"),
// and once they got through, a bare `YYYY-MM-DD` end date parsed as UTC midnight — dropping the
// whole last day of scans. These are the two regressions that matter to a supervisor filing a
// day's report.
describe("FilterService custom date range", () => {
  test("bare dates cover the whole local calendar day", () => {
    const { startDate, endDate } = FilterService.buildDateQuery("custom", {
      startDate: "2026-10-21",
      endDate: "2026-10-21",
    });

    expect(startDate.getHours()).toBe(0);
    expect(startDate.getMinutes()).toBe(0);
    expect(endDate.getDate()).toBe(21);
    expect(endDate.getHours()).toBe(23);
    expect(endDate.getMinutes()).toBe(59);
    expect(endDate.getTime()).toBeGreaterThan(startDate.getTime());
  });

  test("custom is the one dateFilter allowed to carry explicit dates", () => {
    expect(() =>
      FilterService.validateFilters({
        dateFilter: "custom",
        startDate: "2026-10-21",
        endDate: "2026-10-22",
      })
    ).not.toThrow();

    expect(() =>
      FilterService.validateFilters({
        dateFilter: "last7",
        startDate: "2026-10-21",
        endDate: "2026-10-22",
      })
    ).toThrow();
  });

  test("rejects a reversed range", () => {
    expect(() =>
      FilterService.buildDateQuery("custom", {
        startDate: "2026-10-22",
        endDate: "2026-10-21",
      })
    ).toThrow();
  });
});
