import type { AuditEntry } from "../admin-types";
import { c } from "../theme";

interface Props {
  entries: AuditEntry[];
  max?: number;
}

const OUTCOME_STYLES: Record<string, { bg: string; color: string }> = {
  success: { bg: c.okSoft, color: c.ok },
  failure: { bg: c.dangerSoft, color: c.danger },
  warning: { bg: c.warnSoft, color: c.warn },
};

export default function ActivityFeed({ entries, max = 5 }: Props) {
  const shown = entries.slice(-max).reverse();

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
      {shown.length === 0 && (
        <div style={{ fontSize: 12, color: c.ghost, textAlign: "center", padding: "1rem 0" }}>
          No recent events
        </div>
      )}
      {shown.map((e) => {
        const style = OUTCOME_STYLES[e.outcome] ?? OUTCOME_STYLES.success;
        return (
          <div
            key={e.id}
            style={{
              display: "flex", alignItems: "center", gap: 8, padding: "0.45rem 0.6rem",
              background: "rgba(148,163,184,0.05)", border: `1px solid ${c.border}66`, borderRadius: 8, fontSize: 12,
            }}
          >
            <span style={{
              width: 7, height: 7, borderRadius: "50%", background: style.color,
              flexShrink: 0, boxShadow: `0 0 6px ${style.color}55`,
            }} aria-hidden="true" />
            <span style={{ color: c.faint, flexShrink: 0, fontSize: 11, fontVariantNumeric: "tabular-nums" }}>
              {e.timestamp.split(" ")[1]}
            </span>
            <span style={{ color: c.text, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {e.details}
            </span>
            <span style={{
              fontSize: 9, padding: "2px 6px", borderRadius: 999, background: style.bg, color: style.color,
              flexShrink: 0, textTransform: "uppercase", letterSpacing: "0.06em", fontWeight: 700,
            }}>
              {e.outcome}
            </span>
          </div>
        );
      })}
    </div>
  );
}
