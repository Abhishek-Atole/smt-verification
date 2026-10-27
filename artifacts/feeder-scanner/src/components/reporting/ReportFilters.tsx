import React, { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import { type ReportFilters } from "@/services/reportApi";

interface ReportFiltersComponentProps {
  reportType: string;
  onFiltersChange: (filters: ReportFilters) => void;
  loading?: boolean;
}

interface FilterOptions {
  lines: string[];
  pcbs: string[];
  operators: string[];
  shifts: string[];
  partNumbers: string[];
}

const EMPTY_OPTIONS: FilterOptions = { lines: [], pcbs: [], operators: [], shifts: [], partNumbers: [] };

const inputClass =
  "mt-1.5 h-11 w-full rounded-lg border border-input bg-card px-3 text-sm text-foreground placeholder:text-muted-foreground focus:border-ring focus:outline-none focus:ring-2 focus:ring-ring/25 disabled:cursor-not-allowed disabled:bg-muted disabled:text-muted-foreground";
const labelClass = "text-[13px] font-medium text-foreground/80";

export const ReportFiltersComponent: React.FC<ReportFiltersComponentProps> = ({
  reportType,
  onFiltersChange,
  loading = false,
}) => {
  const [dateFilter, setDateFilter] = useState<NonNullable<ReportFilters["dateFilter"]>>("last7");
  const [startDate, setStartDate] = useState<string>("");
  const [endDate, setEndDate] = useState<string>("");
  const [line, setLine] = useState<string>("");
  const [pcb, setPcb] = useState<string>("");
  const [operator, setOperator] = useState<string>("");
  const [shift, setShift] = useState<string>("");
  const [options, setOptions] = useState<FilterOptions>(EMPTY_OPTIONS);

  // Report-specific filters.
  const [partNumber, setPartNumber] = useState<string>("");
  const [lotNumber, setLotNumber] = useState<string>("");
  const [severityFilter, setSeverityFilter] = useState<string>("all");
  const [alarmType, setAlarmType] = useState<string>("");
  const [errorType, setErrorType] = useState<string>("");
  const [status, setStatus] = useState<NonNullable<ReportFilters["status"]>>("all");
  const [approver, setApprover] = useState<string>("");
  const [minFailures, setMinFailures] = useState<string>("2");
  const [metric, setMetric] = useState<NonNullable<ReportFilters["metric"]>>("fpy");

  useEffect(() => {
    fetch("/api/reports/filter-options", { credentials: "include" })
      .then((r) => (r.ok ? r.json() : EMPTY_OPTIONS))
      .then((d) => setOptions({ ...EMPTY_OPTIONS, ...d }))
      .catch(() => setOptions(EMPTY_OPTIONS));
  }, []);

  const hasPartFilter = ["feeder", "component", "lot-traceability", "error-analysis", "deviations"].includes(
    reportType,
  );

  const handleDateFilterChange = (value: NonNullable<ReportFilters["dateFilter"]>) => {
    setDateFilter(value);
    if (value !== "custom") {
      handleApplyFilters(value, undefined, undefined);
    }
  };

  const handleApplyFilters = (
    selectedDateFilter?: NonNullable<ReportFilters["dateFilter"]>,
    selectedStartDate?: string,
    selectedEndDate?: string,
    resetReportFields = false,
  ) => {
    const appliedFilter = selectedDateFilter || dateFilter;

    // "custom" never reaches the server as a preset: it carries the two explicit dates,
    // which is the shape the API validates.
    const filters: ReportFilters = appliedFilter === "custom" ? {} : { dateFilter: appliedFilter };

    if (appliedFilter === "custom" && startDate && endDate) {
      filters.startDate = startDate;
      filters.endDate = endDate;
    } else if (selectedStartDate && selectedEndDate) {
      filters.startDate = selectedStartDate;
      filters.endDate = selectedEndDate;
    }

    if (line) filters.line = line;
    if (pcb) filters.pcb = pcb;
    if (operator) filters.operator = operator;
    if (shift) filters.shift = shift;

    // Contextual fields belong to the report that owns them. On a report switch they are
    // skipped entirely, so the new report starts at its defaults instead of inheriting the
    // previous one's part number / status / severity.
    if (!resetReportFields) {
      if (hasPartFilter && partNumber) filters.partNumber = partNumber;
      if (reportType === "lot-traceability" && lotNumber) filters.lotNumber = lotNumber;
      if (reportType === "alarm") {
        if (severityFilter !== "all") filters.severity = severityFilter as NonNullable<ReportFilters["severity"]>;
        if (alarmType) filters.alarmType = alarmType;
      }
      if (reportType === "error-analysis" && errorType) filters.errorType = errorType;
      if (reportType === "deviations") {
        filters.status = status;
        if (approver) filters.approver = approver;
      }
      if (reportType === "feeder-reliability") {
        const n = Number(minFailures);
        if (Number.isFinite(n) && n >= 1) filters.minFailures = Math.floor(n);
      }
      if (reportType === "trend") filters.metric = metric;
    }

    onFiltersChange(filters);
  };

  // Switching reports re-applies immediately with the new report's defaults; the shared
  // date/line/operator/shift selection is kept, the previous report's fields are cleared.
  const previousReportType = useRef(reportType);
  useEffect(() => {
    if (previousReportType.current === reportType) return;
    previousReportType.current = reportType;

    setPartNumber("");
    setLotNumber("");
    setSeverityFilter("all");
    setAlarmType("");
    setErrorType("");
    setStatus("all");
    setApprover("");
    setMinFailures("2");
    setMetric("fpy");

    handleApplyFilters(undefined, undefined, undefined, true);
    // handleApplyFilters reads the current (shared) filter state; reportType is the only
    // trigger. Adding it to the dependency list would re-apply on every keystroke.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reportType]);

  return (
    <section className="rounded-xl border border-border bg-card p-5 sm:p-6" aria-labelledby="report-filters-heading">
      <h2 id="report-filters-heading" className="text-lg font-semibold">2 · Filters</h2>
      <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {/* Date Filter */}
        <div className="flex flex-col">
          <label className={labelClass}>Date Range</label>
          <select
            value={dateFilter}
            onChange={(e) => handleDateFilterChange(e.target.value as NonNullable<ReportFilters["dateFilter"]>)}
            disabled={loading}
            className={inputClass}
          >
            <option value="today">Today</option>
            <option value="yesterday">Yesterday</option>
            <option value="last7">Last 7 Days</option>
            <option value="last30">Last 30 Days</option>
            <option value="custom">Custom Range</option>
          </select>
        </div>

        {/* Custom Date Inputs */}
        {dateFilter === "custom" && (
          <>
            <div className="flex flex-col">
              <label className={labelClass}>Start Date</label>
              <input
                type="date"
                value={startDate}
                onChange={(e) => setStartDate(e.target.value)}
                disabled={loading}
                className={inputClass}
              />
            </div>
            <div className="flex flex-col">
              <label className={labelClass}>End Date</label>
              <input
                type="date"
                value={endDate}
                onChange={(e) => setEndDate(e.target.value)}
                disabled={loading}
                className={inputClass}
              />
            </div>
          </>
        )}

        {/* Line Filter — values come from the sessions the reports actually read */}
        <div className="flex flex-col">
          <label className={labelClass}>Line</label>
          <input
            type="text"
            list="report-line-options"
            value={line}
            onChange={(e) => setLine(e.target.value)}
            disabled={loading}
            placeholder="All lines"
            className={inputClass}
          />
          <datalist id="report-line-options">
            {options.lines.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </div>

        {/* PCB Filter — partial, case-insensitive match (typing “bbl” finds RINDER_BBL…) */}
        <div className="flex flex-col">
          <label className={labelClass}>PCB</label>
          <input
            type="text"
            list="report-pcb-options"
            value={pcb}
            onChange={(e) => setPcb(e.target.value)}
            disabled={loading}
            placeholder="All PCBs"
            className={inputClass}
          />
          <datalist id="report-pcb-options">
            {options.pcbs.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </div>

        {/* Operator Filter */}
        <div className="flex flex-col">
          <label className={labelClass}>Operator</label>
          <input
            type="text"
            list="report-operator-options"
            value={operator}
            onChange={(e) => setOperator(e.target.value)}
            disabled={loading}
            placeholder="All operators"
            className={inputClass}
          />
          <datalist id="report-operator-options">
            {options.operators.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </div>

        {/* Shift Filter — Night / Morning / Afternoon in this plant, so the list is data-driven */}
        <div className="flex flex-col">
          <label className={labelClass}>Shift</label>
          <input
            type="text"
            list="report-shift-options"
            value={shift}
            onChange={(e) => setShift(e.target.value)}
            disabled={loading}
            placeholder="All shifts"
            className={inputClass}
          />
          <datalist id="report-shift-options">
            {options.shifts.map((v) => (
              <option key={v} value={v} />
            ))}
          </datalist>
        </div>

        {hasPartFilter && (
          <div className="flex flex-col">
            <label className={labelClass}>Part Number</label>
            <input
              type="text"
              list="report-part-options"
              value={partNumber}
              onChange={(e) => setPartNumber(e.target.value)}
              disabled={loading}
              placeholder="All parts"
              className={inputClass}
            />
            <datalist id="report-part-options">
              {options.partNumbers.map((v) => (
                <option key={v} value={v} />
              ))}
            </datalist>
          </div>
        )}

        {reportType === "lot-traceability" && (
          <div className="flex flex-col">
            <label className={labelClass}>Lot Number</label>
            <input
              type="text"
              value={lotNumber}
              onChange={(e) => setLotNumber(e.target.value)}
              disabled={loading}
              placeholder="All lots"
              className={inputClass}
            />
          </div>
        )}

        {reportType === "alarm" && (
          <>
            <div className="flex flex-col">
              <label className={labelClass}>Severity</label>
              <select
                value={severityFilter}
                onChange={(e) => setSeverityFilter(e.target.value)}
                disabled={loading}
                className={inputClass}
              >
                <option value="all">All severities</option>
                <option value="critical">Critical — mismatches</option>
                <option value="warning">Warning — feeder not found</option>
                <option value="info">Info — alternate not found</option>
              </select>
            </div>
            <div className="flex flex-col">
              <label className={labelClass}>Alarm Type</label>
              <select
                value={alarmType}
                onChange={(e) => setAlarmType(e.target.value)}
                disabled={loading}
                className={inputClass}
              >
                <option value="">All types</option>
                <option value="mismatch">Mismatch</option>
                <option value="feeder_not_found">Feeder not found</option>
                <option value="alternate_not_found">Alternate not found</option>
              </select>
            </div>
          </>
        )}

        {reportType === "error-analysis" && (
          <div className="flex flex-col">
            <label className={labelClass}>Error Type</label>
            <select
              value={errorType}
              onChange={(e) => setErrorType(e.target.value)}
              disabled={loading}
              className={inputClass}
            >
              <option value="">All error types</option>
              <option value="mismatch">Mismatch</option>
              <option value="feeder_not_found">Feeder not found</option>
              <option value="alternate_not_found">Alternate not found</option>
            </select>
          </div>
        )}

        {reportType === "deviations" && (
          <>
            <div className="flex flex-col">
              <label className={labelClass}>Status</label>
              <select
                value={status}
                onChange={(e) => setStatus(e.target.value as NonNullable<ReportFilters["status"]>)}
                disabled={loading}
                className={inputClass}
              >
                <option value="all">All statuses</option>
                <option value="pending">Pending</option>
                <option value="approved">Approved</option>
                <option value="rejected">Rejected</option>
              </select>
            </div>
            <div className="flex flex-col">
              <label className={labelClass}>Approver</label>
              <input
                type="text"
                value={approver}
                onChange={(e) => setApprover(e.target.value)}
                disabled={loading}
                placeholder="All approvers"
                className={inputClass}
              />
            </div>
          </>
        )}

        {reportType === "feeder-reliability" && (
          <div className="flex flex-col">
            <label className={labelClass}>Min Failures</label>
            <input
              type="number"
              min={1}
              value={minFailures}
              onChange={(e) => setMinFailures(e.target.value)}
              disabled={loading}
              className={inputClass}
            />
          </div>
        )}

        {reportType === "trend" && (
          <div className="flex flex-col">
            <label className={labelClass}>Metric</label>
            <select
              value={metric}
              onChange={(e) => setMetric(e.target.value as NonNullable<ReportFilters["metric"]>)}
              disabled={loading}
              className={inputClass}
            >
              <option value="fpy">FPY (pass rate %)</option>
              <option value="errors">Total Errors</option>
              <option value="volume">Scan Volume</option>
            </select>
          </div>
        )}
      </div>

      <div className="mt-5">
        <Button type="button" size="lg" className="px-5" onClick={() => handleApplyFilters()} disabled={loading}>
          {loading ? "Loading..." : "Apply filters"}
        </Button>
      </div>
    </section>
  );
};
