
import { useListSessions, useListBoms, getListSessionsQueryKey } from "@workspace/api-client-react";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { StatusBadge } from "@/feeder/pages/ActiveSessions";
import { isSessionInFlight } from "@/lib/session-status";
import { HandoverAcceptDialog, type PendingHandover } from "@/components/HandoverAcceptDialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Play, Loader2, BarChart3, Trash2 } from "lucide-react";
import { useAuth } from "@/context/auth-context";
import { useState, useEffect } from "react";
import { useQueryClient, useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { appConfig } from "@/lib/appConfig";

export default function Dashboard() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { data: sessions, isLoading: sessionsLoading } = useListSessions();

  const deleteSessionMutation = useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) =>
      api.delete(`/api/sessions/${sessionId}`),
  });
  const { data: boms, isLoading: bomsLoading } = useListBoms();

  const [deletingSessionId, setDeletingSessionId] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  // Module 4: pending handovers now come from the live session model
  // (changeover_operators joined to sessions), so id/sessionId are integers —
  // they used to be the dead changeover_sessions text ids.
  const [pendingHandovers, setPendingHandovers] = useState<Array<{
    id: number;
    sessionId: number;
    fromOperatorName: string | null;
    initiatedAt: string;
    notes: string | null;
    // What the outgoing shift produced — context for the person being asked to continue it.
    productionQty: number | null;
  }>>([]);
  // Which handover the accept dialog is open for. The form itself lives in
  // HandoverAcceptDialog, shared with the login popup (spec 4.4) so the supervisor/QA rule cannot
  // drift between the two places a handover can be accepted from.
  const [acceptTarget, setAcceptTarget] = useState<PendingHandover | null>(null);

  const rejectHandover = async (handoverId: number, sessionId: number) => {
    try {
      const res = await fetch(`/api/verification/handover/${sessionId}/reject`, {
        method: "POST",
        credentials: "include",
      });
      if (res.ok) {
        setPendingHandovers((prev) => prev.filter((h) => h.id !== handoverId));
      }
    } catch {
      // Silently fail
    }
  };

  useEffect(() => {
    if (!deletingSessionId || !deleteSessionMutation.isPending) {
      setElapsedMs(0);
      return;
    }

    const startTime = Date.now();
    let frameId: number;

    const updateElapsed = () => {
      const elapsed = Date.now() - startTime;
      setElapsedMs(elapsed);
      frameId = requestAnimationFrame(updateElapsed);
    };

    frameId = requestAnimationFrame(updateElapsed);
    return () => cancelAnimationFrame(frameId);
  }, [deletingSessionId, deleteSessionMutation.isPending]);

  useEffect(() => {
    const fetchPendingHandovers = async () => {
      try {
        const res = await fetch("/api/verification/handover/pending", {
          credentials: "include",
        });
        if (res.ok) {
          const data = await res.json();
          setPendingHandovers(data.handovers ?? []);
        }
      } catch {
        setPendingHandovers([]);
      }
    };
    fetchPendingHandovers();
    const interval = setInterval(fetchPendingHandovers, 30000);
    return () => clearInterval(interval);
  }, []);

  const handleDeleteSession = async (sessionId: number) => {
    const confirmed = window.confirm("Are you sure you want to delete this session? This action cannot be undone.");
    if (!confirmed) {
      return;
    }

    // Show loading immediately
    setDeletingSessionId(sessionId);

    deleteSessionMutation.mutate(
      { sessionId },
      {
        onSuccess: () => {
          setDeletingSessionId(null);
          // Invalidate sessions query to refetch
          queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
        },
        onError: (error: any) => {
          setDeletingSessionId(null);
          const errorMsg = error?.response?.data?.error || error?.data?.error || error?.message || "Unknown error";
          alert(`Failed to delete session: ${errorMsg}`);
        },
      }
    );
  };

  // Show loading screen only if sessions or boms are loading
  if (sessionsLoading || bomsLoading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  // Delete loading overlay
  const DeleteLoadingOverlay = () => {
    if (!deletingSessionId || !deleteSessionMutation.isPending) return null;
    return (
      <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 pointer-events-auto animate-in fade-in duration-300">
        <div className="bg-background rounded-xl shadow-2xl p-8 flex flex-col items-center gap-4 border border-primary/30">
          <Loader2 className="w-12 h-12 animate-spin text-primary" />
          <p className="text-base font-semibold text-foreground">Deleting session...</p>
          <p className="text-xs text-muted-foreground">Please wait</p>
          <p className="text-xs text-primary/70 font-mono">{elapsedMs}ms</p>
        </div>
      </div>
    );
  };

  // Defensive check: ensure sessions is an array
  const sessionsArray = Array.isArray(sessions) ? sessions : [];
  const bomsArray = Array.isArray(boms) ? boms : [];

  // "Active" mirrors the /feeder/sessions/active board — every status the
  // changeover flow can still move through (splicing, pending QA, …) counts,
  // only terminal ones drop off. See lib/session-status.ts.
  const activeSessions = sessionsArray.filter(s => isSessionInFlight(s.status));
  const completedSessions = sessionsArray.filter(s => s.status === "completed");
  const totalBoms = bomsArray.length;

  // The sample's empty state — a play icon and a nudge to start.
  const ActiveEmptyState = () => (
    <div className="flex flex-col items-center gap-1.5 rounded-xl border border-dashed border-input bg-card px-6 py-9 text-center">
      <Play className="h-7 w-7 text-muted-foreground/70" aria-hidden />
      <p className="mt-1 text-[15px] font-medium text-foreground/80">No active sessions</p>
      <p className="text-[13px] text-muted-foreground">Start a new session to begin verification.</p>
    </div>
  );

  // OPERATOR VIEW
  if (user?.role === "operator") {
    return (
      <>
        <div className="mx-auto w-full max-w-[1440px] space-y-6 p-4 sm:p-6 lg:p-8">
          <header className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h1 className="text-2xl font-semibold tracking-tight text-foreground">Dashboard</h1>
              <p className="mt-0.5 text-[13px] text-muted-foreground">Start a new session or resume an active one</p>
            </div>
            <Button asChild data-testid="btn-start-session">
              <Link href="/session/new">
                <Play className="h-4 w-4" />
                Start new session
              </Link>
            </Button>
          </header>

          {/* Pending shift handovers — accept to continue the outgoing operator's session */}
          {pendingHandovers.length > 0 && (
            <section className="space-y-3" aria-label="Pending shift handovers">
              <div className="flex items-start gap-3 rounded-lg bg-[#FFF4E5] px-4 py-3 text-[13px] text-[#B8860B] dark:bg-[#FFF4E5]/10 dark:text-[#F1B25B]">
                <p>
                  ⏳ Pending shift handover{pendingHandovers.length > 1 ? "s" : ""} —{" "}
                  {pendingHandovers.length === 1
                    ? "a session has been handed over to you. Accept or reject to continue."
                    : `${pendingHandovers.length} sessions have been handed over to you.`}
                </p>
              </div>
              {pendingHandovers.map((ho) => (
                <div key={ho.id} className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-[#F8FAFC] px-4 py-3 dark:bg-muted/30">
                  <div className="flex-1 min-w-0">
                    <p className="text-sm font-semibold text-foreground">
                      Changeover #{ho.sessionId}
                    </p>
                    <p className="text-[13px] text-muted-foreground">
                      From: {ho.fromOperatorName ?? "Unknown"} &middot;{" "}
                      {new Date(ho.initiatedAt).toLocaleString()}
                    </p>
                    {ho.productionQty != null && (
                      <p className="text-[13px] text-muted-foreground">
                        Production this shift: <span className="font-semibold text-foreground">{ho.productionQty}</span>
                      </p>
                    )}
                    {ho.notes && (
                      <p className="mt-1 text-[13px] italic text-muted-foreground">{ho.notes}</p>
                    )}
                  </div>
                  <div className="flex gap-2">
                    <Button size="sm" onClick={() => setAcceptTarget(ho)}>
                      Accept
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => rejectHandover(ho.id, ho.sessionId)}>
                      Reject
                    </Button>
                  </div>
                </div>
              ))}
            </section>
          )}

          {/* Spec 4.5 — the accept form, shared with the login popup (4.4). */}
          <HandoverAcceptDialog
            handover={acceptTarget}
            onOpenChange={(open) => {
              if (!open) setAcceptTarget(null);
            }}
            onAccepted={(h) => setPendingHandovers((prev) => prev.filter((x) => x.id !== h.id))}
          />

          <section className="space-y-4" aria-labelledby="op-active-h">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 id="op-active-h" className="text-lg font-semibold text-foreground">Active Sessions</h2>
                <p className="mt-0.5 text-[13px] text-muted-foreground">Currently running verification sessions</p>
              </div>
              {activeSessions.length > 5 && (
                <Link href="/feeder/sessions/active" className="text-sm font-medium text-primary hover:underline">
                  {`View all ${activeSessions.length}`}
                </Link>
              )}
            </div>
            {activeSessions.length === 0 ? (
              <ActiveEmptyState />
            ) : (
              <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
                {activeSessions.slice(0, 5).map(session => (
                  <article key={session.id} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5">
                    <div className="flex items-start justify-between gap-2">
                      <h3 className="truncate text-base font-semibold text-foreground" title={session.panelName}>
                        {session.panelName}
                      </h3>
                      <StatusBadge status={session.status} />
                    </div>
                    <p className="text-[13px] text-muted-foreground">{session.shiftName}</p>
                    <p className="text-[13px] text-muted-foreground">
                      BOM: <span className="text-foreground">{session.bomName || session.bomId}</span>
                    </p>
                    <div className="mt-auto">
                      <Button asChild className="w-full" data-testid={`btn-resume-session-${session.id}`}>
                        <Link href={`/session/${session.id}`}>Resume</Link>
                      </Button>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>

          {/* RECENTLY COMPLETED — the operator's last 4.
              Read-only by design: operators have no delete anywhere on this
              dashboard, and the list is already scoped server-side to sessions
              this operator accepted (routes/sessions.ts:994). */}
          <section className="space-y-4" aria-labelledby="op-recent-h">
            <div className="flex flex-wrap items-end justify-between gap-3">
              <div>
                <h2 id="op-recent-h" className="text-lg font-semibold text-foreground">Recently Completed</h2>
                <p className="mt-0.5 text-[13px] text-muted-foreground">Your last 4 completed sessions</p>
              </div>
              {completedSessions.length > 4 && (
                <Link href="/feeder/sessions/history" className="text-sm font-medium text-primary hover:underline">
                  {`View all ${completedSessions.length}`}
                </Link>
              )}
            </div>
            {completedSessions.length === 0 ? (
              <p className="text-sm text-muted-foreground">No completed sessions yet.</p>
            ) : (
              <div className="overflow-hidden rounded-xl border border-border bg-card">
                <div className="overflow-x-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Session</TableHead>
                        <TableHead>BOM</TableHead>
                        <TableHead>Date</TableHead>
                        <TableHead className="text-right">Actions</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {completedSessions.slice(0, 4).map(session => (
                        <TableRow key={session.id}>
                          <TableCell className="max-w-[280px] text-sm font-semibold text-foreground">
                            <span className="block break-words">{session.panelName}</span>
                          </TableCell>
                          <TableCell className="text-sm">{session.bomName || "—"}</TableCell>
                          <TableCell className="whitespace-nowrap font-mono text-[13px] text-muted-foreground">
                            {new Date(session.createdAt).toLocaleDateString()}
                          </TableCell>
                          <TableCell className="text-right">
                            <Button asChild variant="outline" size="sm">
                              <Link href={`/session/${session.id}/report`}>View report</Link>
                            </Button>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            )}
          </section>
        </div>
        <DeleteLoadingOverlay />
      </>
    );
  }

  // ENGINEER VIEW (Default)
  return (
    <>
      <div className="mx-auto w-full max-w-[1440px] space-y-6 p-4 sm:p-6 lg:p-8">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight text-foreground">Dashboard</h1>
            <p className="mt-0.5 text-[13px] text-muted-foreground">{appConfig.systemTitle}</p>
          </div>
          <div className="flex gap-2">
            <Button asChild variant="outline">
              <Link href="/analytics">
                <BarChart3 className="h-4 w-4" /> Analytics
              </Link>
            </Button>
            <Button asChild data-testid="btn-start-session">
              <Link href="/session/new">New Session</Link>
            </Button>
          </div>
        </header>

        {/* Summary */}
        <section className="flex flex-wrap gap-5" aria-label="Summary">
          <KpiLg
            label="Active sessions"
            value={activeSessions.length}
            href="/feeder/sessions/active"
            linkLabel="View"
          />
          <KpiLg
            label="Completed sessions"
            value={completedSessions.length}
            tone="success"
            href="/feeder/sessions/history"
            linkLabel="History"
          />
          <KpiLg
            label="BOMs configured"
            value={totalBoms}
            tone="accent"
            href="/bom"
            linkLabel="Manage"
          />
        </section>

        <section className="space-y-4" aria-labelledby="dash-active-h">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 id="dash-active-h" className="text-lg font-semibold text-foreground">Active Sessions</h2>
              <p className="mt-0.5 text-[13px] text-muted-foreground">Currently running verification sessions</p>
            </div>
            {activeSessions.length > 5 && (
              <Link href="/feeder/sessions/active" className="text-sm font-medium text-primary hover:underline">
                {`View all ${activeSessions.length}`}
              </Link>
            )}
          </div>
          {activeSessions.length === 0 ? (
            <ActiveEmptyState />
          ) : (
            <div className="grid grid-cols-1 gap-5 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4">
              {activeSessions.slice(0, 5).map(session => (
                <article key={session.id} className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5">
                  <div className="flex items-start justify-between gap-2">
                    <h3 className="truncate text-base font-semibold text-foreground" title={session.panelName}>
                      {session.panelName}
                    </h3>
                    <StatusBadge status={session.status} />
                  </div>
                  <p className="text-[13px] text-muted-foreground">{session.shiftName} - {session.operatorName}</p>
                  <p className="text-[13px] text-muted-foreground">
                    BOM: <span className="text-foreground">{session.bomName || session.bomId}</span>
                  </p>
                  <div className="mt-auto flex gap-2">
                    <Button asChild size="sm" className="flex-1" data-testid={`btn-resume-session-${session.id}`}>
                      <Link href={`/session/${session.id}`}>Resume</Link>
                    </Button>
                    {/* Operators are view-only on completed sessions. Deleting a
                        completed session destroys verification history, so it
                        stays with the roles that own that history. */}
                    <Button
                      variant="destructive"
                      size="sm"
                      disabled={deleteSessionMutation.isPending && deletingSessionId === session.id}
                      onClick={() => void handleDeleteSession(session.id)}
                      aria-label={`Delete session ${session.panelName}`}
                    >
                      {deleteSessionMutation.isPending && deletingSessionId === session.id ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <Trash2 className="h-3.5 w-3.5" />
                      )}
                      Delete
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          )}
        </section>

        <section className="space-y-4" aria-labelledby="dash-recent-h">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <h2 id="dash-recent-h" className="text-lg font-semibold text-foreground">Recently Completed</h2>
              <p className="mt-0.5 text-[13px] text-muted-foreground">Latest verification session results</p>
            </div>
            {completedSessions.length > 4 && (
              <Link href="/feeder/sessions/history" className="text-sm font-medium text-primary hover:underline">
                {`View all ${completedSessions.length}`}
              </Link>
            )}
          </div>
          {completedSessions.length === 0 ? (
            <p className="text-sm text-muted-foreground">No completed sessions.</p>
          ) : (
            <div className="overflow-hidden rounded-xl border border-border bg-card">
              <div className="overflow-x-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>Session</TableHead>
                      <TableHead>BOM</TableHead>
                      <TableHead>Date</TableHead>
                      <TableHead className="text-right">Actions</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {completedSessions.slice(0, 4).map(session => (
                      <TableRow key={session.id}>
                        <TableCell className="max-w-[280px] text-sm font-semibold text-foreground">
                          <span className="block break-words">{session.panelName}</span>
                        </TableCell>
                        <TableCell className="text-sm">{session.bomName || "—"}</TableCell>
                        <TableCell className="whitespace-nowrap font-mono text-[13px] text-muted-foreground">
                          {new Date(session.createdAt).toLocaleDateString()}
                        </TableCell>
                        <TableCell className="text-right">
                          <div className="inline-flex justify-end gap-1.5">
                            {(user?.role === "qa" || user?.role === "supervisor") && (
                              <Button asChild variant="outline" size="sm">
                                <Link href={`/session/${session.id}/report`}>View report</Link>
                              </Button>
                            )}
                            <Button
                              variant="destructive"
                              size="sm"
                              disabled={deleteSessionMutation.isPending && deletingSessionId === session.id}
                              onClick={() => void handleDeleteSession(session.id)}
                              aria-label={`Delete session ${session.panelName}`}
                            >
                              {deleteSessionMutation.isPending && deletingSessionId === session.id ? (
                                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              ) : (
                                <Trash2 className="h-3.5 w-3.5" />
                              )}
                              Delete
                            </Button>
                          </div>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </section>
      </div>
      <DeleteLoadingOverlay />
    </>
  );
}

function KpiLg({
  label,
  value,
  href,
  linkLabel,
  tone,
}: {
  label: string;
  value: string | number;
  href?: string;
  linkLabel?: string;
  tone?: "success" | "accent";
}) {
  const toneClass = tone === "success" ? "text-success" : tone === "accent" ? "text-primary" : "text-foreground";
  return (
    <div className="min-w-0 flex-1 basis-[240px] rounded-xl border border-border bg-card px-6 py-5">
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">{label}</div>
      <div className="mt-2 flex items-center gap-3">
        <div className={`font-mono text-[clamp(32px,4vw,40px)] font-medium leading-none tracking-tight ${toneClass}`}>
          {value}
        </div>
        {href && linkLabel && (
          <Link href={href} className="text-sm font-medium text-primary hover:underline">
            {linkLabel}
          </Link>
        )}
      </div>
    </div>
  );
}
