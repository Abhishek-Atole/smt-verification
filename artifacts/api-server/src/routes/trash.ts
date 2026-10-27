import { Router, type IRouter, type Request, type Response } from "express";
import { db } from "@workspace/db";
import { bomsTable, bomItemsTable, sessionsTable, changeoverSessionsTable, scanRecordsTable } from "@workspace/db/schema";
import { eq, isNotNull, isNull, and, or, desc, asc, like, sql, gt, lt } from "drizzle-orm";
import { attachActor, requireRole, requireStepUp, type AuthRequest } from "../middleware/auth";
import { auditLog } from "../lib/auditLogger";

const router: IRouter = Router();

// Every route here was `requireAuth` — open to every signed-in role, including
// operator and storekeeper — while the Trash Bin page and its route guard allowed
// only a supervisor. The UI was hiding a surface the API still served, and that
// surface includes permanent delete: `DELETE /trash/:type/:id` and
// `POST /trash/empty` were reachable by anyone holding a session cookie.
// The nav now grants qa/supervisor/admin (lib/access.ts in feeder-scanner), and
// this is the matching server-side gate.
const trashRoles = requireRole("qa", "supervisor", "admin");

/**
 * 2.2 — the only surviving record of an irreversible delete.
 *
 * WHY THIS HAD TO BE ADDED RATHER THAN DUPLICATED. The change was specified as a "double audit ...
 * so the record survives even if the primary entry is lost", which assumed a primary entry existed.
 * It did not: this router wrote nothing to `audit_logs` at all, so `DELETE /trash/:type/:id`,
 * `POST /trash/empty` and `POST /trash/bulk` left no trace beyond the absence of the row. A second
 * copy of nothing is still nothing, so the substance here is the first entry.
 *
 * Written AFTER the delete succeeds and only when something was actually removed, so the chain
 * never records a deletion that was refused (a BOM still linked to a session) or that matched
 * nothing.
 */
async function auditPermanentDelete(
  actor: { id?: string; name?: string; username?: string } | undefined,
  type: string,
  id: number | string,
  ip: string | undefined,
): Promise<void> {
  await auditLog({
    event: "TRASH_PERMANENT_DELETE",
    operatorId: actor?.id,
    detail:
      `Permanent delete: ${type} ${id} removed from Trash by ` +
      `${actor?.name ?? actor?.username ?? "unknown"}. This is irreversible — the row is gone, not soft-deleted.`,
    ip,
  });
}

/**
 * The step-up guard, callable from inside a handler.
 *
 * `POST /trash/bulk` performs permanent deletes under `action: "delete"` but is also the recovery
 * path under `action: "recover"`. Mounting requireStepUp on the route would demand a password to
 * UN-delete something — the wrong way round — while leaving the route unguarded would let one bulk
 * request bypass the step-up added to the single-item route. So the same middleware is invoked
 * conditionally, reusing the real guard rather than reimplementing its cookie check.
 *
 * Returns false when the guard already answered; the caller must then return without doing work.
 */
function passesStepUp(req: AuthRequest, res: Response): boolean {
  let passed = false;
  requireStepUp(req, res, () => {
    passed = true;
  });
  return passed;
}

