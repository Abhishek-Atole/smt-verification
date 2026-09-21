import { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { componentDeviationsTable, sessionsTable, bomItemsTable } from "@workspace/db/schema";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { normalizeFeederNumber, sqlFeederExpr } from "../lib/feederNumber";
import { z } from "zod";
import { attachActor, requireRole, type AuthRequest } from "../middleware/auth";
import { auditLog } from "../lib/auditLogger";
import { pushNotification } from "../lib/notify";

const router: IRouter = Router();

router.use(attachActor);

// Deviation components: the BOM calls for one part and a different one is used, deliberately
// and under approval. Raised per feeder scan — the operator hits the substitution at one
// feeder and carries on — and the changeover cannot CLOSE while any deviation on it is
// still pending (see requireNoPendingDeviations in routes/sessions.ts).
//
// Deliberately NOT the BOM-verification bypass (an approval to skip BOM checking for a
// whole changeover) and not qa_rejections (a QA refusing a scan). Those are untouched.

const raiseInput = z.object({
  feederNumber: z.string().trim().min(1, "feederNumber is required").max(50),
  deviationComponent: z.string().trim().min(1, "deviationComponent is required").max(200),
  reason: z.string().trim().min(1, "A reason is required for a deviation").max(500),
  standardComponent: z.string().trim().max(200).optional(),
  remarks: z.string().trim().max(1000).optional(),
  referenceNumber: z.string().trim().max(100).optional(),
});

const decisionInput = z.object({
  remarks: z.string().trim().max(1000).optional(),
});

const statuses = ["pending", "approved", "rejected"] as const;

/** Pending deviations on a session — the closure gate reads this. */
export async function countPendingDeviations(sessionId: number): Promise<number> {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(componentDeviationsTable)
    .where(
      and(
        eq(componentDeviationsTable.sessionId, sessionId),
        eq(componentDeviationsTable.qaStatus, "pending"),
      ),
    );
  return Number(row?.n ?? 0);
}

router.get("/sessions/:sessionId/deviations", async (req: AuthRequest, res: Response) => {
  const sessionId = Number(req.params.sessionId);
  if (!Number.isInteger(sessionId)) {
    res.status(400).json({ error: "Invalid sessionId" });
    return;
  }
  const rows = await db
    .select()
    .from(componentDeviationsTable)
    .where(eq(componentDeviationsTable.sessionId, sessionId))
    .orderBy(asc(componentDeviationsTable.raisedAt));
  res.json({ deviations: rows });
});

// QA queue: everything awaiting a decision, oldest first so nothing starves.
router.get("/deviations/pending", requireRole("qa", "supervisor", "admin"), async (_req: AuthRequest, res: Response) => {
  const rows = await db
    .select({
      id: componentDeviationsTable.id,
      sessionId: componentDeviationsTable.sessionId,
      feederNumber: componentDeviationsTable.feederNumber,
      standardComponent: componentDeviationsTable.standardComponent,
      deviationComponent: componentDeviationsTable.deviationComponent,
      reason: componentDeviationsTable.reason,
      remarks: componentDeviationsTable.remarks,
      referenceNumber: componentDeviationsTable.referenceNumber,
      raisedByName: componentDeviationsTable.raisedByName,
      raisedAt: componentDeviationsTable.raisedAt,
      panelName: sessionsTable.panelName,
      lineName: sessionsTable.lineName,
      machineName: sessionsTable.machineName,
    })
    .from(componentDeviationsTable)
    .leftJoin(sessionsTable, eq(sessionsTable.id, componentDeviationsTable.sessionId))
    .where(eq(componentDeviationsTable.qaStatus, "pending"))
    .orderBy(asc(componentDeviationsTable.raisedAt));
  res.json({ deviations: rows });
});

router.post("/sessions/:sessionId/deviations", async (req: AuthRequest, res: Response) => {
  const sessionId = Number(req.params.sessionId);
  if (!Number.isInteger(sessionId)) {
    res.status(400).json({ error: "Invalid sessionId" });
    return;
  }

  const parsed = raiseInput.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid deviation" });
    return;
  }

  const [session] = await db
    .select({ id: sessionsTable.id, status: sessionsTable.status, bomId: sessionsTable.bomId })
    .from(sessionsTable)
    .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)));
  if (!session) {
    res.status(404).json({ error: "Changeover not found" });
    return;
  }
  if (["completed", "cancelled", "incomplete"].includes(String(session.status))) {
    res.status(409).json({ error: "Cannot raise a deviation on a closed changeover" });
    return;
  }

  const feederNumber = parsed.data.feederNumber;
  // Resolve the BOM row for this feeder so the record names the standard component even
  // when the client did not send one — the whole point of a deviation is what it replaced.
  const [bomRow] = session.bomId
    ? await db
        .select({
          id: bomItemsTable.id,
          mpn1: bomItemsTable.mpn1,
          internalPartNumber: bomItemsTable.internalPartNumber,
        })
        .from(bomItemsTable)
        .where(
          and(
            eq(bomItemsTable.bomId, session.bomId),
            isNull(bomItemsTable.deletedAt),
            eq(sqlFeederExpr(bomItemsTable.feederNumber), normalizeFeederNumber(feederNumber)),
          ),
        )
    : [];

  const [deviation] = await db
    .insert(componentDeviationsTable)
    .values({
      sessionId,
      feederNumber,
      bomItemId: bomRow?.id ?? null,
      standardComponent: parsed.data.standardComponent ?? bomRow?.mpn1 ?? bomRow?.internalPartNumber ?? null,
      deviationComponent: parsed.data.deviationComponent,
      reason: parsed.data.reason,
      remarks: parsed.data.remarks ?? null,
      referenceNumber: parsed.data.referenceNumber ?? null,
      raisedBy: req.actor?.id ?? null,
      raisedByName: req.actor?.name ?? null,
      qaStatus: "pending",
    })
    .returning();

  await auditLog({
    event: "DEVIATION_RAISED",
    operatorId: req.actor?.id,
    sessionId: String(sessionId),
    detail: `feeder=${feederNumber} standard=${deviation.standardComponent ?? "?"} deviation=${deviation.deviationComponent} reason=${deviation.reason}`,
    ip: req.ip,
  });

  // QA hears about it immediately — it blocks the changeover from closing, so it must not
  // sit unseen.
  await pushNotification({
    type: "warning",
    message: `Deviation raised on changeover #${sessionId} — feeder ${feederNumber}`,
    detail: `${deviation.deviationComponent} replacing ${deviation.standardComponent ?? "the BOM part"} — approval required before the changeover can close.`,
    entityId: String(sessionId),
    eventClass: "deviation",
    targetRole: "qa",
    relatedEntityType: "session",
    relatedEntityId: String(sessionId),
    createdByUserId: req.actor?.id,
  });

  res.status(201).json({ deviation });
});

