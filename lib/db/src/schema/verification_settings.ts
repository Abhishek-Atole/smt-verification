import { pgTable, boolean, text, timestamp } from "drizzle-orm/pg-core";

// Single-row config (id is always TRUE — same pattern as report_output_settings and
// security_settings), edited from the admin dashboard.
//
// Admin-controlled quality gate. With it ON (the default, and the behaviour every existing
// session was created under) submitting splicing sends the changeover to the QA 200%
// verification queue. With it OFF the splices are auto-approved at submission instead: the
// step is not skipped, it is satisfied without a QA officer, and the fact that it was
// satisfied automatically is recorded on the session (sessions.splicing_qa_mode = 'auto')
// so a report can never mistake an auto-accepted changeover for a QA-verified one.
//
// The value is SNAPSHOTTED onto each session at submission — flipping this setting must
// never retroactively change a changeover already sitting in the QA queue.
// There are TWO 200% QA gates, one per stage, and they are independent:
//
//   loading_qa_required   — the LOADING check. ON (default): a completed load goes to
//                           pending_qa and QA confirms it before the changeover can proceed.
//                           OFF: the load auto-confirms to qa_confirmed, which is also what
//                           unlocks Splicing, so with both gates off nothing waits on QA.
//   splicing_qa_required  — the SPLICING check, read at submission.
//
// Each snaps onto the session it applied to (sessions.loading_qa_mode /
// splicing_qa_mode), so flipping either one never retroactively changes a changeover already
// sitting in the QA queue. Both default TRUE, because turning a quality gate off must be a
// deliberate act — never the consequence of a missing config row or a NULL column.
export const verificationSettingsTable = pgTable("verification_settings", {
  id: boolean("id").primaryKey().default(true), // always true — enforces single row
  loadingQaRequired: boolean("loading_qa_required").notNull().default(true),
  splicingQaRequired: boolean("splicing_qa_required").notNull().default(true),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type VerificationSettings = typeof verificationSettingsTable.$inferSelect;
