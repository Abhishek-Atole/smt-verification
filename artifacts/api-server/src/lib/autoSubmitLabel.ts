/**
 * The one wording for an auto-submitted, incomplete changeover.
 *
 * WHY SHARED. This sentence appears on the QA board badge, in the session-detail payload, and in
 * the report's PDF and xlsx header. Four places, one fact — and four copies of a sentence drift.
 * The server renders it and every surface displays that string, so the client never holds its own
 * copy of the wording and cannot fall out of step with the report.
 *
 * "AT SUBMIT TIME" is load-bearing, not padding. The count is frozen when the session was promoted
 * and is deliberately never recomputed (see `auto_submitted_missing_count` in schema/sessions.ts):
 * QA working the queue afterwards drives the LIVE count to zero, and a label that read
 * "incomplete: 0 missing" would state the opposite of why the session was flagged. The wording has
 * to say when the number was true, or it becomes misleading exactly when it matters most.
 */
export function autoSubmitLabel(missingCount: number | null | undefined): string {
  const count = Number.isFinite(Number(missingCount)) ? Number(missingCount) : 0;
  const feeders = count === 1 ? "feeder" : "feeders";
  return `Auto-submitted, incomplete: ${count} ${feeders} missing at submit time`;
}
