import { Router, type IRouter } from "express";
import { db } from "@workspace/db";
import {
  bomsTable,
  changeoverSessionsTable,
  changeoverOperatorsTable,
  feederScansTable,
  scanRecordsTable,
  sessionsTable,
  auditLogsTable,
  spliceRecordsTable,
  bomItemsTable,
  componentAlternatesTable,
  componentsTable,
} from "@workspace/db/schema";
import { and, desc, eq, inArray, notInArray, isNull, sql, or, gt, lt, lte } from "drizzle-orm";
import { usersTable } from "@workspace/db/schema";
import { getSessionProgress, verifyFeederScan } from "../services/verificationService";
import ScanValidationPipeline from "../services/scan-validation-pipeline";
import { pushNotification, notifySessionOperators } from "../lib/notify";
import { freezeBomSnapshot } from "../lib/bomSnapshot";
import { generateSessionId } from "../lib/generateSessionId";
import { formatSmtSessionId } from "../lib/session-id";
import { findEarlierUnfinished } from "./session-guards";
import { parsePagination, paginate } from "../lib/pagination";
import { isUniqueViolation } from "../lib/dbErrors";
import { normalizeFeederNumber, sqlFeederExpr } from "../lib/feederNumber";
import {
  attachActor,
  requireOperatorSessionOwnership,
  requireSessionReadAccess,
  requireRole,
  requireAuth,
  type AuthRequest,
} from "../middleware/auth";

const router: IRouter = Router();

router.use(attachActor);

function toNumber(value: unknown): number {
  return Number(value);
}

// `qa_name` means "the QA engineer on this changeover" — it is what the final report
// prints under QA Engineer (the PDF approvals block and the XLSX "QA" row) and what the
// on-screen report shows. Every QA confirmation route also admits supervisors and admins
// (`requireRole("qa", "supervisor", "admin")`), and they used to stamp the ACTING user's
// name into qa_name, so a supervisor's confirmation made the report show a supervisor as
// the QA engineer. Only a QA login replaces the assigned QA; a supervisor's or admin's
// confirmation keeps the QA chosen at creation and is recorded in the audit entry's
// `verifiedBy` instead.
function qaNamePatch(actor: { role: string; name: string }): { qaName?: string } {
  return actor.role === "qa" ? { qaName: actor.name } : {};
}

async function getEnrichedScansForSession(sessionId: string, limit?: number) {
  const [session] = await db
    .select({ id: changeoverSessionsTable.id, bomId: changeoverSessionsTable.bomId })
    .from(changeoverSessionsTable)
    .where(eq(changeoverSessionsTable.id, sessionId));

  if (!session) {
    return null;
  }

  const query = db
    .select()
    .from(feederScansTable)
    .where(eq(feederScansTable.sessionId, sessionId))
    .orderBy(desc(feederScansTable.scannedAt));

  const scans = limit ? await query.limit(limit) : await query;

  const feederNumbers = Array.from(new Set(scans.map((scan) => scan.feederNumber).filter(Boolean)));
  const bomMap = new Map<string, {
    internalPartNumber: string | null;
    mpn1: string | null;
    mpn2: string | null;
    mpn3: string | null;
    mpn4: string | null;
    mpn5: string | null;
    mpn6: string | null;
    mpn7: string | null;
    mpn8: string | null;
    make1: string | null;
    make2: string | null;
    make3: string | null;
    make4: string | null;
    make5: string | null;
    make6: string | null;
    make7: string | null;
    make8: string | null;
    description: string | null;
    packageDescription: string | null;
  }>();

  if (feederNumbers.length > 0) {
    const { bomItemsTable } = await import("@workspace/db/schema");
    const bomItems = await db
      .select({
        feederNumber: bomItemsTable.feederNumber,
        internalPartNumber: bomItemsTable.internalPartNumber,
        mpn1: bomItemsTable.mpn1,
        mpn2: bomItemsTable.mpn2,
        mpn3: bomItemsTable.mpn3,
        mpn4: bomItemsTable.mpn4,
        mpn5: bomItemsTable.mpn5,
        mpn6: bomItemsTable.mpn6,
        mpn7: bomItemsTable.mpn7,
        mpn8: bomItemsTable.mpn8,
        make1: bomItemsTable.make1,
        make2: bomItemsTable.make2,
        make3: bomItemsTable.make3,
        make4: bomItemsTable.make4,
        make5: bomItemsTable.make5,
        make6: bomItemsTable.make6,
        make7: bomItemsTable.make7,
        make8: bomItemsTable.make8,
        description: bomItemsTable.itemName,
        packageDescription: bomItemsTable.packageDescription,
      })
      .from(bomItemsTable)
      .where(
        and(
          eq(bomItemsTable.bomId, session.bomId),
          inArray(bomItemsTable.feederNumber, feederNumbers),
        ),
      );

    for (const item of bomItems) {
      // Keyed by the NORMALISED feeder number, and looked up the same way below — a map keyed by
      // the raw spelling misses every scan whose formatting differs from a restyled BOM item.
      const itemKey = normalizeFeederNumber(item.feederNumber);
      if (itemKey && !bomMap.has(itemKey)) {
        bomMap.set(itemKey, {
          internalPartNumber: item.internalPartNumber,
          mpn1: item.mpn1,
          mpn2: item.mpn2,
          mpn3: item.mpn3,
          mpn4: item.mpn4,
          mpn5: item.mpn5,
          mpn6: item.mpn6,
          mpn7: item.mpn7,
          mpn8: item.mpn8,
          make1: item.make1,
          make2: item.make2,
          make3: item.make3,
          make4: item.make4,
          make5: item.make5,
          make6: item.make6,
          make7: item.make7,
          make8: item.make8,
          description: item.description,
          packageDescription: item.packageDescription,
        });
      }
    }
  }

  const enrichedScans = scans.map((scan) => {
    const bom = bomMap.get(normalizeFeederNumber(scan.feederNumber)) ?? null;
    return {
      ...scan,
      approvedBy: scan.matchedField === "manual_override" ? scan.matchedMake : null,
      bom: {
        internalPartNumber: bom?.internalPartNumber ?? null,
        mpn1: bom?.mpn1 ?? null,
        mpn2: bom?.mpn2 ?? null,
        mpn3: bom?.mpn3 ?? null,
        mpn4: bom?.mpn4 ?? null,
        mpn5: bom?.mpn5 ?? null,
        mpn6: bom?.mpn6 ?? null,
        mpn7: bom?.mpn7 ?? null,
        mpn8: bom?.mpn8 ?? null,
        make1: bom?.make1 ?? null,
        make2: bom?.make2 ?? null,
        make3: bom?.make3 ?? null,
        make4: bom?.make4 ?? null,
        make5: bom?.make5 ?? null,
        make6: bom?.make6 ?? null,
        make7: bom?.make7 ?? null,
        make8: bom?.make8 ?? null,
        description: bom?.description ?? null,
        packageDescription: bom?.packageDescription ?? null,
      },
    };
  });

  return { session, scans: enrichedScans };
}

router.post("/verification/sessions", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const operatorId = String(req.body?.operatorId ?? "").trim();
    const bomId = toNumber(req.body?.bomId);

    if (!operatorId || !Number.isFinite(bomId)) {
      res.status(400).json({ error: "operatorId and bomId are required" });
      return;
    }

    // Enforce max 2 active sessions per operator
    const [countResult] = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(changeoverSessionsTable)
      .where(and(eq(changeoverSessionsTable.operatorId, operatorId), eq(changeoverSessionsTable.status, "active")));

    if (countResult && countResult.count >= 2) {
      res.status(409).json({ error: "Complete your previous active sessions before creating a new one. Maximum 2 active sessions allowed." });
      return;
    }

    // Generate new session ID in format SMT_YYYYMMDD_NNNNNN
    const sessionId = await generateSessionId();

    const [session] = await db
      .insert(changeoverSessionsTable)
      .values({
        id: sessionId,
        operatorId,
        bomId,
        status: "active",
      })
      .returning();

    res.status(201).json(session);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to create verification session" });
  }
});

router.get("/verification/sessions", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actor = req.actor!;
    const requestedRole = String(req.query.role ?? "").trim().toLowerCase();
    const pg = parsePagination(req);

    if (requestedRole === "qa" || requestedRole === "supervisor") {
      if (actor.role !== "qa" && actor.role !== "supervisor" && actor.role !== "admin") {
        res.status(403).json({ error: "Forbidden" });
        return;
      }

      const [{ total }] = await db
        .select({ total: sql<number>`count(*)::int` })
        .from(changeoverSessionsTable);

      const sessions = await db
        .select({
          id: changeoverSessionsTable.id,
          operatorId: changeoverSessionsTable.operatorId,
          bomId: changeoverSessionsTable.bomId,
          status: changeoverSessionsTable.status,
          startedAt: changeoverSessionsTable.startedAt,
          completedAt: changeoverSessionsTable.completedAt,
          verificationMode: changeoverSessionsTable.verificationMode,
          createdAt: changeoverSessionsTable.createdAt,
        })
        .from(changeoverSessionsTable)
        .orderBy(desc(changeoverSessionsTable.startedAt))
        .limit(pg.limit)
        .offset(pg.offset);

      res.json(paginate(sessions, total, pg));
      return;
    }

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(changeoverSessionsTable)
      .where(and(eq(changeoverSessionsTable.operatorId, actor.id), eq(changeoverSessionsTable.status, "active")));

    const sessions = await db
      .select({
        id: changeoverSessionsTable.id,
        operatorId: changeoverSessionsTable.operatorId,
        bomId: changeoverSessionsTable.bomId,
        status: changeoverSessionsTable.status,
        startedAt: changeoverSessionsTable.startedAt,
        completedAt: changeoverSessionsTable.completedAt,
        verificationMode: changeoverSessionsTable.verificationMode,
        createdAt: changeoverSessionsTable.createdAt,
      })
      .from(changeoverSessionsTable)
      .where(and(eq(changeoverSessionsTable.operatorId, actor.id), eq(changeoverSessionsTable.status, "active")))
      .orderBy(desc(changeoverSessionsTable.startedAt))
      .limit(pg.limit)
      .offset(pg.offset);

    res.json(paginate(sessions, total, pg));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list verification sessions" });
  }
});

router.get("/verification/sessions/mine", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actor = req.actor!;
    const pg = parsePagination(req);

    const [{ total }] = await db
      .select({ total: sql<number>`count(*)::int` })
      .from(changeoverSessionsTable)
      .where(and(eq(changeoverSessionsTable.operatorId, actor.id), eq(changeoverSessionsTable.status, "active")));

    const sessions = await db
      .select({
        id: changeoverSessionsTable.id,
        operatorId: changeoverSessionsTable.operatorId,
        bomId: changeoverSessionsTable.bomId,
        status: changeoverSessionsTable.status,
        startedAt: changeoverSessionsTable.startedAt,
        completedAt: changeoverSessionsTable.completedAt,
        verificationMode: changeoverSessionsTable.verificationMode,
        createdAt: changeoverSessionsTable.createdAt,
      })
      .from(changeoverSessionsTable)
      .where(and(eq(changeoverSessionsTable.operatorId, actor.id), eq(changeoverSessionsTable.status, "active")))
      .orderBy(desc(changeoverSessionsTable.startedAt))
      .limit(pg.limit)
      .offset(pg.offset);

    res.json(paginate(sessions, total, pg));
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list operator sessions" });
  }
});

/**
 * Verified/expected feeder counts for a batch of sessions, in four queries total.
 *
 * The board showed a status badge and nothing else. Doing this per row would be
 * N+1 on a polling screen, so the ids are resolved together.
 *
 * `total` mirrors GET /api/sessions/:id/summary exactly — BOM items when the
 * session has a BOM, otherwise the scan count, because a free-scan session has no
 * BOM to count against. The two must agree or the board and the session page would
 * report the same changeover differently.
 *
 * Reads the LIVE bom_items, which matches how an in-flight session is reported —
 * the snapshot only takes over once a session completes (see sessionBomItems in
 * routes/sessions.ts). Everything on this board is in flight by definition.
 */
