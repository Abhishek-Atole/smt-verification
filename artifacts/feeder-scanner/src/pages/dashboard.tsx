
import { useListSessions, useListBoms, useGetAnalyticsOverview, getGetAnalyticsOverviewQueryKey, getListSessionsQueryKey } from "@workspace/api-client-react";
import { Link } from "wouter";
import { Card, CardHeader, CardTitle, CardContent } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { HandoverAcceptDialog, type PendingHandover } from "@/components/HandoverAcceptDialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Play, Boxes, Loader2, BarChart3, Clock, Trash2, Activity, Target, Timer, GitBranch } from "lucide-react";
import { useAuth } from "@/context/auth-context";
import { useState, useEffect, useMemo } from "react";
import { useQueryClient, useQuery, useMutation } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { AppLogo } from "@/components/AppLogo";
import { appConfig } from "@/lib/appConfig";
import { XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, AreaChart, Area } from "recharts";

export default function Dashboard() {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { data: sessions, isLoading: sessionsLoading, refetch: refetchSessions } = useListSessions();
  
  // ALTERNATIVE APPROACH: Try using mutation-level callbacks instead
  // Uncomment this entire section and comment out the handleDeleteSession function below
  // if call-level callbacks don't work
  /*
  const deleteSessionMutation = useDeleteSession({
        setDeletingSessionId(null);
        queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
        alert("Session deleted successfully");
      },
      onError: (error: any) => {
        setDeletingSessionId(null);
        const errorMsg = error?.data?.error || error?.message || "Unknown error";
        alert(`Failed to delete session: ${errorMsg}`);
      }
    }
  });
  
  const handleDeleteSession = (sessionId: number) => {
    const confirmed = window.confirm("Are you sure you want to delete this session? This action cannot be undone.");
    if (!confirmed) return;
    setDeletingSessionId(sessionId);
    deleteSessionMutation.mutate({ sessionId });
  };
  */

  // PRIMARY APPROACH: Using call-level callbacks
  const deleteSessionMutation = useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) =>
      api.delete(`/api/sessions/${sessionId}`),
  });
  const { data: boms, isLoading: bomsLoading } = useListBoms();
  const { data: overview, isLoading: overviewLoading, isError: overviewError } = useGetAnalyticsOverview({
    query: { 
      queryKey: getGetAnalyticsOverviewQueryKey(),
      enabled: user?.role === "qa" || user?.role === "supervisor",
      retry: 1
    }
  });

  const [deletingSessionId, setDeletingSessionId] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [showTrashBin, setShowTrashBin] = useState(false);
  const [showAllAdminControls, setShowAllAdminControls] = useState(false);
  const [recoveringSessionId, setRecoveringSessionId] = useState<number | null>(null);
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
  const [activeTab, setActiveTab] = useState("verification");

  const API_BASE = import.meta.env.VITE_API_BASE_URL || "";

  // Industrial palette for charts
  const PALETTE = {
    slate900: "#0F172A", slate800: "#1E293B", slate700: "#334155", slate600: "#475569",
    slate500: "#64748B", slate400: "#94A3B8", slate300: "#CBD5E1", slate200: "#E2E8F0",
    slate100: "#F1F5F9", slate50: "#F8FAFC", white: "#FFFFFF",
    amber700: "#B45309", amber50: "#FFFBEB",
    emerald700: "#047857", emerald50: "#ECFDF5",
    ruby700: "#B91C1C", ruby50: "#FEF2F2",
    indigo700: "#4338CA", indigo50: "#EEF2FF",
  };

  // Splice stats for hero KPIs
  const { data: spliceStats } = useQuery({
    queryKey: ["dashboard-splice-stats"],
    queryFn: async () => {
      const res = await fetch(`${API_BASE}/api/dashboard/splice-stats`, { credentials: "include" });
      if (!res.ok) return null;
      return res.json() as Promise<{
        total: number; last7d: number; last30d: number; avgDurationSeconds: number;
        byMatchField: Array<{ field: string; count: number }>;
        dailyTrend: Array<{ day: string; count: number }>;
      }>;
    },
    refetchInterval: 30000,
  });

  // Trash bin hooks
  const deletedSessionsQueryKey = ["deleted-sessions"] as const;
  const { data: deletedSessions, isLoading: deletedSessionsLoading, refetch: refetchDeletedSessions } = useQuery({
    queryKey: deletedSessionsQueryKey,
    queryFn: async () => {
      const response = await api.get("/api/sessions/deleted");
      return response.data;
    },
    enabled: showTrashBin,
  });
  
  // Fetch comprehensive trash items (all data types)
  const { data: trashItems, isLoading: trashItemsLoading } = useQuery({
    queryKey: ["trash-items"],
    queryFn: async () => {
      const response = await api.get("/api/trash/items", {
        params: { limit: 100 }
      });
      return response.data as any;
    },
    enabled: showTrashBin,
    refetchInterval: 5000,
  });
  
  // Fetch comprehensive trash stats
  const { data: trashStats } = useQuery({
    queryKey: ["trash-stats"],
    queryFn: async () => {
      const response = await api.get("/api/trash/stats");
      return response.data as any;
    },
    refetchInterval: 5000, // Refresh every 5 seconds
  });

  
  const recoverSessionMutation = useMutation({
    mutationFn: ({ sessionId }: { sessionId: number }) =>
      api.post(`/api/sessions/${sessionId}/recover`),
  });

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
    
    try {
      deleteSessionMutation.mutate(
        { sessionId },
        {
          onSuccess: (data) => {
            setDeletingSessionId(null);
            // Invalidate sessions query to refetch
            queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
          },
          onError: (error: any) => {
            setDeletingSessionId(null);
            const errorMsg = error?.response?.data?.error || error?.data?.error || error?.message || "Unknown error";
            alert(`Failed to delete session: ${errorMsg}`);
          },
          onSettled: () => {
          }
        }
      );
    } catch (err) {
      setDeletingSessionId(null);
      alert("An unexpected error occurred");
    }
  };

  const [recoveringTrashItem, setRecoveringTrashItem] = useState<{ type: string; id: number } | null>(null);
  const [deletingTrashItem, setDeletingTrashItem] = useState<{ type: string; id: number } | null>(null);

  const handleRecoverSession = async (sessionId: number, sessionName: string) => {
    const confirmed = window.confirm(`Are you sure you want to recover "${sessionName}" from trash?`);
    if (!confirmed) return;

    setRecoveringSessionId(sessionId);
    
    recoverSessionMutation.mutate(
      { sessionId },
      {
        onSuccess: () => {
          setRecoveringSessionId(null);
          queryClient.invalidateQueries({ queryKey: deletedSessionsQueryKey });
          queryClient.invalidateQueries({ queryKey: getListSessionsQueryKey() });
          refetchDeletedSessions();
        },
        onError: (error: any) => {
          setRecoveringSessionId(null);
          const errorMsg = error?.response?.data?.error || error?.data?.error || error?.message || "Unknown error";
          alert(`Failed to recover session: ${errorMsg}`);
        }
      }
    );
  };

  const handleRecoverTrashItem = async (itemType: string, itemId: number, itemName: string) => {
    const confirmed = window.confirm(`Are you sure you want to recover "${itemName}" from trash?`);
    if (!confirmed) return;

    setRecoveringTrashItem({ type: itemType, id: itemId });
    
    try {
      const response = await api.post(`/api/trash/${itemType}/${itemId}/recover`);
      if ((response as any).status === 200 || (response as any).status === 204) {
        queryClient.invalidateQueries({ queryKey: ["trash-items"] });
        queryClient.invalidateQueries({ queryKey: ["trash-stats"] });
        setRecoveringTrashItem(null);
        alert(`"${itemName}" recovered successfully!`);
      }
    } catch (error: any) {
      setRecoveringTrashItem(null);
      const errorMsg = error?.response?.data?.error || error?.message || "Unknown error";
      alert(`Failed to recover item: ${errorMsg}`);
    }
  };

  const handlePermanentDeleteTrashItem = async (itemType: string, itemId: number, itemName: string) => {
    const confirmed = window.confirm(`Permanently delete "${itemName}"? This cannot be undone.`);
    if (!confirmed) return;

    setDeletingTrashItem({ type: itemType, id: itemId });
    
    try {
      const response = await api.delete(`/api/trash/${itemType}/${itemId}`);
      if ((response as any).status === 200 || (response as any).status === 204) {
        queryClient.invalidateQueries({ queryKey: ["trash-items"] });
        queryClient.invalidateQueries({ queryKey: ["trash-stats"] });
        setDeletingTrashItem(null);
        alert(`"${itemName}" permanently deleted.`);
      }
    } catch (error: any) {
      setDeletingTrashItem(null);
      const errorMsg = error?.response?.data?.error || error?.message || "Unknown error";
      alert(`Failed to delete item: ${errorMsg}`);
    }
  };

  // Show loading screen only if sessions or boms are loading
  // For overview, if it errors, we'll just render without it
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

  // Recovery loading overlay
  const RecoveryLoadingOverlay = () => {
    if (!recoveringSessionId || !recoverSessionMutation.isPending) return null;
    return (
      <div className="fixed inset-0 bg-black/60 flex items-center justify-center z-50 pointer-events-auto animate-in fade-in duration-300">
        <div className="bg-background rounded-xl shadow-2xl p-8 flex flex-col items-center gap-4 border border-success/30">
          <Loader2 className="w-12 h-12 animate-spin text-success" />
          <p className="text-base font-semibold text-foreground">Recovering session...</p>
          <p className="text-xs text-muted-foreground">Please wait</p>
        </div>
      </div>
    );
  };

  // Defensive check: ensure sessions is an array
  const sessionsArray = Array.isArray(sessions) ? sessions : [];
  const bomsArray = Array.isArray(boms) ? boms : [];

  const activeSessions = sessionsArray.filter(s => s.status === "active");
  const completedSessions = sessionsArray.filter(s => s.status === "completed");
  const totalBoms = bomsArray.length;

  // OPERATOR VIEW
  if (user?.role === "operator") {
    return (
      <>
        <div className="min-h-screen bg-gradient-to-b from-background to-secondary/5 p-4 sm:p-8 lg:p-12">
          <div className="w-full space-y-10 animate-in fade-in duration-500">
            <div className="flex flex-col items-center justify-center py-12 sm:py-16 text-center space-y-6">
              <div className="flex items-center justify-center gap-3 mb-2">
                  <AppLogo className="h-12 sm:h-16" />
                <div className="hidden sm:block h-8 w-px bg-border" />
                <div className="text-left">
                  <p className="text-xs uppercase tracking-widest text-muted-foreground font-semibold">Welcome • {appConfig.companyShort}</p>
                  <h1 className="text-3xl sm:text-4xl lg:text-5xl font-black tracking-tight text-foreground">Ready to Scan</h1>
                </div>
              </div>
              <p className="text-sm sm:text-base text-muted-foreground max-w-2xl leading-relaxed">
                Start a new verification session or resume an active one to begin quality assurance checks.
              </p>
              <div className="pt-6">
                <Button asChild size="lg" className="h-16 px-10 text-lg font-bold rounded-xl shadow-lg hover:shadow-2xl hover:-translate-y-1 active:translate-y-0 transition-all duration-300 bg-gradient-to-r from-primary to-primary/80 hover:from-primary/90 hover:to-primary/70" data-testid="btn-start-session">
                  <Link href="/session/new">⚡ Start New Session</Link>
                </Button>
              </div>
            </div>

            {pendingHandovers.length > 0 && (
              <div className="space-y-3">
                <div className="flex items-center gap-2 p-4 rounded-lg border-2 border-amber-300 bg-amber-50 dark:bg-amber-950/20">
                  <div className="flex-1">
                    <p className="text-sm font-bold text-amber-800 dark:text-amber-300">
                      ⏳ Pending Shift Handover{pendingHandovers.length > 1 ? "s" : ""}
                    </p>
                    <p className="text-xs text-amber-700 dark:text-amber-400 mt-1">
                      {pendingHandovers.length === 1
                        ? "A session has been handed over to you. Accept or reject to continue."
                        : `${pendingHandovers.length} sessions have been handed over to you.`}
                    </p>
                  </div>
                </div>
                {pendingHandovers.map((ho) => (
                  <div key={ho.id} className="flex items-center gap-3 p-3 rounded-lg border border-amber-200 bg-white dark:bg-amber-950/10">
                    <div className="flex-1 min-w-0">
                      <p className="text-sm font-semibold text-foreground truncate">
                        Changeover #{ho.sessionId}
                      </p>
                      <p className="text-xs text-muted-foreground">
                        From: {ho.fromOperatorName ?? "Unknown"} &middot;{" "}
                        {new Date(ho.initiatedAt).toLocaleString()}
                      </p>
                      {ho.productionQty != null && (
                        <p className="text-xs text-muted-foreground mt-1">
                          Production this shift:{" "}
                          <span className="font-semibold text-foreground">{ho.productionQty}</span>
                        </p>
                      )}
                      {ho.notes && (
                        <p className="text-xs text-muted-foreground mt-1 italic truncate">{ho.notes}</p>
                      )}
                    </div>
                    <div className="flex gap-2 shrink-0">
                      <Button
                        size="sm"
                        className="h-8 px-3 text-xs font-bold bg-emerald-600 hover:bg-emerald-700 text-white"
                        onClick={() => setAcceptTarget(ho)}
                      >
                        Accept
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 px-3 text-xs font-bold border-red-300 text-red-700 hover:bg-red-50"
                        onClick={() => rejectHandover(ho.id, ho.sessionId)}
                      >
                        Reject
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {/* Spec 4.5 — the accept form, shared with the login popup (4.4). */}
            <HandoverAcceptDialog
              handover={acceptTarget}
              onOpenChange={(open) => {
                if (!open) setAcceptTarget(null);
              }}
              onAccepted={(h) => setPendingHandovers((prev) => prev.filter((x) => x.id !== h.id))}
            />

            {activeSessions.length > 0 && (
              <div className="space-y-3 sm:space-y-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg sm:text-xl font-bold border-b border-border pb-2 flex items-center gap-2">
                    <Play className="w-4 sm:w-5 h-4 sm:h-5 text-primary flex-shrink-0" /> Active Sessions
                  </h2>
                  {activeSessions.length > 5 && (
                    <Link
                      href="/feeder/sessions/active"
                      className="text-xs px-3 py-1  text-blue-600 hover:text-blue-700 font-semibold transition-colors"
                    >
                      {`View All (${activeSessions.length}) →`}
                    </Link>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 sm:gap-5 items-stretch">
                  {activeSessions.slice(0, 5).map(session => (
                    <Card key={session.id} className="h-full flex flex-col bg-gradient-to-br from-blue-50/50 to-blue-50/20 dark:from-blue-950/20 dark:to-background border-blue-200 dark:border-blue-800 hover:border-blue-400 hover:shadow-lg transition-all duration-300 hover:-translate-y-1 cursor-pointer overflow-hidden">
                      <div className="h-1 bg-gradient-to-r from-blue-500 to-blue-400"></div>
                      <CardHeader className="pb-3 sm:pb-4">
                        <div className="flex items-start justify-between gap-2 mb-2">
                          <CardTitle className="text-base sm:text-lg font-bold truncate leading-tight text-foreground">
                            {session.panelName}
                          </CardTitle>
                          <span className="text-xs px-3 py-1 bg-blue-500/90 text-white rounded-full font-semibold flex-shrink-0 whitespace-nowrap">Active</span>
                        </div>
                        <p className="text-xs sm:text-sm text-muted-foreground line-clamp-1">{session.shiftName}</p>
                      </CardHeader>
                      <CardContent className="mt-auto space-y-3">
                        <div className="text-xs text-muted-foreground bg-muted/40 px-2 py-1 rounded line-clamp-1">
                          BOM: {session.bomName || session.bomId}
                        </div>
                        <Button asChild className="w-full font-bold py-2 h-10 rounded-lg bg-white text-navy border-navy border-2 hover:bg-gray-50 hover:shadow-md transition-all duration-200" data-testid={`btn-resume-session-${session.id}`}>
                          <Link href={`/session/${session.id}`}>▶ RESUME</Link>
                        </Button>
                      </CardContent>
                    </Card>
                  ))}
                </div>
              </div>
            )}

        </div>

        {/* RECENTLY COMPLETED - the operator's last 4.
            Read-only by design: operators have no delete anywhere on this
            dashboard, and the list is already scoped server-side to sessions
            this operator accepted (routes/sessions.ts:994). */}
        <div className="space-y-4 border-t border-border pt-8">
          <div className="flex items-center justify-between">
            <div className="space-y-1">
              <h2 className="text-2xl font-bold text-foreground flex items-center gap-3">
                <div className="w-1 h-8 bg-green-500 rounded-full"></div>
                Recently Completed
              </h2>
              <p className="text-sm text-muted-foreground">Your last 4 completed sessions</p>
            </div>
            {completedSessions.length > 4 && (
              <Link
                href="/feeder/sessions/history"
                className="text-sm px-4 py-2 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30 rounded-lg font-semibold transition-colors"
              >
                {`View All (${completedSessions.length}) ->`}
              </Link>
            )}
          </div>
          {completedSessions.length === 0 ? (
            <p className="text-muted-foreground text-sm py-4">No completed sessions yet.</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4">
              {completedSessions.slice(0, 4).map(session => (
                <Card key={session.id} className="bg-card shadow-sm">
                  <CardHeader className="pb-2">
                    <CardTitle className="text-lg flex items-center justify-between">
                      <span className="truncate">{session.panelName}</span>
                      <span className="text-xs text-muted-foreground">{new Date(session.createdAt).toLocaleDateString()}</span>
                    </CardTitle>
                    <p className="text-sm text-muted-foreground">BOM: {session.bomName || session.bomId}</p>
                  </CardHeader>
                  <CardContent>
                    <Button asChild variant="secondary" size="sm" className="w-full font-medium">
                      <Link href={`/session/${session.id}/report`}>VIEW REPORT</Link>
                    </Button>
                  </CardContent>
                </Card>
              ))}
            </div>
          )}
        </div>
      </div>
      <DeleteLoadingOverlay />
      <RecoveryLoadingOverlay />
      </>
    );
  }

  // ENGINEER VIEW (Default)
  return (
    <>
      <div className="min-h-screen bg-gradient-to-b from-background to-secondary/5 p-4 sm:p-8 lg:p-12">
        <div className="w-full space-y-10 animate-in fade-in duration-500">
          <div className="flex justify-between items-start sm:items-center gap-6 flex-col sm:flex-row">
            <div className="flex items-center gap-4">
              <AppLogo className="h-16" />
              <div>
                <p className="text-xs uppercase tracking-widest text-muted-foreground font-semibold">{appConfig.systemTitle}</p>
                <h1 className="text-3xl sm:text-4xl font-black tracking-tight text-foreground">Engineer Dashboard</h1>
              </div>
            </div>
            <div className="flex gap-3 w-full sm:w-auto">
              <Button asChild variant="outline" className="font-semibold gap-2 flex-1 sm:flex-none h-11">
                <Link href="/analytics">
                  <BarChart3 className="w-4 h-4" /> Analytics
                </Link>
              </Button>
              <Button asChild className="font-semibold flex-1 sm:flex-none h-11" data-testid="btn-start-session">
                <Link href="/session/new">New Session</Link>
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4 lg:gap-6">
            <Card className="border-0 bg-gradient-to-br from-blue-50/50 to-background hover:shadow-md transition-shadow duration-200">
              <CardHeader className="pb-3">
                <CardTitle className="text-xs uppercase tracking-widest font-semibold text-muted-foreground flex items-center gap-2">
                  <div className="w-2 h-2 rounded-full bg-blue-500" />
                  Active Sessions
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-4xl font-bold text-blue-600">{activeSessions.length}</div>
              </CardContent>
            </Card>

            <Card className="border-0 bg-gradient-to-br from-green-50/50 to-background hover:shadow-md transition-shadow duration-200">
              <CardHeader className="pb-3">
                <CardTitle className="text-xs uppercase tracking-widest font-semibold text-muted-foreground flex items-center gap-2">
                  <div className="w-2 h-2 rounded-full bg-green-500" />
                  Completed Sessions
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="text-4xl font-bold text-green-600">{completedSessions.length}</div>
              </CardContent>
            </Card>

            <Card className="border-0 bg-gradient-to-br from-purple-50/50 to-background hover:shadow-md transition-shadow duration-200">
              <CardHeader className="pb-3">
                <CardTitle className="text-xs uppercase tracking-widest font-semibold text-muted-foreground flex items-center gap-2">
                  <div className="w-2 h-2 rounded-full bg-purple-500" />
                  BOMs Configured
                </CardTitle>
              </CardHeader>
              <CardContent>
                <div className="flex items-end justify-between">
                  <div className="text-4xl font-bold text-purple-600">{totalBoms}</div>
                  <Button asChild variant="link" className="p-0 h-auto text-xs text-purple-600 font-semibold">
                    <Link href="/bom">Manage →</Link>
                  </Button>
                </div>
              </CardContent>
            </Card>
          </div>

      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div className="space-y-1">
            <h2 className="text-2xl font-bold text-foreground flex items-center gap-3">
              <div className="w-1 h-8 bg-blue-500 rounded-full"></div>
              Active Sessions
            </h2>
            <p className="text-sm text-muted-foreground">Currently running verification sessions</p>
          </div>
          {activeSessions.length > 5 && (
            <Link
              href="/feeder/sessions/active"
              className="text-sm px-4 py-2 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30 rounded-lg font-semibold transition-colors"
            >
              {`View All (${activeSessions.length}) →`}
            </Link>
          )}
        </div>
        {activeSessions.length === 0 ? (
          <div className="p-8 text-center bg-secondary/30 rounded-lg border border-border border-dashed">
            <p className="text-muted-foreground font-medium">No active sessions. Start a new session to begin verification.</p>
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4 lg:gap-5">
            {activeSessions.slice(0, 5).map(session => (
              <Card key={session.id} className="bg-card border-border hover:border-primary/50 transition-colors shadow-sm">
                <CardHeader className="pb-2">
                  <CardTitle className="text-lg flex items-center justify-between">
                    <span className="truncate">{session.panelName}</span>
                    <span className="text-xs px-2 py-1 bg-primary/10 text-primary rounded-md uppercase tracking-wider font-semibold">Active</span>
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">{session.shiftName} - {session.operatorName}</p>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-col gap-2 mt-2">
                    <div className="text-sm text-muted-foreground">
                      BOM: {session.bomName || session.bomId}
                    </div>
                    <div className="flex gap-2">
                      <Button asChild size="sm" className="flex-1 font-bold tracking-wide" data-testid={`btn-resume-session-${session.id}`}>
                        <Link href={`/session/${session.id}`}>RESUME</Link>
                      </Button>
                      {/* Operators are view-only on completed sessions. Deleting a
                          completed session destroys verification history, so it
                          stays with the roles that own that history. */}
                      {user?.role !== "operator" && (
                        <Button
                          variant="destructive"
                          size="sm"
                          className="font-medium gap-1"
                          disabled={deleteSessionMutation.isPending && deletingSessionId === session.id}
                          onClick={() => handleDeleteSession(session.id)}
                        >
                          {deleteSessionMutation.isPending && deletingSessionId === session.id ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <Trash2 className="w-3 h-3" />
                          )}
                          DELETE
                        </Button>
                      )}
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

      <div className="space-y-6">
        <div className="flex items-center justify-between">
          <div className="space-y-1">
            <h2 className="text-2xl font-bold text-foreground flex items-center gap-3">
              <div className="w-1 h-8 bg-green-500 rounded-full"></div>
              Recently Completed
            </h2>
            <p className="text-sm text-muted-foreground">Latest verification session results</p>
          </div>
          {completedSessions.length > 4 && (
            <Link
              href="/feeder/sessions/history"
              className="text-sm px-4 py-2 text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950/30 rounded-lg font-semibold transition-colors"
            >
              {`View All (${completedSessions.length}) →`}
            </Link>
          )}
        </div>
        {completedSessions.length === 0 ? (
          <p className="text-muted-foreground text-sm py-4">No completed sessions.</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4 gap-4 lg:gap-5">
            {completedSessions.slice(0, 4).map(session => (
              <Card key={session.id} className="bg-card shadow-sm">
                <CardHeader className="pb-2">
                  <CardTitle className="text-lg flex items-center justify-between">
                    <span className="truncate">{session.panelName}</span>
                    <span className="text-xs text-muted-foreground">{new Date(session.createdAt).toLocaleDateString()}</span>
                  </CardTitle>
                  <p className="text-sm text-muted-foreground">BOM: {session.bomName || session.bomId}</p>
                </CardHeader>
                <CardContent>
                  <div className="flex gap-2">
                    {(user?.role === "qa" || user?.role === "supervisor") && (
                      <Button asChild variant="secondary" size="sm" className="flex-1 font-medium">
                        <Link href={`/session/${session.id}/report`}>VIEW REPORT</Link>
                      </Button>
                    )}
                    <Button 
                      variant="destructive" 
                      size="sm" 
                      className="font-medium gap-1"
                      disabled={deleteSessionMutation.isPending && deletingSessionId === session.id}
                      onClick={() => handleDeleteSession(session.id)}
                    >
                      {deleteSessionMutation.isPending && deletingSessionId === session.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Trash2 className="w-3 h-3" />
                      )}
                      DELETE
                    </Button>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        )}
      </div>

    </div>
    </div>
    <DeleteLoadingOverlay />
    <RecoveryLoadingOverlay />
    </>
  );
}

// Metric Card Component for Analytics Dashboard
function MetricCard({ title, value }: { title: string; value: React.ReactNode }) {
  return (
    <Card className="bg-card shadow-sm">
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-muted-foreground">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-bold">{value !== undefined ? value : "-"}</div>
      </CardContent>
    </Card>
  );
}
