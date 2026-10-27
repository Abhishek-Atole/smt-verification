import { pgTable, boolean, integer, text, timestamp } from "drizzle-orm/pg-core";

// Module 15b — where report files land. Single-row config (id is always TRUE,
// same pattern as security_settings) edited from the admin dashboard.
//
// One destination: the SERVER archive (archive_*) — the API host's own disk (or
// a mounted NAS), written by report-archive-service.ts. A real path, because the
// server can honour one. Overrides REPORT_ARCHIVE_ROOT so the admin can change it
// without editing .env and restarting.
export const reportOutputSettingsTable = pgTable("report_output_settings", {
  id: boolean("id").primaryKey().default(true), // always true — enforces single row

  // Server-side archive. Absolute path on the API host; blank/null → disabled.
  archiveEnabled: boolean("archive_enabled").notNull().default(true),
  archiveRoot: text("archive_root"),

  // Optional mirror on a mounted network share. When the share is offline the
  // primary copy is still written and the mirror is retried in the background.
  mirrorEnabled: boolean("mirror_enabled").notNull().default(false),
  networkRoot: text("network_root"),

  // 'block' → a failed copy rejects the submit; 'allow' → submit succeeds and
  // the row is marked incomplete until the retry fills the missing copy.
  failPolicy: text("fail_policy").notNull().default("allow"),

  // Database backup (separate from the report archive, same page). The dump
  // command reads its credentials from the server environment — never from here.
  backupEnabled: boolean("backup_enabled").notNull().default(true),
  backupFolder: text("backup_folder"),           // external mount; null → BACKUP_DIR env
  backupSchedule: text("backup_schedule").notNull().default("02:00"), // local HH:MM
  backupRetentionDays: integer("backup_retention_days").notNull().default(30),
  backupIncludeArchiveIndex: boolean("backup_include_archive_index").notNull().default(false),

  updatedBy: text("updated_by"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

export type ReportOutputSettings = typeof reportOutputSettingsTable.$inferSelect;