async function progressForSessions(
  ids: number[],
): Promise<Map<number, { verified: number; total: number; percentage: number }>> {
  const out = new Map<number, { verified: number; total: number; percentage: number }>();
  if (ids.length === 0) return out;

  const [scans, rows] = await Promise.all([
    db
      .select({ sessionId: scanRecordsTable.sessionId, status: scanRecordsTable.status })
      .from(scanRecordsTable)
      .where(inArray(scanRecordsTable.sessionId, ids)),
    db
      .select({ id: sessionsTable.id, bomId: sessionsTable.bomId })
      .from(sessionsTable)
      .where(inArray(sessionsTable.id, ids)),
  ]);

  const bomIds = [...new Set(rows.map((r) => r.bomId).filter((v): v is number => v !== null))];
  const itemRows = bomIds.length
    ? await db
        .select({ bomId: bomItemsTable.bomId })
        .from(bomItemsTable)
        .where(
          and(
            inArray(bomItemsTable.bomId, bomIds),
            isNull(bomItemsTable.deletedAt),
            sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
          ),
        )
    : [];

  const itemsPerBom = new Map<number, number>();
  for (const it of itemRows) itemsPerBom.set(it.bomId, (itemsPerBom.get(it.bomId) ?? 0) + 1);

  const bomBySession = new Map(rows.map((r) => [r.id, r.bomId]));
  const okBySession = new Map<number, number>();
  const scanCountBySession = new Map<number, number>();
  for (const s of scans) {
    scanCountBySession.set(s.sessionId, (scanCountBySession.get(s.sessionId) ?? 0) + 1);
    if (s.status === "ok") okBySession.set(s.sessionId, (okBySession.get(s.sessionId) ?? 0) + 1);
  }

  for (const id of ids) {
    const bomId = bomBySession.get(id);
    const bomCount = bomId != null ? itemsPerBom.get(bomId) ?? 0 : 0;
    const scanCount = scanCountBySession.get(id) ?? 0;
    const total = bomCount > 0 ? bomCount : scanCount;
    const verified = okBySession.get(id) ?? 0;
    out.set(id, {
      verified,
      total,
      percentage: total > 0 ? Math.round((verified / total) * 100) : 0,
    });
  }
  return out;
}

router.get("/verification/sessions/active", requireAuth, async (req: AuthRequest, res) => {
  try {
    const actor = req.actor!;
    const isOperator = actor.role === "operator";

    // Query changeover sessions table
    const changeoverQuery = db
      .select({
        id: changeoverSessionsTable.id,
        bomId: changeoverSessionsTable.bomId,
        operatorId: changeoverSessionsTable.operatorId,
        operatorName: usersTable.name,
        status: changeoverSessionsTable.status,
        startedAt: changeoverSessionsTable.startedAt,
        bomName: bomsTable.name,
      })
      .from(changeoverSessionsTable)
      .leftJoin(bomsTable, eq(changeoverSessionsTable.bomId, bomsTable.id))
      .leftJoin(usersTable, eq(changeoverSessionsTable.operatorId, usersTable.id))
      .$dynamic();

    // "Active board" = every in-progress session (active, pending_qa,
    // qa_confirmed, splicing_pending_qa). Only completed/cancelled are terminal
    // and live in Session History — so nothing in-flight falls between the tabs.
    const changeoverConditions = [notInArray(changeoverSessionsTable.status, ["completed", "cancelled"])];
    if (isOperator) {
      changeoverConditions.push(eq(changeoverSessionsTable.operatorId, actor.id));
    }

    const changeoverPromise = changeoverQuery
      .where(and(...changeoverConditions))
      .orderBy(desc(changeoverSessionsTable.startedAt))
      .limit(100);

    // Also include active sessions from legacy sessions table
    let legacySessions: {
      id: string; bomId: number | null; operatorId: string | null;
      operatorName: string | null; status: string | null;
      startedAt: Date | null; bomName: string | null;
      bomVerificationSkipped: boolean;
    }[] = [];

    // Legacy sessions carry the production/trial split. Operators see only their
    // OWN production sessions — mirror requireLegacySessionOwnership (operator_name
    // match OR co-ownership) and hide trial (skip-BOM) sessions, which are
    // supervisor/QA-only. supervisor/qa/admin see everything.
    const legacyConditions = [
      notInArray(sessionsTable.status, ["completed", "cancelled"]),
      isNull(sessionsTable.endTime),
      isNull(sessionsTable.deletedAt),
    ];
    if (isOperator) {
      legacyConditions.push(
        or(
          eq(sessionsTable.operatorName, actor.name),
          inArray(
            sessionsTable.id,
            db
              .select({ sessionId: changeoverOperatorsTable.sessionId })
              .from(changeoverOperatorsTable)
              .where(
                and(
                  eq(changeoverOperatorsTable.operatorId, actor.id),
                  eq(changeoverOperatorsTable.status, "accepted"),
                ),
              ),
          ),
        )!,
        eq(sessionsTable.bomVerificationSkipped, false),
      );
    }

    const legacyPromise = db
      .select({
        id: sessionsTable.id,
        bomId: sessionsTable.bomId,
        operatorName: sessionsTable.operatorName,
        status: sessionsTable.status,
        startedAt: sessionsTable.startTime,
        bomName: bomsTable.name,
        bomVerificationSkipped: sessionsTable.bomVerificationSkipped,
      })
      .from(sessionsTable)
      .leftJoin(bomsTable, eq(sessionsTable.bomId, bomsTable.id))
      .where(and(...legacyConditions))
      .orderBy(desc(sessionsTable.startTime));

    // Both queries are independent — resolve them concurrently.
    const [changeoverSessions, legacy] = await Promise.all([changeoverPromise, legacyPromise]);

    legacySessions = legacy.map((s) => ({
      id: String(s.id),
      bomId: s.bomId,
      operatorId: String(s.id),
      operatorName: s.operatorName,
      status: s.status,
      startedAt: s.startedAt,
      bomName: s.bomName,
      bomVerificationSkipped: s.bomVerificationSkipped ?? false,
    }));

    const merged = [
      ...changeoverSessions.map((s) => ({ ...s, bomVerificationSkipped: false })),
      ...legacySessions,
    ].sort(
      (a, b) => new Date(b.startedAt ?? 0).getTime() - new Date(a.startedAt ?? 0).getTime()
    );

    // Enrich with feeder progress — one batched pass, not a query per row.
    const ids = merged.map((s) => Number(s.id)).filter((n) => Number.isFinite(n));
    const progress = await progressForSessions(ids);

    const sessions = merged.map((s) => ({
      ...s,
      progress: progress.get(Number(s.id)) ?? null,
    }));

    res.json({ sessions, total: sessions.length });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to load active sessions" });
  }
});

