import { sql, type SQL } from "drizzle-orm";

export interface ReportFilters {
  startDate?: Date | string;
  endDate?: Date | string;
  lineId?: string;
  pcbId?: string;
  operatorId?: string;
  shiftId?: string;
  dateFilter?: "today" | "yesterday" | "last7" | "last30" | "custom";
  // Report-specific filters. Each generator ignores the ones it has no column for.
  partNumber?: string;
  lotNumber?: string;
  severity?: string; // alarm: critical | warning | info
  alarmType?: string; // alarm: raw validation_result
  errorType?: string; // error analysis: raw validation_result
  status?: string; // deviation register: pending | approved | rejected | all
  approver?: string; // deviation register: QA approver name
  minFailures?: number; // feeder reliability
}

/**
 * A bare `YYYY-MM-DD` is a calendar day in the operator's timezone, not UTC midnight.
 * `new Date("2026-10-21")` parses as UTC, which in IST lands at 05:30 — losing the morning
 * and ending the range five hours early.
 */
function parseDateBound(value: Date | string, endOfDay: boolean): Date {
  if (value instanceof Date) return value;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value.trim());
  if (!match) return new Date(value);
  const [, y, m, d] = match;
  return endOfDay
    ? new Date(Number(y), Number(m) - 1, Number(d), 23, 59, 59, 999)
    : new Date(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0);
}

/**
 * FilterService - Builds SQL WHERE clauses and validates filters
 */
export class FilterService {
  /**
   * Convert date filter string to start/end dates
   */
  static buildDateQuery(
    filterType: "today" | "yesterday" | "last7" | "last30" | "custom",
    customDates?: { startDate: string | Date; endDate: string | Date }
  ): { startDate: Date; endDate: Date } {
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    switch (filterType) {
      case "today":
        return {
          startDate: today,
          endDate: tomorrow,
        };
      case "yesterday":
        const yesterday = new Date(today);
        yesterday.setDate(yesterday.getDate() - 1);
        return {
          startDate: yesterday,
          endDate: today,
        };
      case "last7":
        const sevenDaysAgo = new Date(today);
        sevenDaysAgo.setDate(sevenDaysAgo.getDate() - 7);
        return {
          startDate: sevenDaysAgo,
          endDate: tomorrow,
        };
      case "last30":
        const thirtyDaysAgo = new Date(today);
        thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
        return {
          startDate: thirtyDaysAgo,
          endDate: tomorrow,
        };
      case "custom":
        if (!customDates) {
          throw new Error("Custom date filter requires startDate and endDate");
        }

        const startDate = parseDateBound(customDates.startDate, false);
        // Inclusive of the whole end day: a bare date becomes 23:59:59.999 local.
        // Without this the last day's scans (the shift the supervisor is looking at) vanish.
        const endDate = parseDateBound(customDates.endDate, true);

        // Validate dates are valid
        if (isNaN(startDate.getTime())) {
          throw new Error("Invalid startDate format");
        }
        if (isNaN(endDate.getTime())) {
          throw new Error("Invalid endDate format");
        }

        // Validate date range
        if (startDate > endDate) {
          throw new Error("startDate cannot be after endDate");
        }

        return {
          startDate,
          endDate,
        };
      default:
        throw new Error(`Unknown date filter: ${filterType}`);
    }
  }

  /**
   * Build multi-filter WHERE clause
   */
  static buildMultiFilterClause(filters: ReportFilters): string {
    const clauses: string[] = [];

    if (filters.lineId) {
      clauses.push(`s.line_name = '${this.escapeSql(filters.lineId)}'`);
    }
    if (filters.pcbId) {
      clauses.push(`s.panel_name = '${this.escapeSql(filters.pcbId)}'`);
    }
    if (filters.operatorId) {
      clauses.push(`s.operator_name = '${this.escapeSql(filters.operatorId)}'`);
    }
    if (filters.shiftId) {
      clauses.push(`s.shift_name = '${this.escapeSql(filters.shiftId)}'`);
    }

    return clauses.length > 0 ? "AND " + clauses.join(" AND ") : "";
  }

  /**
   * Escape SQL strings to prevent injection
   */
  static escapeSql(value: string): string {
    return value.replace(/'/g, "''");
  }

  /**
   * Validate filter object
   */
  static validateFilters(filters: ReportFilters): void {
    // Check for ambiguous combinations. "custom" is the one dateFilter that MUST carry
    // explicit start/end dates — the reports page sends all three together.
    if (
      filters.dateFilter &&
      filters.dateFilter !== "custom" &&
      (filters.startDate || filters.endDate)
    ) {
      throw new Error("Cannot use dateFilter with startDate/endDate; choose one");
    }

    // If startDate or endDate is provided, both must be provided
    if ((filters.startDate || filters.endDate)) {
      if (!filters.startDate || !filters.endDate) {
        throw new Error("Both startDate and endDate must be provided together");
      }

      // Use the same bound parsing as buildDateQuery: a bare YYYY-MM-DD is a local
      // calendar day, not UTC midnight. Validating with `new Date(value)` here while
      // the query used local bounds rejected/ordered ranges differently.
      const start = parseDateBound(filters.startDate, false);
      const end = parseDateBound(filters.endDate, true);

      if (isNaN(start.getTime()) || isNaN(end.getTime())) {
        throw new Error("Invalid date format");
      }

      if (start > end) {
        throw new Error("startDate cannot be after endDate");
      }
    } else if (!filters.dateFilter) {
      // Either provide startDate/endDate or dateFilter
      throw new Error("Either provide startDate/endDate or dateFilter");
    }
  }
}

/**
 * Shared WHERE fragment for filters that live on the `sessions` row. Requires the query to
 * join sessions as `s`. The line filter reads `line_name` — it used to compare against
 * `supervisor_name`, so picking a line silently filtered by whoever supervised it.
 */
export function sessionFilterSql(filters: ReportFilters): SQL {
  return sql`
    ${filters.lineId ? sql`AND s.line_name = ${filters.lineId}` : sql``}
    ${filters.pcbId ? sql`AND s.panel_name ILIKE '%' || ${filters.pcbId} || '%'` : sql``}
    ${filters.operatorId ? sql`AND s.operator_name = ${filters.operatorId}` : sql``}
    ${filters.shiftId ? sql`AND s.shift_name = ${filters.shiftId}` : sql``}
  `;
}

/**
 * What counts as a pass / a failure. Mirrors the FPY formula everywhere so the reports agree:
 * free-scan reads are not verification attempts and never join the denominator — the pipeline
 * writes them as `pass_free_scan` (the `unvalidated` value cited in older docs is never written)
 * and legacy NULL results are excluded too. `manual_pass` counts as a pass in every report.
 */
export const PASS_RESULT_SQL = sql`sr.validation_result IN ('pass', 'alternate_pass', 'manual_pass')`;
export const VALID_RESULT_SQL = sql`sr.validation_result IS NOT NULL AND sr.validation_result != 'unvalidated' AND sr.validation_result != 'pass_free_scan'`;
export const FAIL_RESULT_SQL = sql`${VALID_RESULT_SQL} AND NOT (${PASS_RESULT_SQL})`;
