import { useLocation } from "wouter";
import {
  Activity, BadgeCheck, Bell, Database, FileKey, FileOutput, Gauge, KeyRound,
  LayoutDashboard, LockKeyhole, LogOut, Printer, ScrollText, ShieldCheck, Users,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { ADMIN_ROUTE } from "../config";
import { c, monoStack } from "../theme";

interface NavItem {
  path: string;
  label: string;
  icon: LucideIcon;
}

const NAV_SECTIONS: Array<{ title: string; items: NavItem[] }> = [
  {
    title: "Operations",
    items: [
      { path: "overview", label: "Overview", icon: LayoutDashboard },
      { path: "users", label: "Users", icon: Users },
      { path: "audit", label: "Audit Log", icon: ScrollText },
    ],
  },
  {
    title: "System",
    items: [
      { path: "health", label: "System Health", icon: Activity },
      { path: "data", label: "Data Management", icon: Database },
      { path: "performance", label: "Performance", icon: Gauge },
    ],
  },
  {
    title: "Security",
    items: [
      { path: "security", label: "Security", icon: KeyRound },
      { path: "access", label: "Access Control", icon: LockKeyhole },
      { path: "integrity", label: "Integrity", icon: ShieldCheck },
      { path: "notifications", label: "Notifications", icon: Bell },
    ],
  },
  {
    title: "Tools",
    items: [
      { path: "labels", label: "Print Labels", icon: Printer },
      { path: "reports", label: "Report Output", icon: FileOutput },
      { path: "verification-settings", label: "200% QA Verification", icon: BadgeCheck },
      { path: "license", label: "License", icon: FileKey },
    ],
  },
];

export default function AdminNav({ onLogout }: { onLogout: () => void }) {
  const [location, setLocation] = useLocation();
  const base = ADMIN_ROUTE;
  const current = location.replace(base, "").replace(/^\//, "") || "overview";

  function handleNav(path: string) {
    setLocation(`${base}/${path}`);
  }

  return (
    <nav
      style={{
        width: 232, background: c.surface, borderRight: `1px solid ${c.border}`,
        display: "flex", flexDirection: "column", padding: "1.5rem 0 1rem", flexShrink: 0,
        height: "100vh",
      }}
    >
      <div style={{ padding: "0 1.25rem", marginBottom: "1.5rem", display: "flex", alignItems: "center", gap: 10 }}>
        <span
          style={{
            width: 30, height: 30, borderRadius: 8, flexShrink: 0,
            background: c.accentSoft, border: `1px solid ${c.border}`, color: c.accent,
            display: "inline-flex", alignItems: "center", justifyContent: "center",
          }}
        >
          <ShieldCheck className="w-4 h-4" />
        </span>
        <div>
          <div style={{ fontSize: 11, color: c.accent, letterSpacing: "0.12em", fontWeight: 700 }}>
            UCAL ADMIN
          </div>
          <div style={{ fontSize: 10, color: c.ghost, marginTop: 1 }}>Control Panel</div>
        </div>
      </div>

      <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        {NAV_SECTIONS.map((section, si) => (
          <div key={section.title}>
            {si > 0 && <div style={{ height: 1, background: c.border, opacity: 0.6, margin: "0.6rem 1.25rem" }} />}
            <div style={{ fontSize: 9, color: c.ghost, textTransform: "uppercase", letterSpacing: "0.14em", fontWeight: 700, padding: "0.5rem 1.25rem 0.35rem" }}>
              {section.title}
            </div>
            {section.items.map((item) => {
              const active = current === item.path;
              const Icon = item.icon;
              return (
                <button
                  key={item.path}
                  onClick={() => handleNav(item.path)}
                  aria-current={active ? "page" : undefined}
                  style={{
                    display: "flex", alignItems: "center", gap: 10, width: "100%",
                    padding: "0.5rem 1.25rem", border: "none",
                    background: active ? c.accentSoft : "transparent",
                    color: active ? c.accent : c.faint, fontSize: 13, cursor: "pointer",
                    borderLeft: active ? `2px solid ${c.accent}` : "2px solid transparent",
                    fontFamily: monoStack, textAlign: "left",
                    transition: "color 0.15s, background 0.15s",
                  }}
                  onMouseEnter={(e) => { if (!active) e.currentTarget.style.background = "rgba(148,163,184,0.06)"; }}
                  onMouseLeave={(e) => { if (!active) e.currentTarget.style.background = "transparent"; }}
                >
                  <Icon style={{ width: 15, height: 15, flexShrink: 0 }} strokeWidth={1.75} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        ))}
      </div>

      <div style={{ padding: "0.75rem 1.25rem 0", borderTop: `1px solid ${c.border}` }}>
        <button
          onClick={onLogout}
          style={{
            width: "100%", padding: "0.5rem 0.75rem", background: "transparent",
            border: `1px solid ${c.border}`, borderRadius: 8, color: c.dim,
            fontSize: 12, cursor: "pointer", fontFamily: monoStack,
            display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8,
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "rgba(148,163,184,0.06)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
        >
          <LogOut style={{ width: 13, height: 13 }} />
          Lock session
        </button>
        <div style={{ fontSize: 10, color: c.ghost, marginTop: 8, textAlign: "center" }}>
          v2.0 &middot; Admin
        </div>
      </div>
    </nav>
  );
}