router.get("/verification/sessions/:sessionId/progress", requireSessionReadAccess, async (req, res) => {
  try {
    const sessionId = String(req.params.sessionId ?? "").trim();
    if (!sessionId) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const [session] = await db
      .select({ id: changeoverSessionsTable.id })
      .from(changeoverSessionsTable)
      .where(eq(changeoverSessionsTable.id, sessionId));

    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    const progress = await getSessionProgress(sessionId);
    const verifiedRows = await db
      .select({ feederNumber: feederScansTable.feederNumber })
      .from(feederScansTable)
      .where(
        and(
          eq(feederScansTable.sessionId, sessionId),
          eq(feederScansTable.status, "verified"),
        ),
      )
      .groupBy(feederScansTable.feederNumber);

    res.json({
      ...progress,
      verifiedFeeders: verifiedRows.map((row) => row.feederNumber),
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get session progress" });
  }
});

router.post("/verification/scan", requireOperatorSessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = String(req.body?.sessionId ?? "").trim(); // String format: SMT_YYYYMMDD_NNNNNN
    const feederNumber = String(req.body?.feederNumber ?? "").trim();
    const scannedValue = String(req.body?.scannedValue ?? "").trim();
    const lotNumber = req.body?.lotNumber == null ? null : String(req.body.lotNumber);
    const dateCode = req.body?.dateCode == null ? null : String(req.body.dateCode);
    const reelId = req.body?.reelId == null ? null : String(req.body.reelId);

    if (!sessionId || !feederNumber || !scannedValue) {
      res.status(400).json({
        error: "sessionId, feederNumber, and scannedValue are required",
      });
      return;
    }

    // Get session to verify operator ownership and get operatorId
    const [session] = await db
      .select({
        id: changeoverSessionsTable.id,
        operatorId: changeoverSessionsTable.operatorId,
        verificationMode: changeoverSessionsTable.verificationMode,
        status: changeoverSessionsTable.status,
      })
      .from(changeoverSessionsTable)
      .where(eq(changeoverSessionsTable.id, sessionId));

    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Run 7-stage validation pipeline
    const verificationMode = session.verificationMode as "AUTO" | "MANUAL" | "FREE_SCAN";
    const validationResult = await ScanValidationPipeline.validate(
      sessionId,
      feederNumber,
      scannedValue,
      verificationMode
    );

    // If MANUAL mode and failed, return requiresOverride flag
    // Frontend will show ManualOverrideDialog to get supervisor approval
    if (
      session.verificationMode === "MANUAL" &&
      validationResult.status === "failed" &&
      validationResult.requiresOverride
    ) {
      res.status(202).json({
        ...validationResult,
        requiresOverride: true,
        message: `Manual override required. Contact supervisor to approve: ${scannedValue}`,
      });
      return;
    }

    // Write scan record in transaction (optimistic locking - BUG-23 fix)
    let savedScan: any;
    let idempotentRetry = false;
    try {
      await db.transaction(async (tx) => {
        // Lock session row for update
        await tx.execute(
          sql`SELECT 1 FROM changeover_sessions WHERE id = ${sessionId} FOR UPDATE`
        );

        // Map validation result to database status
        let dbStatus: "verified" | "failed" | "duplicate";
        if (
          validationResult.status === "pass" ||
          validationResult.status === "alternate_pass" ||
          validationResult.status === "manual_pass"
        ) {
          dbStatus = "verified";
        } else {
          dbStatus = "failed";
        }

        const result = await tx
          .insert(feederScansTable)
          .values({
            sessionId,
            feederNumber,
            scannedValue,
            matchedField: validationResult.matchedField,
            matchedMake: validationResult.matchedMake,
            lotCode: lotNumber || null,
            verificationMode: session.verificationMode,
            status: dbStatus,
            operatorId: session.operatorId,
          })
          .returning();

        savedScan = result[0];
      });
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      // Idempotent retry: re-fetch the row that already represents this scan
      // and return it without re-writing the audit log.
      idempotentRetry = true;
      req.log.warn(
        { sessionId, feederNumber, scannedValue },
        "/verification/scan idempotent retry: unique violation absorbed",
      );
      const [existing] = await db
        .select()
        .from(feederScansTable)
        .where(
          and(
            eq(feederScansTable.sessionId, sessionId),
            eq(sqlFeederExpr(feederScansTable.feederNumber), normalizeFeederNumber(feederNumber)),
            eq(feederScansTable.scannedValue, scannedValue),
          ),
        )
        .orderBy(desc(feederScansTable.scannedAt))
        .limit(1);
      savedScan = existing;
    }

    if (!idempotentRetry) {
      // Write audit log for this scan (only on first insert)
      await db
        .insert(auditLogsTable)
        .values({
          entityType: "scan",
          entityId: String(savedScan.id),
          action: "create",
          oldValue: JSON.stringify({}),
          newValue: JSON.stringify({
            status: validationResult.status,
            feederNumber,
            scannedValue,
            matchedField: validationResult.matchedField,
          }),
          changedBy: session.operatorId,
          description: `Feeder ${feederNumber} scan: ${validationResult.message}`,
        })
        .catch((err) => req.log.warn("Audit log write failed:", err));
    }

    // Get session progress for dashboard update
    const progress = await getSessionProgress(sessionId);

    // Auto-transition to pending_qa when all feeders have been scanned
    if (
      progress.total > 0 &&
      progress.verified >= progress.total &&
      session.status === "active"
    ) {
      await transitionToPendingQA(sessionId).catch((err) =>
        req.log.warn({ err, sessionId }, "Failed to auto-transition to pending_qa"),
      );
    }

    // Return enriched result to frontend
    res.json({
      id: savedScan?.id,
      ...validationResult,
      progress,
      timestamp: new Date().toISOString(),
      ...(idempotentRetry ? { idempotent: true } : {}),
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to process feeder scan" });
  }
});

router.get("/verification/sessions/:sessionId/scans", requireSessionReadAccess, async (req, res) => {
  try {
    const sessionId = String(req.params.sessionId ?? "").trim();
    if (!sessionId) {
      res.status(400).json({ error: "sessionId is required" });
      return;
    }

    const payload = await getEnrichedScansForSession(sessionId, 20);
    if (!payload) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    res.json({ scans: payload.scans });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list feeder scans" });
  }
});

router.get("/verification/sessions/:sessionId/final-report", requireSessionReadAccess, async (req, res) => {
  try {
    const sessionId = String(req.params.sessionId ?? "").trim();
    if (!sessionId) {
      res.status(400).json({ error: "sessionId is required" });
      return;
    }

    const payload = await getEnrichedScansForSession(sessionId);
    if (!payload) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    const scans = payload.scans;
    const summary = {
      totalScans: scans.length,
      verified: scans.filter((scan) => scan.status === "verified").length,
      failed: scans.filter((scan) => scan.status === "failed").length,
      duplicate: scans.filter((scan) => scan.status === "duplicate").length,
      manualOverride: scans.filter((scan) => scan.verificationMode === "MANUAL_OVERRIDE").length,
      auto: scans.filter((scan) => scan.verificationMode !== "MANUAL_OVERRIDE").length,
    };

    const splices = await db
      .select()
      .from(spliceRecordsTable)
      .where(eq(spliceRecordsTable.changeoverId, sessionId))
      .orderBy(spliceRecordsTable.splicedAt);

    res.json({
      reportType: "VERIFICATION_FINAL_REPORT",
      sessionId,
      generatedAt: new Date().toISOString(),
      summary,
      scans,
      splices,
      spliceStats: {
        total: splices.length,
        verified: splices.filter((s) => s.qaResult === "pass" || s.qaResult === "alternate_accepted").length,
        rejected: splices.filter((s) => s.qaResult === "fail").length,
        unverified: splices.filter((s) => !s.qaResult || s.qaResult === "pending").length,
      },
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to generate final report" });
  }
});

// ── PHASE 1: STRICT AUTO FEEDER VERIFICATION ────────────────────────────────

/**
 * POST /api/verification/check-feeder
 * Step 1: Validate feeder number exists in BOM for current session
 */
router.post("/verification/check-feeder", attachActor, async (req: AuthRequest, res) => {
  try {
    const sessionId = String(req.body?.sessionId ?? "").trim();
    const feederNumber = String(req.body?.feederNumber ?? "").trim();

    if (!sessionId || !feederNumber) {
      res.status(400).json({ error: "sessionId and feederNumber are required" });
      return;
    }

    // Get session and BOM
    const session = await db.query.changeoverSessionsTable.findFirst({
      where: eq(changeoverSessionsTable.id, sessionId),
    });

    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Check if feeder already scanned in this session
    const existingScan = await db.query.feederScansTable.findFirst({
      where: and(
        eq(feederScansTable.sessionId, sessionId),
        eq(sqlFeederExpr(feederScansTable.feederNumber), normalizeFeederNumber(feederNumber)),
        eq(feederScansTable.status, "verified")
      ),
    });

    if (existingScan) {
      return res.json({
        found: true,
        alreadyScanned: true,
        message: `Feeder ${feederNumber} already verified`,
      });
    }

    // Look up feeder in BOM
    const { bomItemsTable } = await import("@workspace/db/schema");
    const bomItem = await db.query.bomItemsTable.findFirst({
      where: and(
        eq(bomItemsTable.bomId, session.bomId),
        eq(sqlFeederExpr(bomItemsTable.feederNumber), normalizeFeederNumber(feederNumber))
      ),
    });

    if (!bomItem) {
      return res.json({
        found: false,
        message: `Feeder ${feederNumber} not in BOM`,
      });
    }

    // Return BOM data for this feeder
    res.json({
      found: true,
      alreadyScanned: false,
      bomData: {
        feederNumber: bomItem.feederNumber,
        internalPartNumber: bomItem.internalPartNumber,
        mpn1: bomItem.mpn1,
        mpn2: bomItem.mpn2,
        mpn3: bomItem.mpn3,
        mpn4: bomItem.mpn4,
        mpn5: bomItem.mpn5,
        mpn6: bomItem.mpn6,
        mpn7: bomItem.mpn7,
        mpn8: bomItem.mpn8,
        make1: bomItem.make1,
        make2: bomItem.make2,
        make3: bomItem.make3,
        make4: bomItem.make4,
        make5: bomItem.make5,
        make6: bomItem.make6,
        make7: bomItem.make7,
        make8: bomItem.make8,
        description: bomItem.itemName,
        packageDescription: bomItem.packageDescription,
      },
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Database error" });
  }
});

/**
 * POST /api/verification/validate-mpn
 * Step 2: Validate scanned MPN matches one of the BOM options
 */
router.post("/verification/validate-mpn", attachActor, async (req: AuthRequest, res) => {
  try {
    const sessionId = String(req.body?.sessionId ?? "").trim();
    const feederNumber = String(req.body?.feederNumber ?? "").trim();
    const scannedValue = String(req.body?.scannedValue ?? "").trim();

    if (!sessionId || !feederNumber || !scannedValue) {
      res.status(400).json({ error: "sessionId, feederNumber, and scannedValue are required" });
      return;
    }

    const session = await db.query.changeoverSessionsTable.findFirst({
      where: eq(changeoverSessionsTable.id, sessionId),
    });

    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    const { bomItemsTable } = await import("@workspace/db/schema");
    const bomItem = await db.query.bomItemsTable.findFirst({
      where: and(
        eq(bomItemsTable.bomId, session.bomId),
        eq(sqlFeederExpr(bomItemsTable.feederNumber), normalizeFeederNumber(feederNumber))
      ),
    });

    if (!bomItem) {
      res.status(404).json({ error: "Feeder not in BOM" });
      return;
    }

    // STRICT EXACT MATCH — case-insensitive, trimmed
    const scanned = scannedValue.toUpperCase();
    const mpn1 = bomItem.mpn1?.trim().toUpperCase() ?? "";
    const mpn2 = bomItem.mpn2?.trim().toUpperCase() ?? "";
    const mpn3 = bomItem.mpn3?.trim().toUpperCase() ?? "";
    const mpn4 = bomItem.mpn4?.trim().toUpperCase() ?? "";
    const mpn5 = bomItem.mpn5?.trim().toUpperCase() ?? "";
    const mpn6 = bomItem.mpn6?.trim().toUpperCase() ?? "";
    const mpn7 = bomItem.mpn7?.trim().toUpperCase() ?? "";
    const mpn8 = bomItem.mpn8?.trim().toUpperCase() ?? "";

    // Also check internal part number tokens
    const internalTokens = (bomItem.internalPartNumber || "")
      .split(/\s+/)
      .map((t) => t.trim().toUpperCase())
      .filter(Boolean);

    let matchedField: string | null = null;
    let matchedMake: string | null = null;
    let isAlternate = false;

    if (mpn1 && scanned === mpn1) {
      matchedField = "mpn1";
      matchedMake = bomItem.make1;
      isAlternate = false;
    } else if (mpn2 && scanned === mpn2) {
      matchedField = "mpn2";
      matchedMake = bomItem.make2;
      isAlternate = true;
    } else if (mpn3 && scanned === mpn3) {
      matchedField = "mpn3";
      matchedMake = bomItem.make3;
      isAlternate = true;
    } else if (mpn4 && scanned === mpn4) {
      matchedField = "mpn4";
      matchedMake = bomItem.make4;
      isAlternate = true;
    } else if (mpn5 && scanned === mpn5) {
      matchedField = "mpn5";
      matchedMake = bomItem.make5;
      isAlternate = true;
    } else if (mpn6 && scanned === mpn6) {
      matchedField = "mpn6";
      matchedMake = bomItem.make6;
      isAlternate = true;
    } else if (mpn7 && scanned === mpn7) {
      matchedField = "mpn7";
      matchedMake = bomItem.make7;
      isAlternate = true;
    } else if (mpn8 && scanned === mpn8) {
      matchedField = "mpn8";
      matchedMake = bomItem.make8;
      isAlternate = true;
    } else if (internalTokens.includes(scanned)) {
      matchedField = "internalPartNumber";
      matchedMake = null;
      isAlternate = false;
    } else {
      // NO MATCH
      return res.json({
        valid: false,
        error: "MPN_MISMATCH",
        scanned: scannedValue,
        expected: [mpn1, mpn2, mpn3, mpn4, mpn5, mpn6, mpn7, mpn8].filter(Boolean),
      });
    }

    // MATCH FOUND
    const alternateCount = [mpn1, mpn2, mpn3, mpn4, mpn5, mpn6, mpn7, mpn8].filter(Boolean).length;

    res.json({
      valid: true,
      matchedField,
      matchedMake,
      isAlternate,
      alternateCount,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Validation error" });
  }
});

/**
 * POST /api/verification/save-scan
 * Step 3: Save the complete scan record to database
 */
router.post("/verification/save-scan", attachActor, async (req: AuthRequest, res) => {
  try {
    const {
      sessionId,
      feederNumber,
      scannedValue,
      lotCode,
      matchedField,
      matchedMake,
      status,
      verificationMode,
    } = req.body;

    if (!sessionId || !feederNumber || !scannedValue) {
      res.status(400).json({ error: "sessionId, feederNumber, and scannedValue are required" });
      return;
    }

    const actor = req.actor!;

    try {
      await db.transaction(async (tx) => {
        // Insert scan record
        await tx.insert(feederScansTable).values({
          sessionId,
          feederNumber,
          scannedValue,
          lotCode: lotCode || null,
          matchedField,
          matchedMake,
          status: status || "verified",
          verificationMode: verificationMode || "AUTO",
          operatorId: actor.id,
          scannedAt: new Date(),
        });

        // Get updated progress
        const progress = await getSessionProgress(sessionId);

        res.json({ success: true, progress });
      });
    } catch (err) {
      if (isUniqueViolation(err)) {
        // Client retry of an already-recorded scan within the idempotency
        // window — return success without inserting a second row.
        req.log.warn(
          { sessionId, feederNumber, scannedValue },
          "save-scan idempotent retry: unique violation absorbed",
        );
        const progress = await getSessionProgress(sessionId);
        res.json({ success: true, progress, idempotent: true });
        return;
      }
      throw err;
    }
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to save scan" });
  }
});

/**
 * POST /api/verification/sessions/:sessionId/reset
 * Reset all scans and splices for a session
 */
router.post("/verification/sessions/:sessionId/reset", attachActor, requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const sessionId = String(req.params.sessionId ?? "").trim();

    if (!sessionId) {
      res.status(400).json({ error: "sessionId is required" });
      return;
    }

    await db.transaction(async (tx) => {
      // Delete all scans for this session
      await tx.delete(feederScansTable).where(eq(feederScansTable.sessionId, sessionId));

      // TODO: Delete all splices for this session when added

      // Update session status back to active
      await tx
        .update(changeoverSessionsTable)
        .set({ status: "active", completedAt: null })
        .where(eq(changeoverSessionsTable.id, sessionId));
    });

    res.json({ success: true, message: "Session reset" });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to reset session" });
  }
});

// ── SECTION 3: 200% FEEDER VERIFICATION (QA/Engineer reverification) ──────────

/**
 * transitionToPendingQA(sessionId)
 * Mark a session as pending QA review after operator completes changeover scanning.
 * This triggers the session to appear in the QA/Engineer dashboard.
 */
async function transitionToPendingQA(sessionId: string): Promise<void> {
  const [session] = await db
    .select({ operatorId: changeoverSessionsTable.operatorId })
    .from(changeoverSessionsTable)
    .where(eq(changeoverSessionsTable.id, sessionId));

  if (!session) throw new Error(`Session ${sessionId} not found`);

  await db.transaction(async (tx) => {
    await tx
      .update(changeoverSessionsTable)
      .set({
        status: "pending_qa",
        changeoverOperatorId: session.operatorId,
      })
      .where(eq(changeoverSessionsTable.id, sessionId));

    await tx.insert(auditLogsTable).values({
      entityType: "session",
      entityId: sessionId,
      action: "session_pending_qa",
      changedBy: session.operatorId,
      newValue: JSON.stringify({ sessionId, operatorId: session.operatorId }),
      description: `Session ${sessionId} entered QA review queue (changeover complete)`,
    });
  });
}

/**
 * Count splices for a changeover that have not yet been approved or rejected
 * by QA/Supervisor (qa_result NULL or 'pending').
 */
async function countUnverifiedSplices(changeoverId: string): Promise<number> {
  const [row] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(spliceRecordsTable)
    .where(
      and(
        eq(spliceRecordsTable.changeoverId, changeoverId),
        or(
          isNull(spliceRecordsTable.qaResult),
          eq(spliceRecordsTable.qaResult, "pending"),
        ),
      ),
    );
  return row?.count ?? 0;
}

function rejectUnverifiedSplices(res: any, unverifiedCount: number): void {
  res.status(409).json({
    error: "Splice verification incomplete",
    unverified_splice_count: unverifiedCount,
    action_required:
      "Approve or reject each pending splice via POST /api/verification/splices/:spliceId/approve or /reject before confirming this session.",
  });
}

/**
 * GET /api/verification/qa-queue
 * Returns sessions pending or recently completed QA review.
 * Access: qa, engineer only.
 */
router.get(
  "/verification/qa-queue",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const pg = parsePagination(req);
      const qaStatuses = ["pending_qa", "qa_in_review", "qa_confirmed"] as const;
      // Legacy sessions add the splicing-phase states: active_splicing (being
      // spliced live right now) and splicing_pending_qa (operator finished, 200%
      // review) — both re-enter the queue after loading QA (qa_confirmed) is done.
      const legacyQaStatuses = ["pending_qa", "qa_in_review", "qa_confirmed", "active_splicing", "splicing_pending_qa"] as const;

      // Count totals for pagination metadata
      const [{ totalCo }] = await db
        .select({ totalCo: sql<number>`count(*)::int` })
        .from(changeoverSessionsTable)
        .where(inArray(changeoverSessionsTable.status, qaStatuses));

      const [{ totalLegacy }] = await db
        .select({ totalLegacy: sql<number>`count(*)::int` })
        .from(sessionsTable)
        .where(and(
          inArray(sessionsTable.status, [...legacyQaStatuses]),
          isNull(sessionsTable.deletedAt),
        ));

      const total = totalCo + totalLegacy;

      if (total === 0) {
        res.json(paginate([], total, pg));
        return;
      }

      // Fetch changeover sessions in QA flow (paginated)
      const changeoverSessions = await db
        .select({
          id: changeoverSessionsTable.id,
          operatorId: changeoverSessionsTable.operatorId,
          operatorName: usersTable.name,
          status: changeoverSessionsTable.status,
          startedAt: changeoverSessionsTable.startedAt,
          completedAt: changeoverSessionsTable.completedAt,
          qaVerifiedById: changeoverSessionsTable.qaVerifiedById,
          qaVerifiedAt: changeoverSessionsTable.qaVerifiedAt,
          qaDiscrepancyFound: changeoverSessionsTable.qaDiscrepancyFound,
          qaLockExpiresAt: changeoverSessionsTable.qaLockExpiresAt,
          // Changeover sessions never enter splicing_pending_qa (splicing is legacy-only).
          splicingSubmittedAt: sql<Date | null>`NULL`,
          bomId: changeoverSessionsTable.bomId,
          bomName: bomsTable.name,
          verificationMode: changeoverSessionsTable.verificationMode,
        })
        .from(changeoverSessionsTable)
        .leftJoin(usersTable, eq(changeoverSessionsTable.operatorId, usersTable.id))
        .leftJoin(bomsTable, eq(changeoverSessionsTable.bomId, bomsTable.id))
        .where(inArray(changeoverSessionsTable.status, qaStatuses))
        .orderBy(desc(changeoverSessionsTable.startedAt))
        .limit(pg.limit)
        .offset(pg.offset);

      // Also fetch legacy sessions in QA flow (no pagination — usually very few)
      const legacySessions = await db
        .select({
          id: sessionsTable.id,
          operatorId: sql<string | null>`NULL`,
          operatorName: sessionsTable.operatorName,
          status: sessionsTable.status,
          startedAt: sessionsTable.startTime,
          completedAt: sessionsTable.endTime,
          qaVerifiedById: sql<string | null>`NULL`,
          qaVerifiedAt: sql<Date | null>`NULL`,
          qaDiscrepancyFound: sql<boolean | null>`NULL`,
          qaLockExpiresAt: sql<Date | null>`NULL`,
          splicingSubmittedAt: sessionsTable.splicingSubmittedAt,
          bomId: sessionsTable.bomId,
          bomName: bomsTable.name,
          verificationMode: sessionsTable.verificationMode,
        })
        .from(sessionsTable)
        .leftJoin(bomsTable, eq(sessionsTable.bomId, bomsTable.id))
        .where(
          and(
            inArray(sessionsTable.status, [...legacyQaStatuses]),
            isNull(sessionsTable.deletedAt),
          ),
        )
        .orderBy(desc(sessionsTable.startTime));

      const allSessions = [...changeoverSessions, ...legacySessions];

      // Collect session IDs for bulk scan-count queries
      const changeoverIds = changeoverSessions.map((s) => String(s.id));
      const legacyIds = legacySessions
        .filter((s) => /^\d+$/.test(String(s.id)))
        .map((s) => Number(s.id));

      // Build maps for O(1) lookup — replaces N+1 per-session queries
      const totalScanMap = new Map<string, number>();
      const pendingQaMap = new Map<string, number>();
      const legacyTotalMap = new Map<number, number>();
      const spliceTotalMap = new Map<string, number>();
      const spliceUnverifiedMap = new Map<string, number>();
      // Legacy splices are keyed by the derived changeover_id (SMT_YYYYMMDD_seq),
      // not the numeric session id — so track counts per numeric id separately.
      const legacySpliceTotalMap = new Map<number, number>();
      const legacySpliceUnverifiedMap = new Map<number, number>();

      if (changeoverIds.length > 0) {
        // Bulk-fetch total scan counts for ALL changeover sessions in one query
        const totalCountRows = await db
          .select({
            sessionId: feederScansTable.sessionId,
            count: sql<number>`count(*)::int`,
          })
          .from(feederScansTable)
          .where(inArray(feederScansTable.sessionId, changeoverIds))
          .groupBy(feederScansTable.sessionId);
        for (const row of totalCountRows) {
          totalScanMap.set(row.sessionId, row.count);
        }

        // Bulk-fetch pending-QA scan counts for ALL changeover sessions in one query
        const pendingCountRows = await db
          .select({
            sessionId: feederScansTable.sessionId,
            count: sql<number>`count(*)::int`,
          })
          .from(feederScansTable)
          .where(
            and(
              inArray(feederScansTable.sessionId, changeoverIds),
              or(
                isNull(feederScansTable.qaResult),
                eq(feederScansTable.qaResult, "pending"),
              ),
            ),
          )
          .groupBy(feederScansTable.sessionId);
        for (const row of pendingCountRows) {
          pendingQaMap.set(row.sessionId, row.count);
        }

        // Bulk-fetch total splice counts (Part C2) — splice_records.changeover_id = session id
        const spliceTotalRows = await db
          .select({
            changeoverId: spliceRecordsTable.changeoverId,
            count: sql<number>`count(*)::int`,
          })
          .from(spliceRecordsTable)
          .where(inArray(spliceRecordsTable.changeoverId, changeoverIds))
          .groupBy(spliceRecordsTable.changeoverId);
        for (const row of spliceTotalRows) {
          spliceTotalMap.set(row.changeoverId, row.count);
        }

        // Bulk-fetch unverified splice counts (qa_result NULL or 'pending')
        const spliceUnverifiedRows = await db
          .select({
            changeoverId: spliceRecordsTable.changeoverId,
            count: sql<number>`count(*)::int`,
          })
          .from(spliceRecordsTable)
          .where(
            and(
              inArray(spliceRecordsTable.changeoverId, changeoverIds),
              or(
                isNull(spliceRecordsTable.qaResult),
                eq(spliceRecordsTable.qaResult, "pending"),
              ),
            ),
          )
          .groupBy(spliceRecordsTable.changeoverId);
        for (const row of spliceUnverifiedRows) {
          spliceUnverifiedMap.set(row.changeoverId, row.count);
        }
      }

      if (legacyIds.length > 0) {
        const legacyCountRows = await db
          .select({
            sessionId: scanRecordsTable.sessionId,
            count: sql<number>`count(*)::int`,
          })
          .from(scanRecordsTable)
          .where(inArray(scanRecordsTable.sessionId, legacyIds))
          .groupBy(scanRecordsTable.sessionId);
        for (const row of legacyCountRows) {
          legacyTotalMap.set(row.sessionId, row.count);
        }

        // Legacy splice counts: derive each session's changeover_id, query
        // splice_records by that string, then fold back onto the numeric id.
        const changeoverIdToLegacyId = new Map<string, number>();
        for (const s of legacySessions) {
          if (!/^\d+$/.test(String(s.id))) continue;
          const numId = Number(s.id);
          changeoverIdToLegacyId.set(formatSmtSessionId(s.startedAt, numId), numId);
        }
        const legacyChangeoverIds = [...changeoverIdToLegacyId.keys()];
        if (legacyChangeoverIds.length > 0) {
          const legacySpliceTotalRows = await db
            .select({
              changeoverId: spliceRecordsTable.changeoverId,
              count: sql<number>`count(*)::int`,
            })
            .from(spliceRecordsTable)
            .where(inArray(spliceRecordsTable.changeoverId, legacyChangeoverIds))
            .groupBy(spliceRecordsTable.changeoverId);
          for (const row of legacySpliceTotalRows) {
            const numId = changeoverIdToLegacyId.get(row.changeoverId);
            if (numId !== undefined) legacySpliceTotalMap.set(numId, row.count);
          }

          const legacySpliceUnverifiedRows = await db
            .select({
              changeoverId: spliceRecordsTable.changeoverId,
              count: sql<number>`count(*)::int`,
            })
            .from(spliceRecordsTable)
            .where(
              and(
                inArray(spliceRecordsTable.changeoverId, legacyChangeoverIds),
                or(
                  isNull(spliceRecordsTable.qaResult),
                  eq(spliceRecordsTable.qaResult, "pending"),
                ),
              ),
            )
            .groupBy(spliceRecordsTable.changeoverId);
          for (const row of legacySpliceUnverifiedRows) {
            const numId = changeoverIdToLegacyId.get(row.changeoverId);
            if (numId !== undefined) legacySpliceUnverifiedMap.set(numId, row.count);
          }
        }
      }

      // Status sort rank
      const statusRank: Record<string, number> = {
        pending_qa: 0,
        active_splicing: 0,
        splicing_pending_qa: 0,
        qa_in_review: 1,
        qa_confirmed: 2,
        incomplete: 3,
      };

      // Enrich — zero DB queries in this loop (all counts from Maps)
      const enriched = allSessions.map((s) => {
        const isLegacy = typeof s.id === "number" || /^\d+$/.test(String(s.id));
        const sid = String(s.id);
        let totalScans = 0;
        let pendingQa = 0;
        if (isLegacy) {
          totalScans = legacyTotalMap.get(Number(sid)) ?? 0;
          // Loading feeders are already QA-confirmed once past qa_confirmed /
          // active_splicing / splicing_pending_qa — the outstanding work there is splice review.
          pendingQa = (s.status === "qa_confirmed" || s.status === "active_splicing" || s.status === "splicing_pending_qa") ? 0 : totalScans;
        } else {
          totalScans = totalScanMap.get(sid) ?? 0;
          pendingQa = pendingQaMap.get(sid) ?? 0;
        }
        const spliceCount = isLegacy ? legacySpliceTotalMap.get(Number(sid)) ?? 0 : spliceTotalMap.get(sid) ?? 0;
        const unverifiedSplices = isLegacy ? legacySpliceUnverifiedMap.get(Number(sid)) ?? 0 : spliceUnverifiedMap.get(sid) ?? 0;
        return {
          ...s,
          totalScans,
          pendingQa,
          spliceCount,
          unverifiedSplices,
          hasPendingSplices: unverifiedSplices > 0,
          sortRank: statusRank[s.status] ?? 9,
        };
      });

      enriched.sort((a, b) => {
        if (a.sortRank !== b.sortRank) return a.sortRank - b.sortRank;
        return new Date(b.startedAt).getTime() - new Date(a.startedAt).getTime();
      });

      res.json(paginate(enriched, total, pg));
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to load QA queue" });
    }
  },
);

/**
 * GET /api/verification/qa-queue/:sessionId
 * Returns full session detail for QA reverification.
 */
router.get(
  "/verification/qa-queue/:sessionId",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      if (!sessionId) {
        res.status(400).json({ error: "sessionId is required" });
        return;
      }

      const isLegacy = /^\d+$/.test(sessionId);

      let session: any;
      let scans: any[];
      let splices: any[];

      if (isLegacy) {
        const numericId = Number(sessionId);

        const [legacySession] = await db
          .select({
            id: sessionsTable.id,
            operatorName: sessionsTable.operatorName,
            status: sessionsTable.status,
            startedAt: sessionsTable.startTime,
            completedAt: sessionsTable.endTime,
            bomId: sessionsTable.bomId,
            bomName: bomsTable.name,
            verificationMode: sessionsTable.verificationMode,
          })
          .from(sessionsTable)
          .leftJoin(bomsTable, eq(sessionsTable.bomId, bomsTable.id))
          .where(and(eq(sessionsTable.id, numericId), isNull(sessionsTable.deletedAt)));

        if (!legacySession) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        session = {
          id: String(legacySession.id),
          operatorId: null,
          operatorName: legacySession.operatorName,
          status: legacySession.status,
          startedAt: legacySession.startedAt,
          completedAt: legacySession.completedAt,
          qaVerifiedById: null,
          qaVerifiedAt: null,
          qaDiscrepancyFound: null,
          qaLockExpiresAt: null,
          bomId: legacySession.bomId,
          bomName: legacySession.bomName,
          verificationMode: legacySession.verificationMode,
        };

        const rawScans = await db
          .select({
            id: scanRecordsTable.id,
            feederNumber: scanRecordsTable.feederNumber,
            scannedValue: scanRecordsTable.internalIdScanned,
            matchedField: sql<string | null>`NULL`,
            matchedMake: sql<string | null>`NULL`,
            lotCode: scanRecordsTable.lotNumber,
            status: scanRecordsTable.status,
            scannedAt: scanRecordsTable.scannedAt,
            operatorId: sql<string | null>`NULL`,
            qaVerifiedById: sql<string | null>`NULL`,
            qaVerifiedAt: sql<Date | null>`NULL`,
            qaResult: sql<string | null>`CASE WHEN ${scanRecordsTable.validationResult} = 'pass' THEN 'pass' WHEN ${scanRecordsTable.validationResult} = 'alternate_pass' THEN 'alternate_accepted' WHEN ${scanRecordsTable.validationResult} = 'mismatch' THEN 'fail' ELSE NULL END`,
            qaNotes: sql<string | null>`NULL`,
          })
          .from(scanRecordsTable)
          .where(eq(scanRecordsTable.sessionId, numericId))
          .orderBy(scanRecordsTable.feederNumber);

        scans = rawScans;

        // Legacy splices are keyed by the derived changeover id (same
        // derivation the sessions router uses when writing them), so QA can
        // reverify them for the 200% splicing checkpoint.
        const legacyChangeoverId = formatSmtSessionId(legacySession.startedAt, numericId);
        splices = await db
          .select({
            id: spliceRecordsTable.id,
            changeoverId: spliceRecordsTable.changeoverId,
            feederNumber: spliceRecordsTable.feederNumber,
            lineItemId: spliceRecordsTable.lineItemId,
            oldSpoolMpn: spliceRecordsTable.oldSpoolMpn,
            oldSpoolLot: spliceRecordsTable.oldSpoolLot,
            newSpoolMpn: spliceRecordsTable.newSpoolMpn,
            newSpoolLot: spliceRecordsTable.newSpoolLot,
            splicedBy: spliceRecordsTable.splicedBy,
            splicedAt: spliceRecordsTable.splicedAt,
            oldSpoolLotCode: spliceRecordsTable.oldSpoolLotCode,
            newSpoolLotCode: spliceRecordsTable.newSpoolLotCode,
            oldSpoolMatchedField: spliceRecordsTable.oldSpoolMatchedField,
            newSpoolMatchedField: spliceRecordsTable.newSpoolMatchedField,
            allocationVerified: spliceRecordsTable.allocationVerified,
            oldSpoolPayload: spliceRecordsTable.oldSpoolPayload,
            newSpoolPayload: spliceRecordsTable.newSpoolPayload,
            validationWarnings: spliceRecordsTable.validationWarnings,
            durationSeconds: spliceRecordsTable.durationSeconds,
            qaVerifiedById: spliceRecordsTable.qaVerifiedById,
            qaVerifiedAt: spliceRecordsTable.qaVerifiedAt,
            qaResult: spliceRecordsTable.qaResult,
          })
          .from(spliceRecordsTable)
          .where(eq(spliceRecordsTable.changeoverId, legacyChangeoverId));
      } else {
        const [coSession] = await db
          .select({
            id: changeoverSessionsTable.id,
            operatorId: changeoverSessionsTable.operatorId,
            operatorName: usersTable.name,
            status: changeoverSessionsTable.status,
            startedAt: changeoverSessionsTable.startedAt,
            completedAt: changeoverSessionsTable.completedAt,
            qaVerifiedById: changeoverSessionsTable.qaVerifiedById,
            qaVerifiedAt: changeoverSessionsTable.qaVerifiedAt,
            qaDiscrepancyFound: changeoverSessionsTable.qaDiscrepancyFound,
            qaLockExpiresAt: changeoverSessionsTable.qaLockExpiresAt,
            bomId: changeoverSessionsTable.bomId,
            bomName: bomsTable.name,
            verificationMode: changeoverSessionsTable.verificationMode,
          })
          .from(changeoverSessionsTable)
          .leftJoin(usersTable, eq(changeoverSessionsTable.operatorId, usersTable.id))
          .leftJoin(bomsTable, eq(changeoverSessionsTable.bomId, bomsTable.id))
          .where(eq(changeoverSessionsTable.id, sessionId));

        if (!coSession) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        session = coSession;

        const rawScans = await db
          .select({
            id: feederScansTable.id,
            feederNumber: feederScansTable.feederNumber,
            scannedValue: feederScansTable.scannedValue,
            matchedField: feederScansTable.matchedField,
            matchedMake: feederScansTable.matchedMake,
            lotCode: feederScansTable.lotCode,
            status: feederScansTable.status,
            scannedAt: feederScansTable.scannedAt,
            operatorId: feederScansTable.operatorId,
            qaVerifiedById: feederScansTable.qaVerifiedById,
            qaVerifiedAt: feederScansTable.qaVerifiedAt,
            qaResult: feederScansTable.qaResult,
            qaNotes: feederScansTable.qaNotes,
          })
          .from(feederScansTable)
          .where(eq(feederScansTable.sessionId, sessionId))
          .orderBy(feederScansTable.feederNumber);

        scans = rawScans;

        splices = await db
          .select({
            id: spliceRecordsTable.id,
            changeoverId: spliceRecordsTable.changeoverId,
            feederNumber: spliceRecordsTable.feederNumber,
            lineItemId: spliceRecordsTable.lineItemId,
            oldSpoolMpn: spliceRecordsTable.oldSpoolMpn,
            oldSpoolLot: spliceRecordsTable.oldSpoolLot,
            newSpoolMpn: spliceRecordsTable.newSpoolMpn,
            newSpoolLot: spliceRecordsTable.newSpoolLot,
            splicedBy: spliceRecordsTable.splicedBy,
            splicedAt: spliceRecordsTable.splicedAt,
            oldSpoolLotCode: spliceRecordsTable.oldSpoolLotCode,
            newSpoolLotCode: spliceRecordsTable.newSpoolLotCode,
            oldSpoolMatchedField: spliceRecordsTable.oldSpoolMatchedField,
            newSpoolMatchedField: spliceRecordsTable.newSpoolMatchedField,
            allocationVerified: spliceRecordsTable.allocationVerified,
            oldSpoolPayload: spliceRecordsTable.oldSpoolPayload,
            newSpoolPayload: spliceRecordsTable.newSpoolPayload,
            validationWarnings: spliceRecordsTable.validationWarnings,
            durationSeconds: spliceRecordsTable.durationSeconds,
            qaVerifiedById: spliceRecordsTable.qaVerifiedById,
            qaVerifiedAt: spliceRecordsTable.qaVerifiedAt,
            qaResult: spliceRecordsTable.qaResult,
          })
          .from(spliceRecordsTable)
          .where(eq(spliceRecordsTable.changeoverId, sessionId));
      }

      // Enrich scans with BOM expected values
      const feederNumbers = Array.from(new Set(scans.map((s) => s.feederNumber)));
      const bomItems = feederNumbers.length > 0 && session.bomId
        ? await db
            .select({
              feederNumber: bomItemsTable.feederNumber,
              mpn1: bomItemsTable.mpn1,
              mpn2: bomItemsTable.mpn2,
              mpn3: bomItemsTable.mpn3,
              mpn4: bomItemsTable.mpn4,
              mpn5: bomItemsTable.mpn5,
              mpn6: bomItemsTable.mpn6,
              mpn7: bomItemsTable.mpn7,
              mpn8: bomItemsTable.mpn8,
              make1: bomItemsTable.make1,
              make2: bomItemsTable.make2,
              make3: bomItemsTable.make3,
              make4: bomItemsTable.make4,
              make5: bomItemsTable.make5,
              make6: bomItemsTable.make6,
              make7: bomItemsTable.make7,
              make8: bomItemsTable.make8,
              description: bomItemsTable.itemName,
              internalPartNumber: bomItemsTable.internalPartNumber,
            })
            .from(bomItemsTable)
            .where(
              and(
                eq(bomItemsTable.bomId, session.bomId),
                inArray(bomItemsTable.feederNumber, feederNumbers),
              ),
            )
        : [];

      const bomMap = new Map(bomItems.map((b) => [normalizeFeederNumber(b.feederNumber), b]));
      const enrichedScans = scans.map((scan) => ({
        ...scan,
        expected: bomMap.get(normalizeFeederNumber(scan.feederNumber)) ?? null,
      }));

      // Part C2: splice verification summary for the QA UI.
      const spliceStats = {
        total: splices.length,
        verified: splices.filter(
          (s) => s.qaResult === "pass" || s.qaResult === "alternate_accepted",
        ).length,
        rejected: splices.filter((s) => s.qaResult === "fail").length,
        unverified: splices.filter((s) => !s.qaResult || s.qaResult === "pending").length,
      };

      res.json({ session, scans: enrichedScans, splices, spliceStats });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to load session detail" });
    }
  },
);

/**
 * POST /api/verification/qa-queue/:sessionId/lock
 * Lock a session for QA review (15 min lock).
 */
router.post(
  "/verification/qa-queue/:sessionId/lock",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      const actor = req.actor!;
      const isLegacy = /^\d+$/.test(sessionId);

      if (isLegacy) {
        const numericId = Number(sessionId);
        const [session] = await db
          .select({ status: sessionsTable.status })
          .from(sessionsTable)
          .where(and(eq(sessionsTable.id, numericId), isNull(sessionsTable.deletedAt)));

        if (!session) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        const lockExpiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 min

        await db
          .update(sessionsTable)
          .set({
            status: session.status === "pending_qa" ? "qa_in_review" : session.status,
          })
          .where(eq(sessionsTable.id, numericId));

        await db.insert(auditLogsTable).values({
          entityType: "session",
          entityId: sessionId,
          action: "qa_lock_acquired",
          changedBy: actor.id,
          newValue: JSON.stringify({ sessionId, lockedBy: actor.id, expiresAt: lockExpiresAt.toISOString() }),
          description: `QA review lock acquired by ${actor.name} on legacy session ${sessionId}`,
        });

        res.json({ success: true, lockExpiresAt });
        return;
      }

      const [session] = await db
        .select({ status: changeoverSessionsTable.status, qaLockExpiresAt: changeoverSessionsTable.qaLockExpiresAt })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));

      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      // Check if locked by someone else
      if (session.qaLockExpiresAt && new Date(session.qaLockExpiresAt) > new Date()) {
        res.status(423).json({
          error: "Session is locked by another reviewer",
          lockExpiresAt: session.qaLockExpiresAt,
          canTakeOver: true,
        });
        return;
      }

      const lockExpiresAt = new Date(Date.now() + 15 * 60 * 1000); // 15 min

      await db
        .update(changeoverSessionsTable)
        .set({
          qaLockExpiresAt: lockExpiresAt,
          status: session.status === "pending_qa" ? "qa_in_review" : session.status,
        })
        .where(eq(changeoverSessionsTable.id, sessionId));

      await db.insert(auditLogsTable).values({
        entityType: "session",
        entityId: sessionId,
        action: "qa_lock_acquired",
        changedBy: actor.id,
        newValue: JSON.stringify({ sessionId, lockedBy: actor.id, expiresAt: lockExpiresAt.toISOString() }),
        description: `QA review lock acquired by ${actor.name} on session ${sessionId}`,
      });

      res.json({ success: true, lockExpiresAt });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to lock session" });
    }
  },
);

