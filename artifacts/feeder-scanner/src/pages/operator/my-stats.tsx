import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useAuth } from "@/context/auth-context";
import { BarChart2, Loader2, TrendingUp } from "lucide-react";
import {
  Bar,
  BarChart,
  CartesianGrid,
  Line,
  LineChart,
  ReferenceLine,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";

// "My Performance" — the operator's own numbers, over a selectable window.
//
// Backed by GET /api/operator/my-stats, which scopes to the CALLER on the server
// (ownership via changeover_operators; there is deliberately no ?operatorId=, so
// this page cannot be pointed at a colleague). The client sends only `days`.
//
// Chart colours use hsl(var(--token)) rather than var(--token): the CSS custom
// properties in index.css are stored as bare HSL triplets (`214 32% 91%`), so a
// raw `var(--border)` is not a valid colour and would paint nothing.

interface MyStats {
  stats: {
    total: number;
    completed: number;
    avgDuration: number;
    firstPassRate: number;
    accuracyRate: number;
  };
  dailyTrend: Array<{ date: string; sessions: number }>;
  accuracy: Array<{ date: string; accuracy: number }>;
}

const ACCURACY_TARGET = 95;

/** Compact day label — the API sends YYYY-MM-DD. */
function shortDay(iso: string): string {
  const parts = iso.split("-");
  return parts.length === 3 ? `${parts[2]}/${parts[1]}` : iso;
}

export default function MyStats() {
  const { user } = useAuth();
  const [days, setDays] = useState(7);

  const { data, isLoading, isError } = useQuery<MyStats>({
    queryKey: ["operator-my-stats", days],
    queryFn: async () => {
      const res = await fetch(`/api/operator/my-stats?days=${days}`, { credentials: "include" });
      if (!res.ok) throw new Error(`Stats request failed: ${res.status}`);
      return res.json();
    },
    staleTime: 60_000,
  });

  const stats = data?.stats;
  const daily = (data?.dailyTrend ?? []).map((d) => ({ ...d, label: shortDay(d.date) }));
  const acc = (data?.accuracy ?? []).map((d) => ({ ...d, label: shortDay(d.date) }));

  const axisTick = { fontSize: 10, fill: "hsl(var(--muted-foreground))" };
  const tooltipStyle = {
    background: "hsl(var(--card))",
    border: "1px solid hsl(var(--border))",
    borderRadius: 8,
    fontSize: 12,
  };

  const kpis = [
    { label: "Sessions", value: stats?.total ?? 0, unit: "", tone: "text-primary" },
    { label: "Avg Duration", value: stats?.avgDuration ?? 0, unit: "min", tone: "text-purple-600 dark:text-purple-400" },
    {
      label: "First-Pass Rate",
      value: stats?.firstPassRate ?? 0,
      unit: "%",
      tone: (stats?.firstPassRate ?? 100) >= 90 ? "text-green-600 dark:text-green-400" : "text-amber-600 dark:text-amber-400",
    },
    {
      label: "Scan Accuracy",
      value: stats?.accuracyRate ?? 0,
      unit: "%",
      tone: (stats?.accuracyRate ?? 100) >= ACCURACY_TARGET ? "text-green-600 dark:text-green-400" : "text-amber-600 dark:text-amber-400",
    },
  ];

  return (
    <div className="p-4 md:p-6 flex flex-col gap-6">
      <div className="flex items-center justify-between flex-wrap gap-3">
        <div>
          <h1 className="text-xl font-bold text-foreground flex items-center gap-2">
            <BarChart2 size={20} className="text-primary" />
            My Performance
          </h1>
          <p className="text-sm text-muted-foreground mt-0.5">{user?.name ?? "Operator"}</p>
        </div>
        <div className="flex gap-2">
          {[7, 14, 30].map((d) => (
            <button
              key={d}
              onClick={() => setDays(d)}
              className={`text-xs px-3 py-1.5 rounded-lg border transition-colors ${
                days === d
                  ? "border-primary bg-primary/10 text-primary"
                  : "border-border text-muted-foreground hover:text-foreground"
              }`}
            >
              {d}d
            </button>
          ))}
        </div>
      </div>

      {isLoading ? (
        <div className="flex items-center justify-center py-20 text-muted-foreground gap-2">
          <Loader2 size={18} className="animate-spin" />
          <span className="text-sm">Loading your stats…</span>
        </div>
      ) : isError ? (
        <div className="rounded-xl p-6 text-center bg-card border border-border">
          <p className="text-sm text-red-600 dark:text-red-400">
            Could not load your stats. Try again in a moment.
          </p>
        </div>
      ) : (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
            {kpis.map((k) => (
              <div key={k.label} className="rounded-xl p-4 flex flex-col gap-2 bg-card border border-border">
                <span className="text-[0.5625rem] font-bold uppercase tracking-widest text-muted-foreground">
                  {k.label}
                </span>
                <div className="flex items-end gap-1">
                  <span className={`font-mono text-3xl font-bold leading-none ${k.tone}`}>{k.value}</span>
                  {k.unit && <span className="font-mono text-sm text-muted-foreground mb-0.5">{k.unit}</span>}
                </div>
              </div>
            ))}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="rounded-xl p-4 bg-card border border-border">
              <h3 className="text-xs font-bold uppercase tracking-widest text-muted-foreground mb-4">
                Sessions per Day
              </h3>
              <ResponsiveContainer width="100%" height={190}>
                <BarChart data={daily}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                  <XAxis dataKey="label" tick={axisTick} />
                  <YAxis tick={axisTick} allowDecimals={false} />
                  <Tooltip contentStyle={tooltipStyle} />
                  <Bar dataKey="sessions" fill="hsl(var(--primary))" radius={[4, 4, 0, 0]} name="Sessions" />
                </BarChart>
              </ResponsiveContainer>
            </div>

            <div className="rounded-xl p-4 bg-card border border-border">
              <h3 className="text-xs font-bold uppercase tracking-widest text-muted-foreground mb-4">
                Scan Accuracy (%) — Target {ACCURACY_TARGET}%
              </h3>
              {acc.length === 0 ? (
                // The API omits days with no scans rather than plotting them as 0,
                // which would read as a catastrophic day instead of an idle one.
                <div className="h-[190px] flex items-center justify-center text-sm text-muted-foreground">
                  No scans in this period
                </div>
              ) : (
                <ResponsiveContainer width="100%" height={190}>
                  <LineChart data={acc}>
                    <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                    <XAxis dataKey="label" tick={axisTick} />
                    <YAxis domain={[0, 100]} tick={axisTick} unit="%" />
                    <Tooltip contentStyle={tooltipStyle} />
                    <ReferenceLine y={ACCURACY_TARGET} stroke="hsl(var(--muted-foreground))" strokeDasharray="4 2" />
                    <Line
                      type="monotone"
                      dataKey="accuracy"
                      stroke="#22c55e"
                      strokeWidth={2}
                      dot={false}
                      name="Accuracy"
                    />
                  </LineChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

          {(stats?.firstPassRate ?? 100) < 80 && (stats?.total ?? 0) > 0 && (
            <div className="rounded-xl p-4 flex items-start gap-3 bg-amber-500/10 border border-amber-500/30">
              <TrendingUp size={18} className="text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-semibold text-amber-600 dark:text-amber-400">
                  First-pass rate is below 80%
                </p>
                <p className="text-xs text-muted-foreground mt-1">
                  Check feeder positions against the BOM before scanning, and confirm the MPN on the spool
                  matches — including the alternate MPNs, which the system also accepts.
                </p>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
