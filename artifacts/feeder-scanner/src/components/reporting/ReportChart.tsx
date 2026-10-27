// @ts-nocheck
import React from "react";
import {
  LineChart,
  Line,
  BarChart,
  Bar,
  PieChart,
  Pie,
  Cell,
  XAxis,
  YAxis,
  CartesianGrid,
  Tooltip,
  Legend,
  ResponsiveContainer,
} from "recharts";

interface ReportChartProps {
  data: any[];
  reportType: string;
  metric?: "fpy" | "errors" | "volume";
  title: string;
}

const COLORS = [
  "#2457C5",
  "#16794C",
  "#C2410C",
  "#B42318",
  "#6B4FBB",
  "#2F855A",
  "#D97706",
  "#DC2626",
];

export const ReportChart: React.FC<ReportChartProps> = ({ data, reportType, metric = "fpy", title }) => {
  if (!data || data.length === 0) {
    return null;
  }

  switch (reportType) {
    case "fpy":
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">{title} Chart</h3>
          <ResponsiveContainer width="100%" height={300}>
            <LineChart data={data}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="date" />
              <YAxis label={{ value: "FPY %", angle: -90, position: "insideLeft" }} />
              <Tooltip />
              <Legend />
              <Line
                type="monotone"
                dataKey="fpy"
                stroke="#2457C5"
                name="FPY %"
                dot={{ r: 4 }}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
      );

    case "oee":
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">{title} Chart</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={data}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="sessionId" />
              <YAxis label={{ value: "Percentage %", angle: -90, position: "insideLeft" }} />
              <Tooltip />
              <Legend />
              <Bar dataKey="quality" fill="#2457C5" name="Quality %" />
              <Bar dataKey="efficiency" fill="#16794C" name="Efficiency" />
              <Bar dataKey="oee" fill="#C2410C" name="OEE %" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );

    case "operator":
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">{title} Chart</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={data}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="operatorName" />
              <YAxis yAxisId="left" label={{ value: "Pass Rate %", angle: -90, position: "insideLeft" }} />
              <YAxis yAxisId="right" orientation="right" label={{ value: "Speed (f/min)", angle: 90, position: "insideRight" }} />
              <Tooltip />
              <Legend />
              <Bar yAxisId="left" dataKey="passRate" fill="#2457C5" name="Pass Rate %" />
              <Bar yAxisId="right" dataKey="feedersPerMinute" fill="#16794C" name="Speed (f/min)" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );

    case "operator-comparison":
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">{title} Chart</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={data}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="operatorName" />
              <YAxis label={{ value: "Percentage %", angle: -90, position: "insideLeft" }} />
              <Tooltip />
              <Legend />
              <Bar dataKey="accuracy" fill="#2457C5" name="Accuracy %" />
              <Bar dataKey="errors" fill="#B42318" name="Errors %" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );

    case "feeder":
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Top 10 Feeders by Error Rate</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={data.slice(0, 10)}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="feederNumber" />
              <YAxis label={{ value: "Error Rate %", angle: -90, position: "insideLeft" }} />
              <Tooltip />
              <Legend />
              <Bar dataKey="errorRate" fill="#B42318" name="Error Rate %" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );

    case "trend": {
      // One axis, one unit: the metric selector changes BOTH series (daily + 7-day average)
      // so the chart never puts a percentage and a count on two y-scales.
      const key = metric === "errors" ? "failCount" : metric === "volume" ? "totalScans" : "passRate";
      const isPct = metric === "fpy";
      const chartData = data.map((row, i) => {
        const window = data.slice(Math.max(0, i - 6), i + 1);
        const avg = window.reduce((s, w) => s + Number(w[key] || 0), 0) / window.length;
        return {
          date: row.date,
          metricValue: Number(row[key] || 0),
          rolling: Math.round(avg * 100) / 100,
        };
      });
      const label = isPct ? "Pass Rate %" : metric === "errors" ? "Total Errors" : "Scan Volume";
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">{title} — {label}</h3>
          <ResponsiveContainer width="100%" height={300}>
            <LineChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="date" />
              <YAxis domain={isPct ? [0, 100] : undefined} tickFormatter={isPct ? (v) => `${v}%` : undefined} />
              <Tooltip formatter={(v: number) => [isPct ? `${v}%` : v, label]} />
              <Legend />
              <Line type="monotone" dataKey="metricValue" stroke="#2457C5" name={`Daily ${label}`} dot={false} />
              <Line type="monotone" dataKey="rolling" stroke="#B42318" name="7-Day Average" strokeWidth={2.5} dot={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      );
    }

    case "error-analysis": {
      // The Pareto table is per type+feeder; the chart rolls that up to the error TYPE, which
      // is the thing a supervisor acts on ("stop the mismatches", not "feeder 17 again").
      const byType = new Map<string, number>();
      for (const r of data) {
        byType.set(r.errorType, (byType.get(r.errorType) || 0) + Number(r.failCount || 0));
      }
      const chartData = Array.from(byType, ([errorType, failCount]) => ({ errorType, failCount }))
        .sort((a, b) => b.failCount - a.failCount)
        .slice(0, 10);
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Failures by Error Type</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="errorType" />
              <YAxis label={{ value: "Fail Count", angle: -90, position: "insideLeft" }} />
              <Tooltip />
              <Bar dataKey="failCount" fill="#B42318" name="Fail Count" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );
    }

    case "component":
      const top10Components = data.slice(0, 10);
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Top 10 Components by Usage</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={top10Components}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="mpn" />
              <YAxis yAxisId="left" label={{ value: "Usage Count", angle: -90, position: "insideLeft" }} />
              <YAxis yAxisId="right" orientation="right" label={{ value: "Fail Count", angle: 90, position: "insideRight" }} />
              <Tooltip />
              <Legend />
              <Bar yAxisId="left" dataKey="usageCount" fill="#2457C5" name="Usage" />
              <Bar yAxisId="right" dataKey="failCount" fill="#B42318" name="Failures" />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );

    case "feeder-reliability": {
      const chartData = data.slice(0, 10);
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Top 10 Worst Feeders</h3>
          <ResponsiveContainer width="100%" height={320}>
            <BarChart layout="vertical" data={chartData} margin={{ left: 12 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis type="number" allowDecimals={false} />
              <YAxis type="category" dataKey="feederNumber" width={90} />
              <Tooltip />
              <Bar dataKey="repeatFailures" fill="#B42318" name="Failures" radius={[0, 4, 4, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );
    }

    case "alarm": {
      const byDay = new Map<string, any>();
      for (const row of data) {
        const day = String(row.day ?? "").slice(0, 10);
        if (!day) continue;
        const entry = byDay.get(day) ?? { day, critical: 0, warning: 0, info: 0 };
        const severity =
          row.severity === "critical" || row.severity === "warning" ? row.severity : "info";
        entry[severity] += Number(row.mismatchCount || 0);
        byDay.set(day, entry);
      }
      const chartData = Array.from(byDay.values()).sort((a, b) => a.day.localeCompare(b.day));
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Alarms by Day and Severity</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="day" />
              <YAxis allowDecimals={false} />
              <Tooltip />
              <Legend />
              <Bar dataKey="critical" stackId="severity" fill="#B42318" name="Critical" />
              <Bar dataKey="warning" stackId="severity" fill="#B8860B" name="Warning" />
              <Bar dataKey="info" stackId="severity" fill="#2457C5" name="Info" radius={[2, 2, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );
    }

    case "lot-traceability": {
      const chartData = [...data]
        .sort((a, b) => Number(b.failCount || 0) - Number(a.failCount || 0))
        .slice(0, 10);
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Top 10 Lots by Failures</h3>
          <ResponsiveContainer width="100%" height={300}>
            <BarChart data={chartData}>
              <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" vertical={false} />
              <XAxis dataKey="lotNumber" />
              <YAxis allowDecimals={false} />
              <Tooltip />
              <Bar dataKey="failCount" fill="#B42318" name="Failures" radius={[4, 4, 0, 0]} />
            </BarChart>
          </ResponsiveContainer>
        </div>
      );
    }

    case "deviations": {
      const counts = { approved: 0, rejected: 0, pending: 0 } as Record<string, number>;
      for (const row of data) {
        const status = String(row.qaStatus ?? "pending");
        if (status in counts) counts[status] += 1;
      }
      const chartData = [
        { name: "Approved", value: counts.approved, fill: "#16794C" },
        { name: "Rejected", value: counts.rejected, fill: "#B42318" },
        { name: "Pending", value: counts.pending, fill: "#B8860B" },
      ].filter((d) => d.value > 0);
      if (chartData.length === 0) return null;
      return (
        <div className="rounded-xl border border-border bg-card p-6">
          <h3 className="text-[15px] font-semibold mb-4">Deviation Decisions</h3>
          <ResponsiveContainer width="100%" height={300}>
            <PieChart>
              <Pie
                data={chartData}
                dataKey="value"
                nameKey="name"
                innerRadius={60}
                outerRadius={110}
                label={(entry: any) => `${entry.name}: ${entry.value}`}
              >
                {chartData.map((entry) => (
                  <Cell key={entry.name} fill={entry.fill} />
                ))}
              </Pie>
              <Tooltip />
              <Legend />
            </PieChart>
          </ResponsiveContainer>
        </div>
      );
    }

    default:
      return null;
  }
};
