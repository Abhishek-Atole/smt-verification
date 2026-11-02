import { useState, useMemo, useEffect } from "react";
import { useAdmin } from "../admin-context";
import MiniChart from "../components/MiniChart";

type Period = 7 | 30 | 90;

export default function PerformancePage() {
  const { dailyMetrics, refreshAll, refreshDailyMetrics, ready } = useAdmin();
  const [period, setPeriod] = useState<Period>(30);
  // Realtime: poll the daily rollup every 30s. Pause-and-browse beats trying to read numbers
  // that repaint under you; a paused chip makes that explicit.
  const [live, setLive] = useState(true);
  const [updatedAt, setUpdatedAt] = useState<string>("—");

  useEffect(() => {
    if (!live) return;
    let stop = false;
    const tick = async () => {
      await refreshDailyMetrics();
      if (!stop) setUpdatedAt(new Date().toLocaleTimeString("en-US", { hour12: true }));
    };
    void tick();
    const id = setInterval(tick, 30_000);
    return () => { stop = true; clearInterval(id); };
  }, [live, refreshDailyMetrics]);

  // dailyMetrics is a zero-filled series from /api/admin/metrics/daily (oldest → newest),
  // so a quiet day is a real 0 rather than a gap the chart has to interpolate over.
  const sliced = useMemo(() => dailyMetrics.slice(-period), [dailyMetrics, period]);

  const loginSuccesses = sliced.map((m) => m.loginSuccesses);
  const loginFailures = sliced.map((m) => m.loginFailures);
  const scanEvents = sliced.map((m) => m.scanEvents);
  const exportEvents = sliced.map((m) => m.exportEvents);
  const errorCounts = sliced.map((m) => m.errorCount);

  // Compare the last 7 FULL days to the 7 before them. This is deliberately independent of
  // the period toggle: at 7d there is no previous week inside the slice, which is why the
  // old version silently compared against an empty array and reported 0%.
  const thisWeek = dailyMetrics.slice(-8, -1);
  const prevWeek = dailyMetrics.slice(-15, -8);
  const compare = (field: "loginSuccesses" | "scanEvents" | "exportEvents" | "errorCount") => {
    const now = thisWeek.reduce((s, m) => s + m[field], 0);
    const prev = prevWeek.reduce((s, m) => s + m[field], 0);
    return { now, prev, delta: prev > 0 ? Math.round(((now - prev) / prev) * 1000) / 10 : null };
  };

  const periodBtn = (p: Period): React.CSSProperties => ({
    padding: "0.4rem 0.75rem", border: "none", borderRadius: 6, fontSize: 12, cursor: "pointer",
    fontFamily: "inherit", background: period === p ? "#00d4ff" : "#0d1224",
    color: period === p ? "#0a0e1a" : "#64748b", fontWeight: period === p ? 600 : 400,
  });

  const cardStyle: React.CSSProperties = {
    background: "#111827", border: "1px solid #1e2a3a", borderRadius: 10, padding: "1.25rem",
  };

  const card = (label: string, cmp: ReturnType<typeof compare>, color: string, invert = false) => (
    <div key={label} style={cardStyle}>
      <div style={{ fontSize: 11, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.06em", marginBottom: 4 }}>{label}</div>
      <div style={{ fontSize: 22, fontWeight: 700, color }}>{cmp.now}</div>
      <div style={{ fontSize: 11, color: cmp.delta === null ? "#64748b" : (cmp.delta > 0) !== invert ? "#00ff88" : (invert ? "#ff4444" : "#64748b") }}>
        {cmp.delta === null ? "no prior week" : `${cmp.delta > 0 ? "+" : ""}${cmp.delta}% vs last week`}
      </div>
    </div>
  );

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem" }}>
        <h1 style={{ fontSize: 20, fontWeight: 700, margin: 0, color: "#e2e8f0" }}>
          Performance
        </h1>
        <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
          <span style={{ fontSize: 11, color: "#64748b", marginRight: 6 }}>
            {updatedAt === "—" ? "" : `updated ${updatedAt}`}
          </span>
          <button
            onClick={() => setLive((v) => !v)}
            title={live ? "Auto-update every 30 s (click to pause)" : "Click to resume live updates"}
            style={{
              ...periodBtn(period), background: "transparent", border: `1px solid ${live ? "rgba(0,255,136,0.4)" : "#1e2a3a"}`,
              color: live ? "#00ff88" : "#64748b", marginRight: 6, display: "flex", alignItems: "center", gap: 5,
            }}
          >
            <span style={{
              width: 7, height: 7, borderRadius: "50%", background: live ? "#00ff88" : "#64748b",
              animation: live ? "adminPulse 2s ease-in-out infinite" : "none",
            }} />
            {live ? "LIVE 30s" : "PAUSED"}
          </button>
          <button
            onClick={() => refreshAll()}
            style={{ ...periodBtn(period), background: "transparent", border: "1px solid #1e2a3a", color: "#94a3b8", marginRight: 6 }}
          >
            Refresh
          </button>
          <button style={periodBtn(7)} onClick={() => setPeriod(7)}>7d</button>
          <button style={periodBtn(30)} onClick={() => setPeriod(30)}>30d</button>
          <button style={periodBtn(90)} onClick={() => setPeriod(90)}>90d</button>
        </div>
      </div>

      {ready && dailyMetrics.length === 0 && (
        <div style={{
          marginBottom: "1.5rem", padding: "0.75rem", borderRadius: 6, fontSize: 12,
          background: "rgba(255,170,0,0.1)", border: "1px solid rgba(255,170,0,0.3)", color: "#ffaa00",
        }}>
          No metrics returned — the admin metrics endpoint did not respond. Check the API is running and retry.
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: 12, marginBottom: "1.5rem" }}>
        {card("Logins", compare("loginSuccesses"), "#00ff88")}
        {card("Scans", compare("scanEvents"), "#00d4ff")}
        {card("Exports", compare("exportEvents"), "#8b5cf6")}
        {card("Errors", compare("errorCount"), "#ff4444", true)}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16, marginBottom: "1.5rem" }}>
        <div style={cardStyle}>
          <div style={{ fontSize: 13, color: "#94a3b8", fontWeight: 600, marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            Login Activity
          </div>
          <div style={{ display: "flex", gap: "1rem", alignItems: "flex-end" }}>
            <div>
              <div style={{ fontSize: 11, color: "#64748b" }}>Successes</div>
              <MiniChart data={loginSuccesses} color="#00ff88" type="bar" width={200} height={40} />
            </div>
            <div>
              <div style={{ fontSize: 11, color: "#64748b" }}>Failures</div>
              <MiniChart data={loginFailures} color="#ff4444" type="bar" width={200} height={40} />
            </div>
          </div>
        </div>
        <div style={cardStyle}>
          <div style={{ fontSize: 13, color: "#94a3b8", fontWeight: 600, marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            Scan Volume
          </div>
          <MiniChart data={scanEvents} color="#00d4ff" type="bar" width={400} height={40} />
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 16 }}>
        <div style={cardStyle}>
          <div style={{ fontSize: 13, color: "#94a3b8", fontWeight: 600, marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            Export Events
          </div>
          <MiniChart data={exportEvents} color="#8b5cf6" type="line" width={400} height={40} />
        </div>
        <div style={cardStyle}>
          <div style={{ fontSize: 13, color: "#94a3b8", fontWeight: 600, marginBottom: 8, textTransform: "uppercase", letterSpacing: "0.06em" }}>
            Error Events
          </div>
          <MiniChart data={errorCounts} color="#ff4444" type="bar" width={400} height={40} />
        </div>
      </div>
    </div>
  );
}
