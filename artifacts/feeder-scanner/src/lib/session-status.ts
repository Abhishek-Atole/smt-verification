// One frontend definition of "which session statuses are still in flight".
// Mirrors TERMINAL_SESSION_STATUSES in api-server/src/lib/bomSnapshot.ts — the
// changeover flow moves sessions active → active_splicing (splicing phase) →
// splicing_pending_qa / pending_qa → qa_in_review → qa_confirmed, and those
// mid-flow states must keep counting as active everywhere in-flight sessions
// are listed (dashboard Active Sessions, the /feeder/sessions/active board).
export const TERMINAL_SESSION_STATUSES = ["completed", "cancelled", "incomplete"] as const;

export function isSessionInFlight(status: string | null | undefined): boolean {
  return !!status && !(TERMINAL_SESSION_STATUSES as readonly string[]).includes(status);
}
