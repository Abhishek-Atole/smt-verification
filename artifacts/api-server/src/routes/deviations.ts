import express, { Router, type IRouter, type Response } from "express";
import { db } from "@workspace/db";
import { componentDeviationsTable, deviationAttachmentsTable, sessionsTable, bomItemsTable } from "@workspace/db/schema";
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { normalizeFeederNumber, sqlFeederExpr } from "../lib/feederNumber";
import { z } from "zod";
import { attachActor, requireAuth, requireRole, type AuthRequest } from "../middleware/auth";
import { auditLog } from "../lib/auditLogger";
import { pushNotification } from "../lib/notify";
import { logger } from "../lib/logger";

const router: IRouter = Router();

router.use(attachActor);

// Deviation components: the BOM calls for one part and a different one is used, deliberately
// and under approval. Raised per feeder scan — the operator hits the substitution at one
// feeder and carries on — and the changeover cannot CLOSE while any deviation on it is
// still pending. That gate is the inline `countPendingDeviations` check in the close path of
// routes/sessions.ts (PATCH /sessions/:id), not a named middleware — an earlier version of
// this comment pointed at a `requireNoPendingDeviations` that was never written under that
// name, which cost a search.
//
// Deliberately NOT the BOM-verification bypass (an approval to skip BOM checking for a
// whole changeover) and not qa_rejections (a QA refusing a scan). Those are untouched.

const raiseInput = z.object({
  feederNumber: z.string().trim().min(1, "feederNumber is required").max(50),
  deviationComponent: z.string().trim().min(1, "deviationComponent is required").max(200),
  reason: z.string().trim().min(1, "A reason is required for a deviation").max(500),
  // 500, not 200: the client sends the feeder's whole candidate list ("MPN1 | MPN2 | ..."),
  // which is what QA needs to see, and a real BOM row in this shop already produces 215
  // characters. At 200 the raise was refused outright — on the longest rows only, so it read
  // as an intermittent fault. Nothing here has a 200 limit of its own; bom_items columns are
  // uncapped, so this is a guard against a runaway string, not a business rule.
  standardComponent: z.string().trim().max(500).optional(),
  remarks: z.string().trim().max(1000).optional(),
  referenceNumber: z.string().trim().max(100).optional(),
});

