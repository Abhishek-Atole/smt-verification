import { db } from "@workspace/db";
import { sessionsTable, scanRecordsTable } from "@workspace/db/schema";
import {
  ReportFilters,
  FilterService,
  sessionFilterSql,
  PASS_RESULT_SQL,
  VALID_RESULT_SQL,
  FAIL_RESULT_SQL,
} from "./filter-service";
import { AnalyticsService } from "./analytics-service";
import { sql } from "drizzle-orm";
import { logger } from "../lib/logger";

/**
 * Helper to extract rows from db.execute() result
 */
function extractRows(result: any): any[] {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  return [];
}

/**
 * Report data types for each report
 */
export interface FPYReportData {
  date: string;
  lineId?: string;
  pcbId?: string;
  totalFeeders: number;
  passFeeders: number;
  failFeeders: number;
  fpy: number;
}

export interface OEEReportData {
  sessionId: number;
  operatorName: string;
  durationHours: number;
  quality: number;
  efficiency: number;
  availability: number;
  oee: number;
}

export interface OperatorPerformanceData {
  operatorName: string;
  sessionsCount: number;
  totalScans: number;
  passRate: number;
  failRate: number;
  feedersPerMinute: number;
}

export interface OperatorComparisonData {
  operators: {
    operatorName: string;
    accuracy: number;
    speed: number;
    errors: number;
  }[];
}

export interface FeederPerformanceData {
  feederNumber: string;
  slot: string | null;
  partNumber: string | null;
  usageCount: number;
  failCount: number;
  errorRate: number;
  lastUsedAt: Date;
}

export interface FeederReliabilityData {
  feederNumber: string;
  repeatFailures: number;
  warningFrequency: number;
  lastFailedAt: Date;
}

export type AlarmSeverity = "critical" | "warning" | "info";

export interface AlarmReportData {
  day: string;
  alarmType: string;
  severity: AlarmSeverity;
  feederNumber: string;
  mismatchCount: number;
  lastOccurredAt: Date;
}

export interface ErrorAnalysisData {
  errorType: string;
  feederNumber: string;
  partNumber: string | null;
  failCount: number;
  pct: number;
  cumulativePct: number;
}

export interface ComponentUsageData {
  mpn: string;
  description?: string | null;
  usageCount: number;
  failCount: number;
  failureRate: number;
  uniqueLots: number;
  uniqueFeeders: number;
}

export interface LotTraceabilityData {
  lotNumber: string;
  partNumber: string | null;
  dateCode?: string;
  usageCount: number;
  failCount: number;
  failRate: number;
  affectedFeeders: string[];
  firstUsed: Date | null;
  lastUsed: Date | null;
}

export interface TrendReportData {
  date: string;
  sessionsCount: number;
  totalScans: number;
  passCount: number;
  failCount: number;
  passRate: number;
  avgCycleTime: number;
  /** 7-day trailing average of the whole-day scan volume — the trend line, not the noise. */
  rolling7Scans: number;
  rolling7PassRate: number;
}

/**
 * The deviation register — what the shop keeps on paper. One row per deviation with what was
 * substituted, why, who raised it, and who decided it. Deliberately includes the DECISION
 * columns: a register that only listed pending items would be a queue, not a record.
 */
export interface DeviationRegisterData {
  sessionId: number;
  feederNumber: string;
  standardComponent: string | null;
  deviationComponent: string;
  reason: string;
  referenceNumber: string | null;
  qaStatus: string;
  raisedByName: string | null;
  raisedAt: string;
  qaApproverName: string | null;
  qaApprovedAt: string | null;
  qaDetail: string | null;
  includeInReport: boolean;
  panelName: string | null;
  lineName: string | null;
}

/**
 * ReportService - Generates all 10 priority reports with SQL queries
 */
