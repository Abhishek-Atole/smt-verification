import type { CSSProperties } from "react";
import { c } from "../theme";

interface Props {
  status: "healthy" | "warning" | "critical";
  pulse?: boolean;
  label?: string | false;
  size?: number;
}

const COLORS: Record<string, string> = { healthy: c.ok, warning: c.warn, critical: c.danger };
const LABELS = { healthy: "Healthy", warning: "Warning", critical: "Critical" };

export default function StatusDot({ status, pulse, label, size = 10 }: Props) {
  const color = COLORS[status];

  const halo: CSSProperties = pulse
    ? { boxShadow: `0 0 0 3px ${color}22, 0 0 8px ${color}55` }
    : { boxShadow: `0 0 0 3px ${color}18` };

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 7, fontSize: 12 }}>
      <span
        style={{
          width: size, height: size, borderRadius: "50%", background: color,
          display: "inline-block", flexShrink: 0,
          animation: pulse ? "adminPulse 2s ease-in-out infinite" : undefined,
          ...halo,
        }}
        aria-hidden="true"
      />
      {label !== false && <span style={{ color, fontWeight: 600 }}>{label ?? LABELS[status]}</span>}
    </span>
  );
}
