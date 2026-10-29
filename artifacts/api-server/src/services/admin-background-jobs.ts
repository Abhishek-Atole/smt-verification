import { and, eq, notInArray, sql } from "drizzle-orm";
import { db, pool } from "@workspace/db";
import {
  dbSizeLog,
  changeoverOperatorsTable,
  componentDeviationsTable,
  sessionsTable,
  bomItemsTable,
  scanRecordsTable,
} from "@workspace/db/schema";
import { logger } from "../lib/logger";
import { pushNotification } from "../lib/notify";
import { auditLog } from "../lib/auditLogger";
import { TERMINAL_STATUSES } from "../routes/session-guards";
import { completeLoadingStage, queueSessionReportArchive } from "../routes/sessions";
import { freezeBomSnapshot, liveBomItemsWhere } from "../lib/bomSnapshot";
import { normalizeFeederNumber } from "../lib/feederNumber";
import { captureSystemSample, pushSample } from "../lib/metricsRingBuffer";
import { configureBackupFromSettings, getBackupConfig, runBackupNow, verifyBackupStorage } from "./backup-service";
import { runAuditArchive } from "./audit-archive-service";

// Seven jobs:
// 1. Metrics tick — every 5 s push a sample into the ring buffer.
// 2. DB size capture — once per day write a row into db_size_log.
// 3. Daily backup — runs at BACKUP_HOUR_LOCAL (default 02:00 local).
// 4. Handover reminders — nudge the recipient while a handover is still pending.
// 5. Stale-session auto-submit — promote an abandoned changeover to QA.
// 6. Deviation reminders — nudge QA while a deviation is still blocking a closure.
// 7. Audit-log archive — write each completed day's audit rows to a CSV.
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
// How long a changeover may sit untouched before it submits itself to QA. The operator-facing
// rule: if nobody has scanned a feeder for 5 hours, the load is abandoned — scan activity is the
// operator's heartbeat, and the other two stamped events (splicing submit, handover acceptance)
// only pause the clock for floor work that sits between scans, never restart it. The interval is
// only a poll — the window decides.
export const AUTO_SUBMIT_IDLE_MS = 5 * ONE_HOUR_MS;
const AUTO_SUBMIT_INTERVAL_MS = 10 * 60 * 1000;

