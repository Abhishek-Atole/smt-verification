import { useState, useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Loader2 } from "lucide-react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { Badge } from "@/components/ui/badge";

const API_BASE = import.meta.env.VITE_API_BASE_URL ?? "";

// Scan outcome pill colors, matching the reference pills.
const verdictClass = (result: unknown) => {
  const value = String(result);
  if (value === "pass") return "bg-[#E7F6EC] text-[#16794C]";
  if (value === "mismatch") return "bg-[#FEE4E2] text-[#B42318]";
  return "bg-[#FFF4E5] text-[#B8860B]";
};

const severityClass = (severity: unknown) => {
  const value = String(severity);
  if (value === "critical") return "bg-[#FEE4E2] text-[#B42318]";
  if (value === "warning") return "bg-[#FFF4E5] text-[#B8860B]";
  return "bg-accent text-accent-foreground";
};

export default function RealTimeDashboard() {
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [sessions, setSessions] = useState<Array<{ id: number; bomName: string; status: string }>>([]);
  const [activeTab, setActiveTab] = useState("verification");

  // Fetch active sessions
  useEffect(() => {
    const fetchSessions = async () => {
      try {
        const res = await fetch(`${API_BASE}/api/sessions`, { credentials: "include" });
        if (res.ok) {
          // GET /sessions returns a bare ARRAY, not `{ sessions: [...] }`. Reading
          // `.sessions` always yielded undefined, so this list stayed empty, no
          // session was ever selected, and every query below fell back to its
          // all-sessions aggregate instead of the session the user picked.
          const payload = await res.json();
          const list = Array.isArray(payload) ? payload : [];
          setSessions(list);
          if (list.length > 0 && !sessionId) {
            setSessionId(String(list[0].id));
          }
        }
      } catch (err) {
        // Failed to fetch sessions
      }
    };
    fetchSessions();
  }, []);

  // KPI Query - 2 second refetch when session is active
  const { data: kpi, isLoading: loadingKpi } = useQuery({
    queryKey: ["dashboard-kpi", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/kpi${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch KPI");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
    staleTime: 0,
  });

  // Verification Records Query
  const { data: verification, isLoading: loadingVerification } = useQuery({
    queryKey: ["dashboard-verification", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/verification${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch verification");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  // Alarms Query
  const { data: alarms, isLoading: loadingAlarms } = useQuery({
    queryKey: ["dashboard-alarms", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/alarms${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch alarms");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  // Operator Metrics Query
  const { data: operators, isLoading: loadingOperators } = useQuery({
    queryKey: ["dashboard-operator", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/operator${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch operators");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  // Time Analysis Query
  const { data: timeAnalysis, isLoading: loadingTime } = useQuery({
    queryKey: ["dashboard-time-analysis", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/time-analysis${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch time analysis");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  // Feeder Analysis Query
  const { data: feeders, isLoading: loadingFeeders } = useQuery({
    queryKey: ["dashboard-feeder-analysis", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/feeder-analysis${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch feeder analysis");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  // Component Analysis Query
  const { data: components, isLoading: loadingComponents } = useQuery({
    queryKey: ["dashboard-component-analysis", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/component-analysis${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch component analysis");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  // Efficiency Query
  const { data: efficiency, isLoading: loadingEfficiency } = useQuery({
    queryKey: ["dashboard-efficiency", sessionId],
    queryFn: async () => {
      const params = sessionId ? `?sessionId=${sessionId}` : "";
      const res = await fetch(`${API_BASE}/api/dashboard/efficiency${params}`, { credentials: "include" });
      if (!res.ok) throw new Error("Failed to fetch efficiency");
      return res.json();
    },
    refetchInterval: sessionId ? 2000 : false,
  });

  const isLoading = loadingKpi || loadingVerification || loadingAlarms || loadingOperators;

  if (isLoading) {
    return (
      <div className="flex-1 flex items-center justify-center">
        <Loader2 className="w-8 h-8 animate-spin text-muted-foreground" />
      </div>
    );
  }

  const totalScans = kpi?.totalScans || 0;
  const passRate = kpi?.passRate ?? 0;
  const passShare = totalScans ? ((kpi?.passScanCount || 0) / totalScans) * 100 : 0;
  const mismatchShare = totalScans ? ((kpi?.mismatchCount || 0) / totalScans) * 100 : 0;
  const altShare = totalScans ? ((kpi?.alternatePassCount || 0) / totalScans) * 100 : 0;
  const bigPctTone =
    passRate >= 90
      ? "text-success"
      : passRate >= 80
        ? "text-[#B8860B] dark:text-[#F1B25B]"
        : "text-destructive";

  const feederItems = (feeders?.feeders ?? []).slice(0, 5);
  const feederMax = Math.max(1, ...feederItems.map((f) => f.defectCount || 0));
  const componentItems = (components?.components ?? []).slice(0, 5);
  const componentMax = Math.max(1, ...componentItems.map((c) => c.defectCount || 0));

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Real-Time Dashboard</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Verification metrics for the selected session</p>
      </header>

      <div className="w-full max-w-[320px]">
        <label htmlFor="rt-session" className="text-[13px] font-medium text-foreground/80">
          Session
        </label>
        <Select value={sessionId || "all"} onValueChange={(val) => setSessionId(val === "all" ? null : val)}>
          <SelectTrigger id="rt-session" className="mt-1.5 h-11">
            <SelectValue placeholder="Select session" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All sessions</SelectItem>
            {sessions.map((s) => (
              <SelectItem key={s.id} value={String(s.id)}>
                {s.bomName} ({s.status})
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      <section className="flex flex-wrap gap-3" aria-label="Session metrics">
        <KpiTile
          label="Pass rate"
          value={`${kpi?.passRate?.toFixed(1) || 0}%`}
          tone={passRate >= 90 ? "success" : passRate >= 80 ? "warn" : "danger"}
        />
        <KpiTile label="Passes" value={kpi?.passScanCount || 0} />
        <KpiTile label="Defect rate" value={`${kpi?.defectRate?.toFixed(1) || 0}%`} />
        <KpiTile label="Mismatches" value={kpi?.mismatchCount || 0} />
        <KpiTile label="Rec scan time" value={`${kpi?.avgCycleTime || 0}s`} />
        <KpiTile label="Scans" value={kpi?.totalScans || 0} />
        <KpiTile label="Alt pass" value={kpi?.alternatePassCount || 0} />
      </section>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
        {/* Validation results */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-labelledby="rt-val-heading">
          <h2 id="rt-val-heading" className="text-lg font-semibold text-foreground">Validation results</h2>
          <div className={`font-mono text-[44px] font-medium leading-none tracking-tight ${bigPctTone}`}>
            {passRate.toFixed(0)}%
          </div>
          <div
            className="flex h-3.5 gap-0.5 overflow-hidden rounded-full bg-muted"
            role="img"
            aria-label={`Pass ${kpi?.passScanCount || 0} of ${totalScans} scans`}
          >
            {passShare > 0 && <div className="bg-success" style={{ width: `${passShare}%` }} />}
            {mismatchShare > 0 && <div className="bg-destructive" style={{ width: `${mismatchShare}%` }} />}
            {altShare > 0 && <div className="bg-[#B8860B]" style={{ width: `${altShare}%` }} />}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-2 text-[13px] text-foreground/80">
            <span className="inline-flex items-center gap-2">
              <span className="h-3 w-3 rounded-[3px] bg-success" /> Pass ({kpi?.passScanCount || 0})
            </span>
            <span className="inline-flex items-center gap-2">
              <span className="h-3 w-3 rounded-[3px] bg-destructive" /> Fail ({kpi?.mismatchCount || 0})
            </span>
            {(kpi?.alternatePassCount || 0) > 0 && (
              <span className="inline-flex items-center gap-2">
                <span className="h-3 w-3 rounded-[3px] bg-[#B8860B]" /> Alt pass ({kpi?.alternatePassCount})
              </span>
            )}
          </div>
        </section>

        {/* Hourly trends */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-labelledby="rt-hour-heading">
          <div>
            <h2 id="rt-hour-heading" className="text-lg font-semibold text-foreground">Hourly trends</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">Pass and defect share of scans in each hour</p>
          </div>
          <div className="h-[200px] w-full">
            {timeAnalysis?.timeline && timeAnalysis.timeline.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={timeAnalysis.timeline} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                  <XAxis
                    dataKey="hour"
                    stroke="hsl(var(--muted-foreground))"
                    fontSize={11}
                    interval={2}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    width={44}
                    stroke="hsl(var(--muted-foreground))"
                    fontSize={11}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(value) => `${value}%`}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "hsl(var(--card))",
                      border: "1px solid hsl(var(--border))",
                      borderRadius: "8px",
                    }}
                  />
                  <Legend verticalAlign="top" align="left" wrapperStyle={{ paddingBottom: 8, fontSize: 12 }} />
                  <Bar dataKey="passRate" name="Pass rate %" stackId="a" fill="hsl(var(--success))" />
                  <Bar dataKey="defectRate" name="Defect rate %" stackId="a" fill="hsl(var(--destructive))" />
                </BarChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                No hourly data
              </div>
            )}
          </div>
        </section>

        {/* Top feeder defects */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-labelledby="rt-feeder-heading">
          <div>
            <h2 id="rt-feeder-heading" className="text-lg font-semibold text-foreground">Top feeder defects</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              {feederItems.length > 0 ? "Ranked by defect count" : "No defects recorded for this session"}
            </p>
          </div>
          {feederItems.length > 0 ? (
            <DefectRank items={feederItems.map((f) => ({ label: f.feederNumber, value: f.defectCount }))} max={feederMax} />
          ) : (
            <p className="text-sm text-muted-foreground">Nothing to show yet.</p>
          )}
        </section>

        {/* Top component defects */}
        <section className="space-y-4 rounded-xl border border-border bg-card p-5" aria-labelledby="rt-component-heading">
          <div>
            <h2 id="rt-component-heading" className="text-lg font-semibold text-foreground">Top component defects</h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              {componentItems.length > 0 ? "Ranked by defect count" : "No defects recorded for this session"}
            </p>
          </div>
          {componentItems.length > 0 ? (
            <DefectRank items={componentItems.map((c) => ({ label: c.partNumber, value: c.defectCount }))} max={componentMax} />
          ) : (
            <p className="text-sm text-muted-foreground">Nothing to show yet.</p>
          )}
        </section>
      </div>

      {/* Details */}
      <section className="overflow-hidden rounded-xl border border-border bg-card" aria-labelledby="rt-details-heading">
        <div className="border-b border-border px-5 py-4">
          <h2 id="rt-details-heading" className="text-lg font-semibold text-foreground">Details</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">
            Verification records, alarms and operator performance
          </p>
        </div>
        <div className="p-5">
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList>
              <TabsTrigger value="verification">Verification</TabsTrigger>
              <TabsTrigger value="alarms">Alarms</TabsTrigger>
              <TabsTrigger value="operators">Operators</TabsTrigger>
            </TabsList>

            {/* Verification Tab */}
            <TabsContent value="verification" className="mt-4">
              {loadingVerification ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
              ) : verification?.records && verification.records.length > 0 ? (
                <div className="max-h-[500px] overflow-auto rounded-lg border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Feeder</TableHead>
                        <TableHead>Part #</TableHead>
                        <TableHead>Result</TableHead>
                        <TableHead>Status</TableHead>
                        <TableHead>Scanned at</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {verification.records.map((record: any, i: number) => (
                        <TableRow key={i}>
                          <TableCell className="font-mono">{record.feederNumber}</TableCell>
                          <TableCell className="text-sm">{record.partNumber || "-"}</TableCell>
                          <TableCell>
                            <Badge variant="secondary" className={verdictClass(record.validationResult)}>
                              {String(record.validationResult)}
                            </Badge>
                          </TableCell>
                          <TableCell className="text-sm">{record.status}</TableCell>
                          <TableCell className="text-xs text-muted-foreground">
                            {new Date(record.scannedAt).toLocaleTimeString()}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <div className="py-8 text-center text-muted-foreground">No verification records</div>
              )}
            </TabsContent>

            {/* Alarms Tab */}
            <TabsContent value="alarms" className="mt-4">
              {loadingAlarms ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
              ) : alarms?.alarms && alarms.alarms.length > 0 ? (
                <div className="space-y-3">
                  {alarms.alarms.map((alarm: any, i: number) => (
                    <div
                      key={i}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-4 py-3"
                    >
                      <div>
                        <h4 className="text-sm font-semibold text-foreground">Feeder {alarm.feederNumber}</h4>
                        <p className="text-[13px] text-muted-foreground">{alarm.mismatchCount} mismatches</p>
                      </div>
                      <Badge variant="secondary" className={severityClass(alarm.severity)}>
                        {String(alarm.severity)}
                      </Badge>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="py-8 text-center text-muted-foreground">No alarms</div>
              )}
            </TabsContent>

            {/* Operators Tab */}
            <TabsContent value="operators" className="mt-4">
              {loadingOperators ? (
                <div className="flex justify-center py-8">
                  <Loader2 className="w-6 h-6 animate-spin" />
                </div>
              ) : operators?.operators && operators.operators.length > 0 ? (
                <div className="max-h-[500px] overflow-auto rounded-lg border border-border">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>Operator</TableHead>
                        <TableHead className="text-right">Scans</TableHead>
                        <TableHead className="text-right">Pass rate</TableHead>
                        <TableHead className="text-right">Defect rate</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {operators.operators.map((op: any, i: number) => (
                        <TableRow key={i}>
                          <TableCell className="font-mono">{op.operatorId}</TableCell>
                          <TableCell className="text-right">{op.scanCount}</TableCell>
                          <TableCell className="text-right font-medium text-success">
                            {op.passRate?.toFixed(1) || 0}%
                          </TableCell>
                          <TableCell className="text-right font-medium text-destructive">
                            {op.defectRate?.toFixed(1) || 0}%
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : (
                <div className="py-8 text-center text-muted-foreground">No operator data</div>
              )}
            </TabsContent>
          </Tabs>
        </div>
      </section>

      {/* Efficiency */}
      {efficiency && (
        <section className="overflow-hidden rounded-xl border border-border bg-card" aria-labelledby="rt-eff-heading">
          <div className="border-b border-border px-5 py-4">
            <h2 id="rt-eff-heading" className="text-lg font-semibold text-foreground">Session efficiency</h2>
          </div>
          <div className="grid grid-cols-2 gap-4 p-5 md:grid-cols-4">
            <div>
              <p className="text-[13px] text-muted-foreground">Status</p>
              <p className="mt-1 text-xl font-semibold capitalize text-foreground">{efficiency.sessionStatus}</p>
            </div>
            <div>
              <p className="text-[13px] text-muted-foreground">Duration</p>
              <p className="mt-1 text-xl font-semibold text-foreground">{efficiency.totalDurationMinutes} min</p>
            </div>
            <div>
              <p className="text-[13px] text-muted-foreground">Throughput</p>
              <p className="mt-1 text-xl font-semibold text-foreground">
                {efficiency.throughput?.toFixed(1) || 0} scans/min
              </p>
            </div>
            <div>
              <p className="text-[13px] text-muted-foreground">Efficiency</p>
              <p
                className={`mt-1 text-xl font-semibold ${
                  efficiency.efficiency >= 100
                    ? "text-success"
                    : efficiency.efficiency >= 80
                      ? "text-[#B8860B] dark:text-[#F1B25B]"
                      : "text-destructive"
                }`}
              >
                {efficiency.efficiency?.toFixed(1) || 0}%
              </p>
            </div>
          </div>
        </section>
      )}
    </div>
  );
}

function KpiTile({ label, value, tone }: { label: string; value: string | number; tone?: "success" | "warn" | "danger" }) {
  const toneClass =
    tone === "success"
      ? "text-success"
      : tone === "warn"
        ? "text-[#B8860B] dark:text-[#F1B25B]"
        : tone === "danger"
          ? "text-destructive"
          : "text-foreground";
  return (
    <div className="min-w-0 flex-1 basis-[140px] rounded-xl border border-border bg-card px-4 py-3.5">
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">{label}</div>
      <div
        className={`mt-1.5 font-mono text-[clamp(22px,2.4vw,26px)] font-medium leading-none tracking-tight ${toneClass}`}
      >
        {value}
      </div>
    </div>
  );
}

function DefectRank({ items, max }: { items: Array<{ label: string; value: number }>; max: number }) {
  return (
    <ul className="space-y-3.5">
      {items.map((item, i) => (
        <li
          key={`${item.label}-${i}`}
          className="grid grid-cols-[minmax(80px,200px)_minmax(0,1fr)_32px] items-center gap-3 text-[13px]"
        >
          <span className="truncate font-mono text-xs text-foreground" title={item.label}>
            {item.label}
          </span>
          <span className="h-2.5 overflow-hidden rounded-full bg-muted">
            <span
              className="block h-full rounded-full bg-chart-1"
              style={{ width: `${((item.value || 0) / max) * 100}%` }}
            />
          </span>
          <span className="text-right font-mono text-xs text-foreground">{item.value}</span>
        </li>
      ))}
    </ul>
  );
}