/**
 * POST /api/verification/qa-queue/:sessionId/unlock
 * Release QA lock (clear take-over, or release without completing).
 */
router.post(
  "/verification/qa-queue/:sessionId/unlock",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      const isLegacy = /^\d+$/.test(sessionId);

      if (isLegacy) {
        const numericId = Number(sessionId);
        const [session] = await db
          .select({ status: sessionsTable.status })
          .from(sessionsTable)
          .where(and(eq(sessionsTable.id, numericId), isNull(sessionsTable.deletedAt)));

        if (!session) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        await db
          .update(sessionsTable)
          .set({
            status: session.status === "qa_in_review" ? "pending_qa" : session.status,
          })
          .where(eq(sessionsTable.id, numericId));

        res.json({ success: true, message: "Lock released" });
        return;
      }

      const [session] = await db
        .select({ status: changeoverSessionsTable.status })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));

      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      await db
        .update(changeoverSessionsTable)
        .set({
          qaLockExpiresAt: null,
          status: session.status === "qa_in_review" ? "pending_qa" : session.status,
        })
        .where(eq(changeoverSessionsTable.id, sessionId));

      res.json({ success: true, message: "Lock released" });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to unlock session" });
    }
  },
);

/**
 * POST /api/verification/qa-queue/:sessionId/manual-confirm
 * QA/Engineer confirms all feeder slots as manually verified.
 */
