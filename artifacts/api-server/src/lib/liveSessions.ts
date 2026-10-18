import { db } from "@workspace/db";
import { sessionsTable } from "@workspace/db/schema";
import { isNull } from "drizzle-orm";

/**
 * Ids of sessions that have not been soft-deleted.
 *
 * `scan_records` and `splice_records` carry no `deletedAt` of their own — they
 * are removed along with their session — so "is this scan still live?" can only
 * be answered through the session that owns it. Every dashboard and analytics
 * aggregate needs that answer, and each one deriving it separately is exactly
 * how trashed rows crept back into the totals: the dashboard routes were written
 * without any soft-delete scoping at all, so a thrown-away changeover kept
 * counting toward the KPIs long after it left the active list.
 *
 * Scoping by id list rather than a join keeps the call sites readable, since
 * these endpoints already fetch whole tables and aggregate in memory.
 *
 * ponytail: builds an `IN (...)` over every live session id. Fine at this scale
 * (hundreds); if the table ever reaches tens of thousands, switch the callers to
 * a join or a `WHERE session_id IN (SELECT id FROM sessions WHERE deleted_at IS
 * NULL)` subquery.
 */
export async function getLiveSessionIds(): Promise<number[]> {
  const rows = await db
    .select({ id: sessionsTable.id })
    .from(sessionsTable)
    .where(isNull(sessionsTable.deletedAt));
  return rows.map((r) => r.id);
}
