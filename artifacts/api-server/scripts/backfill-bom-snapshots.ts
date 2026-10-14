/**
 * Backfill sessions.bom_snapshot for sessions that have a BOM but no snapshot yet.
 *
 * WHY THIS EXISTS. Reports compute `missing` and `completionPercent` by comparing the CURRENT
 * bom_items against the scans taken at the time. BOM item edits are in-place, so editing a BOM
 * retroactively rewrote what completed changeovers reported. `bom_snapshot` freezes the BOM as it
 * was; this puts one on every session that predates the column.
 *
 * WHAT IT DOES NOT DO. It does NOT recover the original BOM. It cannot — the audit log records
 * "BOM item #4 edited" with no before/after, so the pre-edit state is not recoverable. What this
 * freezes is the CURRENT state: sessions 12/17/19 stay at the 300% they show today. The point is
 * that they stop changing from here on. That was the explicit decision.
 *
 * WHY IT IS OUTPUT-PRESERVING. The item query below is character-for-character the query the
 * report's live fallback uses, so a session read from its new snapshot produces identical rows to
 * reading it from the live BOM. Nothing visibly changes; only future edits stop applying.
 *
 * Safe to re-run: it only touches rows whose snapshot is still NULL, so an existing (more
 * accurate) snapshot is never overwritten.
 *
 * Usage:
 *   pnpm --filter @workspace/api-server run backfill:bom-snapshots            # dry run
 *   pnpm --filter @workspace/api-server run backfill:bom-snapshots -- --apply # write
 */
import { db } from "@workspace/db";
import { sessionsTable, bomItemsTable } from "@workspace/db/schema";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { TERMINAL_SESSION_STATUSES } from "../src/lib/bomSnapshot";

const apply = process.argv.includes("--apply");

/** The report's live-BOM query, kept identical on purpose — see the header. */
async function liveBomItems(bomId: number) {
  return db
    .select()
    .from(bomItemsTable)
    .where(
      and(
        eq(bomItemsTable.bomId, bomId),
        isNull(bomItemsTable.deletedAt),
        sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
      ),
    );
}

async function main() {
  // Terminal statuses ONLY. Selecting on `bom_snapshot IS NULL` alone would freeze a RUNNING
  // changeover, and a frozen running session is the exact failure this snapshot exists to prevent —
  // see TERMINAL_SESSION_STATUSES in src/lib/bomSnapshot.ts.
  const pending = await db
    .select({ id: sessionsTable.id, bomId: sessionsTable.bomId, status: sessionsTable.status })
    .from(sessionsTable)
    .where(
      and(
        isNotNull(sessionsTable.bomId),
        isNull(sessionsTable.bomSnapshot),
        inArray(sessionsTable.status, [...TERMINAL_SESSION_STATUSES]),
      ),
    );

  if (pending.length === 0) {
    console.log("Nothing to do — every session with a BOM already has a snapshot.");
    return;
  }

  // Group by BOM so each BOM is read once.
  const byBom = new Map<number, number[]>();
  for (const s of pending) {
    const list = byBom.get(s.bomId as number) ?? [];
    list.push(s.id);
    byBom.set(s.bomId as number, list);
  }

  console.log(`${pending.length} session(s) across ${byBom.size} BOM(s) have no snapshot.\n`);

  // ONE transaction: a partially-applied backfill would leave some sessions frozen and others
  // still tracking the live BOM, which is indistinguishable from the bug being fixed. A dry run
  // opens the transaction and writes nothing.
  let written = 0;
  await db.transaction(async (tx) => {
    for (const [bomId, sessionIds] of byBom) {
      const items = await liveBomItems(bomId);
      console.log(`  bom ${bomId}: ${items.length} item(s) -> ${sessionIds.length} session(s)`);
      if (!apply) continue;
      for (const id of sessionIds) {
        await tx.update(sessionsTable).set({ bomSnapshot: items }).where(eq(sessionsTable.id, id));
        written += 1;
      }
    }
  });

  console.log(
    apply
      ? `\nWrote snapshots for ${written} session(s).`
      : "\nDRY RUN — nothing written. Re-run with --apply to write.",
  );
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Backfill failed:", err);
    process.exit(1);
  });