router.post(
  "/verification/qa-queue/:sessionId/manual-confirm",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      const actor = req.actor!;
      const isLegacy = /^\d+$/.test(sessionId);

      if (isLegacy) {
        const numericId = Number(sessionId);
        const [session] = await db
          .select({ id: sessionsTable.id })
          .from(sessionsTable)
          .where(and(eq(sessionsTable.id, numericId), isNull(sessionsTable.deletedAt)));

        if (!session) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        await db.transaction(async (tx) => {
          // For legacy, just set all scans to 'ok' and validation_result to 'pass'
          await tx
            .update(scanRecordsTable)
            .set({
              status: "ok",
              validationResult: "pass",
            })
            .where(eq(scanRecordsTable.sessionId, numericId));

          await tx
            .update(sessionsTable)
            .set({
              status: "qa_confirmed",
              ...qaNamePatch(actor),
            })
            .where(eq(sessionsTable.id, numericId));

          const [{ count: updatedCount }] = await tx
            .select({ count: sql<number>`count(*)::int` })
            .from(scanRecordsTable)
            .where(eq(scanRecordsTable.sessionId, numericId));

          await tx.insert(auditLogsTable).values({
            entityType: "session",
            entityId: sessionId,
            action: "qa_manual_confirm",
            changedBy: actor.id,
            newValue: JSON.stringify({ sessionId, verifiedBy: actor.id, feederCount: updatedCount }),
            description: `QA manual confirmation by ${actor.name} on legacy session ${sessionId} — ${updatedCount} feeder(s) confirmed`,
          });
        });

        await notifySessionOperators(sessionId, {
          type: "success",
          message: `Session #${sessionId} — QA verified, proceed to splicing`,
          entityId: sessionId,
          createdBy: actor.name,
          eventClass: "qa_result",
          relatedEntityType: "session",
          relatedEntityId: sessionId,
          createdByUserId: actor.id,
        });

        res.json({ success: true, message: "All feeders manually confirmed" });
        return;
      }

      const [session] = await db
        .select({ id: changeoverSessionsTable.id })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));

      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      // Part C1: block qa_confirmed unless every BOM feeder has a verified scan.
      const progress = await getSessionProgress(sessionId);
      const requiredCount = Math.max(progress.total, 1);
      if (progress.verified < requiredCount) {
        res.status(409).json({
          error: "QA 200 verification failed",
          verified_count: progress.verified,
          required_count: requiredCount,
        });
        return;
      }

      // Part C3: block confirmation while any splice is still unverified.
      const unverifiedSplices = await countUnverifiedSplices(sessionId);
      if (unverifiedSplices > 0) {
        rejectUnverifiedSplices(res, unverifiedSplices);
        return;
      }

      await db.transaction(async (tx) => {
        // Update all pending feeder scans to qa_result = 'pass'
        await tx
          .update(feederScansTable)
          .set({
            qaResult: "pass",
            qaVerifiedById: actor.id,
            qaVerifiedAt: new Date(),
          })
          .where(
            and(
              eq(feederScansTable.sessionId, sessionId),
              or(
                isNull(feederScansTable.qaResult),
                eq(feederScansTable.qaResult, "pending"),
              ),
            ),
          );

        // Update session
        await tx
          .update(changeoverSessionsTable)
          .set({
            qaVerifiedById: actor.id,
            qaVerifiedAt: new Date(),
            qaVerificationMethod: "manual_confirm",
            qaDiscrepancyFound: false,
            status: "qa_confirmed",
            qaLockExpiresAt: null,
          })
          .where(eq(changeoverSessionsTable.id, sessionId));

        // Count updated scans
        const [{ count: updatedCount }] = await tx
          .select({ count: sql<number>`count(*)::int` })
          .from(feederScansTable)
          .where(
            and(
              eq(feederScansTable.sessionId, sessionId),
              eq(feederScansTable.qaVerifiedById, actor.id),
            ),
          );

        await tx.insert(auditLogsTable).values({
          entityType: "session",
          entityId: sessionId,
          action: "qa_manual_confirm",
          changedBy: actor.id,
          newValue: JSON.stringify({ sessionId, verifiedBy: actor.id, feederCount: updatedCount }),
          description: `QA manual confirmation by ${actor.name} on session ${sessionId} — ${updatedCount} feeder(s) confirmed`,
        });
      });

      await notifySessionOperators(sessionId, {
        type: "success",
        message: `Session ${sessionId} — QA verified, proceed to splicing`,
        entityId: sessionId,
        createdBy: actor.name,
        eventClass: "qa_result",
        relatedEntityType: "session",
        relatedEntityId: sessionId,
        createdByUserId: actor.id,
      });

      res.json({ success: true, message: "All feeders manually confirmed" });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to confirm feeders" });
    }
  },
);

