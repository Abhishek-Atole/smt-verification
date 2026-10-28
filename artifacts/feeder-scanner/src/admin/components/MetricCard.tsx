import type { CSSProperties } from "react";
import { c } from "../theme";

interface Props {
  label: string;
  value: string | number;
  sub?: string;
  trend?: "up" | "down" | "flat";
  icon?: string;
  color?: string;
}

const TREND_COLORS: Record<string, string> = { up: c.ok, down: c.danger, flat: c.dim };
const TREND_ARROWS: Record<string, string> = { up: "↑", down: "↓", flat: "→" };

export default function MetricCard({ label, value, sub, trend, icon, color }: Props) {
  const accent = color ?? c.accent;

  const iconChip: CSSProperties | undefined = icon
    ? {
        fontFamily: "'Emoji One Color','Apple Color Emoji','Segoe UI Emoji',sans-serif",
        fontSize: 13, color: c.text,
        width: 30, height: 30, borderRadius: 8, display: "inline-flex",
        alignItems: "center", justifyContent: "center",
        background: "rgba(148,163,184,0.07)", border: `1px solid ${c.border}`,
      }
    : undefined;

  return (
    <div
      style={{
        background: c.panel, border: `1px solid ${c.border}`, borderRadius: 12, padding: "0.9rem 1.1rem",
        display: "flex", flexDirection: "column", gap: 6, minHeight: 92,
        transition: "border-color 0.15s",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.borderColor = c.borderSoft; }}
      onMouseLeave={(e) => { e.currentTarget.style.borderColor = c.border; }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span style={{ fontSize: 10, color: c.faint, textTransform: "uppercase", letterSpacing: "0.1em", fontWeight: 700 }}>
          {label}
        </span>
        {icon && <span style={iconChip} aria-hidden="true">{icon}</span>}
      </div>
      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
        <span
          style={{
            fontSize: 30, fontWeight: 700, color: c.text, lineHeight: 1,
            fontVariantNumeric: "tabular-nums", letterSpacing: "-0.01em",
          }}
        >
          {value}
        </span>
        {trend && (
          <span style={{ fontSize: 13, color: trend === "down" ? c.danger : c.ok }} aria-hidden="true">
            {TREND_ARROWS[trend]}
          </span>
        )}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, minHeight: 15 }}>
        <span style={{ width: 6, height: 6, borderRadius: "50%", background: accent, flexShrink: 0 }} aria-hidden="true" />
        {sub && <span style={{ fontSize: 11, color: c.faint }}>{sub}</span>}
      </div>
    </div>
  );
}