export class ReportService {
  /**
   * 1. FPY (First Pass Yield) Report
   * Formula (CORRECTED): (pass + alternate_pass + manual_pass) / (total - unvalidated) * 100
   * - Excludes unvalidated (FREE_SCAN) scans from denominator
   * - Includes alternate_pass as valid component match
   */
  static async generateFPYReport(filters: ReportFilters): Promise<FPYReportData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        SELECT
          DATE(sr.scanned_at) as date,
          COUNT(CASE WHEN ${VALID_RESULT_SQL} THEN 1 END) as total_feeders,
          COUNT(CASE WHEN ${PASS_RESULT_SQL} THEN 1 END) as pass_feeders,
          COUNT(CASE WHEN ${FAIL_RESULT_SQL} THEN 1 END) as fail_feeders,
          ROUND(100.0 * COUNT(CASE WHEN ${PASS_RESULT_SQL} THEN 1 END) / NULLIF(COUNT(CASE WHEN ${VALID_RESULT_SQL} THEN 1 END), 0), 2) as fpy
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          ${sessionFilterSql(filters)}
        GROUP BY DATE(sr.scanned_at)
        ORDER BY date DESC;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        date: row.date || new Date().toISOString(),
        totalFeeders: row.total_feeders || 0,
        passFeeders: row.pass_feeders || 0,
        failFeeders: row.fail_feeders || 0,
        fpy: parseFloat(row.fpy || "0"),
      }));
    } catch (error) {
      logger.error({ err: error }, "FPY Report generation failed");
      return [];
    }
  }

  /**
   * 2. OEE (Overall Equipment Effectiveness) Report
   * Formula (CORRECTED): OEE = Availability × Efficiency × Quality
   * - Availability: 100% (no downtime tracking yet)
   * - Efficiency: Actual throughput / Expected throughput (scans/min / 5)
   * - Quality: (pass + alternate_pass + manual_pass) / (total - unvalidated)
   */
  static async generateOEEReport(filters: ReportFilters): Promise<OEEReportData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        SELECT 
          s.id as session_id,
          s.operator_name,
          ROUND(EXTRACT(EPOCH FROM (s.end_time - s.start_time))::numeric / 3600, 2) as duration_hours,
          ROUND(100.0 * COUNT(CASE WHEN ${PASS_RESULT_SQL} THEN 1 END) / NULLIF(COUNT(CASE WHEN ${VALID_RESULT_SQL} THEN 1 END), 0), 2) as quality,
          ROUND(COUNT(sr.id)::numeric / NULLIF(EXTRACT(EPOCH FROM (s.end_time - s.start_time)) / 60, 0), 2) as efficiency,
          100.0 as availability
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND s.end_time IS NOT NULL
          ${sessionFilterSql(filters)}
        GROUP BY s.id, s.operator_name
        ORDER BY session_id DESC;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => {
        const quality = Math.max(0, Math.min(1, parseFloat(row.quality || "0") / 100));
        const efficiency = Math.max(0, Math.min(1, parseFloat(row.efficiency || "0") / 5)); // Normalize by benchmark (5 scans/min)
        const availability = 1.0; // 100% for now
        const oee = quality * efficiency * availability * 100;

        return {
          sessionId: row.session_id,
          operatorName: row.operator_name,
          durationHours: parseFloat(row.duration_hours || "0"),
          quality: Math.round(quality * 100 * 10) / 10,
          efficiency: Math.round((parseFloat(row.efficiency || "0") / 5) * 100 * 10) / 10, // % of benchmark
          availability: 100,
          oee: Math.round(oee * 10) / 10,
        };
      });
    } catch (error) {
      logger.error({ err: error }, "OEE Report generation failed");
      return [];
    }
  }

  /**
   * 3. Operator Performance Report
   */
  static async generateOperatorReport(filters: ReportFilters): Promise<OperatorPerformanceData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        WITH per_session AS (
          SELECT
            s.id,
            s.operator_name,
            COUNT(sr.id) as scans,
            COUNT(CASE WHEN ${VALID_RESULT_SQL} THEN 1 END) as valid_scans,
            COUNT(CASE WHEN ${PASS_RESULT_SQL} THEN 1 END) as passes,
            EXTRACT(EPOCH FROM (s.end_time - s.start_time)) / 60 as minutes
          FROM scan_records sr
          JOIN sessions s ON sr.session_id = s.id
          WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
            ${sessionFilterSql(filters)}
          GROUP BY s.id, s.operator_name, s.end_time, s.start_time
        )
        SELECT
          operator_name,
          COUNT(*) as sessions_count,
          SUM(scans) as total_scans,
          ROUND(100.0 * SUM(passes) / NULLIF(SUM(valid_scans), 0), 2) as pass_rate,
          ROUND(SUM(scans)::numeric / NULLIF(SUM(minutes), 0), 2) as feeders_per_minute
        FROM per_session
        GROUP BY operator_name
        ORDER BY pass_rate DESC NULLS LAST;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        operatorName: row.operator_name,
        sessionsCount: row.sessions_count || 0,
        totalScans: row.total_scans || 0,
        passRate: parseFloat(row.pass_rate || "0"),
        failRate: 100 - parseFloat(row.pass_rate || "0"),
        feedersPerMinute: parseFloat(row.feeders_per_minute || "0"),
      }));
    } catch (error) {
      logger.error({ err: error }, "Operator Performance Report generation failed");
      return [];
    }
  }

  /**
   * 4. Operator Comparison Report
   */
  static async generateOperatorComparisonReport(filters: ReportFilters): Promise<OperatorComparisonData> {
    try {
      const operatorData = await this.generateOperatorReport(filters);

      return {
        operators: operatorData.map((op) => ({
          operatorName: op.operatorName,
          accuracy: op.passRate,
          speed: op.feedersPerMinute,
          errors: 100 - op.passRate,
        })),
      };
    } catch (error) {
      logger.error({ err: error }, "Operator Comparison Report generation failed");
      return { operators: [] };
    }
  }

  /**
   * 5. Feeder Performance Report
   */
  static async generateFeederReport(filters: ReportFilters): Promise<FeederPerformanceData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        SELECT
          sr.feeder_number,
          MAX(sr.location) as slot,
          MAX(sr.part_number) as part_number,
          COUNT(*) as usage_count,
          COUNT(CASE WHEN NOT (${PASS_RESULT_SQL}) THEN 1 END) as fail_count,
          ROUND(100.0 * COUNT(CASE WHEN NOT (${PASS_RESULT_SQL}) THEN 1 END) / NULLIF(COUNT(*), 0), 2) as error_rate,
          MAX(sr.scanned_at) as last_used_at
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND ${VALID_RESULT_SQL}
          ${sessionFilterSql(filters)}
          ${filters.partNumber ? sql`AND (sr.part_number ILIKE '%' || ${filters.partNumber} || '%' OR sr.scanned_mpn ILIKE '%' || ${filters.partNumber} || '%')` : sql``}
        GROUP BY sr.feeder_number
        ORDER BY error_rate DESC, usage_count DESC
        LIMIT 50;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        feederNumber: row.feeder_number,
        slot: row.slot ?? null,
        partNumber: row.part_number ?? null,
        usageCount: row.usage_count || 0,
        failCount: row.fail_count || 0,
        errorRate: parseFloat(row.error_rate || "0"),
        lastUsedAt: new Date(row.last_used_at),
      }));
    } catch (error) {
      logger.error({ err: error }, "Feeder Performance Report generation failed");
      return [];
    }
  }

  /**
   * 6. Feeder Reliability Report
   */
  static async generateFeederReliabilityReport(filters: ReportFilters): Promise<FeederReliabilityData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const minFailures =
        Number.isFinite(filters.minFailures) && (filters.minFailures as number) >= 1
          ? Math.floor(filters.minFailures as number)
          : 2;

      const query = sql`
        SELECT
          sr.feeder_number,
          COUNT(*) as repeat_failures,
          COUNT(CASE WHEN sr.validation_result = 'mismatch' THEN 1 END) as warning_frequency,
          MAX(sr.scanned_at) as last_failed_at
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND ${FAIL_RESULT_SQL}
          ${sessionFilterSql(filters)}
        GROUP BY sr.feeder_number
        HAVING COUNT(*) >= ${minFailures}
        ORDER BY repeat_failures DESC
        LIMIT 50;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        feederNumber: row.feeder_number,
        repeatFailures: row.repeat_failures || 0,
        warningFrequency: row.warning_frequency || 0,
        lastFailedAt: new Date(row.last_failed_at),
      }));
    } catch (error) {
      logger.error({ err: error }, "Feeder Reliability Report generation failed");
      return [];
    }
  }

  /**
   * 7. Alarm Report
   */
  static async generateAlarmReport(filters: ReportFilters): Promise<AlarmReportData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      // The shop's three alarm classes, over the same result vocabulary the scanner writes.
      const ALARM_TYPES = sql`('mismatch', 'feeder_not_found', 'alternate_not_found')`;
      const severitySql =
        filters.severity === "critical"
          ? sql`AND sr.validation_result = 'mismatch'`
          : filters.severity === "warning"
            ? sql`AND sr.validation_result = 'feeder_not_found'`
            : filters.severity === "info"
              ? sql`AND sr.validation_result = 'alternate_not_found'`
              : sql``;

      const query = sql`
        SELECT
          DATE(sr.scanned_at) as day,
          sr.validation_result as alarm_type,
          sr.feeder_number,
          COUNT(*) as mismatch_count,
          MAX(sr.scanned_at) as last_occurred_at
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND sr.validation_result IN ${ALARM_TYPES}
          ${severitySql}
          ${filters.alarmType ? sql`AND sr.validation_result = ${filters.alarmType}` : sql``}
          ${sessionFilterSql(filters)}
        GROUP BY DATE(sr.scanned_at), sr.validation_result, sr.feeder_number
        ORDER BY mismatch_count DESC
        LIMIT 200;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        day: row.day,
        alarmType: row.alarm_type,
        severity:
          row.alarm_type === "mismatch"
            ? ("critical" as const)
            : row.alarm_type === "feeder_not_found"
              ? ("warning" as const)
              : ("info" as const),
        feederNumber: row.feeder_number,
        mismatchCount: row.mismatch_count || 0,
        lastOccurredAt: new Date(row.last_occurred_at),
      }));
    } catch (error) {
      logger.error({ err: error }, "Alarm Report generation failed");
      return [];
    }
  }

  /**
   * 8. Error Analysis Report
   */
  static async generateErrorAnalysisReport(filters: ReportFilters): Promise<ErrorAnalysisData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      // Error TYPE is the scanner's validation_result (mismatch, feeder_not_found, …), not the
      // feeder number — the Pareto is about what went wrong, and the feeder is a column on it.
      // The percentage denominator is the same validated-scan count every other report uses.
      const totalValid = sql`(
        SELECT COUNT(*) FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND ${VALID_RESULT_SQL}
          ${sessionFilterSql(filters)}
      )`;

      const query = sql`
        SELECT
          sr.validation_result as error_type,
          sr.feeder_number,
          sr.scanned_mpn as part_number,
          COUNT(*) as fail_count,
          ROUND(100.0 * COUNT(*) / NULLIF(${totalValid}, 0), 2) as pct
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND ${FAIL_RESULT_SQL}
          ${filters.errorType ? sql`AND sr.validation_result = ${filters.errorType}` : sql``}
          ${filters.partNumber ? sql`AND (sr.part_number ILIKE '%' || ${filters.partNumber} || '%' OR sr.scanned_mpn ILIKE '%' || ${filters.partNumber} || '%')` : sql``}
          ${sessionFilterSql(filters)}
        GROUP BY sr.validation_result, sr.feeder_number, sr.scanned_mpn
        ORDER BY fail_count DESC
        LIMIT 50;
      `;

      const results = await db.execute(query);
      let cumulative = 0;
      return extractRows(results).map((row) => {
        const pct = parseFloat(row.pct || "0");
        cumulative = Math.round((cumulative + pct) * 100) / 100;
        return {
          errorType: row.error_type,
          feederNumber: row.feeder_number,
          partNumber: row.part_number ?? null,
          failCount: row.fail_count || 0,
          pct,
          cumulativePct: cumulative,
        };
      });
    } catch (error) {
      logger.error({ err: error }, "Error Analysis Report generation failed");
      return [];
    }
  }

  /**
   * 9. Component Usage Report
   */
  static async generateComponentReport(filters: ReportFilters): Promise<ComponentUsageData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        SELECT
          sr.scanned_mpn as mpn,
          MAX(sr.description) as description,
          COUNT(*) as usage_count,
          COUNT(CASE WHEN NOT (${PASS_RESULT_SQL}) THEN 1 END) as fail_count,
          COUNT(DISTINCT sr.lot_number) as unique_lots,
          COUNT(DISTINCT sr.feeder_number) as unique_feeders
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND sr.scanned_mpn IS NOT NULL
          AND ${VALID_RESULT_SQL}
          ${filters.partNumber ? sql`AND (sr.scanned_mpn ILIKE '%' || ${filters.partNumber} || '%' OR sr.part_number ILIKE '%' || ${filters.partNumber} || '%')` : sql``}
          ${sessionFilterSql(filters)}
        GROUP BY sr.scanned_mpn
        ORDER BY usage_count DESC
        LIMIT 100;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => {
        const usageCount = row.usage_count || 0;
        const failCount = row.fail_count || 0;
        return {
          mpn: row.mpn,
          description: row.description ?? null,
          usageCount,
          failCount,
          failureRate: usageCount > 0 ? Math.round((failCount / usageCount) * 1000) / 10 : 0,
          uniqueLots: row.unique_lots || 0,
          uniqueFeeders: row.unique_feeders || 0,
        };
      });
    } catch (error) {
      logger.error({ err: error }, "Component Usage Report generation failed");
      return [];
    }
  }

  /**
   * 10. Lot Traceability Report
   */
  static async generateLotTraceabilityReport(filters: ReportFilters): Promise<LotTraceabilityData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        SELECT
          sr.lot_number,
          MAX(sr.scanned_mpn) as part_number,
          MAX(sr.date_code) as date_code,
          COUNT(*) as usage_count,
          COUNT(CASE WHEN NOT (${PASS_RESULT_SQL}) THEN 1 END) as fail_count,
          ROUND(100.0 * COUNT(CASE WHEN NOT (${PASS_RESULT_SQL}) THEN 1 END) / NULLIF(COUNT(*), 0), 2) as fail_rate,
          ARRAY_AGG(DISTINCT sr.feeder_number) as affected_feeders,
          MIN(sr.scanned_at) as first_used,
          MAX(sr.scanned_at) as last_used
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          AND sr.lot_number IS NOT NULL
          AND ${VALID_RESULT_SQL}
          ${filters.lotNumber ? sql`AND sr.lot_number ILIKE '%' || ${filters.lotNumber} || '%'` : sql``}
          ${filters.partNumber ? sql`AND (sr.scanned_mpn ILIKE '%' || ${filters.partNumber} || '%' OR sr.part_number ILIKE '%' || ${filters.partNumber} || '%')` : sql``}
          ${sessionFilterSql(filters)}
        GROUP BY sr.lot_number
        ORDER BY fail_count DESC
        LIMIT 100;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        lotNumber: row.lot_number,
        partNumber: row.part_number ?? null,
        dateCode: row.date_code,
        usageCount: row.usage_count || 0,
        failCount: row.fail_count || 0,
        failRate: parseFloat(row.fail_rate || "0"),
        affectedFeeders: row.affected_feeders || [],
        firstUsed: row.first_used ? new Date(row.first_used) : null,
        lastUsed: row.last_used ? new Date(row.last_used) : null,
      }));
    } catch (error) {
      logger.error({ err: error }, "Lot Traceability Report generation failed");
      return [];
    }
  }

  /**
   * 11. Trend Report
   */
  static async generateTrendReport(filters: ReportFilters): Promise<TrendReportData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );

      const query = sql`
        SELECT
          DATE(sr.scanned_at) as date,
          COUNT(DISTINCT s.id) as sessions_count,
          COUNT(sr.id) as total_scans,
          COUNT(CASE WHEN ${PASS_RESULT_SQL} THEN 1 END) as pass_count,
          COUNT(CASE WHEN ${FAIL_RESULT_SQL} THEN 1 END) as fail_count,
          ROUND(100.0 * COUNT(CASE WHEN ${PASS_RESULT_SQL} THEN 1 END) / NULLIF(COUNT(CASE WHEN ${VALID_RESULT_SQL} THEN 1 END), 0), 2) as pass_rate,
          ROUND(AVG(EXTRACT(EPOCH FROM (s.end_time - s.start_time))), 2) as avg_cycle_time
        FROM scan_records sr
        JOIN sessions s ON sr.session_id = s.id
        WHERE sr.scanned_at BETWEEN ${startDate} AND ${endDate}
          ${sessionFilterSql(filters)}
        GROUP BY DATE(sr.scanned_at)
        ORDER BY date ASC;
      `;

      const results = await db.execute(query);
      const rows = extractRows(results).map((row) => ({
        date: row.date || new Date().toISOString(),
        sessionsCount: row.sessions_count || 0,
        totalScans: row.total_scans || 0,
        passCount: row.pass_count || 0,
        failCount: row.fail_count || 0,
        passRate: parseFloat(row.pass_rate || "0"),
        avgCycleTime: parseFloat(row.avg_cycle_time || "0"),
      }));

      // ponytail: 7-row trailing window, not seven calendar days — a day with no scans is a real
      // hole and is not filled with zeroes. Upgrade to a generate_series join if the chart should
      // show gaps as zero-volume days.
      return rows.map((row, i) => {
        const window = rows.slice(Math.max(0, i - 6), i + 1);
        return {
          ...row,
          rolling7Scans: Math.round((window.reduce((s, r) => s + r.totalScans, 0) / window.length) * 100) / 100,
          rolling7PassRate: Math.round((window.reduce((s, r) => s + r.passRate, 0) / window.length) * 100) / 100,
        };
      });
    } catch (error) {
      logger.error({ err: error }, "Trend Report generation failed");
      return [];
    }
  }

  /**
   * 13. Deviation Register — every deviation with its decision, over a date range.
   *
   * The on-screen History tab filters more finely (feeder, free-text, status); this export is the
   * date-ranged register the shop files, so it keeps the same shape as the other generators rather
   * than trying to mirror every UI filter. `line` is honoured when supplied — the null-guard means
   * an omitted line returns every line rather than nothing.
   */
  static async generateDeviationRegisterReport(filters: ReportFilters): Promise<DeviationRegisterData[]> {
    try {
      FilterService.validateFilters(filters);
      const dateFilter = filters.dateFilter || "custom";
      const { startDate, endDate } = FilterService.buildDateQuery(
        dateFilter as any,
        filters.startDate && filters.endDate
          ? { startDate: filters.startDate, endDate: filters.endDate }
          : undefined
      );
      const line = filters.lineId ?? null;

      const query = sql`
        SELECT
          cd.session_id          AS "sessionId",
          cd.feeder_number       AS "feederNumber",
          cd.standard_component  AS "standardComponent",
          cd.deviation_component AS "deviationComponent",
          cd.reason              AS "reason",
          cd.reference_number    AS "referenceNumber",
          cd.qa_status           AS "qaStatus",
          cd.raised_by_name      AS "raisedByName",
          cd.raised_at           AS "raisedAt",
          cd.qa_approver_name    AS "qaApproverName",
          cd.qa_approved_at      AS "qaApprovedAt",
          cd.qa_detail           AS "qaDetail",
          cd.include_in_report   AS "includeInReport",
          s.panel_name           AS "panelName",
          s.line_name            AS "lineName"
        FROM component_deviations cd
        LEFT JOIN sessions s ON s.id = cd.session_id
        WHERE cd.raised_at BETWEEN ${startDate} AND ${endDate}
          AND (${line}::text IS NULL OR s.line_name ILIKE '%' || ${line}::text || '%')
          ${filters.status && filters.status !== "all" ? sql`AND cd.qa_status = ${filters.status}` : sql``}
          ${filters.approver ? sql`AND cd.qa_approver_name ILIKE '%' || ${filters.approver} || '%'` : sql``}
          ${filters.partNumber ? sql`AND (cd.deviation_component ILIKE '%' || ${filters.partNumber} || '%' OR cd.standard_component ILIKE '%' || ${filters.partNumber} || '%')` : sql``}
        ORDER BY cd.raised_at DESC;
      `;

      const results = await db.execute(query);
      return extractRows(results).map((row) => ({
        sessionId: Number(row.sessionId),
        feederNumber: String(row.feederNumber ?? ""),
        standardComponent: row.standardComponent ?? null,
        deviationComponent: String(row.deviationComponent ?? ""),
        reason: String(row.reason ?? ""),
        referenceNumber: row.referenceNumber ?? null,
        qaStatus: String(row.qaStatus ?? "pending"),
        raisedByName: row.raisedByName ?? null,
        raisedAt: row.raisedAt,
        qaApproverName: row.qaApproverName ?? null,
        qaApprovedAt: row.qaApprovedAt ?? null,
        qaDetail: row.qaDetail ?? null,
        includeInReport: row.includeInReport !== false,
        panelName: row.panelName ?? null,
        lineName: row.lineName ?? null,
      }));
    } catch (error) {
      logger.error({ err: error }, "Deviation Register Report generation failed");
      return [];
    }
  }
}
