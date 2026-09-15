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
export const verificationSettingsTable = pgTable("verification_settings", {
  id: boolean("id").primaryKey().default(true), // always true — enforces single row
  splicingQaRequired: boolean("splicing_qa_required").notNull().default(true),
  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type VerificationSettings = typeof verificationSettingsTable.$inferSelect;
