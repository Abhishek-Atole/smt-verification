import { and, eq, notInArray, sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import { dbSizeLog, changeoverOperatorsTable, sessionsTable } from "@workspace/db/schema";
import { logger } from "../lib/logger";
import { pushNotification } from "../lib/notify";
import { TERMINAL_STATUSES } from "../routes/session-guards";
import { captureSystemSample, pushSample } from "../lib/metricsRingBuffer";
import { runBackupNow, verifyBackupStorage } from "./backup-service";

// Four jobs:
// 1. Metrics tick — every 5 s push a sample into the ring buffer.
// 2. DB size capture — once per day write a row into db_size_log.
// 3. Daily backup — runs at BACKUP_HOUR_LOCAL (default 02:00 local).
// 4. Handover reminders — nudge the recipient while a handover is still pending.
//
// All are self-rescheduling intervals/timeouts. Disable by setting
// ADMIN_BACKGROUND_JOBS=false (used in tests).

const METRICS_INTERVAL_MS = 5_000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
// A handover is the one thing that parks a changeover until a specific person acts, so it
// gets a nudge until it is accepted or rejected.
const HANDOVER_REMINDER_INTERVAL_MS = 10 * 60 * 1000;
const HANDOVER_REMINDER_AFTER_MS = 10 * 60 * 1000;
// Stop after 4 hours: by then the shift that handed over is long gone and further pings are
// noise on someone else's screen. Stateless bound, so nothing to clean up.
const HANDOVER_REMINDER_MAX_AGE_MS = 4 * ONE_HOUR_MS;

let started = false;

export function startAdminBackgroundJobs(): void {
  if (started) return;
  if (process.env.ADMIN_BACKGROUND_JOBS === "false") {
    logger.info("Admin background jobs disabled by ADMIN_BACKGROUND_JOBS=false");
    return;
  }
  started = true;

  const metricsTimer = setInterval(() => {
    pushSample(captureSystemSample({ total: pool.totalCount, idle: pool.idleCount, waiting: pool.waitingCount }));
  }, METRICS_INTERVAL_MS);
  metricsTimer.unref?.();

  const dbSizeTimer = setInterval(captureDbSize, ONE_HOUR_MS); // check hourly; insert at most once per day
  dbSizeTimer.unref?.();

  const handoverTimer = setInterval(remindPendingHandovers, HANDOVER_REMINDER_INTERVAL_MS);
  handoverTimer.unref?.();
  // Same as captureDbSize below: run once at startup rather than waiting a full interval,
  // so a handover left pending across a restart is chased straight away.
  void remindPendingHandovers();
  void captureDbSize();

  // Only schedule backups once storage is verified off-disk (spec §12.1). A
  // misconfigured BACKUP_DIR disables the backup job (loud error) but leaves the
  // metrics/db-size jobs — and the whole API — running.
  void verifyBackupStorage().then((check) => {
    if (check.ok) {
      scheduleNextBackup();
    } else {
      logger.error({ reason: check.reason }, "Scheduled backups NOT started — fix BACKUP_DIR and restart");
    }
  });
  logger.info("Admin background jobs started");
}

async function captureDbSize(): Promise<void> {
  try {
    const result = await db.execute<{ size_bytes: string }>(sql`SELECT pg_database_size(current_database()) AS size_bytes`);
    const rows = (result as unknown as { rows?: Array<{ size_bytes: string | number }> }).rows ?? [];
    const sizeBytes = Number(rows[0]?.size_bytes ?? 0);
    if (!sizeBytes) return;
    const today = new Date();
    const dateStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    // ON CONFLICT — one row per day; if hourly tick fires more than once we just refresh size.
    await db.execute(sql`
      INSERT INTO db_size_log (date, size_bytes)
      VALUES (${dateStr}::date, ${sizeBytes}::bigint)
      ON CONFLICT (date) DO UPDATE SET size_bytes = EXCLUDED.size_bytes
    `);
  } catch (err) {
    logger.warn({ err }, "captureDbSize failed");
  }
  void dbSizeLog; // keep schema import live
}

function scheduleNextBackup(): void {  const hour = Number(process.env.BACKUP_HOUR_LOCAL ?? 2);
  const now = new Date();
  const next = new Date(now);
  next.setHours(hour, 0, 0, 0);
  if (next <= now) next.setTime(next.getTime() + ONE_DAY_MS);
  const delay = next.getTime() - now.getTime();
  const t = setTimeout(async () => {
    try {
      await runBackupNow({});
    } catch (err) {
      logger.error({ err }, "scheduled backup failed");
    }
    scheduleNextBackup();
  }, delay);
  t.unref?.();
  logger.info({ nextBackupAt: next.toISOString() }, "Next backup scheduled");
}

// Nudge the recipient of a still-pending handover. A handover parks a changeover until one
// specific person acts, and that person is on a different screen than whoever sent it — so
// it gets a reminder rather than relying on them noticing the dashboard prompt once.
// Exported so the window/status logic can be exercised directly by a test rather than
// waiting ten minutes for the interval to tick.
export async function remindPendingHandovers(): Promise<void> {
  try {
    const rows = await db
      .select({
        sessionId: changeoverOperatorsTable.sessionId,
        toOperatorId: changeoverOperatorsTable.operatorId,
        fromOperatorId: changeoverOperatorsTable.fromOperatorId,
        panelName: sessionsTable.panelName,
      })
      .from(changeoverOperatorsTable)
      .leftJoin(sessionsTable, eq(sessionsTable.id, changeoverOperatorsTable.sessionId))
      .where(
        and(
          eq(changeoverOperatorsTable.status, "pending"),
          eq(changeoverOperatorsTable.role, "handover"),
          // Compare in the DATABASE's clock domain, not JS's. added_at comes from the
          // column's defaultNow() — i.e. Postgres local wall-clock (Asia/Kolkata here) —
          // while a JS Date parameter is sent as UTC. Mixing them skews the window by the
          // offset (5h30m here), so the "older than 10 minutes" bound silently excluded
          // every row and the reminder never fired at all.
          sql`${changeoverOperatorsTable.addedAt} < now() - make_interval(mins => ${HANDOVER_REMINDER_AFTER_MS / 60_000}::int)`,
          sql`${changeoverOperatorsTable.addedAt} > now() - make_interval(mins => ${HANDOVER_REMINDER_MAX_AGE_MS / 60_000}::int)`,
          // Only a CLOSED changeover needs nothing from anyone. Matching "active" alone was
          // wrong: the initiate route allows a handover in any non-terminal status, so one
          // started during active_splicing (or qa_confirmed etc.) would never be reminded —
          // exactly the long-running phase where a handover is most likely.
          notInArray(sessionsTable.status, [...TERMINAL_STATUSES]),
        ),
      );

    for (const row of rows) {
      await pushNotification({
        type: "warning",
        message: `Changeover #${row.sessionId} is waiting for you to accept the handover`,
        detail: row.panelName
          ? `${row.panelName} — accept or reject it from your dashboard.`
          : "Accept or reject it from your dashboard.",
        entityId: String(row.sessionId),
        eventClass: "handover",
        targetUserId: String(row.toOperatorId),
        relatedEntityType: "session",
        relatedEntityId: String(row.sessionId),
        createdByUserId: row.fromOperatorId ? String(row.fromOperatorId) : undefined,
      });
    }

    if (rows.length > 0) {
      logger.info({ count: rows.length }, "handover reminders pushed");
    }
  } catch (err) {
    logger.warn({ err }, "remindPendingHandovers failed");
  }
}
