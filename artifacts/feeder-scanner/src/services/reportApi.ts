export interface ReportFilters {
  startDate?: string;
  endDate?: string;
  dateFilter?: "today" | "yesterday" | "last7" | "last30" | "custom";
  line?: string;
  pcb?: string;
  operator?: string;
  shift?: string;
  // Report-specific filters. The server ignores the ones its report has no column for.
  partNumber?: string;
  lotNumber?: string;
  severity?: "critical" | "warning" | "info";
  alarmType?: string;
  errorType?: string;
  status?: "pending" | "approved" | "rejected" | "all";
  approver?: string;
  minFailures?: number;
  /** Frontend-only: which trend series to plot. */
  metric?: "fpy" | "errors" | "volume";
}

export interface FPYReportData {
  date: string;
  totalFeeders: number;
  passFeeders: number;
  failFeeders: number;
  fpy: number;
}

export interface OEEReportData {
  sessionId: string;
  operatorName: string;
  durationHours: number;
  quality: number;
  efficiency: number;
  oee: number;
}

export interface OperatorReportData {
  operatorName: string;
  sessionsCount: number;
  totalScans: number;
  passRate: number;
  feedersPerMinute: number;
}

export interface OperatorComparisonData {
  operatorName: string;
  accuracy: number;
  speed: number;
  errors: number;
}

export interface FeederReportData {
  feederNumber: string;
  slot: string | null;
  partNumber: string | null;
  usageCount: number;
  failCount: number;
  errorRate: number;
  lastUsedAt: string;
}

export interface FeederReliabilityData {
  feederNumber: string;
  repeatFailures: number;
  warningFrequency: number;
  lastFailedAt: string;
}

export interface AlarmReportData {
  day: string;
  alarmType: string;
  severity: "critical" | "warning" | "info";
  feederNumber: string;
  mismatchCount: number;
  lastOccurredAt: string;
}

export interface ErrorAnalysisData {
  errorType: string;
  feederNumber: string;
  partNumber: string | null;
  failCount: number;
  pct: number;
  cumulativePct: number;
}

export interface ComponentReportData {
  mpn: string;
  description: string | null;
  usageCount: number;
  failCount: number;
  failureRate: number;
  uniqueLots: number;
  uniqueFeeders: number;
}

export interface LotTraceabilityData {
  lotNumber: string;
  partNumber: string | null;
  dateCode: string;
  usageCount: number;
  failCount: number;
  failRate: number;
  affectedFeeders?: string[];
  firstUsed: string | null;
  lastUsed: string | null;
}

export interface TrendReportData {
  date: string;
  sessionsCount: number;
  totalScans: number;
  passCount: number;
  failCount: number;
  passRate: number;
  rolling7Scans: number;
  rolling7PassRate: number;
}

/** One row of the deviation register: what was substituted, why, and the decision. */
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

export interface ReportResponse<T> {
  report: T;
  metadata: {
    generatedAt: string;
    queryTimeMs: number;
    recordCount: number;
  };
}

export interface ExportResult {
  blob: Blob;
  fileName: string;
  format: "pdf" | "xlsx" | "csv";
  recordCount: number;
}

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL ?? "";

function buildQueryString(filters: ReportFilters): string {
  const params = new URLSearchParams();

  if (filters.startDate) params.append("startDate", filters.startDate);
  if (filters.endDate) params.append("endDate", filters.endDate);
  if (filters.dateFilter) params.append("dateFilter", filters.dateFilter);
  if (filters.line) params.append("line", filters.line);
  if (filters.pcb) params.append("pcb", filters.pcb);
  if (filters.operator) params.append("operator", filters.operator);
  if (filters.shift) params.append("shift", filters.shift);
  if (filters.partNumber) params.append("partNumber", filters.partNumber);
  if (filters.lotNumber) params.append("lotNumber", filters.lotNumber);
  if (filters.severity) params.append("severity", filters.severity);
  if (filters.alarmType) params.append("alarmType", filters.alarmType);
  if (filters.errorType) params.append("errorType", filters.errorType);
  if (filters.status) params.append("status", filters.status);
  if (filters.approver) params.append("approver", filters.approver);
  if (filters.minFailures != null) params.append("minFailures", String(filters.minFailures));

  return params.toString();
}

export class ReportApi {
  static async fetchFPYReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<FPYReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/fpy?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch FPY report");
    return response.json();
  }

  static async fetchOEEReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<OEEReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/oee?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch OEE report");
    return response.json();
  }

  static async fetchOperatorReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<OperatorReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/operator?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Operator report");
    return response.json();
  }

  static async fetchOperatorComparisonReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<{ operators: OperatorComparisonData[] }>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/operator-comparison?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Operator Comparison report");
    return response.json();
  }

  static async fetchFeederReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<FeederReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/feeder?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Feeder report");
    return response.json();
  }

  static async fetchFeederReliabilityReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<FeederReliabilityData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/feeder-reliability?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Feeder Reliability report");
    return response.json();
  }

  static async fetchAlarmReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<AlarmReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/alarm?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Alarm report");
    return response.json();
  }

  static async fetchErrorAnalysisReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<ErrorAnalysisData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/error-analysis?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Error Analysis report");
    return response.json();
  }

  static async fetchComponentReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<ComponentReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/component?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Component report");
    return response.json();
  }

  static async fetchLotTraceabilityReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<LotTraceabilityData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/lot-traceability?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Lot Traceability report");
    return response.json();
  }

  static async fetchTrendReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<TrendReportData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/trend?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch Trend report");
    return response.json();
  }

  /** The deviation register — substituted components with their approval decision. */
  static async fetchDeviationRegisterReport(
    filters: ReportFilters,
  ): Promise<ReportResponse<DeviationRegisterData[]>> {
    const query = buildQueryString(filters);
    const response = await fetch(`${API_BASE_URL}/api/reports/deviations?${query}`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch the deviation register");
    return response.json();
  }

  static async exportReport(
    reportType: string,
    format: "pdf" | "xlsx" | "csv",
    filters: ReportFilters,
  ): Promise<ExportResult> {
    const response = await fetch(`${API_BASE_URL}/api/reports/export/${reportType}`, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ format, filters }),
    });

    if (!response.ok) throw new Error("Failed to export report");

    // The server now streams the file itself; metadata rides along in headers.
    const disposition = response.headers.get("Content-Disposition") ?? "";
    const match = /filename="?([^"]+)"?/.exec(disposition);
    const fileName = match?.[1] ?? `${reportType}-report.${format}`;
    return {
      blob: await response.blob(),
      fileName,
      format,
      recordCount: Number(response.headers.get("X-Record-Count") ?? 0),
    };
  }

  static async getExportHistory(): Promise<
    Array<{
      id: string;
      reportId: string;
      format: "pdf" | "xlsx" | "csv";
      downloadedAt: string;
    }>
  > {
    const response = await fetch(`${API_BASE_URL}/api/reports/exports/history`, { credentials: "include" });
    if (!response.ok) throw new Error("Failed to fetch export history");
    return response.json();
  }
}
