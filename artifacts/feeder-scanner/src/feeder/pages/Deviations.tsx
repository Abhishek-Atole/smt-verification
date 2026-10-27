import { useCallback, useEffect, useMemo, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Bar, BarChart, CartesianGrid, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Loader2, CheckCircle2, XCircle, Paperclip, Trash2, Search, Info } from "lucide-react";
import { logger } from "@/lib/logger";
import { useAuth } from "@/context/auth-context";

interface PendingDeviation {
  id: string;
  sessionId: number;
  feederNumber: string;
  standardComponent: string | null;
  deviationComponent: string;
  reason: string;
  remarks: string | null;
  referenceNumber: string | null;
  raisedByName: string | null;
  raisedAt: string;
  panelName: string | null;
  lineName: string | null;
  machineName: string | null;
}

// The deviation paperwork — the signed sheet, scanned or photographed. Stored by the API (in the
// database, not a directory), listed here as metadata and fetched by id when opened.
interface Attachment {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  uploadedByName: string | null;
  uploadedAt: string;
}

// A deviation as it appears in the register — the same record, plus the decision. The pending
// queue deliberately shows neither, because there is nothing decided to show yet.
interface HistoryDeviation extends PendingDeviation {
  qaStatus: "pending" | "approved" | "rejected" | string;
  qaApproverName: string | null;
  qaApprovedAt: string | null;
  qaRemarks: string | null;
  qaDetail: string | null;
  includeInReport: boolean;
}

// Decision pills use the same palette as the status pills everywhere else.
const statusClass = (status: string) => {
  const value = String(status);
  if (value === "approved") return "bg-[#E7F6EC] text-[#16794C]";
  if (value === "rejected") return "bg-[#FEE4E2] text-[#B42318]";
  return "bg-[#FFF4E5] text-[#B8860B]";
};

