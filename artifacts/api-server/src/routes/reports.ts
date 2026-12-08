import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import { reportsTable, reportExportsTable, bomItemsTable } from "@workspace/db/schema";
import { eq, desc, and, not, sql } from "drizzle-orm";
import { auditDomainEvent } from "../lib/auditLogger";
import { ReportService } from "../services/report-service";
import { ReportFilters } from "../services/filter-service";
import { ExportService } from "../services/export-service";
import { archiveExistingFile } from "../services/report-archive-service";
import { attachActor, requireRole, type AuthRequest } from "../middleware/auth";

const router: IRouter = Router();

// Protect all routes with role-based access control
router.use(attachActor);
// Reports expose plant-wide analytics (FPY/OEE/operator-performance/etc.) that
// the UI restricts to supervisor/qa. Gate every /reports route so no data
// endpoint is left open to operator/storekeeper — the per-route export gates
// below are now redundant but kept for clarity. NOTE: this MUST be path-scoped
// to "/reports". A path-less router.use(requireRole(...)) runs for every request
// reaching this router (mounted at "/"), and since reportsRouter is mounted
// before verification/notifications/approvers/... in routes/index.ts, an
// unscoped gate 403s operator/storekeeper on those later routers too.
router.use("/reports", requireRole("qa", "supervisor", "admin"));

/**
 * Middleware to validate date filters
 */
const VALID_DATE_FILTERS = ["today", "yesterday", "last7", "last30", "custom"] as const;

function dateFilterError(input: {
  startDate?: unknown;
  endDate?: unknown;
  dateFilter?: unknown;
}): string | null {
  const { startDate, endDate, dateFilter } = input;
  const hasStart = typeof startDate === "string" && startDate.trim() !== "";
  const hasEnd = typeof endDate === "string" && endDate.trim() !== "";

  if (dateFilter !== undefined && dateFilter !== "") {
    if (!VALID_DATE_FILTERS.includes(String(dateFilter) as (typeof VALID_DATE_FILTERS)[number])) {
      return "Invalid dateFilter";
    }
    if (String(dateFilter) === "custom") {
      if (!hasStart || !hasEnd) return "Custom range requires both startDate and endDate";
    } else if (hasStart || hasEnd) {
      return "Cannot use dateFilter with startDate/endDate; choose one";
    }
  } else if (!hasStart || !hasEnd) {
    return "Either dateFilter (today/yesterday/last7/last30) or both startDate and endDate are required";
  }

  if (hasStart && isNaN(new Date(String(startDate)).getTime())) {
    return "Invalid startDate format. Use ISO 8601 (YYYY-MM-DD) or valid date string";
  }
  if (hasEnd && isNaN(new Date(String(endDate)).getTime())) {
    return "Invalid endDate format. Use ISO 8601 (YYYY-MM-DD) or valid date string";
  }

  return null;
}

function validateDateFilters(req: any, res: any, next: any) {
  const error = dateFilterError(req.query);
  if (error) return res.status(400).json({ error });
  next();
}

function queryString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : undefined;
}

function queryNumber(value: unknown): number | undefined {
  const raw = queryString(value);
  if (!raw) return undefined;
  const n = Number(raw);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * One parser for all twelve report endpoints. They used to repeat the same six-line object
 * literal per route, which is how the line filter ended up reading `supervisor_name` in some
 * reports and never being wired at all in others.
 */
function parseReportFilters(req: any): ReportFilters {
  return {
    // Keep raw strings: FilterService.parseDateBound turns a bare YYYY-MM-DD into the
    // local calendar day. `new Date("2026-10-21")` here would make it UTC midnight and
    // silently bypass the end-of-day bound.
    startDate: queryString(req.query.startDate),
    endDate: queryString(req.query.endDate),
    dateFilter: req.query.dateFilter as ReportFilters["dateFilter"],
    lineId: queryString(req.query.line),
    pcbId: queryString(req.query.pcb),
    operatorId: queryString(req.query.operator),
    shiftId: queryString(req.query.shift),
    partNumber: queryString(req.query.partNumber),
    lotNumber: queryString(req.query.lotNumber),
    severity: queryString(req.query.severity),
    alarmType: queryString(req.query.alarmType),
    errorType: queryString(req.query.errorType),
    status: queryString(req.query.status),
    approver: queryString(req.query.approver),
    minFailures: queryNumber(req.query.minFailures),
  };
}

function executeRows(result: any): any[] {
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.rows)) return result.rows;
  return [];
}

