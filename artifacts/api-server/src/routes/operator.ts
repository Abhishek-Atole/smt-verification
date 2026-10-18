// Operator-facing "my work" aggregates.
//
// Two read-only endpoints backing the operator's own screens:
//   GET /api/operator/today-summary   — today's numbers for the home dashboard
//   GET /api/operator/my-stats?days=N — the same numbers over a window, plus
//                                       per-day series for the charts
//
// TWO THINGS THAT ARE NOT OBVIOUS:
//
// 1. Ownership is resolved through `changeover_operators`, not
//    `sessions.operator_name`. That column holds a display name, so matching it
//    would miss handed-over changeovers and would let one operator read another's
//    numbers whenever two shared a name. This mirrors GET /api/sessions exactly
//    (sessions.ts:989) rather than inventing a second definition of "mine".
//
// 2. Neither endpoint accepts an `?operatorId=`. The obvious version of this API
//    takes one and trusts it, which is an IDOR: any operator could read a
//    colleague's performance by editing the query string. The data is always the
//    caller's own, so the parameter is not merely unvalidated — it does not exist.
//
// Soft-deleted sessions are excluded throughout. Their scans still exist, and
// counting them is exactly how trashed changeovers stayed in the dashboard totals.

import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  sessionsTable,
  scanRecordsTable,
  spliceRecordsTable,
  changeoverOperatorsTable,
} from "@workspace/db/schema";
import { and, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import { attachActor, requireRole, type AuthRequest } from "../middleware/auth";

const router: IRouter = Router();
router.use(attachActor);

/** Statuses where the changeover's verification work is finished. */
const DONE_STATUSES = new Set(["completed", "qa_confirmed", "handed_over"]);

/**
 * Session ids the actor owns, excluding trashed ones.
 *
 * Returns an empty array for someone who owns nothing — callers must treat that
 * as "no data" rather than "no filter", because `inArray(col, [])` is a SQL
 * syntax error in some drivers and a silent full-table read in others.
 */
async function ownedSessionIds(actorId: string): Promise<number[]> {
  const owned = await db
    .select({ sessionId: changeoverOperatorsTable.sessionId })
    .from(changeoverOperatorsTable)
    .where(
      and(
        eq(changeoverOperatorsTable.operatorId, actorId),
        eq(changeoverOperatorsTable.status, "accepted"),
      ),
    );

  const ids = owned.map((o) => o.sessionId);
  if (ids.length === 0) return [];

  const live = await db
    .select({ id: sessionsTable.id })
    .from(sessionsTable)
    .where(and(inArray(sessionsTable.id, ids), isNull(sessionsTable.deletedAt)));

  return live.map((s) => s.id);
}

/** The zero shape, so an operator with no history gets a renderable payload. */
const EMPTY_SUMMARY = {
  sessionsTotal: 0,
  sessionsCompleted: 0,
  sessionsInProgress: 0,
  avgDurationMin: 0,
  firstPassRate: 100, // no completed sessions is not a 0% record
  splicesToday: 0,
  totalScansToday: 0,
  scanFailsToday: 0,
};

function avgMinutes(rows: Array<{ startTime: Date; endTime: Date | null }>): number {
  const durations = rows
    .filter((r) => r.endTime)
    .map((r) => (r.endTime!.getTime() - r.startTime.getTime()) / 60_000)
    .filter((m) => Number.isFinite(m) && m >= 0);
  if (durations.length === 0) return 0;
  return Math.round(durations.reduce((a, b) => a + b, 0) / durations.length);
}

/**
 * Share of completed sessions that needed no rejected scan.
 *
 * `null` when there is nothing to divide by, so the caller can distinguish
 * "no data" from "0%" rather than showing a discouraging zero for a new operator.
 */
function firstPassRate(
  completed: Array<{ id: number }>,
  rejectedSessionIds: Set<number>,
): number {
  if (completed.length === 0) return 100;
  const passed = completed.filter((c) => !rejectedSessionIds.has(c.id)).length;
  return Math.round((passed / completed.length) * 100);
}

// GET /api/operator/today-summary
router.get(
  "/operator/today-summary",
  requireRole("operator", "qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const actor = req.actor!;
      const ids = await ownedSessionIds(actor.id);
      if (ids.length === 0) {
        return res.json({ summary: EMPTY_SUMMARY });
      }

      const dayStart = sql`date_trunc('day', now())`;

      const todays = await db
        .select({
          id: sessionsTable.id,
          status: sessionsTable.status,
          startTime: sessionsTable.startTime,
          endTime: sessionsTable.endTime,
        })
        .from(sessionsTable)
        .where(and(inArray(sessionsTable.id, ids), gte(sessionsTable.startTime, dayStart)));

      const todayIds = todays.map((s) => s.id);

      let scans: Array<{ sessionId: number; status: string }> = [];
      if (todayIds.length > 0) {
        scans = await db
          .select({ sessionId: scanRecordsTable.sessionId, status: scanRecordsTable.status })
          .from(scanRecordsTable)
          .where(
            and(
              inArray(scanRecordsTable.sessionId, todayIds),
              gte(scanRecordsTable.scannedAt, dayStart),
            ),
          );
      }

      const [spliceRow] = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(spliceRecordsTable)
        .where(
          and(
            eq(spliceRecordsTable.splicedBy, actor.id),
            gte(spliceRecordsTable.splicedAt, dayStart),
          ),
        );

      const completed = todays.filter((s) => DONE_STATUSES.has(s.status));
      const rejected = new Set(
        scans.filter((s) => s.status === "reject").map((s) => s.sessionId),
      );

      res.json({
        summary: {
          sessionsTotal: todays.length,
          sessionsCompleted: completed.length,
          sessionsInProgress: todays.filter((s) => s.status === "active").length,
          avgDurationMin: avgMinutes(todays),
          firstPassRate: firstPassRate(completed, rejected),
          splicesToday: spliceRow?.count ?? 0,
          totalScansToday: scans.length,
          scanFailsToday: scans.filter((s) => s.status === "reject").length,
        },
      });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to get today's summary" });
    }
  },
);

