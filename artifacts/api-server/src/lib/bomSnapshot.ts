// Freezing a session's BOM, and reading it back.
//
// WHY. Reports compute `missing` by comparing the session's BOM against the scans taken at the
// time. BOM item edits are in-place, so reading the live BOM meant a later edit retroactively
// rewrote what an already-closed changeover reported. The remedy is a snapshot carried on the
// session (`sessions.bom_snapshot`).
//
// WHEN: at CLOSE, not at creation. Freezing at creation fixed the closed-session case and broke
// the running one — correcting a wrong feeder number mid-changeover is normal, the operator then
// scans the corrected feeder, and a creation-time snapshot made the report keep demanding the old
// feeder and call it missing. So a running session reads the live BOM, and only a closed one reads
// its snapshot. See `sessionBomItems` in routes/sessions.ts for the read side.
//
// Both sides share `liveBomItemsWhere` so they cannot drift into disagreeing about what the
// session's BOM is — the same reason the trash helpers were shared.

import { and, eq, isNull, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { bomItemsTable, sessionsTable } from "@workspace/db/schema";

/**
 * "The session's BOM": the live, non-trashed items of a BOM.
 *
 * The soft-delete check is in two places on purpose — `deleted_at` and the older `is_deleted`
 * flag are both still written by different code paths.
 */
export function liveBomItemsWhere(bomId: number) {
  return and(
    eq(bomItemsTable.bomId, bomId),
    isNull(bomItemsTable.deletedAt),
    sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
  );
}

/**
 * Read a session's BOM at the moment it closes, ready to be stored as its snapshot.
 *
 * Returns `undefined` for a session with no BOM (free-scan), or for one already gone — the caller
 * spreads the result, so `undefined` leaves `bom_snapshot` untouched rather than blanking it.
 */
export async function freezeBomSnapshot(sessionId: number): Promise<unknown[] | undefined> {
  const [row] = await db
    .select({ bomId: sessionsTable.bomId })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId));

  if (!row || row.bomId == null) return undefined;

  return db.select().from(bomItemsTable).where(liveBomItemsWhere(row.bomId));
}