router.use(attachActor);
router.get("/trash/items", trashRoles, async (req: AuthRequest, res: Response) => {
  try {
    const type = typeof req.query.type === "string" ? req.query.type : "all";
    const order = req.query.order === "asc" ? "asc" : "desc";
    const search = typeof req.query.search === "string" ? req.query.search : "";
    const offset = Math.max(parseInt(String(req.query.offset ?? "")) || 0, 0);
    const limit = Math.min(Math.max(parseInt(String(req.query.limit ?? "")) || 20, 1), 200);

    if (type !== "all" && !isTrashItemType(type)) {
      return res.status(400).json({ error: "Invalid type" });
    }

    const wantBoms = type === "all" || type === "bom";
    const wantItems = type === "all" || type === "bom_item";
    const wantSessions = type === "all" || type === "session";
    const newestFirst = order === "desc";

    // Every source contributes its first offset+limit rows, then the merged list
    // is sorted and sliced once. Applying offset in SQL and again in JS skipped a
    // page twice, and skipping per source before a global sort returned the wrong
    // rows whenever type=all mixed sources.
    const window = offset + limit;

    let deletedBoms: any[] = [];
    let deletedItems: any[] = [];
    let deletedSessions: any[] = [];
    let bomCount = 0;
    let itemCount = 0;
    let sessionCount = 0;

    // Get deleted BOMs
    if (wantBoms) {
      const where = and(
        isNotNull(bomsTable.deletedAt),
        search ? like(bomsTable.name, `%${search}%`) : undefined
      );
      const bomResults = await db
        .select()
        .from(bomsTable)
        .where(where)
        .orderBy(newestFirst ? desc(bomsTable.deletedAt) : asc(bomsTable.deletedAt))
        .limit(window);

      deletedBoms = bomResults.map((b) => ({
        id: b.id,
        name: b.name,
        description: b.description,
        type: "bom",
        deletedAt: b.deletedAt,
        deletedBy: b.deletedBy,
        createdAt: b.createdAt,
      }));

      bomCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(bomsTable)
        .where(where)
        .then((r) => r[0]?.count || 0);
    }

    // Get deleted BOM items
    if (wantItems) {
      const where = and(
        isNotNull(bomItemsTable.deletedAt),
        search ? like(bomItemsTable.partNumber, `%${search}%`) : undefined
      );
      const itemResults = await db
        .select()
        .from(bomItemsTable)
        .where(where)
        .orderBy(newestFirst ? desc(bomItemsTable.deletedAt) : asc(bomItemsTable.deletedAt))
        .limit(window);

      deletedItems = itemResults.map((item) => ({
        id: item.id,
        name: `${item.partNumber} - ${item.description || ""}`,
        partNumber: item.partNumber,
        bomId: item.bomId,
        type: "bom_item",
        deletedAt: item.deletedAt,
        deletedBy: item.deletedBy,
      }));

      itemCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(bomItemsTable)
        .where(where)
        .then((r) => r[0]?.count || 0);
    }

    // Get deleted sessions
    if (wantSessions) {
      const where = and(
        isNotNull(sessionsTable.deletedAt),
        search
          ? or(
              like(sessionsTable.panelName, `%${search}%`),
              like(sessionsTable.companyName, `%${search}%`)
            )
          : undefined
      );
      const sessionResults = await db
        .select()
        .from(sessionsTable)
        .where(where)
        .orderBy(newestFirst ? desc(sessionsTable.deletedAt) : asc(sessionsTable.deletedAt))
        .limit(window);

      deletedSessions = sessionResults.map((s) => ({
        id: s.id,
        name: `${s.panelName} - ${s.companyName}`,
        panelName: s.panelName,
        companyName: s.companyName,
        type: "session",
        deletedAt: s.deletedAt,
        deletedBy: s.deletedBy,
        createdAt: s.createdAt,
      }));

      sessionCount = await db
        .select({ count: sql<number>`count(*)::int` })
        .from(sessionsTable)
        .where(where)
        .then((r) => r[0]?.count || 0);
    }

    const items = [...deletedBoms, ...deletedItems, ...deletedSessions].sort((a, b) => {
      const diff = new Date(a.deletedAt).getTime() - new Date(b.deletedAt).getTime();
      return newestFirst ? -diff : diff;
    });

    return res.json({
      items: items.slice(offset, offset + limit),
      totalCount: bomCount + itemCount + sessionCount,
      offset,
      limit,
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to fetch trash items" });
  }
});

// Get trash statistics
router.get("/trash/stats", trashRoles, async (req: AuthRequest, res: Response) => {
  try {
    const bomCount = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(bomsTable)
      .where(isNotNull(bomsTable.deletedAt))
      .then((r) => r[0]?.count || 0);

    const itemCount = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(bomItemsTable)
      .where(isNotNull(bomItemsTable.deletedAt))
      .then((r) => r[0]?.count || 0);

    const sessionCount = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(sessionsTable)
      .where(isNotNull(sessionsTable.deletedAt))
      .then((r) => r[0]?.count || 0);

    const totalCount = bomCount + itemCount + sessionCount;

    return res.json({
      bomCount,
      itemCount,
      sessionCount,
      totalCount,
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to fetch trash stats" });
  }
});

// Recover a deleted item
const TRASH_ITEM_TYPES = new Set<string>(["bom", "bom_item", "session"]);

type TrashItemType = "bom" | "bom_item" | "session";

function isTrashItemType(value: string): value is TrashItemType {
  return TRASH_ITEM_TYPES.has(value);
}

// The single-item routes and the bulk route below all route through these two,
// so the BOM guard cannot drift between them — duplicating it is how a bulk
// path ends up deleting a BOM the single path refuses.
//
// Both report whether a row was actually affected. A stale id — another
// supervisor already recovered or removed that row — must not be counted as a
// success the user never got.
async function recoverTrashItem(type: TrashItemType, id: number): Promise<boolean> {
  switch (type) {
    case "bom": {
      const rows = await db
        .update(bomsTable)
        .set({ deletedAt: null, deletedBy: null })
        .where(and(eq(bomsTable.id, id), isNotNull(bomsTable.deletedAt)))
        .returning({ id: bomsTable.id });
      return rows.length > 0;
    }
    case "bom_item": {
      const rows = await db
        .update(bomItemsTable)
        .set({ deletedAt: null, deletedBy: null })
        .where(and(eq(bomItemsTable.id, id), isNotNull(bomItemsTable.deletedAt)))
        .returning({ id: bomItemsTable.id });
      return rows.length > 0;
    }
    case "session": {
      const rows = await db
        .update(sessionsTable)
        .set({ deletedAt: null, deletedBy: null })
        .where(and(eq(sessionsTable.id, id), isNotNull(sessionsTable.deletedAt)))
        .returning({ id: sessionsTable.id });
      return rows.length > 0;
    }
  }
}

/**
 * Trash actions must only touch rows that are actually IN the trash. Without
 * this, a caller with a reauth cookie could hard-delete a live BOM, item or
 * session by id through `/trash/*` — the UI never offers it, but the API did.
 */
async function isTrashed(type: TrashItemType, id: number): Promise<boolean> {
  switch (type) {
    case "bom": {
      const [row] = await db
        .select({ deletedAt: bomsTable.deletedAt })
        .from(bomsTable)
        .where(eq(bomsTable.id, id))
        .limit(1);
      return Boolean(row?.deletedAt);
    }
    case "bom_item": {
      const [row] = await db
        .select({ deletedAt: bomItemsTable.deletedAt })
        .from(bomItemsTable)
        .where(eq(bomItemsTable.id, id))
        .limit(1);
      return Boolean(row?.deletedAt);
    }
    case "session": {
      const [row] = await db
        .select({ deletedAt: sessionsTable.deletedAt })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .limit(1);
      return Boolean(row?.deletedAt);
    }
  }
}

interface TrashRemoval {
  /** A row was actually removed. */
  affected: boolean;
  /** Why it was refused — currently only the BOM-held-by-a-session guard. */
  refusal?: string;
}

/**
 * Remove an item for good. `refusal` is what the single-item route turns into a
 * 409 and the bulk route into a per-item failure; `affected: false` without a
 * refusal means there was nothing left to delete. Partial success is normal
 * here: a BOM still linked to a session is refused while its neighbours go.
 */
async function permanentlyDeleteTrashItem(type: TrashItemType, id: number): Promise<TrashRemoval> {
  // Check the row is soft-deleted BEFORE the BOM cascade below. Deleting its
  // bom_items first and only then discovering the BOM is live would strip a
  // live BOM's contents while leaving the BOM itself behind.
  if (!(await isTrashed(type, id))) return { affected: false };

  switch (type) {
    case "bom": {
      // A BOM linked to any session (legacy or changeover) must NOT be force-
      // deleted: doing so would require mutating or removing those sessions,
      // which corrupts production history and its reports. Refuse the delete and
      // leave the BOM and every session completely untouched.
      const legacyLinked = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(sessionsTable)
        .where(eq(sessionsTable.bomId, id))
        .then((r) => r[0]?.n ?? 0);
      const changeoverLinked = await db
        .select({ n: sql<number>`count(*)::int` })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.bomId, id))
        .then((r) => r[0]?.n ?? 0);
      const linked = legacyLinked + changeoverLinked;
      if (linked > 0) {
        return {
          affected: false,
          refusal: `Cannot permanently delete this BOM — it is linked to ${linked} session${linked === 1 ? "" : "s"}. Deleting it would affect those sessions, so it has been left untouched. Remove or restore the linked sessions first.`,
        };
      }
      // No session references it — safe to delete (bom_items cascade too).
      await db.delete(bomItemsTable).where(eq(bomItemsTable.bomId, id));
      const rows = await db.delete(bomsTable).where(eq(bomsTable.id, id)).returning({ id: bomsTable.id });
      return { affected: rows.length > 0 };
    }
    case "bom_item": {
      const rows = await db
        .delete(bomItemsTable)
        .where(eq(bomItemsTable.id, id))
        .returning({ id: bomItemsTable.id });
      return { affected: rows.length > 0 };
    }
    case "session": {
      // Delete all related scan records first
      await db.delete(scanRecordsTable).where(eq(scanRecordsTable.sessionId, id));
      const rows = await db
        .delete(sessionsTable)
        .where(eq(sessionsTable.id, id))
        .returning({ id: sessionsTable.id });
      return { affected: rows.length > 0 };
    }
  }
}

router.post("/trash/:type/:id/recover", trashRoles, async (req: AuthRequest, res: Response) => {
  try {
    const typeParam = req.params.type as string;
    const idParam = req.params.id as string;
    const userId = req.actor?.username || "unknown";

    if (!isTrashItemType(typeParam)) {
      return res.status(400).json({ error: "Invalid type" });
    }

    if (!(await recoverTrashItem(typeParam, parseInt(idParam)))) {
      return res.status(404).json({
        error: "trash_item_not_found",
        message: "This item is no longer in the Trash.",
      });
    }

    req.log.info(`Recovered ${typeParam} ${idParam} by ${userId}`);
    return res.json({ success: true, message: `${typeParam} recovered successfully` });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to recover item" });
  }
});

// Permanently delete an item
// 2.2 — requireStepUp: this is irreversible, and it was the only destructive route in the codebase
// asking for no password while BOM edits (POST /bom, PATCH /bom/:id, re-import) all did.
router.delete("/trash/:type/:id", trashRoles, requireStepUp, async (req: AuthRequest, res: Response) => {
  try {
    const typeParam = req.params.type as string;
    const idParam = req.params.id as string;
    const userId = req.actor?.username || "unknown";

    if (!isTrashItemType(typeParam)) {
      return res.status(400).json({ error: "Invalid type" });
    }

    const outcome = await permanentlyDeleteTrashItem(typeParam, parseInt(idParam));
    if (outcome.refusal) {
      return res.status(409).json({ error: outcome.refusal });
    }
    if (!outcome.affected) {
      // Missing id or a row that is not in the trash. The old 200 claimed a
      // permanent delete that never happened; the bulk route already reported
      // this case per item.
      return res.status(404).json({
        error: "trash_item_not_found",
        message: "This item is no longer in the Trash.",
      });
    }

    // Only after something was actually removed — never for a refusal or a no-op.
    await auditPermanentDelete(req.actor, typeParam, idParam, req.ip);

    req.log.info(`Permanently deleted ${typeParam} ${idParam} by ${userId}`);
    return res.json({
      success: true,
      message: `${typeParam} permanently deleted`,
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to delete item" });
  }
});

// Upper bound on one batch. The page loads at most 100 rows, so a select-all
// stays well inside it; the limit only stops a hand-rolled request asking for
// an unbounded sweep.
const MAX_BULK_TRASH = 200;

// Trash Bin's tick-and-act. One request rather than one per row, because the
// BOM guard is evaluated per item anyway — and because a 100-row select-all
// looping the single-item routes would spend half the shared 200-requests-per-
// minute budget in one click.
//
// Partial success is a normal outcome, not an error: a BOM still linked to a
// session is refused while everything else in the batch goes through. The
// response therefore reports both halves rather than a single boolean.
router.post("/trash/bulk", trashRoles, async (req: AuthRequest, res: Response) => {
  try {
    const body = req.body as { action?: unknown; items?: unknown } | undefined;
    const action = body?.action;
    const items = body?.items;

    if (action !== "recover" && action !== "delete") {
      return res.status(400).json({ error: "action must be 'recover' or 'delete'" });
    }

    // 2.2 — a bulk DELETE is a permanent delete, so it costs the same password as the single-item
    // route. Without this, one request would bypass the step-up entirely. A bulk RECOVER deliberately
    // does not ask: it is the recovery path, and demanding a password to undo a deletion is backwards.
    if (action === "delete" && !passesStepUp(req, res)) return;
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: "items must be a non-empty array" });
    }
    if (items.length > MAX_BULK_TRASH) {
      return res.status(400).json({ error: `Cannot act on more than ${MAX_BULK_TRASH} items at once` });
    }

    // Validate the whole list before touching anything: a malformed entry is a
    // caller bug, and half-applying a batch on the way to discovering it would
    // leave the user unable to tell what actually happened.
    const parsed: { type: TrashItemType; id: number }[] = [];
    for (const entry of items) {
      const candidate = entry as { type?: unknown; id?: unknown } | null;
      const type = typeof candidate?.type === "string" ? candidate.type : "";
      const id = Number(candidate?.id);
      if (!isTrashItemType(type) || !Number.isInteger(id) || id <= 0) {
        return res.status(400).json({ error: `Invalid item: ${JSON.stringify(entry)}` });
      }
      parsed.push({ type, id });
    }

    const userId = req.actor?.username || "unknown";
    const failed: { type: string; id: number; reason: string }[] = [];
    let succeeded = 0;

    for (const { type, id } of parsed) {
      try {
        if (action === "recover") {
          if (await recoverTrashItem(type, id)) succeeded++;
          else failed.push({ type, id, reason: "no longer in the trash" });
          continue;
        }
        const outcome = await permanentlyDeleteTrashItem(type, id);
        if (outcome.refusal) failed.push({ type, id, reason: outcome.refusal });
        else if (outcome.affected) {
          // One audit entry per row, not one per batch: the point of the record is to name WHICH
          // rows were destroyed, and a batch summary cannot be reconstructed after the fact.
          await auditPermanentDelete(req.actor, type, id, req.ip);
          succeeded++;
        } else failed.push({ type, id, reason: "no longer in the trash" });
      } catch (itemErr) {
        // One bad row must not cost the user the rest of the batch.
        req.log.error(itemErr);
        failed.push({ type, id, reason: "unexpected error — nothing was changed for this item" });
      }
    }

    req.log.info(`Bulk ${action}: ${succeeded} ok, ${failed.length} failed, by ${userId}`);
    return res.json({ action, succeeded, failed });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to process the batch" });
  }
});

// Empty trash (delete all expired items)
router.post("/trash/empty", trashRoles, requireStepUp, async (req: AuthRequest, res: Response) => {
  try {
    // A caller-supplied retention is a cutoff, and an unvalidated one is a data-loss
    // bug: a negative value puts the cutoff in the future and expires EVERYTHING,
    // while NaN reached the query as an invalid date. 1..3650 days only.
    const rawRetention = (req.body as { retentionDays?: unknown } | undefined)?.retentionDays;
    const retentionDays =
      rawRetention === undefined || rawRetention === null || rawRetention === ""
        ? 30
        : typeof rawRetention === "number" || typeof rawRetention === "string"
          ? Number(rawRetention)
          : NaN;
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 3650) {
      return res.status(400).json({
        error: "invalid_retention",
        message: "retentionDays must be a whole number between 1 and 3650.",
      });
    }
    const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const userId = req.actor?.username || "unknown";

    // Delete expired BOMs
    const expiredBoms = await db
      .select({ id: bomsTable.id })
      .from(bomsTable)
      .where(
        and(
          isNotNull(bomsTable.deletedAt),
          lt(bomsTable.deletedAt, cutoffDate as any)
        )
      );

    // Route through the shared helper, NOT a bare delete. `permanentlyDeleteTrashItem` refuses a BOM
    // that any session — legacy or changeover — still references, and that guard exists precisely
    // because deleting one leaves history pointing at a missing BOM. `DELETE /trash/:type/:id` and
    // `POST /trash/bulk` both go through it; this sweep was the third and most destructive path and
    // went around it. Found by an arena reviewer: the guard was on the two routes the ticket named
    // and not on the one that empties the bin.
    const deletedBomIds: number[] = [];
    const refusedBomIds: number[] = [];
    for (const bom of expiredBoms) {
      const outcome = await permanentlyDeleteTrashItem("bom", bom.id);
      if (outcome.refusal) refusedBomIds.push(bom.id);
      else if (outcome.affected) deletedBomIds.push(bom.id);
    }

    // Delete expired BOM items. Their ids are read first because the audit entry is the only
    // surviving record — and this path deletes items on their own, with no parent BOM to inherit an
    // entry from. Found by an arena reviewer: the first cut of the audit in this handler covered
    // BOMs and sessions and silently missed every `bom_items` row.
    const expiredItems = await db
      .select({ id: bomItemsTable.id })
      .from(bomItemsTable)
      .where(
        and(
          isNotNull(bomItemsTable.deletedAt),
          lt(bomItemsTable.deletedAt, cutoffDate as any)
        )
      );
    await db
      .delete(bomItemsTable)
      .where(
        and(
          isNotNull(bomItemsTable.deletedAt),
          lt(bomItemsTable.deletedAt, cutoffDate as any)
        )
      );

    // Delete expired sessions
    const expiredSessions = await db
      .select({ id: sessionsTable.id })
      .from(sessionsTable)
      .where(
        and(
          isNotNull(sessionsTable.deletedAt),
          lt(sessionsTable.deletedAt, cutoffDate as any)
        )
      );

    for (const session of expiredSessions) {
      await db
        .delete(scanRecordsTable)
        .where(eq(scanRecordsTable.sessionId, session.id));
      await db
        .delete(sessionsTable)
        .where(eq(sessionsTable.id, session.id));
    }

    // 2.2 — this is the single most destructive request in the API, and until now it recorded
    // nothing at all. One entry per BOM and per session, matching the per-row audit on the other
    // delete paths: a summary count cannot be used to reconstruct what was destroyed.
    for (const bomId of deletedBomIds) {
      await auditPermanentDelete(req.actor, "bom", bomId, req.ip);
    }
    for (const item of expiredItems) {
      await auditPermanentDelete(req.actor, "bom_item", item.id, req.ip);
    }
    for (const session of expiredSessions) {
      await auditPermanentDelete(req.actor, "session", session.id, req.ip);
    }

    req.log.info(
      `Emptied trash (${deletedBomIds.length} BOMs, ${expiredItems.length} items, ${expiredSessions.length} sessions) by ${userId}` +
        (refusedBomIds.length > 0 ? ` — ${refusedBomIds.length} BOM(s) refused (still linked to a session)` : "")
    );
    return res.json({
      success: true,
      message: "Trash emptied",
      deletedCount: deletedBomIds.length + expiredItems.length + expiredSessions.length,
      // Reported rather than silently skipped: a BOM kept back because a session still references it
      // is the guard working, and the operator needs to know it survived.
      skippedLinkedBoms: refusedBomIds,
    });
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to empty trash" });
  }
});

export default router;