// A pending deviation BLOCKS its changeover's closure, so one left undecided strands real work —
// it gets a nudge at the same 2h the splicing QA gate already documents as its deadline. Bounded
// at 8h: past that the shift is gone and further pings are noise on someone else's screen.
const DEVIATION_REMINDER_INTERVAL_MS = 10 * 60 * 1000;
export const DEVIATION_REMINDER_AFTER_MS = 2 * ONE_HOUR_MS;
export const DEVIATION_REMINDER_MAX_AGE_MS = 8 * ONE_HOUR_MS;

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

  const staleTimer = setInterval(autoSubmitStaleSessions, AUTO_SUBMIT_INTERVAL_MS);
  staleTimer.unref?.();

  const deviationTimer = setInterval(remindPendingDeviations, DEVIATION_REMINDER_INTERVAL_MS);
  deviationTimer.unref?.();

  // Hourly tick, not a midnight timer: a day is archived once it has ENDED, and a run
  // for an already-archived day is a no-op (the file exists). That makes the same
  // call the catch-up path — a machine that was off at midnight gets its missing
  // files on the next tick or boot, instead of losing them.
  const auditArchiveTimer = setInterval(runAuditArchive, ONE_HOUR_MS);
  auditArchiveTimer.unref?.();
  void runAuditArchive();
  // Same as captureDbSize below: run once at startup rather than waiting a full interval,
  // so a changeover abandoned before a restart is chased straight away.
  void autoSubmitStaleSessions();
  // Same as captureDbSize below: run once at startup rather than waiting a full interval, so
  // anything left pending across a restart is chased straight away.
  void remindPendingDeviations();
  void remindPendingHandovers();
  void captureDbSize();

  // The backup scheduler runs unconditionally and re-reads the settings each
  // minute, so enabling a folder in the UI starts backups without a restart.
  // verifyBackupStorage() still gates every actual run (off-disk check).
  void configureBackupFromSettings().then((config) => {
    if (!config.enabled || !config.dir) {
      logger.info("Scheduled backups are OFF (no folder configured) — the scheduler will pick up a saved folder");
    }
    startBackupScheduler();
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

/** The next HH:MM (local) strictly after `from`. */
export function nextBackupDate(hour: number, minute: number, from: number = Date.now()): Date {
  const next = new Date(from);
  next.setHours(hour, minute, 0, 0);
  if (next.getTime() <= from) next.setTime(next.getTime() + ONE_DAY_MS);
  return next;
}

function startBackupScheduler(): void {
  let nextAt: Date | null = null;
  let configKey = "";

  const tick = async (): Promise<void> => {
    await configureBackupFromSettings();
    const config = getBackupConfig();
    if (!config.enabled || !config.dir) {
      nextAt = null;
      configKey = "";
      return;
    }

    // A settings change (time or folder) re-arms the timer.
    const key = `${config.hour}:${config.minute}:${config.dir}`;
    if (!nextAt || key !== configKey) {
      configKey = key;
      nextAt = nextBackupDate(config.hour, config.minute);
      logger.info({ nextBackupAt: nextAt.toISOString() }, "Next backup scheduled");
      return;
    }
    if (Date.now() < nextAt.getTime()) return;

    const check = await verifyBackupStorage();
    if (!check.ok) {
      logger.error({ reason: check.reason }, "Scheduled backup skipped — fix the backup folder");
    } else {
      try {
        await runBackupNow({});
      } catch (err) {
        logger.error({ err }, "scheduled backup failed");
      }
    }
    nextAt = nextBackupDate(config.hour, config.minute, Date.now() + 60_000);
  };

  void tick().catch((err) => logger.error({ err }, "backup scheduler start failed"));
  const timer = setInterval(
    () => void tick().catch((err) => logger.error({ err }, "backup scheduler tick failed")),
    60_000,
  );
  timer.unref?.();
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

// Close a changeover that nobody has touched, so an abandoned load cannot sit in `active` for
// ever. The loading screen now refuses to close an unfinished changeover, so without this a
// session where the operator simply walked away would have no path forward at all — this is the
// counterpart to that interlock, not an unrelated tidy-up.
//
// A partially loaded session goes to QA (same transition the END button triggers when the gate is
// on). A session with ZERO verified feeders is marked `incomplete` instead: there is nothing for QA
// to confirm, and putting an empty load in the QA queue left it with no honest action. An extra
// audit event records that either outcome was automatic, so a QA officer can tell it apart from an
// operator submission — the same reasoning as loading_qa_mode distinguishing an auto-confirmed
// load.
//
// Exported so the window logic can be exercised directly by a test rather than waiting ten
// minutes for the interval to tick (same as remindPendingHandovers above).
/**
 * Verified and missing counts for the session's BOM feeders.
 *
 * A feeder counts as verified only when its scan has `status = 'ok'` — the exact rule the close
 * interlock and the report use. Counting ANY scan here made a rejected feeder look verified, so a
 * load with one bad scan could be treated as complete.
 *
 * `missing` is frozen onto the session at auto-submit time and never recomputed: QA working the
 * queue afterwards would drive a live count to zero and the flag would then read as a clean
 * submission, which is the opposite of its purpose.
 *
 * An approved BOM-verification skip is exempt (total 0), matching the close gate's escape hatch.
 * A free-scan session has no BOM to be missing from, so it is also 0 rather than an error.
 */
async function countFeederCoverage(
  sessionId: number,
  bomId: number | null,
  bomSkipApproved: boolean,
): Promise<{ total: number; verified: number; missing: number }> {
  if (!bomId || bomSkipApproved) return { total: 0, verified: 0, missing: 0 };

  const [bomItems, scans] = await Promise.all([
    db
      .select({ feederNumber: bomItemsTable.feederNumber })
      .from(bomItemsTable)
      .where(liveBomItemsWhere(bomId)),
    db
      .select({ feederNumber: scanRecordsTable.feederNumber })
      .from(scanRecordsTable)
      .where(and(eq(scanRecordsTable.sessionId, sessionId), eq(scanRecordsTable.status, "ok"))),
  ]);

  // Count BOM ROWS, not distinct feeder numbers: the close gate and report count rows, so a
  // duplicated BOM line has to weigh the same here as it does there.
  const verifiedFeeders = new Set(scans.map((row) => normalizeFeederNumber(row.feederNumber)));
  const verified = bomItems.filter((row) =>
    verifiedFeeders.has(normalizeFeederNumber(row.feederNumber)),
  ).length;

  return { total: bomItems.length, verified, missing: bomItems.length - verified };
}

export async function autoSubmitStaleSessions(): Promise<void> {
  try {
    // Candidates are selected in the SAME clock domain the columns are written in. The API writes
    // timestamp-without-time-zone columns from JavaScript Dates, which Drizzle serialises as UTC
    // wall clock; `now()` is the database's LOCAL wall clock (5h30m ahead here). Comparing the two
    // made the window (6h at the time) fire after roughly thirty minutes: a session started at
    // 13:53 UTC wall was measured against a 13:56 local cutoff at 19:56 local.
    // `(now() AT TIME ZONE 'UTC')` puts the cutoff back in the domain the rows use.
    //
    // "Inactive" is composed rather than read from a column because sessions has no
    // updated_at. start_time alone would be wrong: a changeover scanned continuously for
    // seven hours is not abandoned, and promoting it to QA mid-work would be a
    // data-integrity fault rather than a tidy-up. Accepting a handover counts too: it writes
    // only operator_name, so without changeover_operators.accepted_at here the incoming
    // operator could be submitted to QA minutes after taking the session over. Splices are
    // deliberately not part of the signal — splice_records.changeover_id is a text column
    // holding two different formats and cannot be joined reliably, and a status='active'
    // session is not in the splicing phase anyway.
    // ponytail: only acceptance resets the clock — a pending or re-armed handover keeps the
    // older signal; add sessions.last_activity_at if a parked handover must hold the window.
    const stale = await db.execute<{ id: number }>(sql`
      SELECT s.id
      FROM sessions s
      WHERE s.status = 'active'
        AND s.deleted_at IS NULL
        AND GREATEST(
              s.start_time,
              COALESCE((SELECT max(sc.scanned_at) FROM scan_records sc WHERE sc.session_id = s.id), s.start_time),
              COALESCE(s.splicing_submitted_at, s.start_time),
              COALESCE((SELECT max(ho.accepted_at) FROM changeover_operators ho WHERE ho.session_id = s.id), s.start_time)
            ) < (now() AT TIME ZONE 'UTC') - make_interval(mins => ${AUTO_SUBMIT_IDLE_MS / 60_000}::int)
    `);
    const candidates = (stale as unknown as { rows?: Array<{ id: number }> }).rows ?? [];

    let submitted = 0;
    for (const candidate of candidates) {
      // Re-read immediately before the transition, to avoid reading a session that has already
      // moved on. completeLoadingStage's own update is now conditional on status='active' too, so
      // the window is closed rather than merely narrowed — and a null result means nothing was
      // written, so this loop must not audit or notify for a submission that did not happen.
      const [session] = await db
        .select({
          id: sessionsTable.id,
          panelName: sessionsTable.panelName,
          operatorName: sessionsTable.operatorName,
          bomId: sessionsTable.bomId,
          bomVerificationSkipped: sessionsTable.bomVerificationSkipped,
          bomSkipApprovalAt: sessionsTable.bomSkipApprovalAt,
        })
        .from(sessionsTable)
        .where(and(eq(sessionsTable.id, candidate.id), eq(sessionsTable.status, "active")));
      if (!session) continue;

      // Counted BEFORE the status change, so the numbers reflect the state the operator left it in.
      const bomSkipApproved =
        session.bomVerificationSkipped === true && session.bomSkipApprovalAt != null;
      const { total, verified, missing } = await countFeederCoverage(
        session.id,
        session.bomId,
        bomSkipApproved,
      );

      // ZERO verified feeders is not a submission — the operator never loaded the BOM. Sending
      // this to QA as `pending_qa` put an empty load in the QA queue with no action that could
      // honestly clear it. `incomplete` is terminal: history/read-only, out of the QA queue and
      // the active board, with the BOM frozen as it stood when the load was abandoned.
      if (total > 0 && verified === 0) {
        const closedAt = new Date();
        const frozenBom = await freezeBomSnapshot(session.id);
        const moved = await db
          .update(sessionsTable)
          .set({
            status: "incomplete",
            endTime: closedAt,
            autoSubmittedAt: closedAt,
            autoSubmittedMissingCount: missing,
            // `length > 0` matters: `[]` is truthy and would replace the report's live-BOM
            // fallback with an empty BOM (same reasoning as PATCH /sessions/:id).
            ...(frozenBom && frozenBom.length > 0 ? { bomSnapshot: frozenBom } : {}),
          })
          .where(and(eq(sessionsTable.id, session.id), eq(sessionsTable.status, "active")))
          .returning({ id: sessionsTable.id });
        if (moved.length === 0) continue; // moved on in the meantime; nothing to record

        queueSessionReportArchive(session.id);

        await pushNotification({
          type: "warning",
          message: `Session #${session.id} — auto-closed as incomplete (0 of ${total} feeders verified)`,
          detail: [session.panelName, session.operatorName].filter(Boolean).join(" · ") || undefined,
          entityId: String(session.id),
          eventClass: "qa_request",
          targetRole: "qa",
          relatedEntityType: "session",
          relatedEntityId: String(session.id),
        });

        await auditLog({
          event: "SESSION_AUTO_SUBMITTED_STALE",
          sessionId: String(session.id),
          detail:
            `No activity for over ${AUTO_SUBMIT_IDLE_MS / ONE_HOUR_MS}h — marked incomplete automatically ` +
            `without an operator, 0 of ${total} feeder(s) verified, ${missing} missing at that moment.`,
        });

        submitted += 1;
        continue;
      }

      // Partial load: force it to QA even when the loading gate is off. All-verified keeps the
      // gate's own behaviour, exactly like a human submit.
      const result = await completeLoadingStage(session.id, session, undefined, undefined, {
        missingCount: missing,
        forceQa: missing > 0,
      });
      if (result === null) continue; // moved on in the meantime; nothing to record

      // Mirrors POST /sessions/:id/submit-qa, including its decision not to warn QA when the
      // loading gate is off — nothing is queued in that case, so there is nobody to warn.
      if (result === "pending_qa") {
        await pushNotification({
          type: "warning",
          message:
            missing > 0
              ? `Session #${session.id} — auto-submitted incomplete (${missing} feeder${missing === 1 ? "" : "s"} missing); QA review required`
              : `Session #${session.id} — loading complete, awaiting QA quality confirmation`,
          detail: [session.panelName, session.operatorName].filter(Boolean).join(" · ") || undefined,
          entityId: String(session.id),
          eventClass: "qa_request",
          targetRole: "qa",
          relatedEntityType: "session",
          relatedEntityId: String(session.id),
        });
      }

      const outcome = result === "pending_qa" ? "submitted to QA" : "auto-confirmed";
      await auditLog({
        event: "SESSION_AUTO_SUBMITTED_STALE",
        sessionId: String(session.id),
        detail:
          `No activity for over ${AUTO_SUBMIT_IDLE_MS / ONE_HOUR_MS}h — ${outcome} automatically ` +
          `without an operator, ${missing} feeder(s) missing at that moment.`,
      });

      submitted += 1;
    }

    if (submitted > 0) {
      logger.info({ count: submitted }, "stale sessions resolved automatically");
    }
  } catch (err) {
    logger.warn({ err }, "autoSubmitStaleSessions failed");
  }
}

// Nudge QA about a deviation that has been waiting long enough to matter. A pending deviation is
// the one record that BLOCKS its changeover from closing, so it will not resolve itself — an
// operator is standing on the floor waiting for the decision, which is why it gets chased rather
// than left to the queue's own visibility.
//
// Stateless, like the handover reminder: the window is derived from raised_at on every tick, so
// there is no "last reminded" column to maintain and nothing to clean up. That does mean a
// deviation inside the window is re-notified each tick; the 8h cap bounds it.
//
// Exported so the window logic can be exercised directly by a test rather than by waiting for the
// interval to tick (the same reason remindPendingHandovers is exported).
export async function remindPendingDeviations(): Promise<void> {
  try {
    const rows = await db
      .select({
        id: componentDeviationsTable.id,
        sessionId: componentDeviationsTable.sessionId,
        feederNumber: componentDeviationsTable.feederNumber,
        deviationComponent: componentDeviationsTable.deviationComponent,
        panelName: sessionsTable.panelName,
      })
      .from(componentDeviationsTable)
      .leftJoin(sessionsTable, eq(sessionsTable.id, componentDeviationsTable.sessionId))
      .where(
        and(
          eq(componentDeviationsTable.qaStatus, "pending"),
          // Both bounds computed in the DATABASE's clock domain. raised_at comes from defaultNow()
          // — Postgres local wall-clock — while a JS Date parameter is sent as UTC, and mixing the
          // two skews the window by the offset (5h30m here). That is precisely what silently
          // stopped the handover reminder ever firing; a 2h window is far more exposed to it than
          // the handover job's 10 minutes.
          sql`${componentDeviationsTable.raisedAt} < now() - make_interval(mins => ${DEVIATION_REMINDER_AFTER_MS / 60_000}::int)`,
          sql`${componentDeviationsTable.raisedAt} > now() - make_interval(mins => ${DEVIATION_REMINDER_MAX_AGE_MS / 60_000}::int)`,
        ),
      );

    for (const row of rows) {
      await pushNotification({
        type: "warning",
        message: `Deviation on changeover #${row.sessionId} is awaiting a decision`,
        detail:
          [
            row.panelName,
            row.feederNumber ? `feeder ${row.feederNumber}` : null,
            row.deviationComponent ? `using ${row.deviationComponent}` : null,
          ]
            .filter(Boolean)
            .join(" · ") || undefined,
        entityId: row.id,
        eventClass: "qa_request",
        targetRole: "qa",
        relatedEntityType: "deviation",
        relatedEntityId: row.id,
      });
    }

    if (rows.length > 0) {
      logger.info({ count: rows.length }, "pending deviation reminders pushed");
    }
  } catch (err) {
    logger.warn({ err }, "remindPendingDeviations failed");
  }
}
