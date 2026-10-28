// Premium dark console palette + shared chrome styles for the admin portal.
// The shell, admin nav, Overview and the shared card components pull from here;
// individual admin pages keep their own panel colors (#111827 family) so the
// whole portal stays visually coherent without a page-by-page restyle.

import type { CSSProperties } from "react";

export const c = {
  bg: "#0a0e1a",
  surface: "#0d1224",
  panel: "#111827",
  border: "#1e2a3a",
  borderSoft: "rgba(56,189,248,0.14)",
  text: "#e2e8f0",
  dim: "#94a3b8",
  faint: "#64748b",
  ghost: "#475569",
  accent: "#38bdf8",
  accentSoft: "rgba(56,189,248,0.09)",
  ok: "#34d399",
  okSoft: "rgba(52,211,153,0.12)",
  warn: "#fbbf24",
  warnSoft: "rgba(251,191,36,0.12)",
  danger: "#f87171",
  dangerSoft: "rgba(248,113,113,0.12)",
} as const;

export const monoStack =
  "'JetBrains Mono','Fira Code',ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

export const panel: CSSProperties = {
  background: c.panel,
  border: `1px solid ${c.border}`,
  borderRadius: 12,
  padding: "1.25rem",
};

export const panelHeading: CSSProperties = {
  fontSize: 11,
  color: c.dim,
  fontWeight: 700,
  margin: "0 0 0.75rem",
  textTransform: "uppercase",
  letterSpacing: "0.1em",
};

export const chip: CSSProperties = {
  fontSize: 10,
  padding: "2px 8px",
  borderRadius: 999,
  textTransform: "uppercase",
  letterSpacing: "0.08em",
  fontWeight: 700,
  border: `1px solid ${c.border}`,
  background: c.accentSoft,
  color: c.accent,
};
