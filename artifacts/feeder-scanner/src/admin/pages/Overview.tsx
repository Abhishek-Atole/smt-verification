import { useAdmin } from "../admin-context";
import MetricCard from "../components/MetricCard";
import StatusDot from "../components/StatusDot";
import ActivityFeed from "../components/ActivityFeed";
import MiniChart from "../components/MiniChart";
import { useEffect, useState } from "react";
import { ChevronRight, Database, Download, ScrollText, ShieldCheck, UserRound, Zap } from "lucide-react";
import { nowFormatted } from "../admin-storage";
import { useLocation } from "wouter";
import { ADMIN_ROUTE } from "../config";
import { c, panel, panelHeading } from "../theme";

const sectionBtn: React.CSSProperties = {
  width: "100%", padding: "0.55rem 0.75rem", background: c.surface,
  border: `1px solid ${c.border}`, borderRadius: 8, color: c.text,
  fontSize: 12, cursor: "pointer", fontFamily: "inherit", textAlign: "left",
  display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8,
  transition: "border-color 0.15s, background 0.15s",
};

export default function Overview() {
  const {
    users, auditLog, loginEvents, dbSize, auditIntegrity,
    storageAnalysis, ready,
  } = useAdmin();
  const [now, setNow] = useState(nowFormatted());
  const [, setLocation] = useLocation();

  useEffect(() => {
    const id = setInterval(() => setNow(nowFormatted()), 1000);
    return () => clearInterval(id);
  }, []);

  if (!ready) {
    return <div style={{ color: c.faint, textAlign: "center", padding: "4rem" }}>Loading command center…</div>;
  }

  const activeCount = users.filter((u) => u.isActive).length;
  const chainBroken = !!auditIntegrity?.brokenAt;

  const todayStr = new Date().toISOString().slice(0, 10);
  const loginToday = loginEvents.filter((e) => {
    const d = new Date(e.createdAt);
    return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === todayStr;
  });
  const successToday = loginToday.filter((e) => e.result === "success").length;
  const failToday = loginToday.filter((e) => e.result === "failure").length;

  const dbLatest = dbSize && dbSize.samples.length > 0 ? dbSize.samples[dbSize.samples.length - 1] : null;
  const dbMB = dbLatest ? (dbLatest.sizeBytes / 1024 / 1024).toFixed(1) : "—";
  const dbPct = dbLatest && dbSize ? ((dbLatest.sizeBytes / dbSize.maxBytes) * 100).toFixed(0) : "—";

  // Successful logins per day across the last 7 days (oldest → newest), from real events.
  const loginSeries = (() => {
    const buckets = Array(7).fill(0);
    loginEvents.forEach((e) => {
      if (e.result !== "success") return;
      const t = new Date(e.createdAt).getTime();
      if (Number.isNaN(t)) return;
      const dayIdx = Math.floor((Date.now() - t) / 86400_000);
      if (dayIdx >= 0 && dayIdx <= 6) buckets[6 - dayIdx]++;
    });
    return buckets;
  })();

  const recentLogins = loginEvents.slice(0, 5);

  return (
    <div>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "1.5rem", gap: 12, flexWrap: "wrap" }}>
        <div>
          <div style={{ fontSize: 10, color: c.faint, letterSpacing: "0.16em", fontWeight: 700, marginBottom: 4 }}>
            UCAL ELECTRONICS &middot; ADMIN CONSOLE
          </div>
          <h1 style={{ fontSize: 22, fontWeight: 700, margin: 0, color: c.text, letterSpacing: "-0.01em" }}>
            Command Center
          </h1>
        </div>
        <span
          style={{
            display: "inline-flex", alignItems: "center", gap: 7, fontSize: 11, color: c.dim,
            padding: "5px 10px", borderRadius: 999, border: `1px solid ${c.border}`, background: c.accentSoft,
          }}
        >
          <span style={{ width: 6, height: 6, borderRadius: "50%", background: c.ok, boxShadow: `0 0 6px ${c.ok}88` }} aria-hidden="true" />
          Live &middot; synced {now}
        </span>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 12, marginBottom: "1.5rem" }}>
        <MetricCard label="Users" value={users.length} sub={`${activeCount} active`} icon="👤" color={c.accent} />
        <MetricCard label="DB Size" value={`${dbMB} MB`} sub={dbPct === "—" ? "no samples" : `${dbPct}% of budget`} icon="💾" color={c.accent} />
        <MetricCard label="Logins Today" value={successToday} sub={`${failToday} failed`} trend={failToday > 0 ? "down" : "up"} color={failToday > 0 ? c.danger : c.ok} />
        <MetricCard label="Audit Events" value={auditLog.length} sub={`chain ${chainBroken ? "broken" : "intact"}`} icon="📋" color={chainBroken ? c.danger : c.ok} />
      </div>

      <div style={{ display: "flex", gap: 16, marginBottom: "1.5rem", flexWrap: "wrap" }}>
        <div style={{ ...panel, flex: 2, minWidth: 320 }}>
          <h2 style={panelHeading}>Login Activity (today)</h2>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr auto", gap: 14, alignItems: "end" }}>
            <div>
              <div style={{ fontSize: 10, color: c.faint, textTransform: "uppercase", letterSpacing: "0.08em" }}>Successful</div>
              <div style={{ fontSize: 26, fontWeight: 700, color: c.ok, fontVariantNumeric: "tabular-nums", lineHeight: 1.15 }}>{successToday}</div>
            </div>
            <div>
              <div style={{ fontSize: 10, color: c.faint, textTransform: "uppercase", letterSpacing: "0.08em" }}>Failed</div>
              <div style={{ fontSize: 26, fontWeight: 700, color: failToday ? c.danger : c.ok, fontVariantNumeric: "tabular-nums", lineHeight: 1.15 }}>{failToday}</div>
            </div>
            {loginSeries.some((n) => n > 0) && (
              <div>
                <div style={{ fontSize: 10, color: c.faint, marginBottom: 4, textAlign: "right" }}>Successful logins (7 days)</div>
                <MiniChart data={loginSeries} color={c.accent} type="bar" width={220} height={40} />
              </div>
            )}
          </div>
        </div>

        <div style={{ ...panel, flex: 1, minWidth: 260 }}>
          <h2 style={panelHeading}>localStorage Breakdown</h2>
          {storageAnalysis && Object.keys(storageAnalysis.byModule).length > 0 && Object.entries(storageAnalysis.byModule).map(([mod, bytes]) => {
            const pct = storageAnalysis.totalBytes > 0 ? (bytes / storageAnalysis.totalBytes) * 100 : 0;
            const colors: Record<string, string> = { main: "#f59e0b", admin: "#8b5cf6" };
            return (
              <div key={mod} style={{ marginBottom: 10 }}>
                <div style={{ display: "flex", justifyContent: "space-between", fontSize: 11, color: c.dim, marginBottom: 3 }}>
                  <span style={{ textTransform: "capitalize" }}>{mod}</span>
                  <span style={{ fontVariantNumeric: "tabular-nums" }}>{(bytes / 1024).toFixed(1)} KB</span>
                </div>
                <div style={{ height: 5, background: c.border, borderRadius: 999, overflow: "hidden" }}>
                  <div style={{ width: `${pct}%`, height: "100%", background: colors[mod] ?? c.accent, borderRadius: 999 }} />
                </div>
              </div>
            );
          })}
          {!storageAnalysis || Object.keys(storageAnalysis.byModule).length === 0 ? (
            <div style={{ fontSize: 12, color: c.ghost }}>No storage analysis yet</div>
          ) : null}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 16, marginBottom: "1.5rem" }}>
        <div style={panel}>
          <h2 style={panelHeading}>
            <ScrollText style={{ width: 12, height: 12, verticalAlign: "-2px", marginRight: 6, color: c.accent }} />
            Recent Audit Events
          </h2>
          <ActivityFeed entries={auditLog} max={5} />
        </div>

        <div style={panel}>
          <h2 style={panelHeading}>
            <UserRound style={{ width: 12, height: 12, verticalAlign: "-2px", marginRight: 6, color: c.accent }} />
            Recent Logins ({loginEvents.length})
          </h2>
          {recentLogins.length === 0 ? (
            <div style={{ fontSize: 12, color: c.ghost, textAlign: "center", padding: "0.5rem 0" }}>No login events</div>
          ) : (
            recentLogins.map((e) => (
              <div key={e.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "0.4rem 0", fontSize: 12, borderBottom: `1px solid ${c.border}55` }}>
                <span style={{ color: c.dim, fontVariantNumeric: "tabular-nums" }}>{e.employeeId ?? "unknown"}</span>
                <span style={{
                  fontSize: 9, padding: "2px 7px", borderRadius: 999, textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 700,
                  background: e.result === "success" ? c.okSoft : c.dangerSoft, color: e.result === "success" ? c.ok : c.danger,
                }}>{e.result}</span>
              </div>
            ))
          )}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(320px, 1fr))", gap: 16 }}>
        <div style={panel}>
          <h2 style={panelHeading}>
            <ShieldCheck style={{ width: 12, height: 12, verticalAlign: "-2px", marginRight: 6, color: chainBroken ? c.danger : c.ok }} />
            Integrity Status
          </h2>
          {auditIntegrity ? (
            <div style={{ fontSize: 12, color: c.dim }}>
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 6 }}>
                <StatusDot status={chainBroken ? "critical" : "healthy"} pulse />
                <span style={{ fontWeight: 700, color: chainBroken ? c.danger : c.ok, letterSpacing: "0.04em", fontSize: 12 }}>
                  {chainBroken ? "CHAIN BREAK DETECTED" : "ALL CLEAR"}
                </span>
              </div>
              <div style={{ fontVariantNumeric: "tabular-nums" }}>{auditIntegrity.total.toLocaleString()} audit rows verified</div>
              {chainBroken && <div style={{ color: c.warn, marginTop: 4 }}>First break at row #{auditIntegrity.brokenAt!.id}</div>}
            </div>
          ) : (
            <div style={{ fontSize: 12, color: c.ghost }}>Integrity status unavailable</div>
          )}
        </div>

        <div style={panel}>
          <h2 style={panelHeading}>
            <Zap style={{ width: 12, height: 12, verticalAlign: "-2px", marginRight: 6, color: c.accent }} />
            Quick Actions
          </h2>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {[
              { label: "Verify audit chain", target: `${ADMIN_ROUTE}/integrity`, icon: ShieldCheck },
              { label: "Create backup", target: `${ADMIN_ROUTE}/data`, icon: Database },
              { label: "Manage users", target: `${ADMIN_ROUTE}/users`, icon: UserRound },
            ].map(({ label, target, icon: Icon }) => (
              <button
                key={target}
                onClick={() => setLocation(target)}
                style={sectionBtn}
                onMouseEnter={(e) => { e.currentTarget.style.background = c.accentSoft; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = c.surface; }}
              >
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                  <Icon style={{ width: 13, height: 13, color: c.accent }} strokeWidth={1.75} />
                  {label}
                </span>
                <ChevronRight style={{ width: 13, height: 13, color: c.ghost }} />
              </button>
            ))}
            <button
              onClick={() => {
                const csv = "timestamp,action,actor,details,outcome\n" + auditLog.map((e) =>
                  `"${e.timestamp}","${e.action}","${e.actor}","${e.details.replace(/"/g, '""')}","${e.outcome}"`
                ).join("\n");
                const blob = new Blob(["﻿" + csv], { type: "text/csv" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `audit-log-${nowFormatted().replace(/[/: ]/g, "-")}.csv`;
                a.click();
                URL.revokeObjectURL(url);
              }}
              style={sectionBtn}
              onMouseEnter={(e) => { e.currentTarget.style.background = c.accentSoft; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = c.surface; }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
                <Download style={{ width: 13, height: 13, color: c.accent }} strokeWidth={1.75} />
                Export audit log
              </span>
              <ChevronRight style={{ width: 13, height: 13, color: c.ghost }} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
