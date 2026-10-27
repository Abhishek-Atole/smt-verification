import { pgTable, uuid, text, bigint, date, timestamp, boolean, integer, index, uniqueIndex } from "drizzle-orm/pg-core";
import { usersTable } from "./users";

// login_events — one row per login attempt (success or failure). Read by admin login-activity viewer.
export const loginEventsTable = pgTable(
  "login_events",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // RESTRICT, deliberately, and it is what the deployed databases already do (created that way
    // by the original raw-SQL migration). DELETE /api/admin/users/:id CATCHES the FK violation and
    // turns it into a 409 "user has dependent records; disable instead" — that is the intended
    // product behaviour, per the PRD lines cited in that handler.
    //
    // This declared "set null" until 2026-09-19, which is a silent trap: a database provisioned
    // from the schema (drizzle-kit push, as the install scripts run) got SET NULL instead, so the
    // same delete SUCCEEDED there and quietly nulled the user's login history — no 409, no
    // "disable instead". The two provisioning paths disagreed about what deleting a user does, and
    // push-force could have rewritten the deployed constraint to match the wrong one.
    userId: uuid("user_id").references(() => usersTable.id, { onDelete: "restrict" }),
    employeeId: text("employee_id"),      // snapshot at login time (user may be deleted later)
    ip: text("ip"),
    userAgent: text("user_agent"),
    result: text("result").notNull(),     // 'success' | 'failure'
    failureReason: text("failure_reason"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    createdAtIdx: index("login_events_created_at_idx").on(t.createdAt),
    userIdIdx:    index("login_events_user_id_idx").on(t.userId),
  })
);

// db_size_log — one row per day, written by daily cron (U18)
export const dbSizeLog = pgTable("db_size_log", {
  date:      date("date").primaryKey(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

// backup_schedules — schedule config (one row seeded at install time)
export const backupSchedulesTable = pgTable("backup_schedules", {
  id:            uuid("id").primaryKey().defaultRandom(),
  cronExpr:      text("cron_expr").notNull().default("0 2 * * *"),
  retentionDays: integer("retention_days").notNull().default(30),
  isEnabled:     boolean("is_enabled").notNull().default(true),
  createdBy:     uuid("created_by").references(() => usersTable.id, { onDelete: "set null" }),
  createdAt:     timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt:     timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
});

// backup_runs — one row per backup attempt
export const backupRunsTable = pgTable(
  "backup_runs",
  {
    id:           uuid("id").primaryKey().defaultRandom(),
    scheduleId:   uuid("schedule_id").references(() => backupSchedulesTable.id, { onDelete: "set null" }),
    triggeredBy:  uuid("triggered_by").references(() => usersTable.id, { onDelete: "set null" }),
    startedAt:    timestamp("started_at", { withTimezone: true }).notNull().defaultNow(),
    finishedAt:   timestamp("finished_at", { withTimezone: true }),
    status:       text("status").notNull().default("running"), // 'running' | 'success' | 'failed'
    filePath:     text("file_path"),
    sizeBytes:    bigint("size_bytes", { mode: "number" }),
    errorMessage: text("error_message"),
  },
  (t) => ({
    startedAtIdx: index("backup_runs_started_at_idx").on(t.startedAt),
    statusIdx:    index("backup_runs_status_idx").on(t.status),
  })
);

export type LoginEvent   = typeof loginEventsTable.$inferSelect;
export type DbSizeLog    = typeof dbSizeLog.$inferSelect;
export type BackupRun    = typeof backupRunsTable.$inferSelect;

// Module 15 — report_archive_record: one row per report archived to the server
// (primary root and, when enabled, a network mirror). Mirrors the backup_runs
// pattern (file path + size + checksum). Deduped per (report_type,
// related_entity_id) so re-submitting the same report cannot pile up rows or
// duplicate files. Indefinite retention — never pruned.
export const reportArchiveRecordTable = pgTable(
  "report_archive_record",
  {
    id:              uuid("id").primaryKey().defaultRandom(),
    reportType:      text("report_type").notNull(),         // e.g. 'session-report'
    relatedEntityId: text("related_entity_id").notNull(),   // e.g. legacy session id
    filePath:        text("file_path").notNull(),           // primary copy (PDF)
    fileName:        text("file_name"),                     // SMT_Report_<ID>.pdf
    fileSizeBytes:   bigint("file_size_bytes", { mode: "number" }),
    checksum:        text("checksum"),                      // sha256 hex of the PDF
    contentSha256:   text("content_sha256"),                // identity for idempotency
    primaryStatus:   text("primary_status").notNull().default("pending"), // ok | failed
    primaryAt:       timestamp("primary_at", { withTimezone: true }),
    mirrorPath:      text("mirror_path"),
    mirrorStatus:    text("mirror_status"),                 // ok | failed | skipped
    mirrorAt:        timestamp("mirror_at", { withTimezone: true }),
    attempts:        integer("attempts").notNull().default(0),
    nextAttemptAt:   timestamp("next_attempt_at", { withTimezone: true }),
    lastError:       text("last_error"),
    generatedAt:     timestamp("generated_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt:       timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    entityIdx:  uniqueIndex("report_archive_type_entity_idx").on(t.reportType, t.relatedEntityId),
    typeIdx:    index("report_archive_type_idx").on(t.reportType),
    retryIdx:   index("report_archive_retry_idx").on(t.nextAttemptAt),
  })
);

export type ReportArchiveRecord = typeof reportArchiveRecordTable.$inferSelect;
