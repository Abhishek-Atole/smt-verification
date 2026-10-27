import { useEffect, useState } from "react";
import { useRoute, useLocation } from "wouter";
import { useAuth } from "@/context/auth-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Loader2, ArrowLeft, CheckCircle2, XCircle, AlertTriangle, ScanLine, FileText, ThumbsUp, ThumbsDown, Keyboard } from "lucide-react";
import { format } from "date-fns";
import { useNotification } from "@/components/NotificationSystem";
import { useScanner } from "@/hooks/useScanner";
import { parseSpoolLabel } from "@/lib/spoolLabel";

type QaResult = "pass" | "fail" | "alternate_accepted" | "pending" | null;

interface FeederScanData {
  id: number;
  feederNumber: string;
  scannedValue: string;
  matchedField: string | null;
  matchedMake: string | null;
  lotCode: string | null;
  status: string;
  scannedAt: string;
  operatorId: string;
  qaVerifiedById: string | null;
  qaVerifiedAt: string | null;
  qaResult: QaResult;
  qaNotes: string | null;
  expected: {
    feederNumber: string;
    mpn1: string | null;
    mpn2: string | null;
    mpn3: string | null;
    make1: string | null;
    make2: string | null;
    make3: string | null;
    description: string | null;
    internalPartNumber: string | null;
  } | null;
}

interface SpliceData {
  id: string;
  feederNumber: string | null;
  newSpoolMpn: string | null;
  qaResult: QaResult;
}

interface SessionData {
  id: string;
  operatorId: string;
  operatorName: string | null;
  status: string;
  startedAt: string;
  bomName: string | null;
  bomId: number;
  qaDiscrepancyFound: boolean | null;
  qaLockExpiresAt: string | null;
  autoSubmittedAt?: string | null;
  autoSubmittedMissingCount?: number | null;
}

function QaResultBadge({ result }: { result: QaResult }) {
  if (!result || result === "pending") {
    return <Badge variant="outline" className="font-mono text-xs bg-muted/50 dark:bg-primary">PENDING</Badge>;
  }
  switch (result) {
    case "pass":
      return <Badge className="font-mono text-xs bg-success/10 text-success dark:text-success border-0">PASS</Badge>;
    case "alternate_accepted":
      return <Badge className="font-mono text-xs bg-[#FFF4E5] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B] border-0">ALT&nbsp;ACCEPTED</Badge>;
    case "fail":
      return <Badge className="font-mono text-xs bg-destructive/10 text-destructive dark:text-destructive border-0">FAIL</Badge>;
    default:
      return null;
  }
}

function ScanStatusBadge({ status }: { status: string }) {
  if (status === "verified" || status === "ok") {
    return <Badge className="font-mono text-xs bg-success/10 text-success dark:text-success border-0">PASS</Badge>;
  }
  if (status === "failed" || status === "reject") {
    return <Badge className="font-mono text-xs bg-destructive/10 text-destructive dark:text-destructive border-0">FAIL</Badge>;
  }
  return null;
}