/**
 * The export endpoint takes its filters in the JSON body under the frontend's names
 * (`line`, `shift`, …) while the generators read `lineId`, `shiftId`, … . Without this
 * mapping every export silently ignored the filters the operator had selected.
 */
function normalizeBodyFilters(raw: any): ReportFilters {
  const f = raw ?? {};
  return {
    startDate: queryString(f.startDate),
    endDate: queryString(f.endDate),
    dateFilter: f.dateFilter as ReportFilters["dateFilter"],
    lineId: queryString(f.line) ?? queryString(f.lineId),
    pcbId: queryString(f.pcb) ?? queryString(f.pcbId),
    operatorId: queryString(f.operator) ?? queryString(f.operatorId),
    shiftId: queryString(f.shift) ?? queryString(f.shiftId),
    partNumber: queryString(f.partNumber),
    lotNumber: queryString(f.lotNumber),
    severity: queryString(f.severity),
    alarmType: queryString(f.alarmType),
    errorType: queryString(f.errorType),
    status: queryString(f.status),
    approver: queryString(f.approver),
    minFailures:
      typeof f.minFailures === "number" ? f.minFailures : queryNumber(f.minFailures),
  };
}

/**
 * GET /api/reports/filter-options - values for the report filter dropdowns
 *
 * Distinct values from the sessions the reports read, not the master rosters: a shift that has
 * never run should not be offered, and the session rows are what the WHERE clauses match.
 */
router.get("/reports/filter-options", async (req, res) => {
  try {
    const sessions = executeRows(
      await db.execute(sql`
        SELECT DISTINCT line_name, panel_name, operator_name, shift_name
        FROM sessions
        WHERE deleted_at IS NULL
      `)
    );
    const parts = executeRows(
      await db.execute(sql`
        SELECT DISTINCT scanned_mpn
        FROM scan_records
        WHERE scanned_mpn IS NOT NULL AND scanned_mpn <> ''
        ORDER BY scanned_mpn
        LIMIT 500
      `)
    );

    const uniqueSorted = (values: unknown[]) =>
      Array.from(new Set(values.filter((v): v is string => typeof v === "string" && v !== ""))).sort();

    return res.json({
      lines: uniqueSorted(sessions.map((r) => r.line_name)),
      pcbs: uniqueSorted(sessions.map((r) => r.panel_name)),
      operators: uniqueSorted(sessions.map((r) => r.operator_name)),
      shifts: uniqueSorted(sessions.map((r) => r.shift_name)),
      partNumbers: uniqueSorted(parts.map((r) => r.scanned_mpn)),
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to load report filter options" });
  }
});

/**
 * GET /api/reports/fpy - First Pass Yield Report
 */
router.get("/reports/fpy", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateFPYReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate FPY report" });
  }
});

/**
 * GET /api/reports/deviations - Deviation Register
 *
 * The on-screen counterpart to the export, so the /reports page can preview before filing.
 */
router.get("/reports/deviations", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateDeviationRegisterReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate the deviation register" });
  }
});

/**
 * GET /api/reports/oee - OEE Report
 */
router.get("/reports/oee", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateOEEReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate OEE report" });
  }
});

/**
 * GET /api/reports/operator - Operator Performance Report
 */
router.get("/reports/operator", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateOperatorReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate operator performance report" });
  }
});

/**
 * GET /api/reports/operator-comparison - Operator Comparison Report
 */
router.get("/reports/operator-comparison", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateOperatorComparisonReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.operators.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate operator comparison report" });
  }
});

/**
 * GET /api/reports/feeder - Feeder Performance Report
 */
router.get("/reports/feeder", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateFeederReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate feeder performance report" });
  }
});

/**
 * GET /api/reports/feeder-reliability - Feeder Reliability Report
 */
router.get("/reports/feeder-reliability", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateFeederReliabilityReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate feeder reliability report" });
  }
});

/**
 * GET /api/reports/alarm - Alarm Report
 */
router.get("/reports/alarm", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateAlarmReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate alarm report" });
  }
});

/**
 * GET /api/reports/error-analysis - Error Analysis Report
 */
router.get("/reports/error-analysis", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateErrorAnalysisReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate error analysis report" });
  }
});

/**
 * GET /api/reports/component - Component Usage Report
 */
router.get("/reports/component", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateComponentReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate component usage report" });
  }
});

/**
 * GET /api/reports/lot-traceability - Lot Traceability Report
 */