async function decide(req: AuthRequest, res: Response, next: "approved" | "rejected"): Promise<void> {
  const id = String(req.params.id);
  const parsed = decisionInput.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid decision" });
    return;
  }

  const [existing] = await db
    .select()
    .from(componentDeviationsTable)
    .where(eq(componentDeviationsTable.id, id));
  if (!existing) {
    res.status(404).json({ error: "Deviation not found" });
    return;
  }
  if (existing.qaStatus !== "pending") {
    res.status(409).json({ error: `This deviation was already ${existing.qaStatus}` });
    return;
  }

  const [updated] = await db
    .update(componentDeviationsTable)
    .set({
      qaStatus: next,
      qaApproverId: req.actor?.id ?? null,
      qaApproverName: req.actor?.name ?? null,
      qaApprovedAt: new Date(),
      qaRemarks: parsed.data.remarks ?? null,
    })
    // The pending check is IN the update, not just above it: the read at the top is a separate
    // query, so two decisions arriving together — a double-click, or two QA logins on the same
    // deviation — could both pass it and both write. The second would silently overwrite the
    // first. Carrying qaStatus='pending' here makes the update itself the compare-and-set.
    .where(and(eq(componentDeviationsTable.id, id), eq(componentDeviationsTable.qaStatus, "pending")))
    .returning();

  // No row matched: someone else decided it first. Return BEFORE the audit entry and the
  // notification, so the losing request leaves no trace of a decision it did not make.
  if (!updated) {
    res.status(409).json({ error: "This deviation was already decided" });
    return;
  }

  await auditLog({
    event: next === "approved" ? "DEVIATION_APPROVED" : "DEVIATION_REJECTED",
    operatorId: req.actor?.id,
    sessionId: String(existing.sessionId),
    detail: `feeder=${existing.feederNumber} deviation=${existing.deviationComponent} by=${req.actor?.name ?? "?"}${
      parsed.data.remarks ? ` remarks=${parsed.data.remarks}` : ""
    }`,
    ip: req.ip,
  });

  // Tell whoever raised it — a rejection in particular only matters to them.
  if (existing.raisedBy) {
    await pushNotification({
      type: next === "approved" ? "success" : "error",
      message: `Deviation on changeover #${existing.sessionId} (feeder ${existing.feederNumber}) was ${next} by ${req.actor?.name ?? "QA"}`,
      detail: next === "approved" ? undefined : "The changeover stays blocked until this is resolved.",
      entityId: String(existing.sessionId),
      eventClass: "deviation",
      targetUserId: String(existing.raisedBy),
      relatedEntityType: "session",
      relatedEntityId: String(existing.sessionId),
      createdByUserId: req.actor?.id,
    });
  }

  res.json({ deviation: updated });
}

router.post("/deviations/:id/approve", requireRole("qa", "supervisor", "admin"), (req: AuthRequest, res: Response) =>
  decide(req, res, "approved"),
);

router.post("/deviations/:id/reject", requireRole("qa", "supervisor", "admin"), (req: AuthRequest, res: Response) =>
  decide(req, res, "rejected"),
);

// Rejection must not be a dead end: the operator re-raises with better information, or
// scans the right part instead. Clearing the rejected row would lose that history, so a
// re-raise simply adds a new one.
router.get("/deviations/:id", async (req: AuthRequest, res: Response) => {
  const [row] = await db
    .select()
    .from(componentDeviationsTable)
    .where(eq(componentDeviationsTable.id, String(req.params.id)));
  if (!row) {
    res.status(404).json({ error: "Deviation not found" });
    return;
  }
  res.json({ deviation: row });
});

export const DEVIATION_STATUSES = statuses;
export default router;