// QA side of the deviation workflow. A deviation is raised per feeder scan when a non-BOM
// component is used; it is recorded rather than blocking the operator, but the changeover
// CANNOT close until every deviation on it is decided. This is where that decision is made.
export default function Deviations() {
  // A supervisor may open this page (read access), but only QA decides — approving a deviation
  // IS the quality gate. The server enforces that; this keeps the screen honest rather than
  // offering buttons that would 403. Attachments stay viewable either way: they are the evidence.
  const { user } = useAuth();
  const canDecide = user?.role === "qa";
  const [deviations, setDeviations] = useState<PendingDeviation[]>([]);
  const [loading, setLoading] = useState(true);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [remarks, setRemarks] = useState<Record<string, string>>({});
  // QA's write-up of the deviation — the record, as opposed to `remarks`, which is the note that
  // rides along with the verdict.
  const [details, setDetails] = useState<Record<string, string>>({});
  // Whether this deviation is printed in the changeover report. True unless QA says otherwise, so
  // an untouched card reports the deviation rather than silently dropping it.
  const [inReport, setInReport] = useState<Record<string, boolean>>({});
  const [attachments, setAttachments] = useState<Record<string, Attachment[]>>({});
  const [error, setError] = useState<string | null>(null);

  // History / register. The Pending tab is the QA work queue and stays exactly as it was —
  // oldest first, unfiltered. This is the other half: what was decided, filterable and
  // searchable, which is what makes a past decision findable again.
  const [tab, setTab] = useState<"pending" | "history" | "insights">("pending");
  const [filters, setFilters] = useState({ from: "", to: "", status: "all", feeder: "", line: "", q: "" });
  const [history, setHistory] = useState<HistoryDeviation[]>([]);
  const [historyTotal, setHistoryTotal] = useState(0);
  const [historyLoading, setHistoryLoading] = useState(false);
  // Bulk decision — tick rows in the pending queue, then decide them together with one shared
  // note. Approving in bulk is confirmed explicitly; it is the quality gate for every row in it.
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkRemarks, setBulkRemarks] = useState("");
  const [bulkBusy, setBulkBusy] = useState(false);

  const runBulk = async (decision: "approved" | "rejected") => {
    const ids = [...selected];
    if (ids.length === 0) return;
    if (
      decision === "approved" &&
      !window.confirm(`Approve ${ids.length} deviation${ids.length === 1 ? "" : "s"}? This records a QA approval for each.`)
    ) {
      return;
    }
    setBulkBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/deviations/bulk-decide", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        body: JSON.stringify({ ids, decision, remarks: bulkRemarks.trim() || undefined }),
      });
      const data = (await res.json().catch(() => null)) as { decided?: number; failed?: number; error?: string } | null;
      if (!res.ok) throw new Error(data?.error ?? "Bulk decision failed");
      // A partial result is the normal case when two QA logins share a queue, so it is reported
      // rather than swallowed — the rows that were not decided are still pending and still visible.
      if (Number(data?.failed ?? 0) > 0) {
        setError(`${data?.decided ?? 0} decided, ${data?.failed} could not be (already decided elsewhere).`);
      }
      setSelected(new Set());
      setBulkRemarks("");
      await load();
    } catch (err) {
      logger.warn("bulk deviation decision failed", err);
      setError(err instanceof Error ? err.message : "Bulk decision failed");
    } finally {
      setBulkBusy(false);
    }
  };

  const loadAttachments = useCallback(async (ids: string[]) => {
    const entries = await Promise.all(
      ids.map(async (id) => {
        try {
          const res = await fetch(`/api/deviations/${id}/attachments`, { credentials: "include" });
          const data = res.ok ? ((await res.json()) as { attachments?: Attachment[] }) : null;
          return [id, data?.attachments ?? []] as const;
        } catch (err) {
          logger.warn("deviation attachments load failed", err);
          return [id, [] as Attachment[]] as const;
        }
      }),
    );
    setAttachments(Object.fromEntries(entries));
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/deviations/pending", { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load deviations");
      const data = (await res.json()) as { deviations?: PendingDeviation[] };
      const list = Array.isArray(data.deviations) ? data.deviations : [];
      setDeviations(list);
      setError(null);
      await loadAttachments(list.map((d) => d.id));
    } catch (err) {
      logger.warn("deviation queue load failed", err);
      setError("Could not load the deviation queue.");
    } finally {
      setLoading(false);
    }
  }, [loadAttachments]);

  useEffect(() => {
    void load();
  }, [load]);

  const loadHistory = useCallback(async () => {
    setHistoryLoading(true);
    try {
      const params = new URLSearchParams();
      params.set("status", filters.status);
      // Only send what is set — an empty `from=` would be parsed as an invalid date.
      for (const key of ["from", "to", "feeder", "line", "q"] as const) {
        const value = filters[key].trim();
        if (value) params.set(key, value);
      }
      const res = await fetch(`/api/deviations?${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to load the deviation register");
      const data = (await res.json()) as { deviations?: HistoryDeviation[]; total?: number };
      const list = Array.isArray(data.deviations) ? data.deviations : [];
      setHistory(list);
      setHistoryTotal(Number(data.total ?? list.length));
      setError(null);
      await loadAttachments(list.map((d) => d.id));
    } catch (err) {
      logger.warn("deviation register load failed", err);
      setError("Could not load the deviation register.");
    } finally {
      setHistoryLoading(false);
    }
  }, [filters, loadAttachments]);

  // Fetch on demand rather than on every keystroke: the register is a lookup, not a live queue.
  // Shared by History and Insights — the charts are derived from the same filtered rows, so there
  // is no second endpoint to keep in step with the filters.
  useEffect(() => {
    if (tab !== "pending") void loadHistory();
  }, [tab, loadHistory]);

  // Aggregated in the browser from rows already fetched. A server aggregate would be a second
  // query with its own filter logic to keep aligned; the register is small by nature.
  const insights = useMemo(() => {
    const tally = (pick: (d: HistoryDeviation) => string) => {
      const counts = new Map<string, number>();
      for (const d of history) {
        const key = pick(d).trim() || "—";
        counts.set(key, (counts.get(key) ?? 0) + 1);
      }
      return [...counts.entries()]
        .map(([name, value]) => ({ name, value }))
        .sort((a, b) => b.value - a.value)
        .slice(0, 10);
    };
    return {
      decisions: ["pending", "approved", "rejected"].map((status) => ({
        name: status,
        value: history.filter((d) => d.qaStatus === status).length,
      })),
      feeders: tally((d) => d.feederNumber),
      parts: tally((d) => d.deviationComponent),
      // Reason is free text, so the axis gets a trimmed copy rather than a wrapped essay.
      reasons: tally((d) => (d.reason.length > 40 ? `${d.reason.slice(0, 40)}…` : d.reason)),
    };
  }, [history]);

  const decide = async (id: string, decision: "approve" | "reject") => {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/deviations/${id}/${decision}`, {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json", "X-Requested-With": "XMLHttpRequest" },
        // The write-up and the report toggle go with the verdict: QA writes them once, at the
        // moment they are deciding, and a separate save would be one more thing to forget.
        body: JSON.stringify({
          remarks: (remarks[id] ?? "").trim() || undefined,
          qaDetail: (details[id] ?? "").trim() || undefined,
          includeInReport: inReport[id] ?? true,
        }),
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? `Failed to ${decision} the deviation`);
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : `Failed to ${decision} the deviation`);
    } finally {
      setBusyId(null);
    }
  };

  // The upload is the file itself as the request body — a photo blows past the JSON body limit,
  // and base64 would inflate it by a third on top of that. The API re-encodes images to WebP.
  const upload = async (id: string, file: File) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/deviations/${id}/attachments`, {
        method: "POST",
        credentials: "include",
        headers: {
          "Content-Type": file.type || "application/octet-stream",
          "X-Filename": file.name,
          "X-Requested-With": "XMLHttpRequest",
        },
        body: file,
      });
      if (!res.ok) {
        const payload = await res.json().catch(() => null);
        throw new Error(payload?.error ?? "Could not attach the file");
      }
      await loadAttachments([id]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not attach the file");
    } finally {
      setBusyId(null);
    }
  };

  const removeAttachment = async (id: string, attachmentId: string) => {
    setBusyId(id);
    setError(null);
    try {
      const res = await fetch(`/api/deviations/${id}/attachments/${attachmentId}`, {
        method: "DELETE",
        credentials: "include",
        headers: { "X-Requested-With": "XMLHttpRequest" },
      });
      if (!res.ok) throw new Error("Could not remove the file");
      await loadAttachments([id]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not remove the file");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      {/* Header */}
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">
          {canDecide ? "Deviation Approvals" : "Deviations"}
        </h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Non-BOM components in use</p>
      </header>

      <p className="flex items-start gap-3 rounded-lg bg-accent px-4 py-3 text-[13px] leading-relaxed text-accent-foreground">
        <Info className="mt-0.5 h-4 w-4 shrink-0" />
        <span>
          A changeover cannot be closed while one of its deviations is awaiting a decision.
          {!canDecide && " This page is read-only — QA makes the decision."}
        </span>
      </p>

      {/* Tabs */}
      <nav className="flex gap-1 overflow-x-auto border-b border-border" aria-label="Deviation views">
        <button
          type="button"
          onClick={() => setTab("pending")}
          aria-current={tab === "pending" ? "page" : undefined}
          className={`flex min-h-11 items-center whitespace-nowrap border-b-2 px-4 text-sm ${
            tab === "pending"
              ? "-mb-px border-primary font-semibold text-primary"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          Awaiting decision{deviations.length > 0 ? ` (${deviations.length})` : ""}
        </button>
        <button
          type="button"
          onClick={() => setTab("history")}
          aria-current={tab === "history" ? "page" : undefined}
          className={`flex min-h-11 items-center whitespace-nowrap border-b-2 px-4 text-sm ${
            tab === "history"
              ? "-mb-px border-primary font-semibold text-primary"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          History
        </button>
        <button
          type="button"
          onClick={() => setTab("insights")}
          aria-current={tab === "insights" ? "page" : undefined}
          className={`flex min-h-11 items-center whitespace-nowrap border-b-2 px-4 text-sm ${
            tab === "insights"
              ? "-mb-px border-primary font-semibold text-primary"
              : "border-transparent text-muted-foreground hover:text-foreground"
          }`}
        >
          Insights
        </button>
      </nav>

      {error && (
        <div role="alert" className="rounded-lg border border-destructive/50 bg-destructive/10 px-3 py-2 text-sm text-destructive">
          {error}
        </div>
      )}

      {tab === "history" && (
        <>
          {/* The register's filter bar. Unlike the queue this is a lookup, so it is applied on
              demand via Apply rather than on every keystroke. */}
          <form
            className="space-y-4 rounded-xl border border-border bg-card p-5"
            onSubmit={(e) => {
              e.preventDefault();
              void loadHistory();
            }}
            aria-label="Filters"
          >
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(190px,100%),1fr))] items-end gap-4">
              <div>
                <Label htmlFor="dev-from" className="text-[13px] font-medium text-foreground/80">From</Label>
                <Input id="dev-from" type="date" className="mt-1.5 h-11" value={filters.from}
                  onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="dev-to" className="text-[13px] font-medium text-foreground/80">To</Label>
                <Input id="dev-to" type="date" className="mt-1.5 h-11" value={filters.to}
                  onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} />
              </div>
              <div>
                <Label className="text-[13px] font-medium text-foreground/80">Decision</Label>
                <Select value={filters.status} onValueChange={(v) => setFilters((f) => ({ ...f, status: v }))}>
                  <SelectTrigger aria-label="Decision" className="mt-1.5 h-11"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">All</SelectItem>
                    <SelectItem value="pending">Pending</SelectItem>
                    <SelectItem value="approved">Approved</SelectItem>
                    <SelectItem value="rejected">Rejected</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="dev-feeder" className="text-[13px] font-medium text-foreground/80">Feeder</Label>
                <Input id="dev-feeder" className="mt-1.5 h-11" placeholder="F01" value={filters.feeder}
                  onChange={(e) => setFilters((f) => ({ ...f, feeder: e.target.value }))} />
              </div>
              <div>
                <Label htmlFor="dev-line" className="text-[13px] font-medium text-foreground/80">Line</Label>
                <Input id="dev-line" className="mt-1.5 h-11" value={filters.line}
                  onChange={(e) => setFilters((f) => ({ ...f, line: e.target.value }))} />
              </div>
            </div>
            <div className="flex gap-2">
              <div className="relative flex-1">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  id="dev-q"
                  type="search"
                  className="h-11 pl-9"
                  placeholder="Component, reason or reference number"
                  value={filters.q}
                  onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))}
                />
              </div>
              <Button type="submit">Apply</Button>
            </div>
          </form>

          <div className="text-xs text-muted-foreground">
            {historyTotal} record{historyTotal === 1 ? "" : "s"}
            {history.length < historyTotal ? ` — showing the first ${history.length}` : ""}
          </div>

          {historyLoading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : history.length === 0 ? (
            <div className="rounded-xl border border-dashed border-input bg-card px-6 py-10 text-center text-sm text-muted-foreground">
              No deviations match these filters.
            </div>
          ) : (
            <div className="space-y-3" aria-label="Deviation records">
              {history.map((d) => (
                <article key={d.id} className="flex flex-col gap-3.5 rounded-xl border border-border bg-card p-5">
                  <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                    <Badge variant="secondary" className={statusClass(d.qaStatus)}>{d.qaStatus}</Badge>
                    <span className="font-semibold text-foreground">#{d.sessionId}</span>
                    <span className="inline-flex items-center rounded-md border border-input px-2 py-0.5 font-mono text-xs text-foreground">
                      feeder {d.feederNumber}
                    </span>
                    {d.panelName && <span className="text-[13px] text-muted-foreground">{d.panelName}</span>}
                    <span className="ml-auto font-mono text-xs text-muted-foreground">{new Date(d.raisedAt).toLocaleString()}</span>
                  </div>
                  <div className="[overflow-wrap:anywhere] rounded-lg border border-border bg-[#F8FAFC] px-3 py-2.5 font-mono text-[13px] leading-relaxed dark:bg-muted/30">
                    <span className="text-muted-foreground">{d.standardComponent || "—"}</span>
                    <span className="mx-1.5 font-semibold text-primary" aria-label="replaced by">→</span>
                    <span className="font-semibold text-foreground">{d.deviationComponent}</span>
                  </div>
                  <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-1.5 text-sm">
                    <dt className="text-muted-foreground">Reason</dt>
                    <dd className="text-foreground">{d.reason}</dd>
                    <dt className="text-muted-foreground">QA detail</dt>
                    <dd className="text-foreground">{d.qaDetail || "—"}</dd>
                    <dt className="text-muted-foreground">QA remarks</dt>
                    <dd className="text-foreground">{d.qaRemarks || "—"}</dd>
                  </dl>
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-muted-foreground">
                    <span>
                      Raised by {d.raisedByName ?? "unknown"}
                      {d.referenceNumber ? ` · ref ${d.referenceNumber}` : ""}
                      {d.qaApproverName ? ` · decided by ${d.qaApproverName}` : ""}
                      {d.qaApprovedAt ? ` on ${new Date(d.qaApprovedAt).toLocaleString()}` : ""}
                      {d.includeInReport ? "" : " · NOT printed in the report"}
                    </span>
                    {attachments[d.id]?.map((file) => (
                      <a
                        key={file.id}
                        href={`/api/deviations/${d.id}/attachments/${file.id}`}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1.5 font-mono text-primary hover:underline"
                      >
                        <Paperclip className="h-3.5 w-3.5" />
                        {file.filename}
                      </a>
                    ))}
                  </div>
                </article>
              ))}
            </div>
          )}
        </>
      )}

      {tab === "insights" && (
        <>
          {/* Same filter bar drives the charts — they aggregate the rows it returned. */}
          <div className="text-xs text-muted-foreground">
            Derived from the {historyTotal} record{historyTotal === 1 ? "" : "s"} currently filtered
            {history.length < historyTotal ? ` (charting the first ${history.length})` : ""}.
            {historyTotal > history.length && " Narrow the filters to chart a smaller set."}
          </div>
          {historyLoading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : history.length === 0 ? (
            <div className="rounded-xl border border-dashed border-input bg-card px-6 py-10 text-center text-sm text-muted-foreground">
              No deviations match these filters.
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              {(
                [
                  ["Decisions", insights.decisions],
                  ["Feeders with the most deviations", insights.feeders],
                  ["Most-substituted components", insights.parts],
                  ["Most common reasons", insights.reasons],
                ] as const
              ).map(([title, data]) => (
                <section key={title} className="rounded-xl border border-border bg-card p-5">
                  <h2 className="text-lg font-semibold text-foreground">{title}</h2>
                  <div className="mt-4 h-60">
                    {data.length === 0 ? (
                      <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                        Nothing to show.
                      </div>
                    ) : (
                      <ResponsiveContainer width="100%" height="100%">
                        <BarChart data={data as { name: string; value: number }[]} layout="vertical">
                          <CartesianGrid strokeDasharray="3 3" horizontal={false} stroke="hsl(var(--border))" />
                          <XAxis type="number" allowDecimals={false} tick={{ fontSize: 12 }} />
                          <YAxis type="category" dataKey="name" width={140} tick={{ fontSize: 11 }} />
                          <Tooltip />
                          <Bar dataKey="value" name="Deviations" fill="hsl(var(--primary))" radius={[0, 4, 4, 0]} />
                        </BarChart>
                      </ResponsiveContainer>
                    )}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}

      {tab === "pending" && (
        <>
          {loading ? (
            <div className="flex justify-center py-10">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : deviations.length === 0 ? (
            <div className="rounded-xl border border-dashed border-input bg-card px-6 py-10 text-center text-sm text-muted-foreground">
              Nothing awaiting approval.
            </div>
          ) : (
            <div className="space-y-3" aria-label="Deviations awaiting decision">
              {canDecide && selected.size > 0 && (
                <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-[#F8FAFC] px-4 py-2.5 dark:bg-muted/30">
                  <span className="mr-auto text-[13px] text-muted-foreground">
                    <span className="font-semibold text-foreground">{selected.size}</span> selected
                  </span>
                  <Input
                    className="h-9 max-w-64 grow"
                    placeholder="Shared note (optional)"
                    value={bulkRemarks}
                    onChange={(e) => setBulkRemarks(e.target.value)}
                    disabled={bulkBusy}
                  />
                  <Button
                    size="sm"
                    disabled={bulkBusy}
                    onClick={() => void runBulk("approved")}
                  >
                    {bulkBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                    Approve selected
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bulkBusy}
                    onClick={() => void runBulk("rejected")}
                  >
                    Reject selected
                  </Button>
                  <Button variant="ghost" size="sm" disabled={bulkBusy} onClick={() => setSelected(new Set())}>
                    Clear
                  </Button>
                </div>
              )}
              {canDecide && selected.size === 0 && deviations.length > 1 && (
                <button
                  type="button"
                  className="text-xs font-semibold text-muted-foreground underline hover:text-foreground"
                  onClick={() => setSelected(new Set(deviations.map((d) => d.id)))}
                >
                  Select all {deviations.length}
                </button>
              )}
              {deviations.map((d) => (
                <article key={d.id} className="flex flex-col gap-3.5 rounded-xl border border-border bg-card p-5">
                  <div className="flex flex-wrap items-center gap-2 sm:gap-3">
                    {canDecide && (
                      <Checkbox
                        checked={selected.has(d.id)}
                        onCheckedChange={(checked) =>
                          setSelected((prev) => {
                            const next = new Set(prev);
                            if (checked === true) next.add(d.id);
                            else next.delete(d.id);
                            return next;
                          })
                        }
                        aria-label={`Select deviation for changeover ${d.sessionId}`}
                      />
                    )}
                    <Badge variant="secondary" className={statusClass("pending")}>pending</Badge>
                    <span className="font-semibold text-foreground">#{d.sessionId}</span>
                    <span className="inline-flex items-center rounded-md border border-input px-2 py-0.5 font-mono text-xs text-foreground">
                      feeder {d.feederNumber}
                    </span>
                    {d.panelName && <span className="text-[13px] text-muted-foreground">{d.panelName}</span>}
                    {d.lineName && <span className="text-[13px] text-muted-foreground">· {d.lineName}</span>}
                    {d.machineName && <span className="text-[13px] text-muted-foreground">· {d.machineName}</span>}
                    <span className="ml-auto font-mono text-xs text-muted-foreground">{new Date(d.raisedAt).toLocaleString()}</span>
                  </div>

                  <div className="[overflow-wrap:anywhere] rounded-lg border border-border bg-[#F8FAFC] px-3 py-2.5 font-mono text-[13px] leading-relaxed dark:bg-muted/30">
                    <span className="text-muted-foreground">{d.standardComponent || "—"}</span>
                    <span className="mx-1.5 font-semibold text-primary" aria-label="replaced by">→</span>
                    <span className="font-semibold text-foreground">{d.deviationComponent}</span>
                  </div>

                  <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-5 gap-y-1.5 text-sm">
                    <dt className="text-muted-foreground">Reason</dt>
                    <dd className="text-foreground">{d.reason}</dd>
                    {d.remarks && (
                      <>
                        <dt className="text-muted-foreground">Remarks</dt>
                        <dd className="text-foreground">{d.remarks}</dd>
                      </>
                    )}
                  </dl>
                  <div className="text-xs text-muted-foreground">
                    Raised by {d.raisedByName ?? "unknown"}
                    {d.referenceNumber ? ` · ref ${d.referenceNumber}` : ""}
                  </div>

                  {canDecide && (
                    <div className="space-y-3">
                      <div>
                        <Label htmlFor={`remarks-${d.id}`} className="text-[13px] font-medium text-foreground/80">
                          QA remarks (optional — kept with the record either way)
                        </Label>
                        <Input
                          id={`remarks-${d.id}`}
                          className="mt-1.5"
                          value={remarks[d.id] ?? ""}
                          onChange={(e) => setRemarks((prev) => ({ ...prev, [d.id]: e.target.value }))}
                          placeholder="Why this was accepted or refused"
                          disabled={busyId === d.id}
                        />
                      </div>
                      <div>
                        <Label htmlFor={`detail-${d.id}`} className="text-[13px] font-medium text-foreground/80">
                          QA detail — the nature of the deviation and what actually changed
                        </Label>
                        <Textarea
                          id={`detail-${d.id}`}
                          className="mt-1.5"
                          value={details[d.id] ?? ""}
                          onChange={(e) => setDetails((prev) => ({ ...prev, [d.id]: e.target.value }))}
                          placeholder="Optional. Printed in the changeover report, and kept on the record."
                          rows={2}
                          disabled={busyId === d.id}
                        />
                      </div>
                    </div>
                  )}

                  {/* The signed deviation sheet. Attach before deciding — once the changeover is
                      signed off this queue no longer shows it. */}
                  <div className="space-y-1.5">
                    <Label className="text-[13px] font-medium text-foreground/80">
                      Signed copy (optional — photo or scan, up to 8 MB)
                    </Label>
                    {attachments[d.id]?.map((file) => (
                      <div key={file.id} className="flex items-center gap-2 text-xs">
                        <Paperclip className="h-3 w-3 shrink-0 text-muted-foreground" />
                        <a
                          href={`/api/deviations/${d.id}/attachments/${file.id}`}
                          target="_blank"
                          rel="noreferrer"
                          className="truncate font-mono text-primary underline"
                        >
                          {file.filename}
                        </a>
                        <span className="shrink-0 text-muted-foreground">
                          {Math.max(1, Math.round(file.sizeBytes / 1024))} KB
                        </span>
                        {canDecide && (
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-6 px-1 text-destructive"
                            title="Remove this file"
                            disabled={busyId === d.id}
                            onClick={() => void removeAttachment(d.id, file.id)}
                          >
                            <Trash2 className="h-3 w-3" />
                          </Button>
                        )}
                      </div>
                    ))}
                    {canDecide && (
                      <Input
                        type="file"
                        accept="image/*,application/pdf"
                        className="text-xs"
                        disabled={busyId === d.id}
                        onChange={(e) => {
                          const file = e.target.files?.[0];
                          // Cleared so picking the same file again still fires a change event.
                          e.target.value = "";
                          if (file) void upload(d.id, file);
                        }}
                      />
                    )}
                  </div>

                  {canDecide ? (
                    <div className="space-y-3">
                      <label className="flex items-center gap-2 text-xs">
                        <Checkbox
                          checked={inReport[d.id] ?? true}
                          onCheckedChange={(checked) => setInReport((prev) => ({ ...prev, [d.id]: checked === true }))}
                          disabled={busyId === d.id}
                        />
                        Print this deviation in the changeover report
                      </label>

                      <div className="flex flex-wrap gap-2">
                        <Button
                          size="sm"
                          onClick={() => void decide(d.id, "approve")}
                          disabled={busyId === d.id}
                        >
                          {busyId === d.id ? (
                            <Loader2 className="h-4 w-4 animate-spin" />
                          ) : (
                            <CheckCircle2 className="h-4 w-4" />
                          )}
                          Approve
                        </Button>
                        <Button
                          variant="outline"
                          size="sm"
                          onClick={() => void decide(d.id, "reject")}
                          disabled={busyId === d.id}
                        >
                          <XCircle className="h-4 w-4" />
                          Reject
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <div className="rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                      Awaiting a QA decision. QA also decides whether it prints in the changeover report.
                    </div>
                  )}
                </article>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
