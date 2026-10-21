
import { useState } from "react";
import { useListSessions, getListSessionsQueryKey } from "@workspace/api-client-react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { format } from "date-fns";
import { Loader2, Search, ChevronRight, Trash2, Download } from "lucide-react";
import { AppLogo } from "@/components/AppLogo";
import { Checkbox } from "@/components/ui/checkbox";
import { useAuth } from "@/context/auth-context";
import { formatSmtSessionCode } from "@/lib/session-code";
import { downloadSessionReports, MAX_BUNDLE_SESSIONS } from "@/lib/sessionReportBundle";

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

  // Session History shows only terminal sessions — completed or cancelled.
  // In-progress sessions live on the Active Sessions board (no duplication).
  // Cancelled sessions are read-only: report only, never resumable.
  const historySessions = filtered.filter(s => String(s.status) === 'completed' || String(s.status) === 'cancelled');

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
  const columnCount = 8 + (canDownloadReports ? 1 : 0) + (canDelete ? 1 : 0);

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

  return (
    <div className="w-full space-y-4 sm:space-y-6 mt-6 sm:mt-8">
      {/* Header - Responsive */}
      <div className="px-4 sm:px-6 lg:px-8 flex flex-col gap-4 sm:gap-6">
        <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b border-border pb-4">
          <div className="flex items-center gap-2 sm:gap-4">
            <AppLogo className="h-10 sm:h-14" />
            <div>
              <h1 className="text-2xl sm:text-3xl font-mono font-bold tracking-tight text-foreground">SESSION HISTORY</h1>
              <p className="text-xs sm:text-sm text-muted-foreground mt-1 font-mono">Past verification runs</p>
            </div>
          </div>
        </div>

        {/* Search - Full Width on Mobile */}
        <div className="relative w-full">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input 
            value={search} 
            onChange={e => setSearch(e.target.value)} 
            placeholder="Search by panel, operator, or BOM..." 
            className="pl-9 w-full bg-background border-border font-mono text-sm rounded-sm"
          />
        </div>

        {/* Filter Controls - Date, Shift, Operator and Status */}
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-6 gap-4">
          {/* Date Filter */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-mono font-bold text-muted-foreground uppercase">Filter by Date</label>
            <Input 
              type="date"
              value={selectedDate} 
              onChange={e => setSelectedDate(e.target.value)} 
              className="bg-background border-border font-mono text-sm rounded-sm"
            />
          </div>

          {/* Shift Filter */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-mono font-bold text-muted-foreground uppercase">Filter by Shift</label>
            <select 
              value={selectedShift} 
              onChange={e => setSelectedShift(e.target.value)}
              className="px-3 py-2 bg-background border border-border text-foreground font-mono text-sm rounded-sm cursor-pointer hover:bg-secondary/50 transition-colors"
            >
              <option value="">All Shifts</option>
              {availableShifts.map(shift => (
                <option key={shift} value={shift}>{shift}</option>
              ))}
            </select>
          </div>

          {/* Operator Filter */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-mono font-bold text-muted-foreground uppercase">Filter by Operator</label>
            <select 
              value={selectedOperator} 
              onChange={e => setSelectedOperator(e.target.value)}
              className="px-3 py-2 bg-background border border-border text-foreground font-mono text-sm rounded-sm cursor-pointer hover:bg-secondary/50 transition-colors"
            >
              <option value="">All Operators</option>
              {availableOperators.map(operator => (
                <option key={operator} value={operator}>{operator}</option>
              ))}
            </select>
          </div>

          {/* Status Filter */}
          <div className="flex flex-col gap-1.5">
            <label className="text-xs font-mono font-bold text-muted-foreground uppercase">Filter by Status</label>
            <select
              value={selectedStatus}
              onChange={e => setSelectedStatus(e.target.value)}
              className="px-3 py-2 bg-background border border-border text-foreground font-mono text-sm rounded-sm cursor-pointer hover:bg-secondary/50 transition-colors"
            >
              <option value="">All Statuses</option>
              <option value="completed">Completed</option>
              <option value="cancelled">Cancelled</option>
            </select>
          </div>

          {/* Clear Filters */}
          <div className="flex flex-col gap-1.5 sm:col-span-2 lg:col-span-2">
            <label className="text-xs font-mono font-bold text-muted-foreground uppercase">Actions</label>
            <Button
              onClick={() => {
                setSearch("");
                setSelectedDate("");
                setSelectedShift("");
                setSelectedOperator("");
                setSelectedStatus("");
              }}
              variant="outline"
              className="rounded-sm font-mono text-sm h-9"
            >
              Clear All Filters
            </Button>
          </div>
        </div>

        {/* Selection bar — tick reports, then download them as one ZIP */}
        {canDownloadReports && (
          <div className="flex flex-col sm:flex-row sm:items-center gap-3 border border-border rounded-sm bg-card px-3 py-2">
            <label className="flex items-center gap-2 font-mono text-xs text-foreground cursor-pointer select-none">
              <Checkbox
                checked={allShownSelected ? true : someShownSelected ? "indeterminate" : false}
                onCheckedChange={toggleAllShown}
                disabled={selectableIds.length === 0 || downloading || deleting}
              />
              SELECT ALL SHOWN ({selectableIds.length})
            </label>

            <Button
              onClick={() => void handleDownloadSelected()}
              disabled={selectedTargets.length === 0 || overLimit || downloading}
              variant="secondary"
              className="rounded-sm font-mono text-xs sm:text-sm h-9"
            >
              {downloading
                ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                : <Download className="w-4 h-4 mr-2" />}
              {downloading && progress
                ? `PREPARING ${progress.done}/${progress.total}`
                : `DOWNLOAD SELECTED${selectedTargets.length > 0 ? ` (${selectedTargets.length})` : ""}`}
            </Button>

            {canDelete && (
              <Button
                onClick={() => void handleDeleteSelected()}
                disabled={selectedTargets.length === 0 || deleting || downloading}
                variant="outline"
                className="rounded-sm font-mono text-xs sm:text-sm h-9 text-red-600 hover:text-red-700 dark:text-red-400"
              >
                {deleting
                  ? <Loader2 className="w-4 h-4 mr-2 animate-spin" />
                  : <Trash2 className="w-4 h-4 mr-2" />}
                DELETE SELECTED{selectedTargets.length > 0 ? ` (${selectedTargets.length})` : ""}
              </Button>
            )}

            {selectedTargets.length > 0 && !downloading && !deleting && (
              <Button
                onClick={() => setSelectedIds(new Set())}
                variant="ghost"
                className="rounded-sm font-mono text-xs sm:text-sm h-9"
              >
                CLEAR
              </Button>
            )}

            <span className="font-mono text-[0.6875rem] text-muted-foreground">
              {selectionNote}
            </span>
          </div>
        )}
      </div>

      {/* Desktop Table View - Hidden on mobile */}
      <div className="hidden lg:block px-4 sm:px-6 lg:px-8 space-y-6">
        {/* Completed & Cancelled Sessions */}
        <div>
          <h2 className="text-lg font-mono font-bold text-foreground mb-4">COMPLETED &amp; CANCELLED</h2>
          <div className="bg-card border border-border rounded-sm overflow-hidden">
            <Table>
              <TableHeader>
                <TableRow className="border-border hover:bg-transparent">
                  {canDownloadReports && <TableHead className="w-10"></TableHead>}
                  <TableHead className="font-mono text-xs sm:text-sm">DATE / TIME</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm">CHANGEOVER ID</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm">PANEL</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm">BOM</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm">OPERATOR</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm">SHIFT</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm">STATUS</TableHead>
                  <TableHead className="font-mono text-xs sm:text-sm text-right">ACTION</TableHead>
                  {canDelete && <TableHead className="w-10"></TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {historySessions.length === 0 ? (
                  <TableRow className="border-border hover:bg-transparent">
                    <TableCell colSpan={columnCount} className="text-center py-8 text-muted-foreground font-mono text-sm">
                      No completed or cancelled sessions found.
                    </TableCell>
                  </TableRow>
                ) : (
                  historySessions.map((session) => (
                    <TableRow key={session.id} className="border-border hover:bg-secondary/50 transition-colors">
                      {canDownloadReports && (
                        <TableCell className="w-10">
                          <Checkbox
                            checked={selectedIds.has(session.id)}
                            onCheckedChange={() => toggleOne(session.id)}
                            aria-label={`Select changeover ${session.changeoverCode}`}
                            disabled={downloading || deleting}
                          />
                        </TableCell>
                      )}
                      <TableCell className="font-mono text-xs sm:text-sm">
                        <div>{format(new Date(session.startTime), "MMM dd, yyyy")}</div>
                        <div className="text-muted-foreground text-xs">{format(new Date(session.startTime), "HH:mm")}</div>
                      </TableCell>
                      <TableCell className="font-mono font-mono text-xs sm:text-sm text-foreground">
                        <span className="inline-block px-2 py-1 rounded-sm bg-slate-100 text-slate-900 dark:bg-slate-800 dark:text-slate-100 text-[0.6875rem] tracking-wide font-semibold">
                          {session.changeoverCode}
                        </span>
                      </TableCell>
                      <TableCell className="font-mono font-bold text-primary text-sm">{session.panelName}</TableCell>
                      <TableCell className="font-mono text-xs sm:text-sm">
                        {session.bomId === 0 ? (
                          <span className="px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 rounded text-amber-800 dark:text-amber-400 text-xs font-bold">FREE SCAN</span>
                        ) : (
                          <span>{renderBomText(session)}</span>
                        )}
                      </TableCell>
                      <TableCell className="font-mono text-xs sm:text-sm">{session.operatorName}</TableCell>
                      <TableCell className="font-mono text-xs sm:text-sm">{session.shiftName || session.shiftDate}</TableCell>
                      <TableCell>
                        <span className={`px-2 py-1 text-xs font-mono font-bold rounded-sm uppercase tracking-wider inline-block ${
                          session.status === 'completed'
                            ? 'bg-success/20 text-success'
                            : 'bg-destructive/20 text-destructive'
                        }`}>
                          {session.status}
                        </span>
                      </TableCell>
                      <TableCell className="text-right">
                        <Button asChild variant="secondary" size="sm" className="rounded-sm font-mono text-xs sm:text-sm">
                          <Link href={`/session/${session.id}/report`}>
                            REPORT
                          </Link>
                        </Button>
                      </TableCell>
                      {canDelete && (
                        <TableCell>
                          <button
                            onClick={() => handleDelete(String(session.id))}
                            className="p-1.5 rounded-sm text-muted-foreground hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/30 transition-colors"
                            title="Delete session"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </TableCell>
                      )}
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </div>
      </div>

      {/* Mobile/Tablet Card View */}
      <div className="lg:hidden px-4 sm:px-6 space-y-6">
        {/* Completed & Cancelled Sessions */}
        <div>
          <h2 className="text-base font-mono font-bold text-foreground mb-3">COMPLETED &amp; CANCELLED</h2>
          {historySessions.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground font-mono text-sm">
              No completed or cancelled sessions found.
            </div>
          ) : (
            <div className="space-y-3">
              {historySessions.map(session => (
                <Link key={session.id} href={`/session/${session.id}/report`}>
                  <div className="bg-card border border-border rounded-lg p-4 hover:bg-secondary/50 transition-colors active:bg-secondary cursor-pointer tap-highlight-transparent">
                    {/* Top Row: Date and Status */}
                    <div className="flex justify-between items-start mb-3 gap-2">
                      <div className="flex items-start gap-3 flex-1">
                        {canDownloadReports && (
                          <div className="pt-0.5">
                            <Checkbox
                              checked={selectedIds.has(session.id)}
                              onCheckedChange={() => toggleOne(session.id)}
                              aria-label={`Select changeover ${session.changeoverCode}`}
                              disabled={downloading || deleting}
                              // The whole card is a <Link>, so the tick has to swallow
                              // the click or it would also open the report.
                              onClick={(e) => { e.preventDefault(); e.stopPropagation(); }}
                            />
                          </div>
                        )}
                        <div className="font-mono text-xs text-muted-foreground">
                          {format(new Date(session.startTime), "MMM dd, yyyy HH:mm")}
                        </div>
                      </div>
                      <span className={`px-2 py-1 text-xs font-mono font-bold rounded-sm uppercase tracking-wider whitespace-nowrap flex-shrink-0 ${
                        session.status === 'completed'
                          ? 'bg-success/20 text-success'
                          : 'bg-destructive/20 text-destructive'
                      }`}>
                        {session.status}
                      </span>
                    </div>

                    <div className="mb-3 grid gap-3 sm:grid-cols-2">
                      <div>
                        <div className="text-xs text-muted-foreground font-mono">CHANGEOVER ID</div>
                        <div className="font-mono font-semibold text-sm truncate">{session.changeoverCode}</div>
                      </div>
                      <div className="text-right">
                        <div className="text-xs text-muted-foreground font-mono">SHIFT</div>
                        <div className="font-mono text-sm truncate">{session.shiftName || session.shiftDate}</div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-3 mb-4">
                      <div>
                        <div className="text-xs text-muted-foreground font-mono">COMPANY</div>
                        <div className="font-mono text-xs truncate">{session.companyName || "—"}</div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground font-mono">CUSTOMER</div>
                        <div className="font-mono text-xs truncate">{session.customerName || "—"}</div>
                      </div>
                    </div>

                    {/* Panel Name - Prominent */}
                    <div className="mb-3">
                      <div className="text-xs text-muted-foreground font-mono">PANEL</div>
                      <div className="font-mono font-bold text-primary text-base truncate">
                        {session.panelName}
                      </div>
                    </div>

                    {/* BOM and Operator - Two Columns */}
                    <div className="grid grid-cols-2 gap-3 mb-4">
                      <div>
                        <div className="text-xs text-muted-foreground font-mono">BOM</div>
                        <div className="font-mono text-xs truncate flex items-center gap-2">
                          {session.bomId === 0 ? (
                            <span className="px-1.5 py-0.5 bg-amber-100 dark:bg-amber-900/30 border border-amber-300 dark:border-amber-700 rounded text-amber-800 dark:text-amber-400 text-xs font-bold">FREE</span>
                          ) : (
                            <span>{renderBomText(session)}</span>
                          )}
                        </div>
                      </div>
                      <div>
                        <div className="text-xs text-muted-foreground font-mono">OPERATOR</div>
                        <div className="font-mono text-xs truncate">
                          {session.operatorName}
                        </div>
                      </div>
                    </div>

                    {/* Action Button - Full Width on Mobile, Icon on Tablet */}
                    <Button 
                      asChild 
                      variant="secondary" 
                      className="w-full rounded-md font-mono text-sm py-2 h-auto flex items-center justify-between"
                    >
                      <div>
                        <span>VIEW REPORT</span>
                        <ChevronRight className="w-4 h-4" />
                      </div>
                    </Button>
                  </div>
                  {canDelete && (
                    <div className="border-t border-border px-4 py-2 flex justify-end">
                      <button
                        onClick={() => handleDelete(String(session.id))}
                        className="flex items-center gap-1.5 text-xs font-mono text-muted-foreground hover:text-red-600 transition-colors"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Delete
                      </button>
                    </div>
                  )}
                </Link>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