const decisionInput = z.object({
  remarks: z.string().trim().max(1000).optional(),
  // The write-up and the report toggle ride WITH the decision. QA forms its judgement once, and
  // a detail that had to be saved by a separate request would be lost on the way to Approve —
  // which is the one moment it is actually being written. PATCH /deviations/:id stays as the
  // correction path for after the decision.
  qaDetail: z.string().trim().max(4000).optional(),
  includeInReport: z.boolean().optional(),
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

// Reading a deviation is qa + supervisor; DECIDING one is qa alone (see mayManage below).
// A supervisor oversees the substitution record — what was swapped, by whom, and what was
// written about it — without holding the quality gate itself. Defined once so the read and
// write boundaries cannot drift apart.
const mayRead = requireRole("qa", "supervisor");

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
router.get("/deviations/pending", mayRead, async (_req: AuthRequest, res: Response) => {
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

// The register: every deviation, not only the ones awaiting a decision. `/deviations/pending`
// stays the QA work queue (oldest first, nothing starves); this is the searchable record behind
// the History tab and the exported register, newest first.
//
// `status` defaults to `pending` so a caller that omits it gets the queue's meaning rather than
// the whole table — the History tab passes `all` explicitly.
const listInput = z.object({
  status: z.enum(["pending", "approved", "rejected", "all"]).default("pending"),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  feeder: z.string().trim().optional(),
  line: z.string().trim().optional(),
  sessionId: z.coerce.number().int().positive().optional(),
  q: z.string().trim().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(25),
  offset: z.coerce.number().int().min(0).default(0),
});

router.get("/deviations", mayRead, async (req: AuthRequest, res: Response) => {
  const parsed = listInput.safeParse(req.query);
  if (!parsed.success) {
    res.status(400).json({ error: "Invalid filters", issues: parsed.error.issues });
    return;
  }
  const { status, from, to, feeder, line, sessionId, q, limit, offset } = parsed.data;

  const conditions: SQL[] = [];
  if (status !== "all") conditions.push(eq(componentDeviationsTable.qaStatus, status));
  if (sessionId !== undefined) conditions.push(eq(componentDeviationsTable.sessionId, sessionId));
  // Date bounds are compared inside the DATABASE, and `to` covers the whole day. `raised_at` is a
  // naive timestamp written with the DB's local wall clock, so handing Postgres a JS Date (UTC)
  // compares two different clock domains — the same trap that once silenced the handover reminder.
  if (from) conditions.push(sql`${componentDeviationsTable.raisedAt} >= ${from}::date`);
  if (to) conditions.push(sql`${componentDeviationsTable.raisedAt} < (${to}::date + interval '1 day')`);
  if (line) conditions.push(ilike(sessionsTable.lineName, `%${line}%`));
  if (feeder) {
    // Normalised on both sides. Comparing the raw column spelling is the bug sqlFeederExpr exists
    // to prevent — "F01" and "f-01" are the same slot.
    conditions.push(
      sql`${sqlFeederExpr(componentDeviationsTable.feederNumber)} = ${normalizeFeederNumber(feeder)}`,
    );
  }
  if (q) {
    const like = `%${q}%`;
    const search = or(
      ilike(componentDeviationsTable.deviationComponent, like),
      ilike(componentDeviationsTable.standardComponent, like),
      ilike(componentDeviationsTable.reason, like),
      ilike(componentDeviationsTable.referenceNumber, like),
    );
    if (search) conditions.push(search);
  }
  const where = conditions.length > 0 ? and(...conditions) : undefined;

  const columns = {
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
    // The decision — what makes this a record rather than a queue.
    qaStatus: componentDeviationsTable.qaStatus,
    qaApproverName: componentDeviationsTable.qaApproverName,
    qaApprovedAt: componentDeviationsTable.qaApprovedAt,
    qaRemarks: componentDeviationsTable.qaRemarks,
    qaDetail: componentDeviationsTable.qaDetail,
    includeInReport: componentDeviationsTable.includeInReport,
    panelName: sessionsTable.panelName,
    lineName: sessionsTable.lineName,
    machineName: sessionsTable.machineName,
  };

  const [rows, totalRows] = await Promise.all([
    db
      .select(columns)
      .from(componentDeviationsTable)
      .leftJoin(sessionsTable, eq(sessionsTable.id, componentDeviationsTable.sessionId))
      .where(where)
      .orderBy(desc(componentDeviationsTable.raisedAt))
      .limit(limit)
      .offset(offset),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(componentDeviationsTable)
      .leftJoin(sessionsTable, eq(sessionsTable.id, componentDeviationsTable.sessionId))
      .where(where),
  ]);

  res.json({ deviations: rows, total: Number(totalRows[0]?.n ?? 0), limit, offset });
});

// 2d sweep — this one had NO middleware at all: not a role guard, not even attachActor. It parses
// the body, checks the changeover is open, and writes. The device allow-list is network position,
// so anyone on the shop-floor LAN could raise deviations against a live changeover without logging
// in. Its only caller is the Deviations page, which is behind the normal auth guard, so requiring
// auth here changes nothing for the app.
router.post("/sessions/:sessionId/deviations", requireAuth, async (req: AuthRequest, res: Response) => {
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

type DecisionOutcome =
  | { ok: true; deviation: typeof componentDeviationsTable.$inferSelect }
  | { ok: false; status: number; error: string };

/**
 * Apply one decision. Shared by the single approve/reject routes and by bulk-decide, so the
 * compare-and-set, the audit entry and the raiser's notification cannot drift between them —
 * bulk deciding must leave exactly the same trail as deciding one at a time, or the audit is
 * worth less precisely where it matters most.
 */
async function applyDecision(
  id: string,
  next: "approved" | "rejected",
  input: { remarks?: string; qaDetail?: string; includeInReport?: boolean },
  actor: { id?: string; name?: string } | undefined,
  ip: string | undefined,
): Promise<DecisionOutcome> {
  const [existing] = await db
    .select()
    .from(componentDeviationsTable)
    .where(eq(componentDeviationsTable.id, id));
  if (!existing) return { ok: false, status: 404, error: "Deviation not found" };
  if (existing.qaStatus !== "pending") {
    return { ok: false, status: 409, error: `This deviation was already ${existing.qaStatus}` };
  }

  const [updated] = await db
    .update(componentDeviationsTable)
    .set({
      qaStatus: next,
      qaApproverId: actor?.id ?? null,
      qaApproverName: actor?.name ?? null,
      qaApprovedAt: new Date(),
      qaRemarks: input.remarks ?? null,
      ...(input.qaDetail !== undefined ? { qaDetail: input.qaDetail || null } : {}),
      ...(input.includeInReport !== undefined ? { includeInReport: input.includeInReport } : {}),
    })
    // The pending check is IN the update, not just above it: the read at the top is a separate
    // query, so two decisions arriving together — a double-click, or two QA logins on the same
    // deviation — could both pass it and both write. The second would silently overwrite the
    // first. Carrying qaStatus='pending' here makes the update itself the compare-and-set.
    .where(and(eq(componentDeviationsTable.id, id), eq(componentDeviationsTable.qaStatus, "pending")))
    .returning();

  // No row matched: someone else decided it first. Return BEFORE the audit entry and the
  // notification, so the losing request leaves no trace of a decision it did not make.
  if (!updated) return { ok: false, status: 409, error: "This deviation was already decided" };

  await auditLog({
    event: next === "approved" ? "DEVIATION_APPROVED" : "DEVIATION_REJECTED",
    operatorId: actor?.id,
    sessionId: String(existing.sessionId),
    detail: `feeder=${existing.feederNumber} deviation=${existing.deviationComponent} by=${actor?.name ?? "?"}${
      input.remarks ? ` remarks=${input.remarks}` : ""
    }`,
    ip,
  });

  // Tell whoever raised it — a rejection in particular only matters to them.
  if (existing.raisedBy) {
    await pushNotification({
      type: next === "approved" ? "success" : "error",
      message: `Deviation on changeover #${existing.sessionId} (feeder ${existing.feederNumber}) was ${next} by ${actor?.name ?? "QA"}`,
      detail: next === "approved" ? undefined : "The changeover stays blocked until this is resolved.",
      entityId: String(existing.sessionId),
      eventClass: "deviation",
      targetUserId: String(existing.raisedBy),
      relatedEntityType: "session",
      relatedEntityId: String(existing.sessionId),
      createdByUserId: actor?.id,
    });
  }

  return { ok: true, deviation: updated };
}

async function decide(req: AuthRequest, res: Response, next: "approved" | "rejected"): Promise<void> {
  const id = String(req.params.id);
  const parsed = decisionInput.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid decision" });
    return;
  }

  const outcome = await applyDecision(id, next, parsed.data, req.actor, req.ip);
  if (!outcome.ok) {
    res.status(outcome.status).json({ error: outcome.error });
    return;
  }
  res.json({ deviation: outcome.deviation });
}

router.post("/deviations/:id/approve", requireRole("qa"), (req: AuthRequest, res: Response) =>
  decide(req, res, "approved"),
);

router.post("/deviations/:id/reject", requireRole("qa"), (req: AuthRequest, res: Response) =>
  decide(req, res, "rejected"),
);

// Decide several at once — the common case being a batch of rejections with one shared reason.
//
// Decided one at a time through the same helper, so each row still gets its own audit entry and
// its own notification to whoever raised it: a bulk endpoint that wrote a single summary entry
// would quietly weaken the trail for exactly the actions taken in the largest batches.
//
// Per-row outcomes are returned rather than a single pass/fail, because a partial result — three
// decided, one already decided by someone else — is the normal case when two QA logins share a
// queue, and the caller needs to see which.
const bulkInput = decisionInput.extend({
  ids: z.array(z.string().trim().min(1)).min(1).max(200),
  decision: z.enum(["approved", "rejected"]),
});

router.post("/deviations/bulk-decide", requireRole("qa"), async (req: AuthRequest, res: Response) => {
  const parsed = bulkInput.safeParse(req.body ?? {});
  if (!parsed.success) {
    res.status(400).json({ error: parsed.error.issues[0]?.message ?? "Invalid bulk decision" });
    return;
  }
  const { ids, decision, ...shared } = parsed.data;

  const results: Array<{ id: string; ok: boolean; error?: string }> = [];
  for (const id of ids) {
    const outcome = await applyDecision(id, decision, shared, req.actor, req.ip);
    results.push(outcome.ok ? { id, ok: true } : { id, ok: false, error: outcome.error });
  }

  const decided = results.filter((r) => r.ok).length;
  res.json({ decided, failed: results.length - decided, results });
});

// Rejection must not be a dead end: the operator re-raises with better information, or
// scans the right part instead. Clearing the rejected row would lose that history, so a
// re-raise simply adds a new one.
// Guarded now, though it was not before: this returns one deviation record with its write-up,
// and its only caller is the Deviations page (qa/supervisor). An unguarded read of QA data is
// the same "the UI hides it, the API serves it" gap closed elsewhere.
router.get("/deviations/:id", mayRead, async (req: AuthRequest, res: Response) => {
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

// ─── The deviation copy (the uploaded paperwork) ────────────────────────────────
// Stored in the database, not on disk: see migration 0014 for why. Images are re-encoded to
// WebP on upload so a phone photo costs a fraction of its bytes; nothing else the browser
// sends (a PDF, say) is touched.
const MAX_UPLOAD_BYTES = 8 * 1024 * 1024;

// The global JSON parser caps at 10kb, which any photo exceeds immediately, so this route
// takes the file as a raw body instead. Scoped to the upload route only.
const rawAttachment = express.raw({
  type: ["image/*", "application/pdf", "application/octet-stream"],
  limit: "8mb",
});

// QA only. Deviations are raised by the operator mid-scan (the raise route below is
// deliberately left open for that, and session-scoped by the session access guard),
// but deciding one is QA's judgement and nobody else's — matching the Deviations page,
// which the nav and route guard now grant to qa alone. Supervisor keeps oversight of
// the trend through the Dashboard / Real-Time Dashboard / Analytics instead.
// That covers the pending list, approve, reject, the attachment writes and
// PATCH /deviations/:id.
/**
 * 2c-1 — would storing this upload leave a script the browser will execute?
 *
 * The upload route re-encodes any `image/*` to WebP via sharp, which rasterises an SVG and so
 * neutralises anything scripted inside it. That is the ONLY safe outcome for an SVG, which is a
 * document format rather than a picture: served from this origin it can run script with the
 * viewer's cookies (a stored XSS reachable by anyone who can upload a deviation photo).
 *
 * So a re-encode that did not happen is not a fallback to accept. Sharp is a native dependency that
 * can fail to build, and the route deliberately keeps working when it does — that path must refuse
 * an SVG rather than store one verbatim.
 *
 * Pure, so the decision is unit-testable without making sharp fail.
 */
export function isStoredInlineScriptRisk(mimeType: string | null | undefined, converted: boolean): boolean {
  if (converted) return false;
  const type = String(mimeType ?? "").split(";")[0].trim().toLowerCase();
  // "image/svg" is not a registered type but appears in the wild; treat it the same.
  return type === "image/svg+xml" || type === "image/svg";
}

const mayManage = requireRole("qa");

router.post(
  "/deviations/:id/attachments",
  mayManage,
  rawAttachment,
  async (req: AuthRequest, res: Response) => {
    const id = String(req.params.id);
    const body = req.body as unknown;

    if (!Buffer.isBuffer(body) || body.length === 0) {
      res.status(400).json({ error: "No file received. Send the file as the request body." });
      return;
    }
    if (body.length > MAX_UPLOAD_BYTES) {
      res.status(413).json({ error: "File is larger than 8 MB." });
      return;
    }

    const [deviation] = await db
      .select({ id: componentDeviationsTable.id })
      .from(componentDeviationsTable)
      .where(eq(componentDeviationsTable.id, id));
    if (!deviation) {
      res.status(404).json({ error: "Deviation not found" });
      return;
    }

    const originalMimeType = String(req.get("content-type") ?? "application/octet-stream").split(";")[0].trim();
    const originalSizeBytes = body.length;
    const safeName = String(req.get("x-filename") ?? "deviation-copy").replace(/[^\w.\- ]/g, "_").slice(0, 120);

    let data = body;
    let mimeType = originalMimeType;
    let filename = safeName;
    let converted = false;

    if (originalMimeType.startsWith("image/")) {
      try {
        // sharp is a NATIVE dependency, so it is imported lazily: on a machine where it failed
        // to build, the rest of the API must keep working and the upload must still be stored.
        // Losing the compression is a size problem; losing the API is an outage.
        const { default: sharp } = await import("sharp");
        data = await sharp(body)
          .rotate() // honour EXIF orientation — phone photos are usually sideways otherwise
          .webp({ quality: 90, effort: 4 }) // visually indistinguishable from the original
          .toBuffer();
        mimeType = "image/webp";
        filename = safeName.replace(/\.[^.]+$/, "") + ".webp";
        converted = true;
      } catch (err) {
        logger.warn({ err }, "WebP conversion unavailable — storing the uploaded file as-is");
      }
    }

    // 2c-1 — the catch above stores the upload VERBATIM when sharp is unavailable, and for an SVG
    // that means keeping a document the browser will execute in this origin. Re-encoding is the only
    // safe outcome for one, so a failed re-encode is a refusal rather than a fallback. Checked here
    // rather than inside the try so it covers every route to "not converted".
    if (isStoredInlineScriptRisk(mimeType, converted)) {
      res.status(415).json({
        error:
          "SVG attachments can only be accepted when they can be re-encoded, which is unavailable on this server. Please upload a PNG or JPEG.",
      });
      return;
    }

    const [row] = await db
      .insert(deviationAttachmentsTable)
      .values({
        deviationId: id,
        filename,
        mimeType,
        sizeBytes: data.length,
        data,
        originalMimeType,
        originalSizeBytes,
        uploadedBy: req.actor?.id ?? null,
        uploadedByName: req.actor?.name ?? null,
      })
      .returning({
        id: deviationAttachmentsTable.id,
        filename: deviationAttachmentsTable.filename,
        mimeType: deviationAttachmentsTable.mimeType,
        sizeBytes: deviationAttachmentsTable.sizeBytes,
        originalSizeBytes: deviationAttachmentsTable.originalSizeBytes,
        uploadedByName: deviationAttachmentsTable.uploadedByName,
        uploadedAt: deviationAttachmentsTable.uploadedAt,
      });

    await auditLog({
      event: "DEVIATION_ATTACHMENT_ADDED",
      operatorId: req.actor?.id,
      detail:
        `deviation=${id} file=${filename} ${originalSizeBytes}B -> ${data.length}B` +
        (converted ? " (webp)" : " (stored as uploaded)"),
      ip: req.ip,
    });

    res.status(201).json({ attachment: row, converted });
  }
);

// Metadata only — the bytes are large and a list never needs them.
router.get("/deviations/:id/attachments", mayRead, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const rows = await db
    .select({
      id: deviationAttachmentsTable.id,
      filename: deviationAttachmentsTable.filename,
      mimeType: deviationAttachmentsTable.mimeType,
      sizeBytes: deviationAttachmentsTable.sizeBytes,
      originalSizeBytes: deviationAttachmentsTable.originalSizeBytes,
      uploadedByName: deviationAttachmentsTable.uploadedByName,
      uploadedAt: deviationAttachmentsTable.uploadedAt,
    })
    .from(deviationAttachmentsTable)
    .where(eq(deviationAttachmentsTable.deviationId, id))
    .orderBy(asc(deviationAttachmentsTable.uploadedAt));
  res.json({ attachments: rows });
});

router.get("/deviations/:id/attachments/:attachmentId", mayRead, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const attachmentId = String(req.params.attachmentId);
  const [row] = await db
    .select({ filename: deviationAttachmentsTable.filename, mimeType: deviationAttachmentsTable.mimeType, data: deviationAttachmentsTable.data })
    .from(deviationAttachmentsTable)
    .where(and(eq(deviationAttachmentsTable.id, attachmentId), eq(deviationAttachmentsTable.deviationId, id)));
  if (!row) {
    res.status(404).json({ error: "Attachment not found" });
    return;
  }
  // 2c-1 — served as an ATTACHMENT, never inline. `inline` plus a stored `image/svg+xml` let the
  // browser RENDER an uploaded SVG in this origin, where an embedded <script> runs with the
  // viewer's session cookies — a stored XSS reachable by anyone who can upload a deviation photo.
  // An attachment payload is downloaded, not executed. `nosniff` stops the browser overriding the
  // type set here, which would put us back where we started.
  res.setHeader("Content-Type", row.mimeType);
  res.setHeader("Content-Disposition", `attachment; filename="${row.filename.replace(/"/g, "")}"`);
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.send(row.data);
});

router.delete("/deviations/:id/attachments/:attachmentId", mayManage, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const attachmentId = String(req.params.attachmentId);
  const removed = await db
    .delete(deviationAttachmentsTable)
    .where(and(eq(deviationAttachmentsTable.id, attachmentId), eq(deviationAttachmentsTable.deviationId, id)))
    .returning({ id: deviationAttachmentsTable.id });
  if (removed.length === 0) {
    res.status(404).json({ error: "Attachment not found" });
    return;
  }
  await auditLog({
    event: "DEVIATION_ATTACHMENT_REMOVED",
    operatorId: req.actor?.id,
    detail: `deviation=${id} attachment=${attachmentId}`,
    ip: req.ip,
  });
  res.json({ id: attachmentId });
});

// ─── QA detail + the report toggle ──────────────────────────────────────────────
// QA's write-up of the deviation, and whether it is printed in the changeover report. Kept
// separate from approve/reject: a detail can be corrected after the decision, and the toggle is
// about the REPORT, not about the deviation being valid.
const detailInput = z.object({
  qaDetail: z.string().trim().max(4000).optional(),
  includeInReport: z.boolean().optional(),
});

router.patch("/deviations/:id", mayManage, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id);
  const parsed = detailInput.safeParse(req.body);
  if (!parsed.success || (parsed.data.qaDetail === undefined && parsed.data.includeInReport === undefined)) {
    res.status(400).json({ error: "Provide qaDetail, includeInReport, or both" });
    return;
  }

  const patch: { qaDetail?: string | null; includeInReport?: boolean } = {};
  if (parsed.data.qaDetail !== undefined) patch.qaDetail = parsed.data.qaDetail || null;
  if (parsed.data.includeInReport !== undefined) patch.includeInReport = parsed.data.includeInReport;

  const [updated] = await db
    .update(componentDeviationsTable)
    .set(patch)
    .where(eq(componentDeviationsTable.id, id))
    .returning({ id: componentDeviationsTable.id, qaDetail: componentDeviationsTable.qaDetail, includeInReport: componentDeviationsTable.includeInReport });

  if (!updated) {
    res.status(404).json({ error: "Deviation not found" });
    return;
  }

  await auditLog({
    event: "DEVIATION_UPDATED",
    operatorId: req.actor?.id,
    detail:
      `deviation=${id}` +
      (parsed.data.includeInReport !== undefined ? ` includeInReport=${parsed.data.includeInReport}` : "") +
      (parsed.data.qaDetail !== undefined ? " qaDetail updated" : ""),
    ip: req.ip,
  });

  res.json({ deviation: updated });
});

export default router;