export default function QAVerificationDetail() {
  const [, params] = useRoute<{ sessionId: string }>("/feeder/qa-queue/:sessionId");
  const sessionId = params?.sessionId ?? "";
  const { user } = useAuth();
  const [, setLocation] = useLocation();
  const { success, error } = useNotification();

  const [session, setSession] = useState<SessionData | null>(null);
  const [scans, setScans] = useState<FeederScanData[]>([]);
  const [splices, setSplices] = useState<SpliceData[]>([]);
  const [loading, setLoading] = useState(true);
  const [locking, setLocking] = useState(false);
  const [scanning, setScanning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [markingIncomplete, setMarkingIncomplete] = useState(false);
  const [completing, setCompleting] = useState(false);
  const [busySpliceId, setBusySpliceId] = useState<string | null>(null);
  const [isLocked, setIsLocked] = useState(false);
  const [verifyMode, setVerifyMode] = useState<"scan" | "manual">("scan");
  const [qaScanStep, setQaScanStep] = useState<"feeder" | "mpn">("feeder");
  const [activeFeeder, setActiveFeeder] = useState("");
  const [scanResult, setScanResult] = useState<{ feederNumber: string; qaResult: string; message: string } | null>(null);
  const [activeSpliceId, setActiveSpliceId] = useState<string | null>(null);

  const fetchDetail = async (silent = false) => {
    if (!sessionId) return;
    try {
      const res = await fetch(`/api/verification/qa-queue/${sessionId}`, { credentials: "include" });
      // Silent (polling) refreshes must not navigate away on a transient blip —
      // only the initial/explicit load bounces to the queue on failure.
      if (!res.ok) { if (!silent) setLocation("/feeder/qa-queue"); return; }
      const data = await res.json();
      setSession(data.session);
      setScans(data.scans ?? []);
      setSplices(data.splices ?? []);
    } catch {
      if (!silent) setLocation("/feeder/qa-queue");
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => { fetchDetail(); }, [sessionId]);

  // Live detail: silently refresh every 5s so splices the operator records during
  // active_splicing appear without a manual reload. Skip a tick while a mutation is
  // in flight (it would clobber optimistic state) and stop once the changeover closes.
  useEffect(() => {
    if (session && ["completed", "cancelled", "incomplete"].includes(session.status)) return;
    const t = setInterval(() => {
      if (busySpliceId !== null || completing) return;
      fetchDetail(true);
    }, 5000);
    return () => clearInterval(t);
  }, [session?.status, busySpliceId, completing]);

  const acquireLock = async () => {
    if (!sessionId) return;
    setLocking(true);
    try {
      const res = await fetch(`/api/verification/qa-queue/${sessionId}/lock`, {
        method: "POST", credentials: "include",
      });
      if (res.ok) {
        setIsLocked(true);
        fetchDetail();
      }
    } finally {
      setLocking(false);
    }
  };

  const handleManualConfirm = async () => {
    if (scans.length === 0) {
      error("Cannot Confirm", "No feeder scans recorded — mark the session incomplete instead.");
      return;
    }
    if (!window.confirm(`You are confirming all ${scans.length} feeder slots as manually verified. This cannot be undone.`)) return;
    setConfirming(true);
    try {
      const res = await fetch(`/api/verification/qa-queue/${sessionId}/manual-confirm`, {
        method: "POST", credentials: "include",
      });
      if (res.ok) {
        success("Manually Confirmed", "All feeders verified — QA confirmed");
        // manual-confirm finalizes the session (status qa_confirmed, lock released),
        // so this IS the completion — go straight to the queue, no extra Complete step.
        setTimeout(() => setLocation("/feeder/qa-queue"), 1400);
        return;
      }
      const data = await res.json();
      error("Failed to Confirm", data.error || "Unknown error");
      setConfirming(false);
    } catch {
      error("Failed to Confirm", "Network error occurred");
      setConfirming(false);
    }
  };

  // The only honest exit for a load that cannot be verified: close it as incomplete instead of
  // leaving it in the QA queue with no working action. The server refuses to do this to a
  // completed/cancelled session and freezes the BOM.
  const handleMarkIncomplete = async () => {
    if (!window.confirm("Mark this changeover as incomplete? It will be closed permanently and removed from the QA queue.")) return;
    setMarkingIncomplete(true);
    try {
      const res = await fetch(`/api/verification/sessions/${sessionId}/mark-incomplete`, {
        method: "POST", credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        success("Marked Incomplete", "Changeover closed as incomplete");
        setTimeout(() => setLocation("/feeder/qa-queue"), 1400);
        return;
      }
      error("Failed to Mark Incomplete", data.error || "Unknown error");
      setMarkingIncomplete(false);
    } catch {
      error("Failed to Mark Incomplete", "Network error occurred");
      setMarkingIncomplete(false);
    }
  };

  const handleRejectSplice = async (spliceId: string) => {
    if (!window.confirm("Reject this splice? This will mark it as failed.")) return;
    setBusySpliceId(spliceId);
    try {
      const res = await fetch(`/api/verification/splices/${spliceId}/reject`, {
        method: "POST", credentials: "include",
      });
      if (res.ok) {
        success("Splice Rejected", "Splice has been marked as failed");
        fetchDetail();
      } else {
        error("Failed to Reject", "Could not reject splice");
      }
    } catch {
      error("Failed to Reject", "Network error occurred");
    } finally {
      setBusySpliceId(null);
    }
  };

  const handleApproveSplice = async (spliceId: string) => {
    setBusySpliceId(spliceId);
    try {
      const res = await fetch(`/api/verification/splices/${spliceId}/approve`, {
        method: "POST", credentials: "include",
      });
      if (res.ok) {
        success("Splice Approved", "Splice has been approved");
        fetchDetail();
      } else {
        error("Failed to Approve", "Could not approve splice");
      }
    } catch {
      error("Failed to Approve", "Network error occurred");
    } finally {
      setBusySpliceId(null);
    }
  };
  const rescanMessage = (fn: string, qaResult: string) => {
    switch (qaResult) {
      case "pass": return `Feeder ${fn} — PASS (exact match)`;
      case "alternate_accepted": return `Feeder ${fn} — ALTERNATE ACCEPTED`;
      case "fail": return `Feeder ${fn} — FAIL (does not match expected)`;
      default: return `Feeder ${fn}: ${qaResult}`;
    }
  };

  const handleRescan = async (feederNumber: string, scannedValue: string) => {
    setScanning(true);
    setScanResult(null);
    try {
      const res = await fetch(`/api/verification/qa-queue/${sessionId}/rescan`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ feederNumber, scannedValue }),
      });
      const data = await res.json();
      if (res.ok) {
        setScanResult({ feederNumber, qaResult: data.qaResult, message: rescanMessage(feederNumber, data.qaResult) });
        fetchDetail();
      } else {
        setScanResult({ feederNumber, qaResult: "error", message: data.error ?? "Scan failed" });
      }
    } catch {
      setScanResult({ feederNumber, qaResult: "error", message: "Network error" });
    } finally {
      setScanning(false);
      setQaScanStep("feeder");
      setActiveFeeder("");
    }
  };

  const handleComplete = async () => {
    setCompleting(true);
    try {
      const res = await fetch(`/api/verification/qa-queue/${sessionId}/complete`, {
        method: "POST", credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        // Both the splicing 200% close ("completed") and a normal 200% ("qa_confirmed")
        // return QA to the queue to pick up the next changeover. /complete already
        // releases the QA lock (qaLockExpiresAt: null), so no separate unlock is needed.
        if (data.status === "completed") {
          success("Changeover Completed", "Splicing verified — changeover closed");
        } else {
          success("QA Review Completed", "Session has been marked as QA confirmed");
        }
        // Hold the full-screen "Completing…" overlay ~1.4s so QA sees the result land,
        // then go to the queue. Leave `completing` true — the component unmounts on nav.
        setTimeout(() => setLocation("/feeder/qa-queue"), 1400);
        return;
      }
      error("Failed to Complete", data.error || "Unknown error");
      setCompleting(false);
    } catch {
      error("Failed to Complete", "Network error occurred");
      setCompleting(false);
    }
  };

  // "At once" path: approve every pending splice, then close the changeover in one click.
  // The individual Approve/Reject buttons remain for the one-by-one path.
  const handleApproveAllAndComplete = async () => {
    const pending = splices.filter((s) => !s.qaResult || s.qaResult === "pending");
    if (!window.confirm(`Approve all ${pending.length} pending splice(s) and close this changeover? This cannot be undone.`)) return;
    setCompleting(true);
    try {
      // Approve sequentially, not in parallel: the audit_logs chain is HMAC-linked,
      // so concurrent writes can corrupt it. One /approve = one audit row. Each is
      // idempotent, so an already-passed splice is a safe no-op.
      for (const splice of pending) {
        const res = await fetch(`/api/verification/splices/${splice.id}/approve`, {
          method: "POST", credentials: "include",
        });
        if (!res.ok) {
          const data = await res.json().catch(() => ({}));
          error("Failed to Approve", data.error || `Could not approve splice for feeder ${splice.feederNumber ?? splice.id}`);
          setCompleting(false);
          fetchDetail();
          return;
        }
      }
      // All pending splices approved — /complete now clears the countUnverifiedSplices gate.
      const res = await fetch(`/api/verification/qa-queue/${sessionId}/complete`, {
        method: "POST", credentials: "include",
      });
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        success("Changeover Completed", "All splices approved — changeover closed");
        setTimeout(() => setLocation("/feeder/qa-queue"), 1400);
        return;
      }
      error("Failed to Complete", data.error || "Unknown error");
      setCompleting(false);
      fetchDetail();
    } catch {
      error("Failed to Complete", "Network error occurred");
      setCompleting(false);
    }
  };

  // Splice scan-verify (splicing phase): STEP 1 locates a pending splice by feeder,
  // STEP 2 matches the scanned new spool. Match = feeder + newSpoolMpn only (lot
  // ignored); on match we approve via the existing route, on mismatch we banner and
  // reset. The manual Approve/Reject buttons stay available throughout. useScanner
  // auto-clears its input after each submit, so no manual reset is needed here.
  const approveSpliceByScan = async (spliceId: string, feeder: string) => {
    setBusySpliceId(spliceId);
    setScanning(true);
    try {
      const res = await fetch(`/api/verification/splices/${spliceId}/approve`, {
        method: "POST", credentials: "include",
      });
      if (res.ok) {
        setScanResult({ feederNumber: feeder, qaResult: "pass", message: `Feeder ${feeder} — splice verified & approved` });
        await fetchDetail(true);
      } else {
        setScanResult({ feederNumber: feeder, qaResult: "error", message: `Feeder ${feeder} — approve failed` });
      }
    } catch {
      setScanResult({ feederNumber: feeder, qaResult: "error", message: `Feeder ${feeder} — network error` });
    } finally {
      setBusySpliceId(null);
      setScanning(false);
      setQaScanStep("feeder");
      setActiveFeeder("");
      setActiveSpliceId(null);
    }
  };

  const handleSpliceScan = (value: string) => {
    if (qaScanStep === "feeder") {
      const match = splices.find(
        (s) => (s.feederNumber ?? "").toUpperCase() === value.toUpperCase() && (!s.qaResult || s.qaResult === "pending"),
      );
      if (!match) {
        setScanResult({ feederNumber: value, qaResult: "error", message: `No pending splice for feeder "${value}"` });
        return;
      }
      setActiveFeeder(match.feederNumber ?? "");
      setActiveSpliceId(match.id);
      setQaScanStep("mpn");
      setScanResult(null);
      return;
    }
    // new-spool step — match the parsed label against the recorded splice (lot ignored)
    const splice = splices.find((s) => s.id === activeSpliceId);
    if (!splice) {
      setQaScanStep("feeder");
      setActiveFeeder("");
      setActiveSpliceId(null);
      return;
    }
    // Strict match: accept ONLY the feeder's BOM identifiers — an MPN alternate
    // (mpn1/2/3) or the internal part number as ONE whole value (e.g.
    // "RDSCAP0353 RDSCAP0312 YAGEO"). The internal PN is deliberately NOT split into
    // tokens, so a lone code or a maker name does not pass. The operator's recorded
    // spool value is NOT a shortcut — QA must scan a real BOM identifier. Lot ignored.
    const norm = (v: string) => v.trim().replace(/\s+/g, " ").toUpperCase();
    const bom = scans.find(
      (s) => s.feederNumber.toUpperCase() === (splice.feederNumber ?? "").toUpperCase(),
    )?.expected;
    const accepted = new Set(
      [bom?.mpn1, bom?.mpn2, bom?.mpn3, bom?.internalPartNumber]
        .filter((v): v is string => Boolean(v && v.trim()))
        .map(norm),
    );
    const parsed = parseSpoolLabel(value);
    const candidates = [parsed.mpn1, parsed.mpn2, parsed.mpn3, parsed.internalId, parsed.raw]
      .filter((v): v is string => Boolean(v))
      .map(norm);
    if (accepted.size > 0 && candidates.some((c) => accepted.has(c))) {
      approveSpliceByScan(splice.id, activeFeeder);
    } else {
      setScanResult({
        feederNumber: activeFeeder,
        qaResult: "fail",
        message: `New spool does not match feeder ${activeFeeder} — expected ${bom?.mpn1 ?? bom?.internalPartNumber ?? splice.newSpoolMpn ?? "?"} (a BOM MPN or the full internal part number)`,
      });
      setQaScanStep("feeder");
      setActiveFeeder("");
      setActiveSpliceId(null);
    }
  };

  // Guided cross-verify: feeder step finds the slot, MPN step verifies. During the
  // splicing phase the same scanner approves splices (feeder → new spool) instead.
  const handleQaScan = (rawValue: string) => {
    const value = rawValue.trim();
    if (!value) return;
    if (session?.status === "active_splicing" || session?.status === "splicing_pending_qa") {
      handleSpliceScan(value);
      return;
    }
    if (qaScanStep === "feeder") {
      const match = scans.find((s) => s.feederNumber.toUpperCase() === value.toUpperCase());
      if (!match) {
        setScanResult({ feederNumber: value, qaResult: "error", message: `Feeder "${value}" not found in this session` });
        return;
      }
      setActiveFeeder(match.feederNumber);
      setQaScanStep("mpn");
      setScanResult(null);
      return;
    }
    // MPN step — verify the scanned component against the active feeder's BOM row
    handleRescan(activeFeeder, value);
  };

  const {
    inputRef,
    value: scanValue,
    setValue: setScanValue,
    handleKeyDown: handleScanKeyDown,
    reset: resetScanner,
  } = useScanner({ onSubmit: handleQaScan, autoFocus: isLocked && verifyMode === "scan" });

  const pendingCount = scans.filter((s) => !s.qaResult || s.qaResult === "pending").length;
  const passedCount = scans.filter((s) => s.qaResult === "pass").length;
  const altAcceptedCount = scans.filter((s) => s.qaResult === "alternate_accepted").length;
  const failedCount = scans.filter((s) => s.qaResult === "fail").length;
  const manualConfirmedCount = scans.filter((s) => s.qaResult && s.qaResult !== "pending").length;
  const allDone = pendingCount === 0;
  // Splices still awaiting a QA decision (pending/unset). Drives the one-click
  // "Approve All & Complete" shortcut and hides the plain Complete button while any remain.
  const pendingSplices = splices.filter((s) => !s.qaResult || s.qaResult === "pending");

  const isSplicingPhase = session?.status === "active_splicing" || session?.status === "splicing_pending_qa";
  const isTerminal = !!session && ["completed", "cancelled", "incomplete"].includes(session.status);
  const incompleteLabel =
    session?.autoSubmittedAt
      ? `INCOMPLETE — ${session.autoSubmittedMissingCount ?? 0} feeder(s) missing at submit time`
      : "INCOMPLETE — CLOSED WITHOUT FULL VERIFICATION";
  const activeExpectedMpn = scans.find((s) => s.feederNumber === activeFeeder)?.expected?.mpn1 ?? null;
  const activeSpliceMpn = splices.find((s) => s.id === activeSpliceId)?.newSpoolMpn ?? null;
  const qaStepLabel = qaScanStep === "feeder"
    ? "STEP 1 — Scan FEEDER NUMBER"
    : isSplicingPhase
      ? `STEP 2 — Scan NEW SPOOL  ·  Feeder ${activeFeeder}${activeSpliceMpn ? `, expected ${activeSpliceMpn}` : ""}`
      : `STEP 2 — Scan MPN / INTERNAL ID  ·  Feeder ${activeFeeder}${activeExpectedMpn ? `, expected ${activeExpectedMpn}` : ""}`;

  if (loading) {
    return <div className="flex-1 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-muted-foreground" /></div>;
  }

  if (!session) {
    return <div className="flex-1 flex items-center justify-center"><p className="text-muted-foreground font-mono">Session not found.</p></div>;
  }

  return (
    <div className="w-full space-y-4 sm:space-y-6 mt-6 sm:mt-8">
      {(completing || confirming) && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center gap-4 bg-background/85 backdrop-blur-sm">
          <Loader2 className="w-12 h-12 animate-spin text-primary" />
          <p className="font-mono text-sm text-muted-foreground">Completing QA review…</p>
        </div>
      )}
      <div className="px-4 sm:px-6 lg:px-8 flex flex-col gap-4">
        {/* Header */}
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 border-b border-border pb-4">
          <div className="flex items-center gap-3">
            <button onClick={() => setLocation("/feeder/qa-queue")} className="p-1.5 rounded-sm hover:bg-secondary transition-colors">
              <ArrowLeft className="w-5 h-5 text-muted-foreground" />
            </button>
            <div>
              <h1 className="text-xl sm:text-2xl font-mono font-bold tracking-tight text-foreground">
                QA REVIEW: {session.id}
              </h1>
              {session.status === "splicing_pending_qa" && (
                <Badge className="mt-1 font-mono text-[0.625rem] bg-[#FFF4E5] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B] border-0">
                  SPLICING QA (200%) — approve each splice, or use Approve All &amp; Complete to close the changeover
                </Badge>
              )}
              {session.status === "incomplete" && (
                <Badge className="mt-1 font-mono text-[0.625rem] bg-[#FFF4E5] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B] border-0">
                  {incompleteLabel}
                </Badge>
              )}
              {session.status !== "incomplete" && session.autoSubmittedAt && (
                <Badge className="mt-1 font-mono text-[0.625rem] bg-[#FFF4E5] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B] border-0">
                  AUTO-SUBMITTED — {session.autoSubmittedMissingCount ?? 0} feeder(s) missing at submit time
                </Badge>
              )}
              <p className="text-xs text-muted-foreground font-mono mt-0.5">
                {session.bomName ?? `BOM #${session.bomId}`} &mdash; Operator: {session.operatorName ?? session.operatorId.slice(0, 8)}
                &nbsp;&middot;&nbsp;Started {format(new Date(session.startedAt), "MMM d, HH:mm")}
              </p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            {!isTerminal && (
              <Button
                variant="outline"
                onClick={handleMarkIncomplete}
                disabled={markingIncomplete}
                className="font-mono text-xs rounded-sm text-destructive border-destructive/40 hover:bg-destructive/10"
              >
                {markingIncomplete ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <AlertTriangle className="mr-2 h-4 w-4" />}
                {markingIncomplete ? "Closing…" : "Mark Incomplete"}
              </Button>
            )}
            {!isLocked && !isTerminal && (
              <Button onClick={acquireLock} disabled={locking} className="font-mono text-xs rounded-sm">
                {locking && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                {locking ? "Starting…" : "Start Review"}
              </Button>
            )}
            {isLocked && !isTerminal && allDone && pendingSplices.length === 0 && session.status !== "active_splicing" && (
              <Button onClick={handleComplete} disabled={completing} className="font-mono text-xs rounded-sm">
                {completing ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <FileText className="w-4 h-4 mr-1.5" />}
                {completing ? "Completing…" : "Complete QA Review"}
              </Button>
            )}
          </div>
        </div>

        {/* Progress bar */}
        <div className="flex items-center gap-4 text-xs font-mono text-muted-foreground">
          <span>Progress:</span>
          <span className="text-success dark:text-success">{manualConfirmedCount} confirmed</span>
          {altAcceptedCount > 0 && <span className="text-[#B8860B] dark:text-[#F1B25B]">{altAcceptedCount} alternate</span>}
          {failedCount > 0 && <span className="text-destructive">{failedCount} failed</span>}
          {pendingCount > 0 && <span className="text-[#B8860B] dark:text-[#F1B25B]">{pendingCount} pending</span>}
          <span className="text-muted-foreground">/ {scans.length} total</span>
        </div>

        {/* Verify mode + actions when reviewing */}
        {isLocked && (
          <div className="space-y-3">
            {/* Mode toggle — QA chooses how to 200% verify */}
            <div className="inline-flex rounded-sm border border-border overflow-hidden font-mono text-xs">
              <button
                type="button"
                onClick={() => setVerifyMode("scan")}
                className={`flex items-center gap-1.5 px-3 py-2 transition-colors ${verifyMode === "scan" ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-secondary/50"}`}
              >
                <ScanLine className="w-4 h-4" /> Cross-verify by scanning
              </button>
              <button
                type="button"
                onClick={() => setVerifyMode("manual")}
                className={`flex items-center gap-1.5 px-3 py-2 border-l border-border transition-colors ${verifyMode === "manual" ? "bg-primary text-primary-foreground" : "bg-background text-muted-foreground hover:bg-secondary/50"}`}
              >
                <Keyboard className="w-4 h-4" /> Confirm all manually
              </button>
            </div>

            {verifyMode === "manual" ? (
              isSplicingPhase ? (
                <div className="text-xs font-mono text-muted-foreground">
                  Approve or reject each splice with the buttons in the Splice Records table below, or use &ldquo;Approve All &amp; Complete&rdquo;.
                </div>
              ) : (
                <div className="flex flex-wrap gap-3 items-center">
                  <Button onClick={handleManualConfirm} disabled={confirming} className="font-mono text-xs rounded-sm" variant="outline">
                    {confirming ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-1.5" />}
                    {confirming ? "Confirming…" : "Confirm All — Manually Verified"}
                  </Button>
                  <span className="text-xs font-mono text-muted-foreground">
                    Marks every pending slot as verified without scanning — use only after a physical 200% check by hand.
                  </span>
                </div>
              )
            ) : (
              <div className="border border-border rounded-sm p-3 space-y-3 bg-secondary/20">
                {/* Guided step banner — mirrors the operator scanner */}
                <div className="flex items-center justify-between gap-2">
                  <div className={`text-xs font-mono font-bold px-2.5 py-1.5 rounded-sm ${qaScanStep === "feeder" ? "bg-muted text-foreground dark:bg-muted dark:text-foreground" : "bg-[#FFF4E5] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B]"}`}>
                    {qaStepLabel}
                  </div>
                  {qaScanStep === "mpn" && !scanning && (
                    <button
                      type="button"
                      onClick={() => { setQaScanStep("feeder"); setActiveFeeder(""); resetScanner(); }}
                      className="text-xs font-mono text-muted-foreground hover:text-foreground underline"
                    >
                      ↺ change feeder
                    </button>
                  )}
                </div>

                <Input
                  ref={inputRef}
                  value={scanValue}
                  onChange={(e) => setScanValue(e.target.value)}
                  onKeyDown={handleScanKeyDown}
                  placeholder={qaScanStep === "feeder" ? "Scan FEEDER NUMBER…" : isSplicingPhase ? "Scan NEW SPOOL…" : "Scan MPN / INTERNAL ID…"}
                  className="font-mono text-sm rounded-sm bg-background border-border"
                  disabled={scanning}
                  autoFocus
                />

                {scanning && (
                  <div className="flex items-center gap-2 text-xs font-mono text-muted-foreground">
                    <Loader2 className="w-4 h-4 animate-spin" />
                    Verifying feeder {activeFeeder}…
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {scanResult && (
          <div className={`p-3 rounded-sm border text-sm font-mono ${
            scanResult.qaResult === "pass" ? "bg-success/10 border-success/30 text-success dark:text-success" :
            scanResult.qaResult === "alternate_accepted" ? "bg-[#FFF4E5] border-[#FFF4E5] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:border-[#FFF4E5]/20 dark:text-[#F1B25B]" :
            scanResult.qaResult === "fail" ? "bg-destructive/10 border-destructive/30 text-destructive dark:text-destructive" :
            "bg-muted/50 border-border text-foreground dark:bg-primary"
          }`}>
            {scanResult.message}
          </div>
        )}

        {session.status === "incomplete" && (
          <div className="flex items-center gap-3 border border-[#B8860B]/50 bg-[#FFF4E5] dark:bg-[#FFF4E5]/10 dark:border-[#FFF4E5]/20 rounded-sm p-4 text-sm text-[#B8860B] dark:text-[#F1B25B] font-mono">
            <AlertTriangle className="w-5 h-5 flex-shrink-0" />
            <span>This changeover is closed as incomplete and is read-only. Missing feeders cannot be added now.</span>
          </div>
        )}

        {session.qaDiscrepancyFound && (
          <div className="flex items-center gap-3 border border-destructive/30 bg-destructive/10 rounded-sm p-4 text-sm text-destructive font-mono">
            <AlertTriangle className="w-5 h-5 flex-shrink-0" />
            <span>Discrepancy found during QA review. See discrepancy report for details.</span>
          </div>
        )}

        {/* Feeder scans table */}
        <div className="border border-border rounded-sm overflow-hidden">
          <div className="overflow-x-auto">
            <table className="w-full text-sm font-mono">
              <thead>
                <tr className="border-b border-border bg-secondary/30">
                  <th className="text-left p-3 text-xs text-muted-foreground font-semibold">SLOT</th>
                  <th className="text-left p-3 text-xs text-muted-foreground font-semibold">EXPECTED MPN</th>
                  <th className="text-left p-3 text-xs text-muted-foreground font-semibold">SCANNED</th>
                  <th className="text-left p-3 text-xs text-muted-foreground font-semibold">OPERATOR</th>
                  <th className="text-left p-3 text-xs text-muted-foreground font-semibold">QA STATUS</th>
                  <th className="text-left p-3 text-xs text-muted-foreground font-semibold hidden md:table-cell">NOTES</th>
                </tr>
              </thead>
              <tbody>
                {scans.map((scan) => (
                  <tr key={scan.id} className={`border-b border-border last:border-0 transition-colors ${scan.feederNumber === activeFeeder ? "bg-[#FFF4E5] dark:bg-[#FFF4E5]/10" : "hover:bg-secondary/30"}`}>
                    <td className="p-3 font-bold text-xs">{scan.feederNumber}</td>
                    <td className="p-3 text-xs">
                      <div>{scan.expected?.mpn1 ?? "—"}</div>
                      {scan.expected?.mpn2 && <div className="text-muted-foreground text-[0.625rem]">alt: {scan.expected.mpn2}</div>}
                    </td>
                    <td className="p-3 text-xs">
                      <div>{scan.scannedValue}</div>
                      <div className="text-muted-foreground text-[0.625rem]">{scan.matchedField ?? ""}</div>
                    </td>
                    <td className="p-3 text-xs">
                      <ScanStatusBadge status={scan.status} />
                    </td>
                    <td className="p-3">
                      <QaResultBadge result={scan.qaResult} />
                    </td>
                    <td className="p-3 text-xs text-muted-foreground hidden md:table-cell">
                      {scan.qaNotes ?? ""}
                    </td>
                  </tr>
                ))}
                {scans.length === 0 && (
                  <tr>
                    <td colSpan={6} className="p-6 text-center text-muted-foreground text-xs">
                      No feeder scans recorded for this session.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        </div>

        {/* Splice records */}
        {splices.length > 0 && (
          <div>
            <div className="flex items-center justify-between gap-2 flex-wrap mb-2">
              <h3 className="text-sm font-mono font-bold">Splice Records — QA Approval Required</h3>
              {isLocked && pendingSplices.length > 0 && session.status === "splicing_pending_qa" && (
                <Button
                  onClick={handleApproveAllAndComplete}
                  disabled={completing || busySpliceId !== null}
                  className="font-mono text-xs rounded-sm"
                >
                  {completing ? <Loader2 className="w-4 h-4 mr-1.5 animate-spin" /> : <CheckCircle2 className="w-4 h-4 mr-1.5" />}
                  {completing ? "Completing…" : `Approve All & Complete (${pendingSplices.length})`}
                </Button>
              )}
            </div>
            <div className="border border-border rounded-sm overflow-hidden">
              <table className="w-full text-sm font-mono">
                <thead>
                  <tr className="border-b border-border bg-secondary/30">
                    <th className="text-left p-3 text-xs text-muted-foreground font-semibold">FEEDER</th>
                    <th className="text-left p-3 text-xs text-muted-foreground font-semibold">NEW SPOOL MPN</th>
                    <th className="text-left p-3 text-xs text-muted-foreground font-semibold">QA STATUS</th>
                    {isLocked && <th className="text-left p-3 text-xs text-muted-foreground font-semibold">ACTION</th>}
                  </tr>
                </thead>
                <tbody>
                  {splices.map((splice) => (
                    <tr key={splice.id} className="border-b border-border last:border-0">
                      <td className="p-3 text-xs">{splice.feederNumber ?? "—"}</td>
                      <td className="p-3 text-xs">{splice.newSpoolMpn ?? "—"}</td>
                      <td className="p-3">
                        <QaResultBadge result={splice.qaResult} />
                      </td>
                      {isLocked && (
                        <td className="p-3">
                          {busySpliceId === splice.id ? (
                            <div className="flex items-center gap-1.5 text-xs font-mono text-muted-foreground">
                              <Loader2 className="w-3.5 h-3.5 animate-spin" /> Working…
                            </div>
                          ) : splice.qaResult === "pending" || !splice.qaResult ? (
                            <div className="flex gap-1">
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busySpliceId !== null}
                                className="h-7 px-2 text-xs rounded-sm text-success border-success/40 hover:bg-success/10 dark:text-success"
                                onClick={() => handleApproveSplice(splice.id)}
                              >
                                <ThumbsUp className="w-3 h-3 mr-1" /> Approve
                              </Button>
                              <Button
                                size="sm"
                                variant="outline"
                                disabled={busySpliceId !== null}
                                className="h-7 px-2 text-xs rounded-sm text-destructive border-destructive/30 hover:bg-destructive/10 dark:border-destructive/40"
                                onClick={() => handleRejectSplice(splice.id)}
                              >
                                <ThumbsDown className="w-3 h-3 mr-1" /> Reject
                              </Button>
                            </div>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}

        {/* Bottom actions for completed review */}
        {isTerminal && (
          <div className="flex gap-3 mt-2">
            <Button variant="outline" onClick={() => setLocation("/feeder/qa-queue")} className="font-mono text-xs rounded-sm">
              Back to Queue
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}