/**
 * POST /api/verification/qa-queue/:sessionId/rescan
 * QA/Engineer re-scans an individual feeder slot.
 */
router.post(
  "/verification/qa-queue/:sessionId/rescan",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      const feederNumber = String(req.body?.feederNumber ?? "").trim();
      const scannedValue = String(req.body?.scannedValue ?? "").trim();
      const actor = req.actor!;
      const isLegacy = /^\d+$/.test(sessionId);

      if (!sessionId || !feederNumber || !scannedValue) {
        res.status(400).json({ error: "sessionId, feederNumber, and scannedValue are required" });
        return;
      }

      let session: { id: string | number; bomId: number; status: string };

      if (isLegacy) {
        const numericId = Number(sessionId);
        const [legacySession] = await db
          .select({
            id: sessionsTable.id,
            bomId: sessionsTable.bomId,
            status: sessionsTable.status,
          })
          .from(sessionsTable)
          .where(and(eq(sessionsTable.id, numericId), isNull(sessionsTable.deletedAt)));

        if (!legacySession) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        session = {
          id: legacySession.id,
          bomId: legacySession.bomId ?? 0,
          status: legacySession.status,
        };
      } else {
        const [coSession] = await db
          .select({
            id: changeoverSessionsTable.id,
            bomId: changeoverSessionsTable.bomId,
            status: changeoverSessionsTable.status,
          })
          .from(changeoverSessionsTable)
          .where(eq(changeoverSessionsTable.id, sessionId));

        if (!coSession) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        session = coSession;
      }

      // Get BOM item for this feeder
      const [bomItem] = await db
        .select({
          mpn1: bomItemsTable.mpn1,
          mpn2: bomItemsTable.mpn2,
          mpn3: bomItemsTable.mpn3,
          mpn4: bomItemsTable.mpn4,
          mpn5: bomItemsTable.mpn5,
          mpn6: bomItemsTable.mpn6,
          mpn7: bomItemsTable.mpn7,
          mpn8: bomItemsTable.mpn8,
          make1: bomItemsTable.make1,
          make2: bomItemsTable.make2,
          make3: bomItemsTable.make3,
          make4: bomItemsTable.make4,
          make5: bomItemsTable.make5,
          make6: bomItemsTable.make6,
          make7: bomItemsTable.make7,
          make8: bomItemsTable.make8,
          internalPartNumber: bomItemsTable.internalPartNumber,
          componentId: bomItemsTable.componentId,
        })
        .from(bomItemsTable)
        .where(
          and(
            eq(bomItemsTable.bomId, session.bomId),
            eq(sqlFeederExpr(bomItemsTable.feederNumber), normalizeFeederNumber(feederNumber)),
          ),
        );

      if (!bomItem) {
        res.status(404).json({ error: "Feeder not found in BOM" });
        return;
      }

      // Check MPN match (including alternates on mpn2/mpn3)
      const scanned = scannedValue.trim().toUpperCase();
      const mpn1 = bomItem.mpn1?.trim().toUpperCase() ?? "";
      const mpn2 = bomItem.mpn2?.trim().toUpperCase() ?? "";
      const mpn3 = bomItem.mpn3?.trim().toUpperCase() ?? "";
      const mpn4 = bomItem.mpn4?.trim().toUpperCase() ?? "";
      const mpn5 = bomItem.mpn5?.trim().toUpperCase() ?? "";
      const mpn6 = bomItem.mpn6?.trim().toUpperCase() ?? "";
      const mpn7 = bomItem.mpn7?.trim().toUpperCase() ?? "";
      const mpn8 = bomItem.mpn8?.trim().toUpperCase() ?? "";

      let qaResult: "pass" | "fail" | "alternate_accepted";
      let matchedField: string | null = null;

      if (mpn1 && scanned === mpn1) {
        qaResult = "pass";
        matchedField = "mpn1";
      } else if (mpn2 && scanned === mpn2) {
        qaResult = "alternate_accepted";
        matchedField = "mpn2";
      } else if (mpn3 && scanned === mpn3) {
        qaResult = "alternate_accepted";
        matchedField = "mpn3";
      } else if (mpn4 && scanned === mpn4) {
        qaResult = "alternate_accepted";
        matchedField = "mpn4";
      } else if (mpn5 && scanned === mpn5) {
        qaResult = "alternate_accepted";
        matchedField = "mpn5";
      } else if (mpn6 && scanned === mpn6) {
        qaResult = "alternate_accepted";
        matchedField = "mpn6";
      } else if (mpn7 && scanned === mpn7) {
        qaResult = "alternate_accepted";
        matchedField = "mpn7";
      } else if (mpn8 && scanned === mpn8) {
        qaResult = "alternate_accepted";
        matchedField = "mpn8";
      } else if (bomItem.componentId) {
        // Check component_alternates table for approved substitutes
        const [{ count: altCount }] = await db
          .select({ count: sql<number>`count(*)::int` })
          .from(componentAlternatesTable)
          .innerJoin(
            componentsTable,
            eq(componentAlternatesTable.alternateComponentId, componentsTable.id),
          )
          .where(
            and(
              eq(componentAlternatesTable.primaryComponentId, bomItem.componentId),
              sql`upper(${componentsTable.mpn}) = ${scanned}`,
              eq(componentAlternatesTable.approvalStatus, "approved"),
            ),
          );

        if (altCount > 0) {
          qaResult = "alternate_accepted";
          matchedField = "approved_alternate";
        } else {
          qaResult = "fail";
        }
      } else {
        qaResult = "fail";
      }

      const now = new Date();
      let updatedScan: any;

      if (isLegacy) {
        const numericId = Number(sessionId);
        const [uScan] = await db
          .update(scanRecordsTable)
          .set({
            status: qaResult === "fail" ? "reject" : "ok",
            validationResult: qaResult === "pass" ? "pass" : (qaResult === "alternate_accepted" ? "alternate_pass" : "mismatch"),
          })
          .where(
            and(
              eq(scanRecordsTable.sessionId, numericId),
              eq(sqlFeederExpr(scanRecordsTable.feederNumber), normalizeFeederNumber(feederNumber)),
            ),
          )
          .returning();
        updatedScan = uScan;
      } else {
        const [uScan] = await db
          .update(feederScansTable)
          .set({
            qaResult,
            qaVerifiedById: actor.id,
            qaVerifiedAt: now,
            qaNotes: qaResult === "fail" ? String(req.body?.notes ?? "") : null,
          })
          .where(
            and(
              eq(feederScansTable.sessionId, sessionId),
              eq(sqlFeederExpr(feederScansTable.feederNumber), normalizeFeederNumber(feederNumber)),
            ),
          )
          .returning();
        updatedScan = uScan;

        // If fail, flag discrepancy on session
        if (qaResult === "fail") {
          await db
            .update(changeoverSessionsTable)
            .set({ qaDiscrepancyFound: true })
            .where(eq(changeoverSessionsTable.id, sessionId));
        }
      }

      await db.insert(auditLogsTable).values({
        entityType: "scan",
        entityId: `${sessionId}:${feederNumber}`,
        action: "qa_rescan",
        changedBy: actor.id,
        newValue: JSON.stringify({ sessionId, feederNumber, scannedValue, qaResult, matchedField }),
        description: `QA re-scan: feeder ${feederNumber} → ${qaResult} by ${actor.name}`,
      });

      res.json({
        success: true,
        qaResult,
        matchedField,
        feederNumber,
        scannedValue,
        updatedScan,
      });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to process QA re-scan" });
    }
  },
);

