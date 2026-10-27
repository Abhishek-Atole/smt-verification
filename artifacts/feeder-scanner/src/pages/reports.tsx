
import React, { useState, useCallback, useRef } from "react";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { ReportApi, type ReportFilters } from "@/services/reportApi";
import { ReportFiltersComponent } from "@/components/reporting/ReportFilters";
import { ExportControls } from "@/components/reporting/ExportControls";
import { ReportDisplay } from "@/components/reporting/ReportDisplay";
import { ReportChart } from "@/components/reporting/ReportChart";

type ReportType =
  | "fpy"
  | "oee"
  | "operator"
  | "operator-comparison"
  | "feeder"
  | "feeder-reliability"
  | "alarm"
  | "error-analysis"
  | "component"
  | "lot-traceability"
  | "trend"
  | "deviations";

/**
 * A date-only value (YYYY-MM-DD) is a calendar day, not a UTC instant. `new Date("2026-09-23")`
 * is UTC midnight, which renders as the previous day west of Greenwich. Read the components and
 * build a local date instead; full timestamps still fall through to Date.
 */
function formatDateOnly(value: string | null | undefined): string {
  if (!value) return "—";
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value));
  if (!match) return new Date(value).toLocaleDateString();
  const [, year, month, day] = match;
  return new Date(Number(year), Number(month) - 1, Number(day)).toLocaleDateString();
}

const REPORT_TYPES: { id: ReportType; name: string; description: string }[] = [
  {
    id: "fpy",
    name: "First Pass Yield (FPY)",
    description: "Pass rate percentage for each day",
  },
  {
    id: "oee",
    name: "OEE Report",
    description: "Overall Equipment Effectiveness analysis",
  },
  {
    id: "operator",
    name: "Operator Performance",
    description: "Individual operator accuracy and speed metrics",
  },
  {
    id: "operator-comparison",
    name: "Operator Comparison",
    description: "Compare multiple operators side-by-side",
  },
  {
    id: "feeder",
    name: "Feeder Performance",
    description: "Feeder usage and error rate analysis",
  },
  {
    id: "feeder-reliability",
    name: "Feeder Reliability",
    description: "Feeders with repeat failures",
  },
  {
    id: "alarm",
    name: "Alarm Report",
    description: "System alarms and mismatches by severity",
  },
  {
    id: "error-analysis",
    name: "Error Analysis",
    description: "Top failing feeders and components",
  },
  {
    id: "component",
    name: "Component Usage",
    description: "Component frequency and failure rates",
  },
  {
    id: "lot-traceability",
    name: "Lot Traceability",
    description: "Lot-level usage and failure tracking",
  },
  {
    id: "trend",
    name: "Trend Report",
    description: "Daily trends and historical analysis",
  },
  {
    id: "deviations",
    name: "Deviation Register",
    description: "Substituted components with their approval decision",
  },
];

