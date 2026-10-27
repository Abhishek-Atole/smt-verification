import { useEffect, useState } from "react";
import { useRoute } from "wouter";
import {
  useGetSessionReport, useListSplices,
  getGetSessionReportQueryKey, getListSplicesQueryKey,
} from "@workspace/api-client-react";
import {
  Loader2, Download, FileText, CheckCircle2, AlertCircle,
  Clock, Scissors, Settings2, AlertTriangle, Users,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { format } from "date-fns";
import { AppLogo } from "@/components/AppLogo";
import { appConfig } from "@/lib/appConfig";
import { formatSmtSessionCode } from "@/lib/session-code";
import { useAuth } from "@/context/auth-context";
import { useToast } from "@/hooks/use-toast";
import { saveReportFile } from "@/lib/download";
import { logger } from "../lib/logger";
import { C_NAVY, C_WHITE, C_GREY_LIGHT, C_GREY, C_BLUE_LIGHT, C_GREEN, C_AMBER, C_RED, toRgb, dash } from "@/utils/colors";

function formatDateOnly(value: unknown): string {
  if (!value) return "N/A";
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return "N/A";
  return format(date, "dd-MM-yyyy");
}

function formatTimeOnly(value: unknown): string {
  if (!value) return "N/A";
  const date = new Date(String(value));
  if (Number.isNaN(date.getTime())) return "N/A";
  return format(date, "HH:mm:ss");
}

function formatFileSize(bytes: number | null | undefined): string {
  if (bytes == null) return "unknown size";
  return bytes >= 1024 * 1024 ? `${(bytes / 1024 ** 2).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function formatDiffHHMMSS(start: unknown, end: unknown): string {
  if (!start) return "N/A";
  const s = new Date(String(start)).getTime();
  const e = end ? new Date(String(end)).getTime() : Date.now();
  if (Number.isNaN(s) || Number.isNaN(e)) return "N/A";
  const totalSec = Math.max(0, Math.round((e - s) / 1000));
  const h = Math.floor(totalSec / 3600);
  const min = Math.floor((totalSec % 3600) / 60);
  const sec = totalSec % 60;
  if (h >= 24) {
    const d = Math.floor(h / 24);
    return `${d}d ${String(h % 24).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
  }
  return `${String(h).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

interface SessionArchive {
  filePath: string | null;
  fileName: string | null;
  fileSizeBytes: number | null;
  contentSha256: string | null;
  primaryStatus: string;
  primaryAt: string | null;
  mirrorPath: string | null;
  mirrorStatus: string;
  mirrorAt: string | null;
  attempts: number;
  lastError: string | null;
}

export default function SessionReport() {
  const [, params] = useRoute("/session/:id/report");
  const sessionId = Number(params?.id);
  const { user } = useAuth();
  const { toast } = useToast();
  // Operators may view the report on-screen but not export it — the PDF/Excel
  // endpoints are qa/supervisor/admin only, so hide those buttons for operators.
  const canExport = user?.role !== "operator";
  const canRetryArchive = user?.role === "supervisor" || user?.role === "admin";

  const { data: report, isLoading } = useGetSessionReport(sessionId, {
    query: { enabled: !!sessionId, queryKey: getGetSessionReportQueryKey(sessionId) },
  });
  const { data: splices } = useListSplices(sessionId, {
    query: { enabled: !!sessionId, queryKey: getListSplicesQueryKey(sessionId) },
  });

  const [showOk, setShowOk] = useState(true);
  const [showReject, setShowReject] = useState(true);
  const [showSpoolBarcode, setShowSpoolBarcode] = useState(true);
  const [showSplices, setShowSplices] = useState(true);
  const [archive, setArchive] = useState<SessionArchive | null>(null);
  const [archiveLoaded, setArchiveLoaded] = useState(false);
  const [archiveBusy, setArchiveBusy] = useState(false);
  const [archiveError, setArchiveError] = useState("");
  const [archiveTick, setArchiveTick] = useState(0);

  // The archive is written at submit time; the panel shows where this report
  // actually landed (primary + mirror), so nobody has to guess from the disk.
  useEffect(() => {
    if (!Number.isFinite(sessionId) || !canExport) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`/api/sessions/${sessionId}/report/archive`, { credentials: "include" });
        if (res.ok) {
          const body = (await res.json()) as { archive: SessionArchive | null };
          if (!cancelled) setArchive(body.archive);
        }
      } catch {
        // Informational only — the PDF/CSV buttons work without it.
      } finally {
        if (!cancelled) setArchiveLoaded(true);
      }
    })();
    return () => { cancelled = true; };
  }, [sessionId, canExport, archiveTick]);

  const retryArchive = async () => {
    setArchiveBusy(true);
    setArchiveError("");
    try {
      const res = await fetch(`/api/sessions/${sessionId}/report/archive/retry`, {
        method: "POST",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { message?: string; error?: string };
        throw new Error(body.message ?? body.error ?? `Retry failed (${res.status})`);
      }
      setArchiveTick((tick) => tick + 1);
    } catch (error) {
      setArchiveError(error instanceof Error ? error.message : "Retry failed");
    } finally {
      setArchiveBusy(false);
    }
  };

  // The deviation record — what was substituted for what, why, and what everybody wrote about it.
  // ON by default: a changeover that used a non-BOM part should say so unless someone deliberately
  // takes it off the sheet.
  const [showDeviations, setShowDeviations] = useState(true);
  const [showAlternates, setShowAlternates] = useState(true);
  const [latestOnly, setLatestOnly] = useState(false);
  const [showCustomize, setShowCustomize] = useState(false);

  if (isLoading || !report) {
    return <div className="flex-1 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin" /></div>;
  }

  const { session, summary } = report;

  const normalizedRows = Array.isArray(report.reportRows)
    ? report.reportRows
    : [];

  if (!Array.isArray((session as any).scans)) {
    (session as any).scans = normalizedRows
      .filter((row: any) => row.feederNumber)
      .map((row: any, idx: number) => ({
        id: idx + 1,
        feederNumber: String(row.feederNumber),
        spoolBarcode: row.scannedValue,
        scannedMpn: row.scannedValue,
        partNumber: row.internalPartNumber,
        status: row.scanStatus === "verified" ? "ok" : row.scanStatus === "failed" ? "reject" : "duplicate",
        scannedAt: row.scannedAt,
        lotCode: row.lotCode ?? null,
      }));
  }

  if (!Array.isArray((report as any).bomItems)) {
    (report as any).bomItems = normalizedRows.map((row: any, idx: number) => ({
      id: idx + 1,
      feederNumber: row.feederNumber,
      location: row.referenceLocation,
      description: row.description,
      packageDescription: row.packageDescription,
      quantity: row.quantity,
      internalPartNumber: row.internalPartNumber,
      make1: row.make1,
      mpn1: row.mpn1,
      make2: row.make2,
      mpn2: row.mpn2,
      make3: row.make3,
      mpn3: row.mpn3,
    }));
  }

  const panelValue = session.panelName || session.panelId || "\u2014";
  const shiftValue = session.shiftName || session.shift || "\u2014";
  const dateValue = session.shiftDate || session.startedAt || session.startTime;
  const customerValue = session.customerName || session.customer || "\u2014";
  const startTimeValue = session.startTime || session.startedAt;
  const endTimeValue = session.endTime || session.completedAt;
  const displaySessionCode = formatSmtSessionCode(session.startedAt || session.startTime || session.shiftDate, session.id);

  const bestScanMap = new Map<string, typeof session.scans[0]>();
  for (const scan of session.scans) {
    const key = scan.feederNumber.toLowerCase();
    const existing = bestScanMap.get(key);
    if (!existing || scan.status === "ok" || new Date(scan.scannedAt) > new Date(existing.scannedAt)) {
      bestScanMap.set(key, scan);
    }
  }

  function buildMatchedMpn(scan: any): string {
    const field = String(scan?.matchedField ?? "").toLowerCase();
    if (field === "mpn1") {
      const mpn = scan?.mpn1?.trim();
      const make = scan?.make1?.trim();
      return mpn ? `${mpn}${make ? ` (${make})` : ""}` : "\u2014";
    }
    if (field === "mpn2") {
      const mpn = scan?.mpn2?.trim();
      const make = scan?.make2?.trim();
      return mpn ? `${mpn}${make ? ` (${make})` : ""}` : "\u2014";
    }
    if (field === "mpn3") {
      const mpn = scan?.mpn3?.trim();
      const make = scan?.make3?.trim();
      return mpn ? `${mpn}${make ? ` (${make})` : ""}` : "\u2014";
    }
    if (field === "internalpartnumber") {
      const ipn = scan?.internalPartNumber?.trim();
      return ipn ? `${ipn} (Internal P/N)` : "\u2014";
    }
    return scan?.mpn1?.trim() ? `${scan.mpn1.trim()}${scan?.make1?.trim() ? ` (${scan.make1.trim()})` : ""}` : scan?.internalPartNumber ?? "\u2014";
  }

  function buildMatchedAs(scan: any): string {
    if (scan?.matchedAs && String(scan.matchedAs).trim()) return String(scan.matchedAs);

    const field = String(scan?.matchedField ?? "").toLowerCase();
    if (field === "mpn1") return `MPN 1${scan?.make1 ? ` (${scan.make1})` : ""}`;
    if (field === "mpn2") return `MPN 2${scan?.make2 ? ` (${scan.make2})` : ""}`;
    if (field === "mpn3") return `MPN 3${scan?.make3 ? ` (${scan.make3})` : ""}`;
    if (field === "internalpartnumber") return "Internal P/N";
    return "\u2014";
  }

  const isFreeScanMode = session.bomId === null || session.bomId === undefined;

  const filteredScans = (latestOnly ? [...bestScanMap.values()] : session.scans).filter((s) => {
    if (s.status === "ok" && !showOk) return false;
    if (s.status === "reject" && !showReject) return false;
    return true;
  });

  // Deduplicate to one row per feeder for Component Verification Details table
  const verificationRows = normalizedRows.length > 0 && !isFreeScanMode
    ? (() => {
        const seen = new Set<string>();
        return normalizedRows.filter((row: any) => {
          const key = String(row.feederNumber ?? "").trim().toLowerCase();
          if (!key || seen.has(key)) return false;
          seen.add(key);
          return true;
        });
      })()
    : normalizedRows;

  const tableRows = normalizedRows.length > 0
    ? verificationRows
    : (report.bomItems ?? []).map((item: any) => {
      const scan = bestScanMap.get(String(item.feederNumber ?? "").toLowerCase());
      return {
        feederNumber: item.feederNumber,
        referenceLocation: item.location,
        quantity: item.quantity,
        description: item.description,
        packageDescription: item.packageDescription,
        internalPartNumber: item.internalPartNumber,
        mpn1: item.mpn1,
        mpn2: item.mpn2,
        mpn3: item.mpn3,
        make1: item.make1,
        make2: item.make2,
        make3: item.make3,
        scannedValue: (scan as any)?.spoolBarcode ?? null,
        matchedAs: "\u2014",
        matchedField: undefined,
        matchedMake: undefined,
        lotCode: null,
        scanStatus: scan?.status === "ok" ? "verified" : scan?.status === "reject" ? "failed" : "missing",
        scannedAt: scan?.scannedAt ?? null,
      };
    });

  // Helper function to load logo from URL as data URL
  const loadLogoAsDataUrl = async (logoUrl: string): Promise<string> => {
    try {
      let imageResponse: Response;
      
      // Try to load the logo from public folder first
      if (logoUrl.endsWith(".svg")) {
        imageResponse = await fetch(logoUrl);
        const svgText = await imageResponse.text();
        const canvas = document.createElement("canvas");
        canvas.width = 200;
        canvas.height = 200;
        const ctx = canvas.getContext("2d");
        if (!ctx) return "";

        const img = new Image();
        const blob = new Blob([svgText], { type: "image/svg+xml" });
        const url = URL.createObjectURL(blob);
        return new Promise((resolve) => {
          img.onload = () => {
            ctx.drawImage(img, 0, 0, 200, 200);
            URL.revokeObjectURL(url);
            resolve(canvas.toDataURL("image/png"));
          };
          img.onerror = () => {
            URL.revokeObjectURL(url);
            resolve("");
          };
          img.src = url;
        });
      } else {
        // For PNG/JPEG, fetch and convert to data URL directly
        imageResponse = await fetch(logoUrl);
        const blob = await imageResponse.blob();
        return new Promise((resolve) => {
          const reader = new FileReader();
          reader.onload = (e) => resolve(e.target?.result as string);
          reader.onerror = () => resolve("");
          reader.readAsDataURL(blob);
        });
      }
    } catch (error) {
      logger.warn("[SessionReport] Failed to load logo as data URL", error);
      return "";
    }
  };


  // Module 15b — the server-rendered PDF. The server archives the canonical
  // copy at submit time; this is the operator's convenience download of the
  // same bytes.
  const exportServerPdf = async () => {
    try {
      const response = await fetch(`/api/sessions/${sessionId}/report/pdf`, {
        credentials: "include",
      });
      if (!response.ok) throw new Error(`Export failed (${response.status})`);
      saveReportFile(await response.blob(), `SMT_Report_${displaySessionCode}.pdf`);
    } catch (error) {
      logger.error({ error }, "Server PDF export failed");
      toast({ title: "Export failed", description: "Could not download the report PDF.", variant: "destructive" });
    }
  };

  // The archived CSV: same canonical bytes filed at submit time, not a re-render.
  const exportServerCsv = async () => {
    try {
      const response = await fetch(`/api/sessions/${sessionId}/report/csv`, {
        credentials: "include",
      });
      if (!response.ok) throw new Error(`Export failed (${response.status})`);
      saveReportFile(await response.blob(), `SMT_Report_${displaySessionCode}.csv`);
    } catch (error) {
      logger.error({ error }, "Server CSV export failed");
      toast({ title: "Export failed", description: "Could not download the report CSV.", variant: "destructive" });
    }
  };

  const exportExcel = async () => {
    try {
      // Module 6: backend streams a two-sheet .xlsx (Summary + Components).
      const response = await fetch(`/api/sessions/${session.id}/report/xlsx`, {
        credentials: "include",
      });
      if (!response.ok) throw new Error("Export failed");
      const blob = await response.blob();
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `smt-changeover-report-${session.id}.xlsx`;
      a.click();
      window.URL.revokeObjectURL(url);
    } catch (error) {
      logger.error({ error }, "Excel export error");
      alert("Failed to generate Excel. Please check the console for details.");
    }
  };

  const passCount = [...bestScanMap.values()].filter((s) => s.status === "ok").length;
  const failCount = [...bestScanMap.values()].filter((s) => s.status === "reject").length;
  const isComplete = passCount === report.bomItems.length;
  const archiveComplete = Boolean(
    archive && archive.primaryStatus === "ok" &&
    (archive.mirrorStatus === "ok" || archive.mirrorStatus === "skipped"),
  );
  
  // Detect Free Scan Mode
  return (
    <div className="w-full space-y-4 sm:space-y-6 px-3 sm:px-6 py-3 sm:py-6 max-w-6xl mx-auto">
      {/* Header - Responsive */}
      <div className="flex flex-col sm:flex-row justify-between items-start sm:items-end gap-3 sm:gap-4 border-b border-border pb-3 sm:pb-4">
        <div className="flex flex-col sm:flex-row items-start gap-2 sm:gap-4 min-w-0">
          <AppLogo className="h-10 sm:h-14 lg:h-16 w-auto object-contain flex-shrink-0" />
          <div className="min-w-0">
            <h1 className="text-xl sm:text-2xl lg:text-3xl font-mono font-bold tracking-tight">{appConfig.systemTitle}</h1>
            <h2 className="text-lg sm:text-xl lg:text-2xl font-mono font-bold tracking-tight text-primary">REPORT</h2>
            <p className="text-xs sm:text-sm text-muted-foreground mt-1 font-mono truncate">
              {displaySessionCode} | {session.companyName}
            </p>
          </div>
        </div>
        <div className="flex gap-2 flex-wrap justify-start sm:justify-end w-full sm:w-auto">
          <Button onClick={() => setShowCustomize(!showCustomize)} variant="outline" className="font-mono rounded-sm text-xs sm:text-sm py-1 sm:py-2 px-2 sm:px-3 h-auto">
            <Settings2 className="w-3 h-3 sm:w-4 sm:h-4 mr-1 sm:mr-2" /> <span className="hidden sm:inline">Customize</span><span className="sm:hidden">Customize</span>
          </Button>
          {canExport && (
            <>
              <Button
                onClick={() => void exportServerPdf()}
                variant="secondary"
                className="font-mono rounded-sm text-xs sm:text-sm py-1 sm:py-2 px-2 sm:px-3 h-auto"
                data-testid="btn-export-pdf"
              >
                <FileText className="w-3 h-3 sm:w-4 sm:h-4 mr-1 sm:mr-2" /> <span className="hidden sm:inline">PDF</span>
              </Button>
              <Button
                onClick={() => void exportServerCsv()}
                variant="secondary"
                className="font-mono rounded-sm text-xs sm:text-sm py-1 sm:py-2 px-2 sm:px-3 h-auto"
                data-testid="btn-export-csv"
              >
                <Download className="w-3 h-3 sm:w-4 sm:h-4 mr-1 sm:mr-2" /> <span className="hidden sm:inline">CSV</span>
              </Button>
              <Button onClick={() => exportExcel()} variant="secondary" className="font-mono rounded-sm text-xs sm:text-sm py-1 sm:py-2 px-2 sm:px-3 h-auto" data-testid="btn-export-excel">
                <Download className="w-3 h-3 sm:w-4 sm:h-4 mr-1 sm:mr-2" /> <span className="hidden sm:inline">EXCEL</span>
              </Button>
            </>
          )}
        </div>
      </div>

      {canExport && archiveLoaded && (
        <div className="bg-card border border-border p-3 sm:p-5 rounded-sm font-mono text-xs">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <h3 className="font-bold text-[10px] tracking-wider text-muted-foreground">SERVER ARCHIVE</h3>
            <div className="flex items-center gap-2">
              {archive ? (
                <span className={archiveComplete ? "text-success font-bold" : "text-[#B8860B] font-bold"}>
                  {archiveComplete ? "COMPLETE" : "INCOMPLETE"}
                </span>
              ) : (
                <span className="text-muted-foreground">NO ARCHIVE RECORD</span>
              )}
              {canRetryArchive && archive && !archiveComplete && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() => void retryArchive()}
                  disabled={archiveBusy}
                  className="font-mono rounded-sm h-auto py-1 px-2 text-xs"
                >
                  {archiveBusy ? "Retrying…" : "Retry archive"}
                </Button>
              )}
            </div>
          </div>

          {archive ? (
            <div className="mt-2 grid gap-1 sm:grid-cols-2 text-[11px] text-muted-foreground">
              <div className="sm:col-span-2 break-all">Primary: {archive.filePath ?? "—"}</div>
              <div>
                Size: {formatFileSize(archive.fileSizeBytes)} · Filed: {formatDateOnly(archive.primaryAt)}{" "}
                {formatTimeOnly(archive.primaryAt)}
              </div>
              <div>Attempts: {archive.attempts}</div>
              <div className="sm:col-span-2 break-all">
                Mirror: {archive.mirrorStatus === "skipped" ? "disabled" : archive.mirrorPath ?? "—"}
              </div>
              <div>Mirror filed: {formatDateOnly(archive.mirrorAt)} {formatTimeOnly(archive.mirrorAt)}</div>
              <div className="sm:col-span-2 break-all">SHA-256: {archive.contentSha256 ?? "—"}</div>
              {archive.lastError && (
                <div className="sm:col-span-2 text-destructive break-all">Last error: {archive.lastError}</div>
              )}
            </div>
          ) : (
            <p className="mt-1 text-[11px] text-muted-foreground">
              No archive record for this report. Use Admin → Report Output → Re-archive missing reports.
            </p>
          )}
          {archiveError && <p className="mt-1 text-[11px] text-destructive">{archiveError}</p>}
        </div>
      )}

      {/* Customize Panel - Responsive Grid */}
      {showCustomize && (
        <div className="bg-card border border-border p-3 sm:p-5 rounded-sm font-mono">
          <h3 className="font-bold text-xs tracking-wider text-muted-foreground mb-3 sm:mb-4">CUSTOMIZATION</h3>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 sm:gap-3 lg:gap-4">
            <div className="flex items-center gap-2">
              <Checkbox id="chk-ok" checked={showOk} onCheckedChange={(v) => setShowOk(Boolean(v))} />
              <Label htmlFor="chk-ok" className="cursor-pointer text-success font-bold text-xs sm:text-sm">PASS</Label>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="chk-rej" checked={showReject} onCheckedChange={(v) => setShowReject(Boolean(v))} />
              <Label htmlFor="chk-rej" className="cursor-pointer text-destructive font-bold text-xs sm:text-sm">FAIL</Label>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="chk-spool" checked={showSpoolBarcode} onCheckedChange={(v) => setShowSpoolBarcode(Boolean(v))} />
              <Label htmlFor="chk-spool" className="cursor-pointer text-xs sm:text-sm">Spool</Label>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="chk-splice" checked={showSplices} onCheckedChange={(v) => setShowSplices(Boolean(v))} />
              <Label htmlFor="chk-splice" className="cursor-pointer text-[#B8860B] font-bold text-xs sm:text-sm">Splices</Label>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="chk-deviations" checked={showDeviations} onCheckedChange={(v) => setShowDeviations(Boolean(v))} />
              <Label htmlFor="chk-deviations" className="cursor-pointer text-[#B8860B] dark:text-[#F1B25B] font-bold text-xs sm:text-sm">Deviations</Label>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="chk-alternates" checked={showAlternates} onCheckedChange={(v) => setShowAlternates(Boolean(v))} />
              <Label htmlFor="chk-alternates" className="cursor-pointer text-[#B8860B] font-bold text-xs sm:text-sm">Alts</Label>
            </div>
            <div className="flex items-center gap-2">
              <Checkbox id="chk-latest" checked={latestOnly} onCheckedChange={(v) => setLatestOnly(Boolean(v))} />
              <Label htmlFor="chk-latest" className="cursor-pointer text-xs sm:text-sm">Latest</Label>
            </div>
          </div>
          <p className="text-xs text-muted-foreground mt-2 sm:mt-3">
            Showing <strong>{filteredScans.length}</strong> / {session.scans.length} records
          </p>
        </div>
      )}

      {/* Session Info Grid - Responsive */}
      <div className="bg-card border border-border p-3 sm:p-6 rounded-sm font-mono text-xs sm:text-sm">
        <div className="flex flex-col sm:flex-row items-start sm:items-start justify-between mb-3 sm:mb-4 gap-3">
          <div>
            {appConfig.logoUrl && <img src={appConfig.logoUrl} alt={appConfig.companyShort} className="h-8 sm:h-12 object-contain mb-2" />}
            <div className="text-lg sm:text-xl font-black text-foreground truncate">{session.companyName}</div>
          </div>
          <div className={`px-2 sm:px-4 py-1 sm:py-2 border-2 uppercase font-bold tracking-widest text-xs sm:text-base whitespace-nowrap ${session.status === "completed" ? "border-success text-success" : "border-primary text-primary"}`}>
            {session.status}
          </div>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-2 sm:gap-3">
          {[
            { label: "ID", value: displaySessionCode },
            { label: "Panel", value: panelValue },
            { label: "Shift", value: shiftValue },
            { label: "Date", value: session.shiftDate || formatDateOnly(session.startedAt || session.startTime) },
            { label: "Machine", value: session.machine || "—" },
            { label: "Line", value: session.line || "—" },
            { label: "Customer", value: customerValue },
            { label: "Operator", value: session.operatorName },
            { label: "Supervisor", value: session.supervisorName },
            { label: "BOM", value: session.bomName || (isFreeScanMode ? "FREE SCAN" : "N/A") },
            { label: "Start", value: session.startTime ? formatTimeOnly(session.startTime) : (session.startedAt ? formatTimeOnly(session.startedAt) : "N/A") },
            { label: "End", value: session.endTime ? formatTimeOnly(session.endTime) : (session.completedAt ? formatTimeOnly(session.completedAt) : "N/A") },
            { label: "Duration", value: formatDiffHHMMSS(session.startedAt || session.startTime, session.completedAt || session.endTime) },
            { label: "QA", value: session.qaName || "N/A" },
          ]
            // Hide cards with no real value so the grid isn't padded with
            // empty placeholders — it reflows to only the fields with data.
            .filter(({ value }) => {
              const v = String(value ?? "").trim();
              return v !== "" && v !== "—" && v.toUpperCase() !== "N/A";
            })
            .map(({ label, value }) => (
            <div key={label} className="min-w-0 rounded-sm border border-border bg-background px-3 py-2.5 shadow-sm">
              <div className="text-[0.625rem] sm:text-xs font-bold text-muted-foreground uppercase tracking-wide truncate">
                {label}
              </div>
              <div className={`mt-1 text-xs sm:text-sm font-bold truncate ${label === "BOM" && isFreeScanMode ? "text-[#B8860B]" : "text-foreground"}`}>
                {value}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* KPI Cards - Responsive Grid */}
      <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
        {[
          { label: "FEEDERS", value: summary.totalBomItems, color: "text-foreground" },
          { label: "PASS", value: passCount, color: "text-success" },
          { label: "FAIL", value: failCount, color: "text-destructive" },
          { label: "WARN", value: 0, color: "text-[#B8860B]" },
          { label: "RATE", value: `${summary.completionPercent}%`, color: "text-primary" },
          { label: "STATUS", value: isComplete ? "OK" : "INCOMPLETE", color: isComplete ? "text-success" : "text-destructive" },
        ].map(({ label, value, color }) => (
          <div key={label} className="bg-card border border-border p-2 sm:p-3 rounded-sm text-center">
            <div className="text-muted-foreground font-mono text-[0.625rem] sm:text-xs mb-1 truncate">{label}</div>
            <div className={`text-base sm:text-lg lg:text-xl font-mono font-black ${color} truncate`}>{value}</div>
          </div>
        ))}
      </div>

      {/* Component Verification Details */}
      <div className="bg-card border border-border rounded-sm overflow-hidden">
        <div className="p-2 sm:p-3 border-b border-border font-mono font-bold text-xs sm:text-sm flex items-center gap-2" style={{ backgroundColor: "rgb(0,51,102)", color: "white" }}>
          Component Verification Details
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="bg-primary hover:bg-transparent border-0">
                {["Feeder No.", "Ref / Des", "Qty", "Component", "Value", "Pkg Size", "Internal PN", "Matched MPN (Make)", "Scanned Spool", "Matched Field", "Lot Code", "Status", "Time"]
                  .map((h) => (
                  <TableHead key={h} className="font-mono font-bold text-white text-center border-r border-primary-foreground/20 last:border-0 text-xs sm:text-sm p-2 sm:p-3">{h}</TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {tableRows.length === 0 ? (
                <TableRow><TableCell colSpan={13} className="text-center py-6 sm:py-8 text-muted-foreground text-xs sm:text-sm">No scan records</TableCell></TableRow>
              ) : (
                tableRows.map((scan: any, idx: number) => {
                  const status = String(scan.scanStatus ?? "").toLowerCase() === "verified"
                    ? "PASS"
                    : String(scan.scanStatus ?? "").toLowerCase() === "failed"
                      ? "FAIL"
                      : "MISSING";
                  const matchedAs = buildMatchedAs(scan);
                  
                  // Color code scanned spool based on match type
                  let scannedSpoolClass = "text-destructive font-semibold";
                  if (matchedAs.includes("MPN 1")) {
                    scannedSpoolClass = "text-success font-semibold";
                  } else if (matchedAs.includes("MPN 2") || matchedAs.includes("MPN 3")) {
                    scannedSpoolClass = "text-[#B8860B] font-semibold";
                  }

                  return (
                    <TableRow key={`${scan.feederNumber}-${idx}`} className={idx % 2 === 1 ? "bg-accent dark:bg-accent/20" : ""}>
                      <TableCell className="font-mono font-bold text-center text-xs sm:text-sm p-2 sm:p-3">{scan.feederNumber}</TableCell>
                      <TableCell className="font-mono text-center text-xs p-2 sm:p-3">{scan.referenceLocation ?? "\u2014"}</TableCell>
                      <TableCell className="font-mono text-center text-xs sm:text-sm p-2 sm:p-3">{scan.quantity ?? "\u2014"}</TableCell>
                      <TableCell className="font-mono text-center text-xs sm:text-sm p-2 sm:p-3">{scan.description ?? "\u2014"}</TableCell>
                      <TableCell className="font-mono text-center text-xs sm:text-sm p-2 sm:p-3">{scan.value ?? "\u2014"}</TableCell>
                      <TableCell className="font-mono text-center text-xs sm:text-sm p-2 sm:p-3">{scan.packageType ?? "\u2014"}</TableCell>
                      <TableCell className="font-mono text-center text-xs p-2 sm:p-3">{scan.internalPartNumber ?? "\u2014"}</TableCell>
                      <TableCell className="font-mono text-accent-foreground/80 text-xs sm:text-sm p-2 sm:p-3 truncate">{buildMatchedMpn(scan)}</TableCell>
                      <TableCell className={`font-mono text-center text-xs p-2 sm:p-3 truncate ${scannedSpoolClass}`}>{scan.scannedValue ?? "\u2014"}{matchedAs.includes("MPN 2") || matchedAs.includes("MPN 3") ? " ▲" : ""}</TableCell>
                      <TableCell className="font-mono text-center text-xs p-2 sm:p-3">{matchedAs}</TableCell>
                      <TableCell className="font-mono text-center text-muted-foreground text-xs p-2 sm:p-3">{scan.lotCode ?? "\u2014"}</TableCell>
                      <TableCell className={`font-mono font-black text-center text-xs sm:text-sm p-2 sm:p-3 ${status === "PASS" ? "text-success" : status === "FAIL" ? "text-destructive" : "text-[#B8860B]"}`}>{status}</TableCell>
                      <TableCell className="font-mono text-center text-muted-foreground text-xs p-2 sm:p-3">{scan.scannedAt ? format(new Date(scan.scannedAt), "HH:mm:ss") : "\u2014"}</TableCell>
                    </TableRow>
                  );
                })
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Alternate Usage Analytics */}
      {showAlternates && (() => {
        // Collect alternates data from scans and BOM items
        const alternatesMap = new Map<string, any>();
        const bomItemsMap = new Map<number, any>();
        
        report.bomItems.forEach((item) => {
          bomItemsMap.set(item.id, item);
          if (item.isAlternate && item.parentItemId) {
            if (!alternatesMap.has(item.feederNumber)) {
              alternatesMap.set(item.feederNumber, []);
            }
            alternatesMap.get(item.feederNumber)?.push(item);
          }
        });

        // Track alternate usage from scans
        const alternateUsageData: any[] = [];
        let totalAlternatesUsed = 0;
        let totalCostSavings = 0;
        let totalLeadTimeImproved = 0;

        report.bomItems.forEach((primaryItem) => {
          if (primaryItem.isAlternate) return;
          
          const alternates = report.bomItems.filter(
            (item) =>
              item.isAlternate &&
              item.parentItemId === primaryItem.id &&
              item.feederNumber === primaryItem.feederNumber
          );

          if (alternates.length === 0) return;

          const primaryCost = parseFloat(primaryItem.cost || "0");
          const primaryLeadTime = primaryItem.leadTime || 0;

          alternates.forEach((alt) => {
            const altCost = parseFloat(alt.cost || "0");
            const altLeadTime = alt.leadTime || 0;
            const costDiff = primaryCost - altCost;
            const leadTimeDiff = primaryLeadTime - altLeadTime;

            const scansForItem = session.scans.filter(
              (s) =>
                s.feederNumber === alt.feederNumber &&
                s.status === "ok"
            );
            
            const alternateScans = scansForItem.length;
            if (alternateScans > 0) {
              totalAlternatesUsed += alternateScans;
              if (costDiff > 0) totalCostSavings += costDiff * alternateScans;
              if (leadTimeDiff > 0) totalLeadTimeImproved += leadTimeDiff * alternateScans;
            }

            alternateUsageData.push({
              feederNumber: alt.feederNumber,
              primaryPart: primaryItem.partNumber,
              alternatePart: alt.partNumber,
              primaryMpn: primaryItem.mpn,
              alternateMpn: alt.mpn,
              primaryCost,
              alternateCost: altCost,
              costSavings: costDiff,
              primaryLeadTime,
              altLeadTime,
              leadTimeImproved: leadTimeDiff,
              usageCount: alternateScans,
              manufacturer: alt.manufacturer,
            });
          });
        });

        if (alternateUsageData.length > 0) {
          return (
            <div className="space-y-4">
              {/* Analytics Summary */}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
                {[
                  {
                    label: "ALTERNATES USED",
                    value: totalAlternatesUsed,
                    color: "text-[#B8860B]",
                    icon: "⚡",
                  },
                  {
                    label: "COST SAVED",
                    value: `$${totalCostSavings.toFixed(2)}`,
                    color: "text-success",
                    icon: "💰",
                  },
                  {
                    label: "LEAD TIME IMPROVED",
                    value: `${totalLeadTimeImproved} days`,
                    color: "text-accent-foreground/80",
                    icon: "⏱️",
                  },
                  {
                    label: "UNIQUE ALTERNATES",
                    value: alternateUsageData.length,
                    color: "text-purple-600",
                    icon: "🔄",
                  },
                ].map(({ label, value, color, icon }) => (
                  <div
                    key={label}
                    className="bg-card border border-border p-4 rounded-sm"
                  >
                    <div className="text-muted-foreground font-mono text-[0.625rem] mb-2">
                      {icon} {label}
                    </div>
                    <div className={`text-2xl font-mono font-black ${color}`}>
                      {value}
                    </div>
                  </div>
                ))}
              </div>

              {/* Alternate Usage Details Table */}
              <div className="bg-card border border-[#FFF4E5] dark:border-[#FFF4E5]/20 rounded-sm overflow-hidden">
                <div className="bg-[#FFF4E5]/70 dark:bg-[#FFF4E5]/10 p-3 border-b border-[#FFF4E5] dark:border-[#FFF4E5]/20 font-mono font-bold text-sm flex items-center gap-2">
                  <span className="text-[#B8860B] dark:text-[#F1B25B]">
                    ALTERNATE COMPONENT USAGE ANALYSIS
                  </span>
                </div>
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow className="bg-[#FFF4E5]/70 dark:bg-[#FFF4E5]/10">
                        <TableHead className="font-mono text-[#B8860B] dark:text-[#F1B25B]">
                          FEEDER
                        </TableHead>
                        <TableHead className="font-mono text-[#B8860B] dark:text-[#F1B25B]">
                          PRIMARY
                        </TableHead>
                        <TableHead className="font-mono text-[#B8860B] dark:text-[#F1B25B]">
                          ALTERNATE
                        </TableHead>
                        <TableHead className="font-mono text-[#B8860B] dark:text-[#F1B25B]">
                          USED
                        </TableHead>
                        <TableHead className="font-mono text-[#B8860B] dark:text-[#F1B25B]">
                          COST SAVING
                        </TableHead>
                        <TableHead className="font-mono text-[#B8860B] dark:text-[#F1B25B]">
                          LEAD TIME
                        </TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {alternateUsageData.map((row, idx) => (
                        <TableRow
                          key={idx}
                          className="border-[#FFF4E5] dark:border-[#FFF4E5]/20"
                        >
                          <TableCell className="font-mono font-bold text-[#B8860B] dark:text-[#F1B25B]">
                            {row.feederNumber}
                          </TableCell>
                          <TableCell className="font-mono text-sm">
                            <div className="font-bold">{row.primaryPart}</div>
                            <div className="text-muted-foreground text-xs">
                              {row.primaryMpn}
                            </div>
                          </TableCell>
                          <TableCell className="font-mono text-sm">
                            <div className="font-bold">{row.alternatePart}</div>
                            <div className="text-muted-foreground text-xs">
                              {row.alternateMpn || row.manufacturer}
                            </div>
                          </TableCell>
                          <TableCell className="font-mono font-bold text-center">
                            {row.usageCount}x
                          </TableCell>
                          <TableCell className="font-mono text-success dark:text-success font-bold">
                            {row.costSavings > 0
                              ? `${(row.costSavings * row.usageCount).toFixed(2)}`
                              : "—"}
                          </TableCell>
                          <TableCell className="font-mono text-accent-foreground/80 font-bold">
                            {row.leadTimeImproved > 0
                              ? `−${row.leadTimeImproved}d`
                              : "—"}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </div>
          );
        }
        return null;
      })()}

      {/* Full Scan Log */}
      <div className="bg-card border border-border rounded-sm overflow-hidden">
        <div className="bg-secondary/50 p-3 border-b border-border font-mono font-bold text-sm flex justify-between items-center">
          <span>ALL SCAN RECORDS</span>
          <span className="text-sm font-normal text-muted-foreground">{filteredScans.length} entries{latestOnly ? " (latest per feeder)" : ""}</span>
        </div>
        <div className="overflow-x-auto">
          <Table>
            <TableHeader>
              <TableRow className="border-border">
                <TableHead className="font-mono">TIME</TableHead>
                <TableHead className="font-mono">FEEDER</TableHead>
                {showSpoolBarcode && <TableHead className="font-mono">SPOOL BARCODE</TableHead>}
                {showSpoolBarcode && <TableHead className="font-mono">LOT CODE</TableHead>}
                <TableHead className="font-mono">PART</TableHead>
                <TableHead className="font-mono">STATUS</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {filteredScans.length === 0 ? (
                <TableRow><TableCell colSpan={showSpoolBarcode ? 6 : 4} className="text-center py-8 text-muted-foreground font-mono">No entries match filter</TableCell></TableRow>
              ) : (
                filteredScans.map((scan) => (
                  <TableRow key={scan.id} className="border-border">
                    <TableCell className="font-mono text-muted-foreground text-sm">{format(new Date(scan.scannedAt), "HH:mm:ss")}</TableCell>
                    <TableCell className="font-mono font-bold">{scan.feederNumber}</TableCell>
                    {showSpoolBarcode && <TableCell className="font-mono text-muted-foreground text-xs">{(scan as any).spoolBarcode || "-"}</TableCell>}
                    {showSpoolBarcode && <TableCell className="font-mono text-muted-foreground text-xs">{(scan as any).lotCode || "-"}</TableCell>}
                    <TableCell className="font-mono text-muted-foreground text-sm">{scan.partNumber || "-"}</TableCell>
                    <TableCell className={`font-mono font-black uppercase text-sm ${scan.status === "ok" ? "text-success" : "text-destructive"}`}>
                      {scan.status === "ok" ? "PASS" : "FAIL"}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </div>

      {/* Splice Log — only when there are splices to show */}
      {showSplices && (splices ?? []).length > 0 && (
        <div className="bg-card border border-[#FFF4E5] dark:border-[#FFF4E5]/20 rounded-sm overflow-hidden">
          <div className="bg-[#FFF4E5]/70 dark:bg-[#FFF4E5]/10 p-3 border-b border-[#FFF4E5] dark:border-[#FFF4E5]/20 font-mono font-bold text-sm flex items-center gap-2">
            <Scissors className="w-4 h-4 text-[#B8860B]" />
            <span className="text-[#B8860B] dark:text-[#F1B25B]">SPLICE LOG — {(splices ?? []).length} splice(s)</span>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="font-mono">TIME</TableHead>
                  <TableHead className="font-mono">FEEDER</TableHead>
                  <TableHead className="font-mono">OLD SPOOL</TableHead>
                  <TableHead className="font-mono">NEW SPOOL</TableHead>
                  <TableHead className="font-mono">LOT CODE</TableHead>
                  <TableHead className="font-mono">MATCHED AS</TableHead>
                  <TableHead className="font-mono">STATUS</TableHead>
                  <TableHead className="font-mono">DURATION</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {(splices ?? []).map((sp: any) => (
                    <TableRow key={sp.id} className="bg-[#FFF4E5]/30 dark:bg-[#FFF4E5]/10">
                      <TableCell className="font-mono text-muted-foreground text-sm">{format(new Date(sp.splicedAt), "HH:mm:ss")}</TableCell>
                      <TableCell className="font-mono font-bold">{sp.feederNumber}</TableCell>
                      <TableCell className="font-mono text-muted-foreground text-xs">{sp.oldSpoolBarcode}</TableCell>
                      <TableCell className="font-mono text-muted-foreground text-xs">{sp.newSpoolBarcode}</TableCell>
                      <TableCell className="font-mono text-muted-foreground text-xs">{sp.lotCode || "-"}</TableCell>
                      <TableCell className="font-mono text-muted-foreground text-xs">{sp.matchedAs || "-"}</TableCell>
                      <TableCell className={`font-mono font-bold text-xs ${sp.status === "verified" ? "text-success" : sp.status === "alternate" ? "text-[#B8860B]" : sp.status === "failed" ? "text-destructive" : ""}`}>{sp.status ? sp.status.toUpperCase() : "-"}</TableCell>
                      <TableCell className="font-mono text-[#B8860B] font-bold">{sp.durationSeconds != null ? `${sp.durationSeconds}s` : "-"}</TableCell>
                    </TableRow>
                  ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* Component Deviations — every non-BOM part used on this changeover, with what was written
          about it. Rendered from the report payload; `remarks` is the operator's, `qaRemarks` QA's. */}
      {showDeviations && ((report as any).deviations ?? []).length > 0 && (
        <div className="bg-card border border-[#B8860B]/50 dark:border-[#FFF4E5]/20 rounded-sm overflow-hidden">
          <div className="bg-[#FFF4E5]/70 dark:bg-[#FFF4E5]/10 p-3 border-b border-[#FFF4E5] dark:border-[#FFF4E5]/20 font-mono font-bold text-sm flex items-center gap-2">
            <AlertTriangle className="w-4 h-4 text-[#B8860B]" />
            <span className="text-[#B8860B] dark:text-[#F1B25B]">
              COMPONENT DEVIATIONS — {((report as any).deviations ?? []).length} substituted part(s)
            </span>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="font-mono">FEEDER</TableHead>
                  <TableHead className="font-mono">BOM REQUIRES</TableHead>
                  <TableHead className="font-mono">USING INSTEAD</TableHead>
                  <TableHead className="font-mono">REASON</TableHead>
                  <TableHead className="font-mono">REMARKS</TableHead>
                  <TableHead className="font-mono">REFERENCE</TableHead>
                  <TableHead className="font-mono">RAISED BY</TableHead>
                  <TableHead className="font-mono">QA</TableHead>
                  <TableHead className="font-mono">QA DETAIL</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {((report as any).deviations ?? []).map((d: any, idx: number) => (
                  <TableRow key={d.id ?? idx} className="bg-[#FFF4E5]/30 dark:bg-[#FFF4E5]/10">
                    <TableCell className="font-mono font-bold">{d.feederNumber}</TableCell>
                    <TableCell className="font-mono text-muted-foreground text-xs">{d.standardComponent || "—"}</TableCell>
                    <TableCell className="font-mono font-bold text-[#B8860B] dark:text-[#F1B25B] text-xs">{d.deviationComponent}</TableCell>
                    <TableCell className="font-mono text-xs">{d.reason || "—"}</TableCell>
                    <TableCell className="font-mono text-xs whitespace-pre-wrap">
                      {d.remarks || "—"}
                      {d.qaRemarks && (
                        <div className="text-muted-foreground">QA: {d.qaRemarks}</div>
                      )}
                    </TableCell>
                    <TableCell className="font-mono text-muted-foreground text-xs">{d.referenceNumber || "—"}</TableCell>
                    <TableCell className="font-mono text-muted-foreground text-xs">{d.raisedByName || "—"}</TableCell>
                    <TableCell className={`font-mono font-bold text-xs ${
                      d.qaStatus === "approved" ? "text-success" : d.qaStatus === "rejected" ? "text-destructive" : "text-[#B8860B]"
                    }`}>{(d.qaStatus || "").toUpperCase()}</TableCell>
                    <TableCell className="font-mono text-muted-foreground text-xs whitespace-pre-wrap">{d.qaDetail || "—"}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* Shift Handovers — EVERY operator, supervisor and QA who ran this changeover. The session
          row only carries the last pair, because each accept rewrites operator_name. */}
      {((report as any).handovers ?? []).length > 0 && (
        <div className="bg-card border border-border rounded-sm overflow-hidden">
          <div className="bg-muted/50 p-3 border-b border-border font-mono font-bold text-sm flex items-center gap-2">
            <Users className="w-4 h-4 text-muted-foreground" />
            <span>SHIFT HANDOVERS — {((report as any).handovers ?? []).length} handover(s)</span>
          </div>
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="font-mono">INITIATED</TableHead>
                  <TableHead className="font-mono">FROM OPERATOR</TableHead>
                  <TableHead className="font-mono">TO OPERATOR</TableHead>
                  <TableHead className="font-mono">SHIFT OUTPUT</TableHead>
                  <TableHead className="font-mono">REMARK</TableHead>
                  <TableHead className="font-mono">SUPERVISOR (AT ACCEPT)</TableHead>
                  <TableHead className="font-mono">QA (AT ACCEPT)</TableHead>
                  <TableHead className="font-mono">STATUS</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {((report as any).handovers ?? []).map((h: any, idx: number) => (
                  <TableRow key={idx}>
                    <TableCell className="font-mono text-muted-foreground text-xs">
                      {h.initiatedAt ? format(new Date(h.initiatedAt), "dd MMM HH:mm") : "—"}
                    </TableCell>
                    <TableCell className="font-mono font-bold">{h.fromOperatorName || "—"}</TableCell>
                    <TableCell className="font-mono font-bold">{h.toOperatorName || "—"}</TableCell>
                    <TableCell className="font-mono">{h.productionQty ?? "—"}</TableCell>
                    <TableCell className="font-mono text-muted-foreground text-xs">{h.remarks || "—"}</TableCell>
                    <TableCell className="font-mono text-xs">{h.supervisorName || "—"}</TableCell>
                    <TableCell className="font-mono text-xs">{h.qaName || "—"}</TableCell>
                    <TableCell className="font-mono text-xs">{(h.status || "").toUpperCase()}</TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {/* Approvals */}
      <div className="bg-card border border-border rounded-sm p-6 font-mono">
        <div className="font-bold text-sm mb-6">Approvals :</div>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 sm:gap-6 text-center">
          {[
            { title: "Supervisor", name: session.supervisorName },
            { title: "OPERATOR", name: session.operatorName },
            { title: "QA", name: session.qaName || "N/A" },
          ].map(({ title, name }) => (
            <div key={title} className="flex flex-col items-center gap-2 min-w-0 rounded-sm border border-border bg-background px-4 py-5">
              <span className={`font-bold text-sm tracking-wide ${title === "OPERATOR" ? "text-foreground uppercase" : "text-muted-foreground"}`}>{title}</span>
              <span className="font-bold text-sm sm:text-base truncate w-full">{name}</span>
              <span className="text-xs text-muted-foreground">Name & Date</span>
              <div className="w-full border-b-2 border-dashed border-border mt-4" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