/**
 * POST /api/verification/qa-queue/:sessionId/complete
 * Complete QA review. If discrepancies exist, status becomes qa_confirmed.
 */
router.post(
  "/verification/qa-queue/:sessionId/complete",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      const actor = req.actor!;
      const isLegacy = /^\d+$/.test(sessionId);

      if (isLegacy) {
        const numericId = Number(sessionId);
        const [session] = await db
          .select({
            id: sessionsTable.id,
            status: sessionsTable.status,
            startedAt: sessionsTable.startTime,
          })
          .from(sessionsTable)
          .where(and(eq(sessionsTable.id, numericId), isNull(sessionsTable.deletedAt)));

        if (!session) {
          res.status(404).json({ error: "Session not found" });
          return;
        }

        // Splicing 200% checkpoint: when the operator has submitted splicing for
        // QA, "Complete QA Review" closes the changeover instead of re-confirming
        // loading. Every splice must be approved/rejected first.
        if (String(session.status) === "splicing_pending_qa") {
          const changeoverId = formatSmtSessionId(session.startedAt, numericId);
          const unverifiedSplices = await countUnverifiedSplices(changeoverId);
          if (unverifiedSplices > 0) {
            rejectUnverifiedSplices(res, unverifiedSplices);
            return;
          }

          // FIFO close: an earlier changeover must be fully verified
          // (completed / cancelled / incomplete) before this one may close.
          const earlierUnfinished = await findEarlierUnfinished(numericId);
          if (earlierUnfinished) {
            res.status(409).json({
              error: `Changeover #${earlierUnfinished.id} must be completed by QA before changeover #${numericId} can be closed.`,
              earlierUnfinished: {
                id: earlierUnfinished.id,
                status: earlierUnfinished.status,
              },
            });
            return;
          }

          await db.transaction(async (tx) => {
            // The session closes here, so freeze the BOM as it actually ran — see
            // sessionBomItems in routes/sessions.ts for why this happens at close.
            const frozenBom = await freezeBomSnapshot(numericId);

            await tx
              .update(sessionsTable)
              .set({
                status: "completed",
                endTime: new Date(),
                ...qaNamePatch(actor),
                ...(frozenBom ? { bomSnapshot: frozenBom } : {}),
              })
              .where(eq(sessionsTable.id, numericId));

            await tx.insert(auditLogsTable).values({
              entityType: "session",
              entityId: sessionId,
              action: "splicing_qa_complete",
              changedBy: actor.id,
              newValue: JSON.stringify({ sessionId, qaVerifiedBy: actor.id }),
              description: `Splicing QA verified by ${actor.name}; changeover ${sessionId} closed`,
            });
          });

          await notifySessionOperators(sessionId, {
            type: "success",
            message: `Session #${sessionId} — splicing QA verified, changeover closed`,
            entityId: sessionId,
            createdBy: actor.name,
            eventClass: "qa_result",
            relatedEntityType: "session",
            relatedEntityId: sessionId,
            createdByUserId: actor.id,
          });

          res.json({ success: true, status: "completed", discrepancyFound: false });
          return;
        }

        await db.transaction(async (tx) => {
          await tx
            .update(sessionsTable)
            .set({
              status: "qa_confirmed",
              ...qaNamePatch(actor),
            })
            .where(eq(sessionsTable.id, numericId));

          await tx.insert(auditLogsTable).values({
            entityType: "session",
            entityId: sessionId,
            action: "qa_review_complete",
            changedBy: actor.id,
            newValue: JSON.stringify({ sessionId, qaVerifiedBy: actor.id }),
            description: `QA review completed by ${actor.name} on legacy session ${sessionId}`,
          });
        });

        res.json({
          success: true,
          status: "qa_confirmed",
          discrepancyFound: false,
        });
        return;
      }

      const [session] = await db
        .select({
          id: changeoverSessionsTable.id,
          qaDiscrepancyFound: changeoverSessionsTable.qaDiscrepancyFound,
        })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));

      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      // Part C1: block qa_confirmed unless every BOM feeder has a verified scan.
      const progress = await getSessionProgress(sessionId);
      const requiredCount = Math.max(progress.total, 1);
      if (progress.verified < requiredCount) {
        res.status(409).json({
          error: "QA 200 verification failed",
          verified_count: progress.verified,
          required_count: requiredCount,
        });
        return;
      }

      // Part C3: block confirmation while any splice is still unverified.
      const unverifiedSplices = await countUnverifiedSplices(sessionId);
      if (unverifiedSplices > 0) {
        rejectUnverifiedSplices(res, unverifiedSplices);
        return;
      }

      await db.transaction(async (tx) => {
        await tx
          .update(changeoverSessionsTable)
          .set({
            status: "qa_confirmed",
            qaVerifiedById: actor.id,
            qaVerifiedAt: new Date(),
            qaLockExpiresAt: null,
          })
          .where(eq(changeoverSessionsTable.id, sessionId));

        await tx.insert(auditLogsTable).values({
          entityType: "session",
          entityId: sessionId,
          action: "qa_review_complete",
          changedBy: actor.id,
          newValue: JSON.stringify({
            sessionId,
            qaVerifiedBy: actor.id,
            discrepancyFound: session.qaDiscrepancyFound,
          }),
          description: `QA review completed by ${actor.name} on session ${sessionId}${
            session.qaDiscrepancyFound ? " (discrepancies found)" : ""
          }`,
        });
      });

      res.json({
        success: true,
        status: "qa_confirmed",
        discrepancyFound: session.qaDiscrepancyFound,
      });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to complete QA review" });
    }
  },
);

/**
 * POST /api/verification/sessions/:sessionId/mark-incomplete
 * Mark a session as incomplete (sets status to "incomplete", releases QA lock).
 */
router.post(
  "/verification/sessions/:sessionId/mark-incomplete",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();
      const actor = req.actor!;

      const [session] = await db
        .select({ id: changeoverSessionsTable.id })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));

      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      await db.transaction(async (tx) => {
        await tx
          .update(changeoverSessionsTable)
          .set({
            status: "incomplete",
            qaLockExpiresAt: null,
          })
          .where(eq(changeoverSessionsTable.id, sessionId));

        await tx.insert(auditLogsTable).values({
          entityType: "session",
          entityId: sessionId,
          action: "session_marked_incomplete",
          changedBy: actor.id,
          newValue: JSON.stringify({ sessionId, markedBy: actor.id }),
          description: `Session ${sessionId} marked as incomplete by ${actor.name}`,
        });
      });

      res.json({ success: true });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to mark session as incomplete" });
    }
  },
);

/**
 * GET /api/verification/qa-queue/:sessionId/discrepancy
 * Returns discrepancy report for a session.
 */
router.get(
  "/verification/qa-queue/:sessionId/discrepancy",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();

      const [session] = await db
        .select({
          id: changeoverSessionsTable.id,
          operatorId: changeoverSessionsTable.operatorId,
          bomId: changeoverSessionsTable.bomId,
          qaDiscrepancyFound: changeoverSessionsTable.qaDiscrepancyFound,
          qaVerifiedById: changeoverSessionsTable.qaVerifiedById,
          qaVerifiedAt: changeoverSessionsTable.qaVerifiedAt,
        })
        .from(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));

      if (!session) {
        res.status(404).json({ error: "Session not found" });
        return;
      }

      // Find failed QA scans
      const failedScans = await db
        .select({
          feederNumber: feederScansTable.feederNumber,
          scannedValue: feederScansTable.scannedValue,
          matchedField: feederScansTable.matchedField,
          qaResult: feederScansTable.qaResult,
          qaNotes: feederScansTable.qaNotes,
          qaVerifiedById: feederScansTable.qaVerifiedById,
          qaVerifiedAt: feederScansTable.qaVerifiedAt,
        })
        .from(feederScansTable)
        .where(
          and(
            eq(feederScansTable.sessionId, sessionId),
            eq(feederScansTable.qaResult, "fail"),
          ),
        );

      // Get BOM expected values for failed scans
      const feederNumbers = failedScans.map((s) => s.feederNumber);
      const bomItems = feederNumbers.length > 0
        ? await db
            .select({
              feederNumber: bomItemsTable.feederNumber,
              mpn1: bomItemsTable.mpn1,
              mpn2: bomItemsTable.mpn2,
              mpn3: bomItemsTable.mpn3,
              mpn4: bomItemsTable.mpn4,
              mpn5: bomItemsTable.mpn5,
              mpn6: bomItemsTable.mpn6,
              mpn7: bomItemsTable.mpn7,
              mpn8: bomItemsTable.mpn8,
            })
            .from(bomItemsTable)
            .where(
              and(
                eq(bomItemsTable.bomId, session.bomId ?? -1),
                inArray(bomItemsTable.feederNumber, feederNumbers),
              ),
            )
        : [];

      const bomMap = new Map(bomItems.map((b) => [normalizeFeederNumber(b.feederNumber), b]));
      const discrepancyItems = failedScans.map((scan) => {
        const bom = bomMap.get(normalizeFeederNumber(scan.feederNumber));
        return {
          feederNumber: scan.feederNumber,
          expectedMpn: bom?.mpn1 ?? "",
          scannedMpn: scan.scannedValue,
          notes: scan.qaNotes ?? "",
          qaPerson: scan.qaVerifiedById,
          time: scan.qaVerifiedAt,
        };
      });

      // Get QA person name
      let qaPersonName = "";
      if (session.qaVerifiedById) {
        const [qaUser] = await db
          .select({ name: usersTable.name })
          .from(usersTable)
          .where(eq(usersTable.id, session.qaVerifiedById));
        if (qaUser) qaPersonName = qaUser.name;
      }

      res.json({
        sessionId,
        qaDiscrepancyFound: session.qaDiscrepancyFound,
        qaPerson: qaPersonName,
        qaVerifiedAt: session.qaVerifiedAt,
        discrepancyCount: discrepancyItems.length,
        items: discrepancyItems,
        generatedAt: new Date().toISOString(),
      });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to load discrepancy report" });
    }
  },
);

/**
 * POST /api/verification/splices/:spliceId/approve
 * QA/Supervisor approves an individual splice record.
 */
router.post(
  "/verification/splices/:spliceId/approve",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const spliceId = String(req.params.spliceId ?? "").trim();
      const actor = req.actor!;

      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(spliceId)) {
        res.status(400).json({ error: "Invalid splice ID" });
        return;
      }

      const [splice] = await db
        .select()
        .from(spliceRecordsTable)
        .where(eq(spliceRecordsTable.id, spliceId));

      if (!splice) {
        res.status(404).json({ error: "Splice not found" });
        return;
      }

      if (splice.qaResult === "pass") {
        res.json({ success: true, message: "Splice already approved" });
        return;
      }

      await db
        .update(spliceRecordsTable)
        .set({
          qaResult: "pass",
          qaVerifiedById: actor.id,
          qaVerifiedAt: new Date(),
        })
        .where(eq(spliceRecordsTable.id, spliceId));

      await db.insert(auditLogsTable).values({
        entityType: "feeder_splice",
        entityId: `splice_${spliceId}`,
        action: "splice_approved",
        changedBy: actor.id,
        oldValue: JSON.stringify({ qaResult: splice.qaResult }),
        newValue: JSON.stringify({ qaResult: "pass", approvedBy: actor.id }),
        description: `Splice ${spliceId} for feeder ${splice.feederNumber} approved by ${actor.name}`,
      });

      res.json({ success: true, message: "Splice approved" });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to approve splice" });
    }
  },
);

