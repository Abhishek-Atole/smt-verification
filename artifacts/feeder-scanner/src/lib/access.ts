// Who is allowed to open which page.
//
// This exists because the sidebar and the route guards used to be two separate
// hand-maintained lists, and they drifted: `layout.tsx` granted wider roles than
// `App.tsx`'s ProtectedRoute, so four nav entries rendered as links that could
// only bounce you to `/` (and for admin, `/` was denied too, leaving a blank
// page). Both files now read this one table, so a page's roles are stated once
// and the nav can no longer advertise something the guard rejects.
//
// The gate is a UX boundary, not a security boundary — the API enforces its own
// roles in `api-server/src/middleware/auth.ts`. Where the two disagree, the API
// is broader on purpose: the live-changeover runtime endpoints stay open so a
// session can't be blocked mid-scan (see routes/sessions.ts scans/splices).
export type Role = "operator" | "qa" | "supervisor" | "admin" | "storekeeper";

export const PAGE_ACCESS = {
  // Advisory for every role: it is the landing page after login.
  dashboard: ["supervisor", "qa", "operator", "admin"],
  // New Session / Active Sessions / Session History — production's own screens.
  // QA keeps a read of Active Sessions (what is coming to the queue) but not the
  // ability to start a changeover. Admin no longer sees any of the three: it could
  // never open them (the guards excluded it), so they were dead links.
  newSession: ["supervisor", "operator"],
  activeSessions: ["supervisor", "operator", "qa"],
  sessionHistory: ["supervisor", "operator", "qa"],
  // Operator-only: these endpoints report the caller's own numbers, so showing
  // them to a privileged role would present the whole floor's data under a
  // "My Performance" heading.
  sessionsMine: ["operator"],
  myStats: ["operator"],
  // Quality is QA's work. A supervisor keeps oversight through the Dashboard / Real-Time
  // Dashboard / Analytics instead of working the queue itself.
  //
  // Deviations is the exception, deliberately: a supervisor gets READ access so they can see
  // what was substituted and why without being able to decide it — approve/reject stay qa-only
  // server-side, and the page renders read-only for them. This is a reversal of the earlier
  // "supervisor drops all four Quality screens" call, made when the history work landed and a
  // supervisor could otherwise see a deviation only inside a finished report.
  qaQueue: ["qa"],
  deviations: ["qa", "supervisor"],
  qaRejections: ["qa"],
  bypassTracking: ["qa"],
  bomManager: ["supervisor"],
  reports: ["supervisor", "qa"],
  realTimeDashboard: ["supervisor", "qa"],
  analytics: ["supervisor", "qa"],
  // Masters screens: the rosters that populate the New Session dropdowns.
  manageApprovers: ["qa", "supervisor", "admin"],
  monitoring: ["admin"],
  // Carries permanent delete, so this one is genuinely destructive.
  trashBin: ["qa", "supervisor", "admin"],
} as const;
