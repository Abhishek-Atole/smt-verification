import { useState } from "react";
import { useListSessions, getListSessionsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "date-fns";
import { Loader2, Search, Trash2, Download } from "lucide-react";
import { Checkbox } from "@/components/ui/checkbox";
import { useAuth } from "@/context/auth-context";
import { formatSmtSessionCode } from "@/lib/session-code";
import { downloadSessionReports, MAX_BUNDLE_SESSIONS } from "@/lib/sessionReportBundle";

const statusPillClass = (status: unknown) => {
  const value = String(status);
  if (value === "completed") return "bg-[#E7F6EC] text-[#16794C]";
  if (value === "incomplete") return "bg-[#FFF4E5] text-[#B8860B]";
  return "bg-[#FEE4E2] text-[#B42318]";
};

export default function SessionHistory() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { data: sessions, isLoading } = useListSessions();
  const [search, setSearch] = useState("");
  const [selectedDate, setSelectedDate] = useState("");
  const [selectedShift, setSelectedShift] = useState("");
  const [selectedOperator, setSelectedOperator] = useState("");
  const [selectedStatus, setSelectedStatus] = useState("");
  // Selection is by session id and deliberately survives filtering: ticking five
  // rows and then searching for a sixth must not silently drop the first five.
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [downloading, setDownloading] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);

  if (isLoading) {
    return <div className="flex-1 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-muted-foreground" /></div>;
  }

  // Defensive check: ensure sessions is an array
  const sessionsArray = Array.isArray(sessions) ? sessions : [];
  const sessionsWithChangeover = sessionsArray.map((session) => ({
    ...session,
    changeoverCode: formatSmtSessionCode(session.startTime, session.id),
  }));

  const canDelete = user?.role === "qa" || user?.role === "supervisor" || user?.role === "admin";
  // The report PDF route is requireRole("qa","supervisor","admin") — the same set
  // as delete. Operators may read the history but cannot export from it.
  const canDownloadReports = user?.role === "qa" || user?.role === "supervisor" || user?.role === "admin";

  const handleDelete = async (id: string) => {
    if (!window.confirm("Delete this session? It will be moved to trash.")) return;
    try {
      const res = await fetch(`/api/sessions/${id}`, { method: "DELETE", credentials: "include" });
      if (!res.ok) throw new Error("Delete failed");
      window.location.reload();
    } catch {
      alert("Failed to delete session.");
    }
  };

  const getRevisionLabel = (session: any) => {
    const raw =
      session?.bomVersion ||
      session?.revisionLabel ||
      session?.bomRevision ||
      session?.revision ||
      "";
    const value = String(raw).trim();
    if (!value) return "";
    return /^rev/i.test(value) ? value : `Rev ${value}`;
  };

  const renderBomText = (session: any) => {
    if (session.bomId === 0) {
      return null;
    }

    const bomText = String(session.bomName || session.bomId || "N/A");
    const revisionText = getRevisionLabel(session);
    return revisionText ? `${bomText} (${revisionText})` : bomText;
  };

  // Get unique shifts and operators for filters
  const availableShifts = [...new Set(sessionsWithChangeover.map((s) => s.shiftName).filter(Boolean))].sort();
  const availableOperators = [...new Set(sessionsWithChangeover.map((s) => s.operatorName).filter(Boolean))].sort();
  
  const filtered = sessionsWithChangeover
    .filter((s) => {
      const searchValue = search.toLowerCase();
      const matchesSearch =
        s.changeoverCode.toLowerCase().includes(searchValue) ||
        s.panelName.toLowerCase().includes(searchValue) ||
        s.operatorName.toLowerCase().includes(searchValue) ||
        s.companyName.toLowerCase().includes(searchValue) ||
        (s.customerName && s.customerName.toLowerCase().includes(searchValue)) ||
        (s.bomName && s.bomName.toLowerCase().includes(searchValue));
      
      const matchesDate = !selectedDate || s.shiftDate === selectedDate;
      const matchesShift = !selectedShift || s.shiftName === selectedShift;
      const matchesOperator = !selectedOperator || s.operatorName === selectedOperator;
      const matchesStatus = !selectedStatus || String(s.status) === selectedStatus;

      return matchesSearch && matchesDate && matchesShift && matchesOperator && matchesStatus;
    })
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  // Session History shows only terminal sessions — completed, cancelled, or incomplete.
  // In-progress sessions live on the Active Sessions board (no duplication).
  // Terminal sessions are read-only: report only, never resumable.
  const historySessions = filtered.filter(s =>
    ['completed', 'cancelled', 'incomplete'].includes(String(s.status))
  );

  // Select-all covers the rows the current filter shows. The selection itself is
  // read back from the unfiltered list, so narrowing a filter after ticking rows
  // never changes what gets downloaded — only what the count says.
  const selectableIds = historySessions.map((s) => s.id);
  const allShownSelected = selectableIds.length > 0 && selectableIds.every((id) => selectedIds.has(id));
  const someShownSelected = selectableIds.some((id) => selectedIds.has(id));
  const selectedTargets = sessionsWithChangeover
    .filter((s) => selectedIds.has(s.id))
    .map((s) => ({ id: s.id, code: s.changeoverCode }));
  const overLimit = selectedTargets.length > MAX_BUNDLE_SESSIONS;
  const columnCount = 8 + (canDownloadReports ? 1 : 0);

  // Select-all stops at the bundle cap, so say so — otherwise "SELECT ALL SHOWN
  // (85)" silently ticking 50 looks like a misfire.
  const selectionNote =
    overLimit
      ? `Bundles cap at ${MAX_BUNDLE_SESSIONS} — ${selectedTargets.length} ticked. Untick to download.`
      : selectedTargets.length >= MAX_BUNDLE_SESSIONS && selectableIds.length > MAX_BUNDLE_SESSIONS
        ? `${MAX_BUNDLE_SESSIONS} is the cap — clear and tick the rest for a second round.`
        : selectedTargets.length > 1
          ? "Saved as one ZIP of PDFs."
          : "";

  const toggleOne = (id: number) =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const toggleAllShown = () =>
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allShownSelected) {
        selectableIds.forEach((id) => next.delete(id));
        return next;
      }
      // Stop at the cap rather than tick 85 rows and then refuse to download.
      for (const id of selectableIds) {
        if (next.size >= MAX_BUNDLE_SESSIONS) break;
        next.add(id);
      }
      return next;
    });

  const handleDownloadSelected = async () => {
    if (selectedTargets.length === 0 || overLimit || downloading) return;
    setDownloading(true);
    setProgress({ done: 0, total: selectedTargets.length });
    try {
      const result = await downloadSessionReports(selectedTargets, (done, total) => setProgress({ done, total }));
      if (result.failures.length > 0) {
        alert(
          `Downloaded ${result.saved} of ${selectedTargets.length}.\n\nThese reports could not be fetched:\n` +
            result.failures.map((f) => `• ${f.code} — ${f.reason}`).join("\n"),
        );
      }
    } catch {
      alert("Failed to build the report download. Please try again.");
    } finally {
      setDownloading(false);
      setProgress(null);
    }
  };

  const handleDeleteSelected = async () => {
    if (selectedTargets.length === 0 || deleting) return;
    const count = selectedTargets.length;
    const confirmed = window.confirm(
      `Delete ${count} session${count === 1 ? "" : "s"}?\n\nThey move to Trash and can be recovered from there.`,
    );
    if (!confirmed) return;

    setDeleting(true);
    try {
      const res = await fetch("/api/sessions/bulk-delete", {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionIds: selectedTargets.map((t) => t.id) }),
      });
      if (!res.ok) throw new Error(`Delete failed (${res.status})`);
      setSelectedIds(new Set());
      await queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
    } catch {
      alert("Failed to delete the selected sessions. Nothing was removed.");
    } finally {
      setDeleting(false);
    }
  };

  const clearFilters = () => {
    setSearch("");
    setSelectedDate("");
    setSelectedShift("");
    setSelectedOperator("");
    setSelectedStatus("");
  };

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Session History</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Past verification runs</p>
      </header>

      <section className="space-y-4 rounded-xl border border-border bg-card p-5 sm:p-6" aria-label="Filters">
        <div>
          <label htmlFor="history-search" className="text-[13px] font-medium text-foreground/80">
            Search
          </label>
          <div className="relative mt-1.5">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground" />
            <Input
              id="history-search"
              type="search"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Search by panel, operator or BOM…"
              className="h-11 pl-9"
            />
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-5 lg:items-end">
          <div>
            <label htmlFor="history-date" className="text-[13px] font-medium text-foreground/80">
              Date
            </label>
            <Input
              id="history-date"
              type="date"
              value={selectedDate}
              onChange={(e) => setSelectedDate(e.target.value)}
              className="mt-1.5 h-11"
            />
          </div>

          <div>
            <label htmlFor="history-shift" className="text-[13px] font-medium text-foreground/80">
              Shift
            </label>
            <select
              id="history-shift"
              value={selectedShift}
              onChange={(e) => setSelectedShift(e.target.value)}
              className="mt-1.5 h-11 w-full cursor-pointer rounded-lg border border-input bg-card px-3 text-sm text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">All Shifts</option>
              {availableShifts.map((shift) => (
                <option key={shift} value={shift}>{shift}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="history-operator" className="text-[13px] font-medium text-foreground/80">
              Operator
            </label>
            <select
              id="history-operator"
              value={selectedOperator}
              onChange={(e) => setSelectedOperator(e.target.value)}
              className="mt-1.5 h-11 w-full cursor-pointer rounded-lg border border-input bg-card px-3 text-sm text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">All Operators</option>
              {availableOperators.map((operator) => (
                <option key={operator} value={operator}>{operator}</option>
              ))}
            </select>
          </div>

          <div>
            <label htmlFor="history-status" className="text-[13px] font-medium text-foreground/80">
              Status
            </label>
            <select
              id="history-status"
              value={selectedStatus}
              onChange={(e) => setSelectedStatus(e.target.value)}
              className="mt-1.5 h-11 w-full cursor-pointer rounded-lg border border-input bg-card px-3 text-sm text-foreground transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <option value="">All Statuses</option>
              <option value="completed">Completed</option>
              <option value="cancelled">Cancelled</option>
              <option value="incomplete">Incomplete</option>
            </select>
          </div>

          <div className="flex items-end">
            <Button variant="outline" className="h-11 w-full" onClick={clearFilters}>
              Clear filters
            </Button>
          </div>
        </div>
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-card" aria-labelledby="history-heading">
        <div className="border-b border-border px-5 py-4">
          <h2 id="history-heading" className="text-lg font-semibold text-foreground">
            Completed, cancelled &amp; incomplete
          </h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            {historySessions.length} session{historySessions.length === 1 ? "" : "s"}
          </p>
        </div>

        {/* Selection bar — tick reports, then download them as one ZIP */}
        {canDownloadReports && (
          <div className="flex flex-wrap items-center gap-3 border-b border-border bg-[#F8FAFC] px-4 py-2.5 dark:bg-muted/30">
            <span className="mr-auto text-[13px] text-muted-foreground">
              <span className="font-semibold text-foreground">{selectedTargets.length}</span> selected
            </span>

            <Button
              onClick={() => void handleDownloadSelected()}
              disabled={selectedTargets.length === 0 || overLimit || downloading}
              variant="outline"
              size="sm"
            >
              {downloading
                ? <Loader2 className="h-4 w-4 animate-spin" />
                : <Download className="h-4 w-4" />}
              {downloading && progress
                ? `Preparing ${progress.done}/${progress.total}`
                : "Download selected"}
            </Button>

            {canDelete && (
              <Button
                onClick={() => void handleDeleteSelected()}
                disabled={selectedTargets.length === 0 || deleting || downloading}
                variant="outline"
                size="sm"
                className="text-destructive hover:bg-destructive/10 hover:text-destructive"
              >
                {deleting
                  ? <Loader2 className="h-4 w-4 animate-spin" />
                  : <Trash2 className="h-4 w-4" />}
                Delete selected
              </Button>
            )}

            {selectedTargets.length > 0 && !downloading && !deleting && (
              <Button
                onClick={() => setSelectedIds(new Set())}
                variant="ghost"
                size="sm"
              >
                Clear
              </Button>
            )}

            {selectionNote && (
              <p className="basis-full text-[11px] text-muted-foreground">{selectionNote}</p>
            )}
          </div>
        )}

        {/* Desktop table */}
        <div className="hidden lg:block">
          <Table>
            <TableHeader>
              <TableRow className="border-border hover:bg-transparent">
                {canDownloadReports && (
                  <TableHead className="w-12">
                    <Checkbox
                      checked={allShownSelected ? true : someShownSelected ? "indeterminate" : false}
                      onCheckedChange={toggleAllShown}
                      aria-label="Select all shown sessions"
                      disabled={selectableIds.length === 0 || downloading || deleting}
                    />
                  </TableHead>
                )}
                <TableHead>Date / time</TableHead>
                <TableHead>Changeover ID</TableHead>
                <TableHead>Panel</TableHead>
                <TableHead>BOM</TableHead>
                <TableHead>Operator</TableHead>
                <TableHead>Shift</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Actions</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {historySessions.length === 0 ? (
                <TableRow className="hover:bg-transparent">
                  <TableCell colSpan={columnCount} className="py-10 text-center text-sm text-muted-foreground">
                    No completed, cancelled, or incomplete sessions found.
                  </TableCell>
                </TableRow>
              ) : (
                historySessions.map((session) => (
                  <TableRow key={session.id}>
                    {canDownloadReports && (
                      <TableCell className="w-12">
                        <Checkbox
                          checked={selectedIds.has(session.id)}
                          onCheckedChange={() => toggleOne(session.id)}
                          aria-label={`Select changeover ${session.changeoverCode}`}
                          disabled={downloading || deleting}
                        />
                      </TableCell>
                    )}
                    <TableCell className="whitespace-nowrap text-sm">
                      <div>{format(new Date(session.startTime), "MMM dd, yyyy")}</div>
                      <div className="font-mono text-xs text-muted-foreground">
                        {format(new Date(session.startTime), "HH:mm")}
                      </div>
                    </TableCell>
                    <TableCell className="whitespace-nowrap font-mono text-[13px] text-foreground">
                      {session.changeoverCode}
                    </TableCell>
                    <TableCell className="text-sm font-semibold text-foreground">
                      {session.panelName}
                    </TableCell>
                    <TableCell className="text-sm">
                      {session.bomId === 0 ? (
                        <Badge variant="secondary" className="bg-[#FFF4E5] text-[#B8860B]">
                          Free scan
                        </Badge>
                      ) : (
                        <span>{renderBomText(session)}</span>
                      )}
                    </TableCell>
                    <TableCell className="text-sm">{session.operatorName}</TableCell>
                    <TableCell className="text-sm">{session.shiftName || session.shiftDate}</TableCell>
                    <TableCell>
                      <Badge variant="secondary" className={statusPillClass(session.status)}>
                        {String(session.status)}
                      </Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <div className="inline-flex items-center gap-1.5">
                        <Button asChild variant="outline" size="sm">
                          <Link href={`/session/${session.id}/report`}>Report</Link>
                        </Button>
                        {canDelete && (
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                            onClick={() => handleDelete(String(session.id))}
                            title="Delete session"
                            aria-label={`Delete session ${session.changeoverCode}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        )}
                      </div>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>

        {/* Mobile / tablet cards */}
        <div className="lg:hidden">
          {historySessions.length === 0 ? (
            <div className="px-4 py-10 text-center text-sm text-muted-foreground">
              No completed, cancelled, or incomplete sessions found.
            </div>
          ) : (
            <div>
              {historySessions.map((session) => (
                <div key={session.id} className="space-y-3 border-b border-border p-4 last:border-b-0">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-start gap-2.5">
                      {canDownloadReports && (
                        <Checkbox
                          checked={selectedIds.has(session.id)}
                          onCheckedChange={() => toggleOne(session.id)}
                          aria-label={`Select changeover ${session.changeoverCode}`}
                          disabled={downloading || deleting}
                        />
                      )}
                      <div>
                        <div className="text-sm font-medium text-foreground">
                          {format(new Date(session.startTime), "MMM dd, yyyy")}
                        </div>
                        <div className="font-mono text-xs text-muted-foreground">
                          {format(new Date(session.startTime), "HH:mm")}
                        </div>
                      </div>
                    </div>
                    <Badge variant="secondary" className={statusPillClass(session.status)}>
                      {String(session.status)}
                    </Badge>
                  </div>

                  <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                    <div className="col-span-2">
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Changeover ID
                      </div>
                      <div className="mt-0.5 break-all font-mono text-[13px] text-foreground">
                        {session.changeoverCode}
                      </div>
                    </div>
                    <div className="col-span-2">
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Panel
                      </div>
                      <div className="mt-0.5 break-words text-sm font-semibold text-foreground">
                        {session.panelName}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        BOM
                      </div>
                      <div className="mt-0.5 break-words text-sm text-foreground">
                        {session.bomId === 0 ? (
                          <Badge variant="secondary" className="bg-[#FFF4E5] text-[#B8860B]">
                            Free scan
                          </Badge>
                        ) : (
                          renderBomText(session)
                        )}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Operator
                      </div>
                      <div className="mt-0.5 break-words text-sm text-foreground">
                        {session.operatorName}
                      </div>
                    </div>
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Shift
                      </div>
                      <div className="mt-0.5 text-sm text-foreground">
                        {session.shiftName || session.shiftDate}
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    <Button asChild variant="outline" size="sm" className="flex-1">
                      <Link href={`/session/${session.id}/report`}>Report</Link>
                    </Button>
                    {canDelete && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                        onClick={() => handleDelete(String(session.id))}
                        title="Delete session"
                        aria-label={`Delete session ${session.changeoverCode}`}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>
    </div>
  );
}