/**
 * POST /api/verification/splices/:spliceId/reject
 * QA/Supervisor rejects an individual splice record.
 */
router.post(
  "/verification/splices/:spliceId/reject",
  attachActor,
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const spliceId = String(req.params.spliceId ?? "").trim();
      const notes = String(req.body?.notes ?? "").trim();
      const actor = req.actor!;

      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(spliceId)) {
        res.status(400).json({ error: "Invalid splice ID" });
        return;
      }

      const [splice] = await db
        .select()
        .from(spliceRecordsTable)
        .where(eq(spliceRecordsTable.id, spliceId));

      if (!splice) {
        res.status(404).json({ error: "Splice not found" });
        return;
      }

      if (splice.qaResult === "fail") {
        res.json({ success: true, message: "Splice already rejected" });
        return;
      }

      await db
        .update(spliceRecordsTable)
        .set({
          qaResult: "fail",
          qaVerifiedById: actor.id,
          qaVerifiedAt: new Date(),
        })
        .where(eq(spliceRecordsTable.id, spliceId));

      await db.insert(auditLogsTable).values({
        entityType: "feeder_splice",
        entityId: `splice_${spliceId}`,
        action: "splice_rejected",
        changedBy: actor.id,
        oldValue: JSON.stringify({ qaResult: splice.qaResult }),
        newValue: JSON.stringify({ qaResult: "fail", rejectedBy: actor.id, notes }),
        description: `Splice ${spliceId} for feeder ${splice.feederNumber} rejected by ${actor.name}${notes ? `: ${notes}` : ""}`,
      });

      res.json({ success: true, message: "Splice rejected" });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to reject splice" });
    }
  },
);

/**
 * GET /api/verification/sessions/:sessionId/pending-splices
 * Returns all splices pending QA approval for a session.
 */
router.get(
  "/verification/sessions/:sessionId/pending-splices",
  attachActor,
  requireRole("qa", "supervisor", "admin", "operator"),
  async (req: AuthRequest, res) => {
    try {
      const sessionId = String(req.params.sessionId ?? "").trim();

      const pendingSplices = await db
        .select()
        .from(spliceRecordsTable)
        .where(
          and(
            eq(spliceRecordsTable.changeoverId, sessionId),
            eq(spliceRecordsTable.qaResult, "pending"),
          ),
        )
        .orderBy(desc(spliceRecordsTable.splicedAt));

      res.json({ splices: pendingSplices, total: pendingSplices.length });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to load pending splices" });
    }
  },
);

// ── SECTION 4: SHIFT HANDOVER ────────────────────────────────────────────────

/**
 * GET /api/verification/handover/operators
 * Returns a list of operators available for handover.
 */
router.get(
  "/verification/handover/operators",
  attachActor,
  requireAuth,
  async (_req: AuthRequest, res) => {
    try {
      const personFields = {
        id: usersTable.id,
        name: usersTable.name,
        employeeId: usersTable.employee_id,
        role: usersTable.role,
      };

      // Both lists feed the handover picker. This used to return operators only, so the
      // modal's "Supervisor (optional)" dropdown was permanently empty — it showed "No
      // supervisors available" no matter how many supervisors existed, because the client
      // never received a supervisors list to fill it with.
      //
      // Inactive accounts are excluded: a handover target has to be able to log in, and a
      // deactivated employee would leave the changeover owned by nobody.
      const [operators, supervisors] = await Promise.all([
        db.select(personFields).from(usersTable)
          .where(and(eq(usersTable.role, "operator"), eq(usersTable.is_active, true)))
          .orderBy(usersTable.name),
        db.select(personFields).from(usersTable)
          .where(and(eq(usersTable.role, "supervisor"), eq(usersTable.is_active, true)))
          .orderBy(usersTable.name),
      ]);

      res.json({ operators, supervisors });
    } catch (err) {
      _req.log.error(err);
      res.status(500).json({ error: "Failed to load operators" });
    }
  },
);

/**
 * GET /api/verification/handover/pending
 * Returns pending handovers for the current user (as incoming operator).
 *
 * Module 4: reads the LIVE session model (changeover_operators joined to the
 * legacy sessionsTable), not the dead session_handovers/changeover_sessions
 * pair. A row is pending when the operator was handed a session (role='handover')
 * and has not yet Accepted/Rejected it. initiatedAt maps to addedAt.
 */
router.get(
  "/verification/handover/pending",
  attachActor,
  requireAuth,
  async (req: AuthRequest, res) => {
    try {
      const actor = req.actor!;
      const handovers = await db
        .select({
          id: changeoverOperatorsTable.id,
          sessionId: changeoverOperatorsTable.sessionId,
          fromOperatorId: changeoverOperatorsTable.fromOperatorId,
          initiatedAt: changeoverOperatorsTable.addedAt,
          status: changeoverOperatorsTable.status,
          notes: changeoverOperatorsTable.notes,
          // What the outgoing operator's shift produced. The incoming operator is being asked to
          // continue a changeover — this is the context they need to accept it knowingly.
          productionQty: changeoverOperatorsTable.productionQty,
          fromOperatorName: usersTable.name,
          sessionStatus: sessionsTable.status,
          // Spec 4.4 asks the login popup to name the line and the changeover, so the operator
          // being asked to take it on can tell WHICH job this is without opening it.
          lineName: sessionsTable.lineName,
          panelName: sessionsTable.panelName,
        })
        .from(changeoverOperatorsTable)
        .leftJoin(usersTable, eq(changeoverOperatorsTable.fromOperatorId, usersTable.id))
        .leftJoin(sessionsTable, eq(changeoverOperatorsTable.sessionId, sessionsTable.id))
        .where(
          and(
            eq(changeoverOperatorsTable.operatorId, actor.id),
            eq(changeoverOperatorsTable.status, "pending"),
            eq(changeoverOperatorsTable.role, "handover"),
            isNull(sessionsTable.deletedAt),
          ),
        )
        .orderBy(desc(changeoverOperatorsTable.addedAt));

      res.json({ handovers, total: handovers.length });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to load pending handovers" });
    }
  },
);


/**
 * POST /api/verification/handover/:sessionId/accept
 * Accept a pending shift handover.
 *
 * Module 4: operates on the LIVE model. Accepting flips the caller's
 * changeover_operators row from 'pending' to 'accepted', which is what actually
 * grants session access (every ownership filter requires status='accepted').
 * The session's own status is deliberately NOT touched — its lifecycle
 * (active → pending_qa → qa_confirmed → …) is orthogonal to co-ownership.
 */
router.post(
  "/verification/handover/:sessionId/accept",
  attachActor,
  requireAuth,
  async (req: AuthRequest, res) => {
    try {
      const sessionId = Number(req.params.sessionId);
      const actor = req.actor!;
      if (!Number.isInteger(sessionId)) {
        res.status(400).json({ error: "Invalid session id" });
        return;
      }

      // Spec 4.5: continuing a changeover means naming the supervisor and QA you are
      // continuing UNDER. Both required, validated before the lookup so a half-filled form is
      // refused without touching the database.
      //
      // These are the CONTINUATION record and are stored on the handover row, not written over
      // sessions.supervisor_name / qa_name — those stay the creation-time record every existing
      // report reads, and overwriting them at each handover would lose who started it.
      const supervisorName = String(req.body?.supervisorName ?? "").trim();
      const qaName = String(req.body?.qaName ?? "").trim();
      if (!supervisorName || !qaName) {
        res.status(400).json({
          error: "supervisorName and qaName are both required to accept a handover.",
        });
        return;
      }

      // Keyed on (sessionId, actor) — only the designated incoming operator has
      // a pending row, so this lookup is also the authorization check.
      const [pending] = await db
        .select({ id: changeoverOperatorsTable.id, fromOperatorId: changeoverOperatorsTable.fromOperatorId })
        .from(changeoverOperatorsTable)
        .where(
          and(
            eq(changeoverOperatorsTable.sessionId, sessionId),
            eq(changeoverOperatorsTable.operatorId, actor.id),
            eq(changeoverOperatorsTable.status, "pending"),
          ),
        );

      if (!pending) {
        res.status(404).json({ error: "No pending handover found for this session" });
        return;
      }

      const now = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(changeoverOperatorsTable)
          .set({ status: "accepted", acceptedAt: now, supervisorName, qaName })
          .where(eq(changeoverOperatorsTable.id, pending.id));

        // Accepting is the moment the handover takes effect, so it is also the moment the
        // operator of record changes. sessions.operator_name is written once at creation
        // and never updated anywhere else, so without this the report's Operator field
        // kept naming the operator who handed the changeover over rather than the one who
        // finished it. (Reject deliberately leaves it alone — the session stays with the
        // original operator.)
        await tx
          .update(sessionsTable)
          .set({ operatorName: actor.name })
          .where(eq(sessionsTable.id, sessionId));

        await tx.insert(auditLogsTable).values({
          entityType: "session",
          entityId: String(sessionId),
          action: "handover_accepted",
          changedBy: actor.id,
          newValue: JSON.stringify({
            sessionId,
            byOperator: actor.id,
            fromOperatorId: pending.fromOperatorId,
            acceptedAt: now.toISOString(),
          }),
          description: `Handover accepted by ${actor.name} on changeover #${sessionId}`,
        });
      });

      // Tell the giver it actually changed hands — until now they had no signal at all,
      // so the operator who handed over could not tell an accepted handover from one
      // nobody had looked at.
      if (pending.fromOperatorId) {
        await pushNotification({
          type: "success",
          message: `Your handover of changeover #${sessionId} was accepted by ${actor.name}`,
          detail: "It is now theirs to run — you have read-only access to it.",
          entityId: String(sessionId),
          eventClass: "handover",
          targetUserId: String(pending.fromOperatorId),
          relatedEntityType: "session",
          relatedEntityId: String(sessionId),
          createdByUserId: actor.id,
        });
      }

      res.json({ success: true, message: "Handover accepted" });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to accept handover" });
    }
  },
);

/**
 * POST /api/verification/handover/:sessionId/reject
 * Reject a pending shift handover, returning the session to the original operator.
 *
 * Module 4: marks the caller's changeover_operators row 'rejected'. The sender
 * keeps their own 'accepted' row untouched, so the session simply stays with
 * them — no session-level state needs reverting.
 */
router.post(
  "/verification/handover/:sessionId/reject",
  attachActor,
  requireAuth,
  async (req: AuthRequest, res) => {
    try {
      const sessionId = Number(req.params.sessionId);
      const actor = req.actor!;
      if (!Number.isInteger(sessionId)) {
        res.status(400).json({ error: "Invalid session id" });
        return;
      }

      const [pending] = await db
        .select({ id: changeoverOperatorsTable.id, fromOperatorId: changeoverOperatorsTable.fromOperatorId })
        .from(changeoverOperatorsTable)
        .where(
          and(
            eq(changeoverOperatorsTable.sessionId, sessionId),
            eq(changeoverOperatorsTable.operatorId, actor.id),
            eq(changeoverOperatorsTable.status, "pending"),
          ),
        );

      if (!pending) {
        res.status(404).json({ error: "No pending handover found for this session" });
        return;
      }

      const now = new Date();
      await db.transaction(async (tx) => {
        await tx
          .update(changeoverOperatorsTable)
          .set({ status: "rejected" })
          .where(eq(changeoverOperatorsTable.id, pending.id));

        await tx.insert(auditLogsTable).values({
          entityType: "session",
          entityId: String(sessionId),
          action: "handover_rejected",
          changedBy: actor.id,
          newValue: JSON.stringify({
            sessionId,
            byOperator: actor.id,
            fromOperatorId: pending.fromOperatorId,
            rejectedAt: now.toISOString(),
          }),
          description: `Handover rejected by ${actor.name} on changeover #${sessionId}`,
        });
      });

      // Mirror the accept path: the giver goes read-only the moment they hand over, so a
      // rejection silently RESTORES their ability to work. Without this they get no signal
      // either way and are left assuming they still cannot act on the changeover.
      if (pending.fromOperatorId) {
        await pushNotification({
          type: "success",
          message: `Your handover of changeover #${sessionId} was rejected by ${actor.name}`,
          detail: "You can work on it again.",
          entityId: String(sessionId),
          eventClass: "handover",
          targetUserId: String(pending.fromOperatorId),
          relatedEntityType: "session",
          relatedEntityId: String(sessionId),
          createdByUserId: actor.id,
        });
      }

      res.json({ success: true, message: "Handover rejected" });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to reject handover" });
    }
  },
);

export default router;