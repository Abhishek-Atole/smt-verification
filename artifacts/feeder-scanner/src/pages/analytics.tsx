import { useState, type ReactNode } from "react";
import {
  useGetAnalyticsOverview,
  getGetAnalyticsOverviewQueryKey,
  useGetAnalyticsPareto,
  getGetAnalyticsParetoQueryKey,
  useGetAnalyticsTrends,
  getGetAnalyticsTrendsQueryKey,
} from "@workspace/api-client-react";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import {
  Bar,
  CartesianGrid,
  ComposedChart,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { Loader2 } from "lucide-react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

export default function Analytics() {
  const [sessionId, setSessionId] = useState<string>("all");

  const { data: overview, isLoading: loadingOverview } = useGetAnalyticsOverview({
    query: { queryKey: getGetAnalyticsOverviewQueryKey() }
  });

  const paretoParams = sessionId !== "all" ? { sessionId: Number(sessionId) } : undefined;
  const { data: pareto, isLoading: loadingPareto } = useGetAnalyticsPareto(paretoParams, {
    query: { queryKey: getGetAnalyticsParetoQueryKey(paretoParams) }
  });

  const { data: trends, isLoading: loadingTrends } = useGetAnalyticsTrends({
    query: { queryKey: getGetAnalyticsTrendsQueryKey() }
  });

  if (loadingOverview || loadingPareto || loadingTrends) {
    return <div className="flex-1 flex items-center justify-center"><Loader2 className="w-8 h-8 animate-spin text-muted-foreground" /></div>;
  }

  const paretoItems = pareto?.items ?? [];
  const totalRejects = paretoItems.reduce((sum, item) => sum + (item.rejectCount || 0), 0);
  const paretoChartData = paretoItems.map((item) => ({
    ...item,
    sharePercent: totalRejects > 0 ? ((item.rejectCount || 0) / totalRejects) * 100 : 0,
  }));

  return (
    <div className="mx-auto w-full max-w-[1440px] space-y-5 p-4 sm:p-6 lg:p-8">
      <header>
        <h1 className="text-2xl font-semibold tracking-tight text-foreground">Analytics</h1>
        <p className="mt-0.5 text-[13px] text-muted-foreground">Verification performance across sessions</p>
      </header>

      <section className="flex flex-wrap gap-5" aria-label="Summary">
        <MetricCard label="Total sessions" value={overview?.totalSessions} />
        <MetricCard label="Active sessions" value={overview?.activeSessions} />
        <MetricCard label="Total scans" value={overview?.totalScans} />
        <MetricCard
          label="Overall OK rate"
          value={`${overview?.overallOkRate?.toFixed(1) || 0}%`}
          tone="success"
        />
        <MetricCard
          label="Avg duration (min)"
          value={overview?.avgDurationMinutes?.toFixed(1) || "-"}
        />
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-card" aria-labelledby="pareto-heading">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-4">
          <div>
            <h2 id="pareto-heading" className="text-lg font-semibold text-foreground">
              Pareto rejection analysis
            </h2>
            <p className="mt-0.5 text-[13px] text-muted-foreground">
              Share of all rejects by feeder, with the running total
            </p>
          </div>
          <div>
            <label htmlFor="pareto-scope" className="sr-only">Session scope</label>
            <Select value={sessionId} onValueChange={setSessionId}>
              <SelectTrigger id="pareto-scope" aria-label="Session scope" className="h-9 w-[180px]">
                <SelectValue placeholder="All Sessions" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All Sessions</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>

        <div className="p-5">
          {paretoItems.length > 0 ? (
            <div className="h-[300px] w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={paretoChartData} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                  <XAxis
                    dataKey="feederNumber"
                    stroke="hsl(var(--muted-foreground))"
                    fontSize={12}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    domain={[0, 100]}
                    width={44}
                    stroke="hsl(var(--muted-foreground))"
                    fontSize={12}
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
                  <Legend
                    verticalAlign="top"
                    align="left"
                    wrapperStyle={{ paddingBottom: 12, fontSize: 12 }}
                  />
                  <Bar
                    dataKey="sharePercent"
                    name="Share of rejects"
                    fill="hsl(var(--chart-1))"
                    radius={[4, 4, 0, 0]}
                  />
                  <Line
                    type="monotone"
                    dataKey="cumulativePercent"
                    name="Cumulative %"
                    stroke="hsl(var(--chart-2))"
                    strokeWidth={2}
                    dot={{ r: 3 }}
                  />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          ) : (
            <div className="flex h-[260px] items-center justify-center text-sm text-muted-foreground">
              No rejection data available
            </div>
          )}
        </div>

        {paretoItems.length > 0 && (
          <div className="border-t border-border">
            <div className="hidden md:block">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Feeder #</TableHead>
                    <TableHead>Part #</TableHead>
                    <TableHead>Description</TableHead>
                    <TableHead className="text-right">Reject count</TableHead>
                    <TableHead className="text-right">Cumulative %</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {paretoItems.map((item, i) => (
                    <TableRow key={i}>
                      <TableCell className="font-mono font-semibold">{item.feederNumber}</TableCell>
                      <TableCell className="text-muted-foreground">{item.partNumber || "-"}</TableCell>
                      <TableCell className="text-muted-foreground">{item.description || "-"}</TableCell>
                      <TableCell className="text-right font-medium">{item.rejectCount}</TableCell>
                      <TableCell className="text-right">{item.cumulativePercent.toFixed(1)}%</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>

            <div className="md:hidden">
              {paretoItems.map((item, i) => (
                <div key={i} className="space-y-2 border-b border-border p-4 last:border-b-0">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Feeder #
                      </div>
                      <div className="mt-0.5 font-mono font-semibold">{item.feederNumber}</div>
                    </div>
                    <div className="text-right">
                      <div className="text-[11px] font-semibold uppercase tracking-[0.08em] text-muted-foreground">
                        Reject count
                      </div>
                      <div className="mt-0.5 text-sm font-medium">{item.rejectCount}</div>
                    </div>
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-sm">
                    <div>
                      <span className="text-muted-foreground">Part #:</span> {item.partNumber || "-"}
                    </div>
                    <div className="text-right">
                      <span className="text-muted-foreground">Cumulative:</span>{" "}
                      {item.cumulativePercent.toFixed(1)}%
                    </div>
                    <div className="col-span-2">
                      <span className="text-muted-foreground">Description:</span>{" "}
                      {item.description || "-"}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>

      <section className="overflow-hidden rounded-xl border border-border bg-card" aria-labelledby="trends-heading">
        <div className="border-b border-border px-5 py-4">
          <h2 id="trends-heading" className="text-lg font-semibold text-foreground">Scan trends</h2>
          <p className="mt-0.5 text-[13px] text-muted-foreground">Last 30 days</p>
        </div>
        <div className="p-5">
          <div className="h-[300px] w-full">
            {trends && trends.length > 0 ? (
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={trends} margin={{ top: 8, right: 16, bottom: 8, left: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="hsl(var(--border))" />
                  <XAxis
                    dataKey="date"
                    stroke="hsl(var(--muted-foreground))"
                    fontSize={12}
                    tickLine={false}
                    axisLine={false}
                  />
                  <YAxis
                    width={44}
                    stroke="hsl(var(--muted-foreground))"
                    fontSize={12}
                    tickLine={false}
                    axisLine={false}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: "hsl(var(--card))",
                      border: "1px solid hsl(var(--border))",
                      borderRadius: "8px",
                    }}
                  />
                  <Legend
                    verticalAlign="top"
                    align="left"
                    wrapperStyle={{ paddingBottom: 12, fontSize: 12 }}
                  />
                  <Line
                    type="monotone"
                    dataKey="okCount"
                    name="OK scans"
                    stroke="hsl(var(--success))"
                    strokeWidth={2}
                    dot={false}
                  />
                  <Line
                    type="monotone"
                    dataKey="rejectCount"
                    name="Reject scans"
                    stroke="hsl(var(--destructive))"
                    strokeWidth={2}
                    dot={false}
                  />
                </LineChart>
              </ResponsiveContainer>
            ) : (
              <div className="flex h-full items-center justify-center text-sm text-muted-foreground">
                No trend data available
              </div>
            )}
          </div>
        </div>
      </section>
    </div>
  );
}

function MetricCard({ label, value, tone }: { label: string; value: ReactNode; tone?: "success" }) {
  return (
    <div className="min-w-0 flex-1 basis-[210px] rounded-xl border border-border bg-card px-6 py-5">
      <div className="text-xs font-semibold uppercase tracking-[0.08em] text-muted-foreground">
        {label}
      </div>
      <div
        className={`mt-2 font-mono text-[32px] font-medium leading-none tracking-tight ${
          tone === "success" ? "text-success" : "text-foreground"
        }`}
      >
        {value !== undefined ? value : "-"}
      </div>
    </div>
  );
}
