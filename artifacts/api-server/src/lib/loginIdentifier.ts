/**
 * Pick the account for a login identifier.
 *
 * Employee IDs are stored in mixed case and matched case-insensitively, so the same
 * input can hit more than one row (e.g. `Suraj_Gurav` and `suraj_gurav`). An exact
 * spelling wins; when there is no unique answer, refuse rather than letting the query
 * planner decide which account the caller logs into.
 */
export function pickUniqueLoginCandidate<T extends { id: string; username: string }>(
  rows: T[],
  identifier: string
): { candidate: T | null; ambiguous: boolean } {
  if (rows.length === 0) return { candidate: null, ambiguous: false };

  const exact = rows.filter((row) => row.username === identifier);
  if (exact.length === 1) return { candidate: exact[0], ambiguous: false };
  if (exact.length > 1) return { candidate: null, ambiguous: true };

  if (rows.length === 1) return { candidate: rows[0], ambiguous: false };
  return { candidate: null, ambiguous: true };
}