export default function Reports() {
  const [selectedReport, setSelectedReport] = useState<ReportType>("fpy");
  const [filters, setFilters] = useState<ReportFilters>({
    dateFilter: "last7",
  });
  const [reportData, setReportData] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>("");
  const [queryTime, setQueryTime] = useState<number>(0);
  // Guards against a slower earlier request landing after a newer one and writing rows that
  // belong to a different report's columns.
  const loadIdRef = useRef(0);

  const currentReport = REPORT_TYPES.find((r) => r.id === selectedReport);

  // Define column configurations for each report type
  const getColumns = (reportType: ReportType) => {
    switch (reportType) {
      case "fpy":
        return [
          { key: "date", label: "Date" },
          { key: "totalFeeders", label: "Total Feeders" },
          { key: "passFeeders", label: "Pass" },
          { key: "failFeeders", label: "Fail" },
          {
            key: "fpy",
            label: "FPY %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
        ];
      case "oee":
        return [
          { key: "sessionId", label: "Session ID" },
          { key: "operatorName", label: "Operator" },
          { key: "durationHours", label: "Duration (hrs)" },
          {
            key: "quality",
            label: "Quality %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
          {
            key: "efficiency",
            label: "Efficiency",
            format: (v: number) => `${v.toFixed(2)}`,
          },
          {
            key: "oee",
            label: "OEE %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
        ];
      case "operator":
        return [
          { key: "operatorName", label: "Operator" },
          { key: "sessionsCount", label: "Sessions" },
          { key: "totalScans", label: "Total Scans" },
          {
            key: "passRate",
            label: "Pass Rate %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
          {
            key: "feedersPerMinute",
            label: "Speed (f/min)",
            format: (v: number) => `${v.toFixed(2)}`,
          },
        ];
      case "operator-comparison":
        return [
          { key: "operatorName", label: "Operator" },
          {
            key: "accuracy",
            label: "Accuracy %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
          {
            key: "speed",
            label: "Speed (f/min)",
            format: (v: number) => `${v.toFixed(2)}`,
          },
          {
            key: "errors",
            label: "Errors %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
        ];
      case "feeder":
        return [
          { key: "feederNumber", label: "Feeder #" },
          { key: "slot", label: "Slot" },
          { key: "partNumber", label: "Part Number" },
          { key: "usageCount", label: "Usage Count" },
          { key: "failCount", label: "Fail Count" },
          {
            key: "errorRate",
            label: "Error Rate %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
          {
            key: "lastUsedAt",
            label: "Last Used",
            format: (v: string) => new Date(v).toLocaleDateString(),
          },
        ];
      case "feeder-reliability":
        return [
          { key: "feederNumber", label: "Feeder #" },
          { key: "repeatFailures", label: "Repeat Failures" },
          { key: "warningFrequency", label: "Warnings" },
          {
            key: "lastFailedAt",
            label: "Last Failed",
            format: (v: string) => new Date(v).toLocaleDateString(),
          },
          {
            key: "repeatFailures",
            id: "repeatFailureFlag",
            label: "Flag",
            format: (v: number) =>
              v >= 3 ? (
                <span className="text-red-600 font-semibold">🔴 Repeat failure — check feeder</span>
              ) : (
                "—"
              ),
          },
        ];
      case "alarm":
        return [
          {
            key: "day",
            label: "Date",
            format: (v: string) => formatDateOnly(v),
          },
          { key: "alarmType", label: "Type" },
          {
            key: "severity",
            label: "Severity",
            format: (v: string) => {
              const cls =
                v === "critical"
                  ? "bg-destructive/10 text-destructive"
                  : v === "warning"
                    ? "bg-[#B8860B]/10 text-[#B8860B]"
                    : "bg-accent text-accent-foreground";
              return (
                <Badge variant="secondary" className={cls}>
                  {v}
                </Badge>
              );
            },
          },
          { key: "feederNumber", label: "Feeder #" },
          { key: "mismatchCount", label: "Occurrences" },
          {
            key: "lastOccurredAt",
            label: "Last Occurred",
            format: (v: string) => new Date(v).toLocaleString(),
          },
        ];
      case "error-analysis":
        return [
          { key: "errorType", label: "Error Type" },
          { key: "partNumber", label: "Part Number" },
          { key: "feederNumber", label: "Feeder" },
          { key: "failCount", label: "Count" },
          {
            key: "pct",
            label: "% of Total",
            format: (v: number) => `${Number(v).toFixed(2)}%`,
          },
          {
            key: "cumulativePct",
            label: "Cumulative %",
            format: (v: number) => `${Number(v).toFixed(2)}%`,
          },
        ];
      case "component":
        return [
          { key: "mpn", label: "MPN" },
          { key: "description", label: "Description" },
          { key: "usageCount", label: "Usage" },
          { key: "failCount", label: "Failures" },
          {
            key: "failureRate",
            label: "Failure Rate %",
            format: (v: number) => `${Number(v).toFixed(1)}%`,
          },
          { key: "uniqueLots", label: "Unique Lots" },
          { key: "uniqueFeeders", label: "Unique Feeders" },
        ];
      case "lot-traceability":
        return [
          { key: "lotNumber", label: "Lot #" },
          { key: "partNumber", label: "Part Number" },
          { key: "dateCode", label: "Date Code" },
          { key: "usageCount", label: "Usage" },
          { key: "failCount", label: "Failures" },
          {
            key: "failRate",
            label: "Fail Rate %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
          {
            key: "firstUsed",
            label: "First Used",
            format: (v: string) => (v ? new Date(v).toLocaleDateString() : "—"),
          },
          {
            key: "lastUsed",
            label: "Last Used",
            format: (v: string) => (v ? new Date(v).toLocaleDateString() : "—"),
          },
        ];
      case "trend":
        return [
          { key: "date", label: "Date" },
          { key: "sessionsCount", label: "Sessions" },
          { key: "totalScans", label: "Total Scans" },
          { key: "passCount", label: "Pass" },
          { key: "failCount", label: "Fail" },
          {
            key: "passRate",
            label: "Pass Rate %",
            format: (v: number) => `${v.toFixed(2)}%`,
          },
          {
            key: "rolling7PassRate",
            label: "7-Day Avg Pass Rate",
            format: (v: number) => `${Number(v).toFixed(2)}%`,
          },
        ];
      case "deviations":
        return [
          { key: "sessionId", label: "Changeover" },
          { key: "feederNumber", label: "Feeder" },
          { key: "standardComponent", label: "BOM requires" },
          { key: "deviationComponent", label: "Used instead" },
          { key: "reason", label: "Reason" },
          { key: "qaStatus", label: "Decision" },
          { key: "raisedByName", label: "Raised by" },
          {
            key: "raisedAt",
            label: "Raised at",
            format: (v: string) => (v ? new Date(v).toLocaleString() : "—"),
          },
          { key: "qaApproverName", label: "Decided by" },
          { key: "lineName", label: "Line" },
        ];
      default:
        return [];
    }
  };

  const handleLoadReport = useCallback(async () => {
    const loadId = ++loadIdRef.current;
    try {
      setLoading(true);
      setError("");
      // Clear the previous report's rows before loading the next one. Otherwise React renders
      // the old rows against the new report's columns for one frame — OEE's `quality.toFixed`
      // against an FPY row (no `quality`) crashed the whole page.
      setReportData([]);

      let reportFn: any;
      switch (selectedReport) {
        case "fpy":
          reportFn = ReportApi.fetchFPYReport;
          break;
        case "oee":
          reportFn = ReportApi.fetchOEEReport;
          break;
        case "operator":
          reportFn = ReportApi.fetchOperatorReport;
          break;
        case "operator-comparison":
          reportFn = ReportApi.fetchOperatorComparisonReport;
          break;
        case "feeder":
          reportFn = ReportApi.fetchFeederReport;
          break;
        case "feeder-reliability":
          reportFn = ReportApi.fetchFeederReliabilityReport;
          break;
        case "alarm":
          reportFn = ReportApi.fetchAlarmReport;
          break;
        case "error-analysis":
          reportFn = ReportApi.fetchErrorAnalysisReport;
          break;
        case "component":
          reportFn = ReportApi.fetchComponentReport;
          break;
        case "lot-traceability":
          reportFn = ReportApi.fetchLotTraceabilityReport;
          break;
        case "trend":
          reportFn = ReportApi.fetchTrendReport;
          break;
        case "deviations":
          reportFn = ReportApi.fetchDeviationRegisterReport;
          break;
      }

      if (!reportFn) throw new Error("Invalid report type");

      const response = await reportFn(filters);
      if (loadId !== loadIdRef.current) return;
      let data = response.report;

      // Handle operator-comparison which returns an object with operators array
      if (selectedReport === "operator-comparison" && response.report.operators) {
        data = response.report.operators;
      }

      setReportData(Array.isArray(data) ? data : []);
      setQueryTime(response.metadata.queryTimeMs);
    } catch (err) {
      if (loadId !== loadIdRef.current) return;
      setError(err instanceof Error ? err.message : "Failed to load report");
      setReportData([]);
    } finally {
      if (loadId === loadIdRef.current) setLoading(false);
    }
  }, [selectedReport, filters]);

  const handleExport = async (format: "pdf" | "xlsx" | "csv") => {
    try {
      const result = await ReportApi.exportReport(selectedReport, format, filters);
      const url = window.URL.createObjectURL(result.blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.fileName;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (err) {
      alert(`Export failed: ${err instanceof Error ? err.message : "Unknown error"}`);
    }
  };

  React.useEffect(() => {
    handleLoadReport();
  }, [handleLoadReport]);

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Reports</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Generate and export detailed reports</p>
      </header>

      {/* 1 · Report type */}
      <section className="rounded-xl border border-border bg-card p-5 sm:p-6" aria-labelledby="report-type-heading">
        <h2 id="report-type-heading" className="text-lg font-semibold">1 · Report type</h2>
        <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 2xl:grid-cols-4">
          {REPORT_TYPES.map((report) => {
            const selected = selectedReport === report.id;
            return (
              <button
                key={report.id}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  setSelectedReport(report.id);
                  // Clear synchronously with the switch: the effect that refetches runs after
                  // the next paint, so without this the previous report's rows are formatted
                  // against the new report's columns for one frame.
                  setReportData([]);
                }}
                className={cn(
                  "rounded-[10px] border p-4 text-left transition-colors",
                  selected
                    ? "border-primary bg-accent ring-1 ring-primary"
                    : "border-input bg-card hover:border-primary/60 hover:bg-muted/40",
                )}
              >
                <span className="block text-sm font-semibold text-foreground">{report.name}</span>
                <span className="mt-0.5 block text-[13px] leading-snug text-muted-foreground">
                  {report.description}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {/* 2 · Filters */}
      <ReportFiltersComponent reportType={selectedReport} onFiltersChange={setFilters} loading={loading} />

      {/* 3 · Export */}
      <ExportControls
        reportType={selectedReport}
        filters={filters}
        onExport={handleExport}
        loading={loading}
        recordCount={reportData.length}
        title={currentReport?.name}
        description={currentReport?.description}
        queryTime={queryTime}
      />

      {/* Preview */}
      {!error && !loading && reportData.length > 0 && (
        <ReportChart
          data={reportData}
          reportType={selectedReport}
          metric={filters.metric ?? "fpy"}
          title={currentReport?.name || "Report"}
        />
      )}

      <ReportDisplay
        data={reportData}
        columns={getColumns(selectedReport)}
        title={currentReport?.name || "Report"}
        loading={loading}
        error={error}
      />
    </div>
  );
}