router.get("/reports/lot-traceability", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateLotTraceabilityReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate lot traceability report" });
  }
});

/**
 * GET /api/reports/trend - Trend Report
 */
router.get("/reports/trend", validateDateFilters, async (req, res) => {
  try {
    const filters: ReportFilters = parseReportFilters(req);

    const startTime = Date.now();
    const data = await ReportService.generateTrendReport(filters);
    const queryTime = Date.now() - startTime;

    return res.json({
      report: data,
      metadata: {
        generatedAt: new Date(),
        queryTimeMs: queryTime,
        recordCount: data.length,
      },
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to generate trend report" });
  }
});

/**
 * POST /api/reports/export/:reportType - Export report to PDF/Excel/CSV
 * Auth: Requires qa or engineer role (BUG-04 fix)
 */
router.post("/reports/export/:reportType", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const { reportType } = req.params;
    const { format = "pdf", filters: rawFilters, bomId, title } = req.body;
    const filters = normalizeBodyFilters(rawFilters);

    // Validate report type
    const validReportTypes = [
      "fpy",
      "oee",
      "operator",
      "operator-comparison",
      "feeder",
      "feeder-reliability",
      "alarm",
      "error-analysis",
      "component",
      "lot-traceability",
      "trend",
      "bom",
      // The deviation register — the shop's paper record of substituted components.
      "deviations",
    ];

    if (!validReportTypes.includes(reportType as string)) {
      return res.status(400).json({ error: "Invalid report type" });
    }

    if (!["pdf", "xlsx", "csv"].includes(format)) {
      return res.status(400).json({ error: "Invalid export format. Use: pdf, xlsx, or csv" });
    }

    // BOM export is keyed by bomId, not a date range. Every other export must carry
    // the same valid date input the on-screen report requires; otherwise the
    // generators silently return [] (they catch their own validation errors).
    if (reportType !== "bom") {
      const dateError = dateFilterError(filters);
      if (dateError) return res.status(400).json({ error: dateError });
    }

    // Generate the report data based on type
    let reportData: any = [];
    const startTime = Date.now();

    switch (reportType) {
      case "fpy":
        reportData = await ReportService.generateFPYReport(filters);
        break;
      case "oee":
        reportData = await ReportService.generateOEEReport(filters);
        break;
      case "operator":
        reportData = await ReportService.generateOperatorReport(filters);
        break;
      case "operator-comparison":
        reportData = await ReportService.generateOperatorComparisonReport(filters);
        reportData = reportData.operators; // Flatten operators array
        break;
      case "feeder":
        reportData = await ReportService.generateFeederReport(filters);
        break;
      case "feeder-reliability":
        reportData = await ReportService.generateFeederReliabilityReport(filters);
        break;
      case "alarm":
        reportData = await ReportService.generateAlarmReport(filters);
        break;
      case "error-analysis":
        reportData = await ReportService.generateErrorAnalysisReport(filters);
        break;
      case "component":
        reportData = await ReportService.generateComponentReport(filters);
        break;
      case "lot-traceability":
        reportData = await ReportService.generateLotTraceabilityReport(filters);
        break;
      case "trend":
        reportData = await ReportService.generateTrendReport(filters);
        break;
      case "bom": {
        // BOM export is keyed by bomId (not date filters). Pull the BOM's live
        // items and flatten to the columns the operator sees in the UI table.
        const parsedBomId = Number(bomId);
        if (!Number.isInteger(parsedBomId) || parsedBomId <= 0) {
          return res.status(400).json({ error: "bomId is required for BOM export" });
        }
        const items = await db
          .select()
          .from(bomItemsTable)
          .where(and(eq(bomItemsTable.bomId, parsedBomId), not(eq(bomItemsTable.isDeleted, true))));
        reportData = items.map((item) => ({
          // Feature 2.3: Sr No leads the export, as it leads the UI table. Column order in every
          // format comes from these keys' insertion order — export-service derives the xlsx
          // columns, the PDF headers and the CSV header from Object.keys(reportData[0]).
          "Sr No": item.srNo ?? "—",
          Feeder: item.feederNumber ?? "—",
          "MPN/Part": item.mpn ?? item.partNumber ?? "—",
          Manufacturer: item.manufacturer ?? "—",
          Package: item.packageSize ?? item.package ?? "—",
          Qty: item.quantity ?? 1,
          Description: item.description ?? "—",
        }));
        break;
      }
      case "deviations": {
        // The flat register the shop files: one row per deviation, decision included. Column keys
        // are the header text, matching how the BOM export above is shaped.
        const rows = await ReportService.generateDeviationRegisterReport(filters);
        reportData = rows.map((d) => ({
          "Changeover": d.sessionId,
          Feeder: d.feederNumber || "—",
          "BOM requires": d.standardComponent ?? "—",
          "Used instead": d.deviationComponent,
          Reason: d.reason,
          "Reference": d.referenceNumber ?? "—",
          Decision: d.qaStatus,
          "Raised by": d.raisedByName ?? "—",
          "Raised at": d.raisedAt ? new Date(d.raisedAt as unknown as string).toISOString() : "—",
          "Decided by": d.qaApproverName ?? "—",
          "Decided at": d.qaApprovedAt ? new Date(d.qaApprovedAt as unknown as string).toISOString() : "—",
          "QA detail": d.qaDetail ?? "—",
          "In report": d.includeInReport ? "yes" : "no",
          Panel: d.panelName ?? "—",
          Line: d.lineName ?? "—",
        }));
        break;
      }
    }

    const queryTime = Date.now() - startTime;

    // Export based on format
    let filePath: string;
    const exportOptions = {
      reportType: reportType as string,
      format: format as "pdf" | "xlsx" | "csv",
    };

    switch (format) {
      case "pdf":
        filePath = await ExportService.exportToPdf(reportData, exportOptions, req.actor?.id ?? "system");
        break;
      case "xlsx":
        filePath = await ExportService.exportToExcel(reportData, exportOptions, req.actor?.id ?? "system");
        break;
      case "csv":
        filePath = await ExportService.exportToCsv(reportData, exportOptions, req.actor?.id ?? "system");
        break;
      default:
        throw new Error("Invalid export format");
    }

    // Save report metadata to database
    const [reportRecord] = await db
      .insert(reportsTable)
      .values({
        reportType: reportType as string,
        sessionId: null,
        bomId: null,
        format,
        filePath,
        filters: filters ?? {},
        recordCount: Array.isArray(reportData) ? reportData.length : 0,
        queryTimeMs: queryTime,
        generatedBy: req.actor?.id ?? "system",
      })
      .returning({ id: reportsTable.id });

    // Module 15 — capture every server-generated report into the fixed server
    // archive directory, so all reports are stored server-side no matter which
    // browser/PC requested them. Deduped per export row; best-effort (never
    // blocks the download).
    if (reportRecord?.id) {
      await archiveExistingFile(reportType as string, String(reportRecord.id), filePath, String(format));
    }

    // Record export in audit table
    if (reportRecord?.id) {
      await ExportService.recordExport(
        reportRecord.id,
        req.actor?.id ?? "system",
        format as "pdf" | "xlsx" | "csv",
        req.ip,
        req.get("user-agent")
      );
    }

    // Module 9.2: consolidated audit trail entry for the report export.
    const actor = req.actor;
    if (actor?.id) {
      await auditDomainEvent({
        entityType: "report",
        entityId: reportRecord?.id ? String(reportRecord.id) : String(reportType),
        action: "report_exported",
        changedBy: actor.id,
        actorRole: actor.role,
        newValue: JSON.stringify({ reportType, format, recordCount: Array.isArray(reportData) ? reportData.length : 0 }),
        description: `Report "${reportType}" exported as ${String(format).toUpperCase()} by ${actor.name}`,
      });
    }

    // Stream the generated file back so the browser actually receives it.
    // (The file is also persisted on the server + recorded above for history.)
    // Metadata that used to be in the JSON body is surfaced as headers so the
    // client can still read it without a second request.
    const downloadName = `${title || reportType}-report.${format}`.replace(/[^a-zA-Z0-9._-]/g, "_");
    res.setHeader("X-Record-Count", String(Array.isArray(reportData) ? reportData.length : 0));
    res.setHeader("X-Query-Time-Ms", String(queryTime));
    return res.download(filePath, downloadName, (err) => {
      if (err && !res.headersSent) {
        req.log.error(err);
        res.status(500).json({ error: "Failed to send export file" });
      }
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to export report" });
  }
});

/**
 * GET /api/reports/exports/history - Get user's export history
 * Auth: Requires qa or engineer role (BUG-04 fix)
 */
router.get("/reports/exports/history", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const userId = req.actor?.id ?? "system";

    const exports = await db.select().from(reportExportsTable).where(eq(reportExportsTable.userId, userId));

    return res.json({
      exports: exports,
      count: exports.length,
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to get export history" });
  }
});

export default router;
