/**
 * Phase 1.4 — a changeover nobody submitted: promoted to QA by the stale-session job because it sat
 * untouched past the idle window, with the feeder count that was missing when it went.
 *
 * THE TEXT IS PASSED IN, NEVER COMPOSED HERE. The server renders the sentence once
 * (`autoSubmitLabel` on the board row, `summary.autoSubmitNote` in the report) so this badge, the
 * report PDF and the xlsx header cannot drift apart. A local copy of the wording here would be a
 * fourth place for the same sentence to rot. This component owns only the styling.
 */
export function AutoSubmittedBadge({ label }: { label: string }) {
  return (
    <span
      className="inline-block px-2 py-0.5 text-[0.625rem] font-mono font-bold rounded-sm uppercase tracking-wide bg-destructive/10 text-destructive border border-destructive/30"
      title={label}
    >
      {label}
    </span>
  );
}