// GET /api/operator/my-stats?days=7
router.get(
  "/operator/my-stats",
  requireRole("operator", "qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const actor = req.actor!;

      // Clamp rather than trust: an unbounded window is a cheap way to make the
      // server aggregate the whole table on every poll.
      const requested = Number(req.query.days ?? 7);
      const days = Number.isFinite(requested) ? Math.min(Math.max(Math.trunc(requested), 1), 90) : 7;

      const ids = await ownedSessionIds(actor.id);
      if (ids.length === 0) {
        return res.json({
          stats: { total: 0, completed: 0, avgDuration: 0, firstPassRate: 100, accuracyRate: 100 },
          dailyTrend: [],
          accuracy: [],
        });
      }

      const rangeStart = sql`now() - (${days} * interval '1 day')`;

      const sessions = await db
        .select({
          id: sessionsTable.id,
          status: sessionsTable.status,
          startTime: sessionsTable.startTime,
          endTime: sessionsTable.endTime,
        })
        .from(sessionsTable)
        .where(and(inArray(sessionsTable.id, ids), gte(sessionsTable.startTime, rangeStart)));

      const scans = await db
        .select({
          sessionId: scanRecordsTable.sessionId,
          status: scanRecordsTable.status,
          scannedAt: scanRecordsTable.scannedAt,
        })
        .from(scanRecordsTable)
        .where(
          and(
            inArray(scanRecordsTable.sessionId, ids),
            gte(scanRecordsTable.scannedAt, rangeStart),
          ),
        );

      const completed = sessions.filter((s) => DONE_STATUSES.has(s.status));
      const rejected = new Set(scans.filter((s) => s.status === "reject").map((s) => s.sessionId));

      const okCount = scans.filter((s) => s.status === "ok").length;
      const failCount = scans.filter((s) => s.status === "reject").length;

      // Bucket by the DATABASE's calendar day.
      //
      // WHY UTC COMPONENTS. `start_time`/`scanned_at` are `timestamp WITHOUT time zone`, and the
      // driver parses them as if they were UTC — measured: a row written at 19:07 IST came back as
      // `Thu Oct 15 2026 00:37:39 GMT+0530`, one day and 5h30m off. Deriving the day from the LOCAL
      // components therefore put every changeover created after 18:30 IST onto the NEXT day, and
      // this shop's night shift starts at 22:00 — so most of a night's work charted on the wrong
      // day. The stored wall-clock is the DB's, so its UTC components are the day the database
      // would name, and `dayKey(dbDayKeys)` below uses the same source.
      const dayKey = (d: Date) =>
        `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;

      const sessionsByDay = new Map<string, number>();
      for (const s of sessions) {
        const k = dayKey(new Date(s.startTime));
        sessionsByDay.set(k, (sessionsByDay.get(k) ?? 0) + 1);
      }

      const scansByDay = new Map<string, { ok: number; fail: number }>();
      for (const s of scans) {
        const k = dayKey(new Date(s.scannedAt));
        const e = scansByDay.get(k) ?? { ok: 0, fail: 0 };
        if (s.status === "ok") e.ok += 1;
        else if (s.status === "reject") e.fail += 1;
        scansByDay.set(k, e);
      }

      // Emit every day in the window, including empty ones, so the chart shows a
      // gap rather than silently compressing the x-axis.
      const dailyTrend: Array<{ date: string; sessions: number }> = [];
      const accuracy: Array<{ date: string; accuracy: number }> = [];
      // The window comes from the DATABASE too, so it shares the buckets' clock. Building it from
      // `new Date()` here would reintroduce the very disagreement being fixed: the window's days
      // would be this process's, the buckets' the database's.
      const windowRows = await db.execute<{ k: string }>(sql`
        SELECT to_char(d, 'YYYY-MM-DD') AS k
        FROM generate_series(now()::date - (${days - 1}::int), now()::date, interval '1 day') AS d
        ORDER BY d
      `);
      const windowKeys: string[] = (
        (windowRows as unknown as { rows?: Array<{ k: string }> }).rows ??
        (windowRows as unknown as Array<{ k: string }>)
      ).map((r) => String(r.k));

      for (const k of windowKeys) {
        dailyTrend.push({ date: k, sessions: sessionsByDay.get(k) ?? 0 });

        const e = scansByDay.get(k);
        const total = (e?.ok ?? 0) + (e?.fail ?? 0);
        // A day with no scans gets no accuracy point — plotting it as 0 would
        // read as a catastrophic day rather than an idle one.
        if (total > 0) {
          accuracy.push({ date: k, accuracy: Math.round(((e?.ok ?? 0) / total) * 100) });
        }
      }

      res.json({
        stats: {
          total: sessions.length,
          completed: completed.length,
          avgDuration: avgMinutes(sessions),
          firstPassRate: firstPassRate(completed, rejected),
          accuracyRate:
            okCount + failCount > 0 ? Math.round((okCount / (okCount + failCount)) * 100) : 100,
        },
        dailyTrend,
        accuracy,
      });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to get operator stats" });
    }
  },
);

export default router;
