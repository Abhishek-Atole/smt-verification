
import { Router, type IRouter, type Response, type NextFunction } from "express";
import { db } from "@workspace/db";
import { sessionsTable, scanRecordsTable, spliceRecordsTable, bomItemsTable, bomsTable, auditLogsTable, usersTable, changeoverOperatorsTable, splicingLockStateTable, approversTable, masterListsTable, lineMachinesTable, programsTable, componentDeviationsTable, reportArchiveRecordTable, type BomItem } from "@workspace/db/schema";
import { eq, and, or, sql, desc, asc, isNull, isNotNull, count, inArray } from "drizzle-orm";
import { z } from "zod";
import { attachActor, requireRole, requireAuth, type AuthRequest } from "../middleware/auth";
import { scanLimiter } from "../middleware/rateLimiters";
import { auditLog, auditDomainEvent } from "../lib/auditLogger";
import { freezeBomSnapshot, liveBomItemsWhere } from "../lib/bomSnapshot";
import { autoSubmitLabel } from "../lib/autoSubmitLabel";
import { normalizeFeederNumber, sameFeederNumber, sqlFeederExpr } from "../lib/feederNumber";
import { internalPartNumberCandidates, matchesBomValue } from "../lib/scanMatch";
import { getQaRequired } from "./verification-settings";
import { pushNotification } from "../lib/notify";
import { isUniqueViolation } from "../lib/dbErrors";
import { formatSmtSessionId } from "../lib/session-id";
import { findBlockingSession, findEarlierUnfinished, hasOutgoingHandover, outgoingHandover, TERMINAL_STATUSES, type BlockingSession } from "./session-guards";
import { countPendingDeviations } from "./deviations";
import { getSplicingQaRequired } from "./verification-settings";
import { TimestampService } from "../services/timestamp-service";
import {
  archiveReport,
  blockReasonForArchive,
  readArchivedReport,
  registerArchiveSource,
  retryArchiveRecord,
  type ArchiveResult,
} from "../services/report-archive-service";
import PDFDocument from "pdfkit";
import ExcelJS from "exceljs";
import fs from "node:fs";
import path from "node:path";
import { Writable } from "node:stream";
import { randomUUID } from "node:crypto";
import { logger } from "../lib/logger";

const router: IRouter = Router();


/**
 * FINDING C (`2a-1` siblings). `GET /bom/:bomId` got a numeric guard and every sibling that does the
 * same `Number(req.params.*)` did not, so a non-numeric id reached a query against an integer column
 * and answered 500 — an unhandled server fault for plainly bad input.
 *
 * `router.param` runs for EVERY route carrying the parameter, so this closes the whole family at
 * once, including routes added later. The per-route guard is precisely what allowed the drift.
 */
function rejectBadId(label: string) {
  return (req: any, res: any, next: any, value: string) => {
    const n = Number(value);
    if (!Number.isInteger(n) || n <= 0) {
      res.status(400).json({ error: `Invalid ${label}` });
      return;
    }
    next();
  };
}

router.use(attachActor);
router.param("sessionId", rejectBadId("sessionId"));


// Module 2.2 IDOR guard for by-:sessionId routes. Mirrors the ownership rule
// GET /sessions already uses (see line ~830): qa/supervisor/admin pass freely;
// an operator may only touch a changeover they own — via the changeover_operators
// join (creator or handover co-owner). The historical operator_name == actor.name
// fallback is gone: sessions.operator_name stores the operator's employee_id
// (verified against the live DB — 29/29 rows match employee_id, 0 match a display
// name), so a display-name comparison could never match and was dead code that
// only read as if it granted/leaked access.
async function requireLegacySessionOwnership(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const actor = req.actor;
  if (!actor) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  if (actor.role === "qa" || actor.role === "supervisor" || actor.role === "admin") {
    next();
    return;
  }

  const sessionId = Number(req.params.sessionId);
  if (!Number.isInteger(sessionId) || sessionId <= 0) {
    res.status(400).json({ error: "Invalid sessionId" });
    return;
  }

  const [session] = await db
    .select({ id: sessionsTable.id })
    .from(sessionsTable)
    .where(eq(sessionsTable.id, sessionId));
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }

  const [owned] = await db
    .select({ sessionId: changeoverOperatorsTable.sessionId })
    .from(changeoverOperatorsTable)
    .where(
      and(
        eq(changeoverOperatorsTable.sessionId, sessionId),
        eq(changeoverOperatorsTable.operatorId, actor.id),
        eq(changeoverOperatorsTable.status, "accepted"),
      ),
    );
  if (owned) {
    next();
    return;
  }

  res.status(403).json({ error: "Forbidden: changeover does not belong to you" });
}

/**
 * Read-only once handed over. Sits after requireLegacySessionOwnership on the routes that
 * RECORD WORK on a changeover (scans, splices, the QA submissions, closure) — the giver
 * keeps read access, so ownership alone would still let them write. Enforced server-side
 * on purpose: a client-side disable is defeated by a second tab or a direct API call, and
 * two people recording work against one changeover is exactly what handover must prevent.
 *
 * Keyed on the ACTOR having initiated a handover, so a supervisor overriding a splice lock
 * on someone else's changeover is unaffected.
 */
/**
 * A changeover cannot CLOSE while a deviation on it is still awaiting QA. The operator is
 * free to carry on feeding (the deviation is recorded, not blocking), but the point of the
 * approval is defeated if the changeover can be signed off before it lands — so the gate
 * sits at closure, alongside the existing FIFO guard.
 */
async function blockIfHandedOver(
  req: AuthRequest,
  res: Response,
  next: NextFunction,
): Promise<void> {
  const actor = req.actor;
  const sessionId = Number(req.params.sessionId);
  if (!actor || !Number.isInteger(sessionId) || sessionId <= 0) {
    next();
    return;
  }

  if (await hasOutgoingHandover(sessionId, actor.id)) {
    res.status(409).json({
      error: "handover_read_only",
      message:
        "You handed this changeover over — it is read-only for you now. The operator you gave it to must accept (or reject) before it can be worked again.",
    });
    return;
  }

  next();
}

type BomRowForMPN = {
  internalPartNumber?: string | null;
  expectedMpn?: string | null;
  mpn1?: string | null;
  mpn2?: string | null;
  mpn3?: string | null;
  mpn4?: string | null;
  mpn5?: string | null;
  mpn6?: string | null;
  mpn7?: string | null;
  mpn8?: string | null;
  make1?: string | null;
  make2?: string | null;
  make3?: string | null;
  make4?: string | null;
  make5?: string | null;
  make6?: string | null;
  make7?: string | null;
  make8?: string | null;
};

type MatchResult = {
  matchedField: "internalPartNumber" | "expectedMpn" | "mpn1" | "mpn2" | "mpn3" | "mpn4" | "mpn5" | "mpn6" | "mpn7" | "mpn8";
  matchedMake: string | null;
} | null;

type SpliceMatch = {
  matchedField: "mpn1" | "mpn2" | "mpn3" | "mpn4" | "mpn5" | "mpn6" | "mpn7" | "mpn8" | "internalPartNumber";
  matchedAs: string;
  matchedMake: string;
  status: "verified" | "alternate";
};

type SpliceAuditPayload = {
  feederNumber: string;
  scannedValue: string;
  matchedAs: string;
  matchedField: string;
  lotCode: string | null;
  status: "verified" | "alternate" | "failed";
  verificationMode: string;
  operatorId: number | string;
  splicedAt: string;
};

function normalizeExact(value: string | null | undefined): string {
  const normalized = String(value ?? "").trim().toUpperCase();
  if (["", "N/A", "NA", "-", "NONE"].includes(normalized)) {
    return "";
  }
  return normalized;
}

// The internal part number is tokenized in exactly ONE place now — `internalPartNumberCandidates`
// in lib/scanMatch. This file used to hold two: `/[\s/]+/` for the live verifyMPN path and `/\s+/`
// for the report, so the same scan resolved a different field depending on which one ran. Phase 1.2
// unified them; see decisions.md for the verdict table.

type MpnColumn = "mpn1" | "mpn2" | "mpn3" | "mpn4" | "mpn5" | "mpn6" | "mpn7" | "mpn8";
type MakeColumn = "make1" | "make2" | "make3" | "make4" | "make5" | "make6" | "make7" | "make8";

/**
 * The MPN columns in match order, each paired with the make column that names its vendor. One
 * table so the matchers in this file cannot drift apart about which columns they consider.
 */
const MPN_COLUMNS: ReadonlyArray<{ index: number; field: MpnColumn; makeField: MakeColumn }> =
  ([1, 2, 3, 4, 5, 6, 7, 8] as const).map((n) => ({
    index: n,
    field: `mpn${n}` as MpnColumn,
    makeField: `make${n}` as MakeColumn,
  }));

function verifyMPN(scanned: string, bomRow: BomRowForMPN): MatchResult {
  const s = scanned.trim().toUpperCase();

  // The whole value, each whitespace token, and each token with its edge "/" trimmed — one list,
  // shared with every other path (lib/scanMatch). The separate "also accept the full normalized
  // value" check that used to follow this is gone: the whole value IS the first candidate now.
  const internalCandidates = internalPartNumberCandidates(bomRow.internalPartNumber);
  if (internalCandidates.some((candidate) => matchesBomValue(s, candidate))) {
    return { matchedField: "internalPartNumber", matchedMake: null };
  }

  for (const column of MPN_COLUMNS) {
    // normalizeExact on the BOM side keeps the "N/A" / "-" placeholders from matching a scan
    // of the same placeholder — matchesBomValue treats an empty value as no value at all.
    if (matchesBomValue(s, normalizeExact(bomRow[column.field]))) {
      return { matchedField: column.field, matchedMake: bomRow[column.makeField] ?? null };
    }
  }

  // Fallback: some BOM imports carry the expected part only in expected_mpn
  // (not mpn_1..8). Accept a match against it so those rows still validate.
  // Checked last so a more specific mpn1..8 match wins.
  if (matchesBomValue(s, normalizeExact(bomRow.expectedMpn))) {
    return { matchedField: "expectedMpn", matchedMake: null };
  }

  return null;
}

function verifySpliceMpn(scanned: string, bomRow: BomRowForMPN): SpliceMatch | null {
  const s = normalizeExact(scanned);

  for (const column of MPN_COLUMNS) {
    if (!matchesBomValue(s, normalizeExact(bomRow[column.field]))) continue;

    const make = bomRow[column.makeField] ?? "";
    return {
      matchedField: column.field,
      matchedAs: `MPN ${column.index}${make ? ` (${make})` : ""}`,
      matchedMake: make,
      status: column.index === 1 ? "verified" : "alternate",
    };
  }

  const internalCandidates = internalPartNumberCandidates(bomRow.internalPartNumber);
  if (internalCandidates.some((candidate) => matchesBomValue(s, candidate))) {
    return { matchedField: "internalPartNumber", matchedAs: "Internal ID", matchedMake: "", status: "alternate" };
  }

  return null;
}

function buildExpectedMpnValues(bomRow: BomRowForMPN): string[] {
  const values = [
    ...internalPartNumberCandidates(bomRow.internalPartNumber),
    normalizeExact(bomRow.expectedMpn),
    normalizeExact(bomRow.mpn1),
    normalizeExact(bomRow.mpn2),
    normalizeExact(bomRow.mpn3),
    normalizeExact(bomRow.mpn4),
    normalizeExact(bomRow.mpn5),
    normalizeExact(bomRow.mpn6),
    normalizeExact(bomRow.mpn7),
    normalizeExact(bomRow.mpn8),
  ].filter(Boolean);

  return Array.from(new Set(values));
}

function parseSpliceAuditPayload(value: string | null | undefined): SpliceAuditPayload | null {
  if (!value) {
    return null;
  }

  try {
    const parsed = JSON.parse(value) as Partial<SpliceAuditPayload>;
    if (!parsed || typeof parsed !== "object") {
      return null;
    }

    return {
      feederNumber: String(parsed.feederNumber ?? ""),
      scannedValue: String(parsed.scannedValue ?? ""),
      matchedAs: String(parsed.matchedAs ?? ""),
      matchedField: String(parsed.matchedField ?? ""),
      lotCode: parsed.lotCode != null ? String(parsed.lotCode) : null,
      status: parsed.status === "verified" || parsed.status === "alternate" ? parsed.status : "failed",
      verificationMode: String(parsed.verificationMode ?? "AUTO"),
      operatorId: parsed.operatorId ?? "",
      splicedAt: String(parsed.splicedAt ?? ""),
    };
  } catch {
    return null;
  }
}

async function safeListSpliceRecords(changeoverId: string) {
  try {
    return await db.select().from(spliceRecordsTable).where(eq(spliceRecordsTable.changeoverId, changeoverId)).orderBy(spliceRecordsTable.splicedAt);
  } catch (error) {
    console.error({ error, changeoverId }, "Failed to query splice records");
    return []; // Return empty array on schema/query errors
  }
}

function buildSpliceResponse(
  splice: any,
  bomItem: any,
  payload: SpliceAuditPayload | null,
) {
    const matchedField = payload?.matchedField ?? normalizeExact(splice.oldSpoolBarcode) ?? null;
  const matchedAs = payload?.matchedAs ?? splice.oldSpoolBarcode ?? "";
  const scannedValue = payload?.scannedValue ?? splice.newSpoolBarcode ?? "";
  const lotCode = payload?.lotCode ?? null;
  const status = payload?.status ?? (matchedField === "mpn1" ? "verified" : matchedField ? "alternate" : "failed");
  const verificationMode = payload?.verificationMode ?? "AUTO";

  return {
    ...splice,
    bomItem,
    expectedMpns: bomItem
      ? [bomItem.mpn1, bomItem.mpn2, bomItem.mpn3, bomItem.mpn4, bomItem.mpn5, bomItem.mpn6, bomItem.mpn7, bomItem.mpn8].map((value: string | null | undefined) => normalizeExact(value)).filter(Boolean)
      : [],
    scannedValue,
    matchedAs,
    matchedField,
    lotCode,
    status,
    verificationMode,
  };
}

function formatMatchedAs(matchedField: string | null | undefined, matchedMake: string | null | undefined): string {
  const field = String(matchedField ?? "").toLowerCase();
  if (field === "mpn1") return `MPN 1${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn2") return `MPN 2${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn3") return `MPN 3${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn4") return `MPN 4${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn5") return `MPN 5${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn6") return `MPN 6${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn7") return `MPN 7${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "mpn8") return `MPN 8${matchedMake ? ` (${matchedMake})` : ""}`;
  if (field === "internalpartnumber") return "Internal P/N";
  if (field === "expectedmpn") return "Expected MPN";
  return "—";
}

// Spec 4.7 — one entry per shift change. The OUTGOING operator records what their shift produced
// and any remark; the INCOMING operator records the supervisor and QA they continued under. Both
// live on the same changeover_operators row, which is why this is one list and not two.
type HandoverSegment = {
  fromOperatorName: string | null;
  toOperatorName: string | null;
  productionQty: number | null;
  remarks: string | null;
  supervisorName: string | null; // named at ACCEPT — the continuation record
  qaName: string | null;
  initiatedAt: string | Date | null;
  acceptedAt: string | Date | null;
  status: string;
};

// `role = 'handover'` on purpose: the creator row is the STARTING ownership, not a handover, and
// including it would show a phantom first segment that nobody handed over.
async function loadHandoverSegments(sessionId: number): Promise<HandoverSegment[]> {
  const result = await db.execute(sql`
    SELECT
      fu.name AS "fromOperatorName",
      tu.name AS "toOperatorName",
      ho.production_qty AS "productionQty",
      ho.notes AS "remarks",
      ho.supervisor_name AS "supervisorName",
      ho.qa_name AS "qaName",
      ho.added_at AS "initiatedAt",
      ho.accepted_at AS "acceptedAt",
      ho.status
    FROM changeover_operators ho
    LEFT JOIN users fu ON fu.id = ho.from_operator_id
    LEFT JOIN users tu ON tu.id = ho.operator_id
    WHERE ho.session_id = ${sessionId}
      AND ho.role = 'handover'
    ORDER BY ho.added_at ASC
  `);
  const rows: any[] = Array.isArray((result as any)?.rows)
    ? (result as any).rows
    : (Array.isArray(result) ? (result as any) : []);
  return rows as HandoverSegment[];
}

// The deviations that belong in the printed record: everything raised on this changeover that QA
// has not excluded. A REJECTED deviation is included — the report is the record of what ran, and
// a substitution that was refused is part of that history, not a gap in it.
type ReportDeviation = {
  feederNumber: string;
  standardComponent: string | null;
  deviationComponent: string;
  reason: string;
  // The operator's remark and QA's decision note. Both were missing from the report entirely —
  // the printed record showed the reason but not what anybody wrote about it.
  remarks: string | null;
  qaRemarks: string | null;
  referenceNumber: string | null;
  qaStatus: string;
  qaApproverName: string | null;
  qaDetail: string | null;
  raisedByName: string | null;
};

async function loadReportDeviations(sessionId: number): Promise<ReportDeviation[]> {
  return db
    .select({
      feederNumber: componentDeviationsTable.feederNumber,
      standardComponent: componentDeviationsTable.standardComponent,
      deviationComponent: componentDeviationsTable.deviationComponent,
      reason: componentDeviationsTable.reason,
      remarks: componentDeviationsTable.remarks,
      qaRemarks: componentDeviationsTable.qaRemarks,
      referenceNumber: componentDeviationsTable.referenceNumber,
      qaStatus: componentDeviationsTable.qaStatus,
      qaApproverName: componentDeviationsTable.qaApproverName,
      qaDetail: componentDeviationsTable.qaDetail,
      raisedByName: componentDeviationsTable.raisedByName,
    })
    .from(componentDeviationsTable)
    .where(
      and(
        eq(componentDeviationsTable.sessionId, sessionId),
        eq(componentDeviationsTable.includeInReport, true),
      ),
    )
    .orderBy(asc(componentDeviationsTable.raisedAt));
}

type SessionReportPayload = {
  session: {
    id: number;
    startedAt: string | Date | null;
    completedAt: string | Date | null;
    status: string | null;
    verificationMode: string | null;
    panelId: string | null;
    shift: string | null;
    customer: string | null;
    machine: string | null;
    pcbPartNumber: string | null;
    line: string | null;
    bomVersion: string | null;
    operatorName: string | null;
    qaName: string | null;
    supervisorName: string | null;
    qaVerificationMethod: string | null;
    durationMinutes: number;
    // Phase 1.4 — null for a session a human submitted, which is the common case.
    autoSubmittedAt?: string | Date | null;
    autoSubmittedMissingCount?: number | null;
    totalProductionQuantity?: number | null;
    currentCycleTime?: number | null;
    totalOutputUnits?: number | null;
  };
  summary: {
    sessionId: number;
    totalBomItems: number;
    scannedCount: number;
    okCount: number;
    rejectCount: number;
    warningCount: number;
    missingCount: number;
    completionPercent: number;
    durationMinutes: number;
    // Phase 1.4 — the shared sentence, or null when a human submitted it. Carried as a rendered
    // string so the PDF, the xlsx header and the client badge all print the SAME words rather than
    // three copies of them.
    autoSubmitNote?: string | null;
  };
  reportRows: any[];
  // Spec 4.7. Empty for a changeover that never changed hands, which is the common case.
  handovers: HandoverSegment[];
  // Non-BOM components used under a deviation, minus any QA has excluded from the report.
  deviations: ReportDeviation[];
};

// The BOM items a changeover ran against.
//
// A COMPLETED or INCOMPLETE session reads its SNAPSHOT. That snapshot is the whole point of the
// column: BOM item edits are in-place, so reading the live BOM meant renaming a feeder made a
// closed changeover report it as missing, and trashing items shrank the denominator — sessions
// 12/17/19 ended up reporting 300% (three verified feeders against a BOM now holding one item).
//
// CANCELLED deliberately stays on the LIVE BOM, as it always has: it is a terminal status, but the
// cancel path never froze a BOM at the moment of cancellation, so an after-the-fact snapshot would
// be a worse record than the live rows. (The BOM re-import preview warns about cancelled sessions
// for exactly that reason.)
//
// A session that has NOT reached a terminal status reads the LIVE BOM, snapshot or not. The
// snapshot is written at close (see freezeBomSnapshot), not at creation, because a running
// changeover is allowed to be corrected: the operator fixes a wrong feeder number, scans the
// corrected feeder, and the report has to follow. Freezing at creation made exactly that correction
// invisible — the report kept demanding the old feeder and called it missing, which is the bug this
// ordering fixes.
//
// Falls back to the live BOM for a closed session with no snapshot — one that closed before the
// column was populated. That fallback keeps the change inert for existing data.
async function sessionBomItems(session: {
  bomId: number | null;
  bomSnapshot?: unknown;
  status?: string | null;
}): Promise<any[]> {
  if (
    (session.status === "completed" || session.status === "incomplete") &&
    Array.isArray(session.bomSnapshot)
  ) {
    return session.bomSnapshot as any[];
  }
  if (session.bomId == null) return [];
  return db.select().from(bomItemsTable).where(liveBomItemsWhere(session.bomId));
}

async function buildSessionReportPayload(sessionId: number): Promise<SessionReportPayload | null> {
  const changeoverJoinResult = await db.execute(sql`
      SELECT
        cs.id,
        cs.started_at AS "startedAt",
        cs.completed_at AS "completedAt",
        cs.status,
        COALESCE(to_jsonb(cs)->>'verification_mode', 'manual') AS "verificationMode",
        COALESCE(to_jsonb(cs)->>'qa_verification_method', '—') AS "qaVerificationMethod",
        COALESCE(to_jsonb(bh)->>'panel_id', bh.name) AS "panelId",
        to_jsonb(bh)->>'shift' AS shift,
        to_jsonb(bh)->>'customer' AS customer,
        to_jsonb(bh)->>'machine' AS machine,
        COALESCE(to_jsonb(bh)->>'pcb_part_number', to_jsonb(bh)->>'pcbPartNumber') AS "pcbPartNumber",
        to_jsonb(bh)->>'line' AS line,
        COALESCE(to_jsonb(bh)->>'bom_version', bh.name) AS "bomVersion",
        operator_user.name AS "operatorName",
        qa_user.name AS "qaName",
        supervisor_user.name AS "supervisorName",
        fs.feeder_number AS "feederNumber",
        fs.scanned_value AS "scannedValue",
        fs.matched_field AS "matchedField",
        fs.matched_make AS "matchedMake",
        fs.lot_code AS "lotCode",
        fs.status::text AS "scanStatus",
        fs.scanned_at AS "scannedAt",
        bi.reference_location AS "referenceLocation",
        bi.description,
        bi.values AS "value",
        bi.package_description AS "packageDescription",
        bi.package_description AS "packageType",
        bi.internal_part_number AS "internalPartNumber",
        bi.make_1 AS make1,
        bi.mpn_1 AS mpn1,
        bi.make_2 AS make2,
        bi.mpn_2 AS mpn2,
        bi.make_3 AS make3,
        bi.mpn_3 AS mpn3,
        bi.make_4 AS make4,
        bi.mpn_4 AS mpn4,
        bi.make_5 AS make5,
        bi.mpn_5 AS mpn5,
        bi.make_6 AS make6,
        bi.mpn_6 AS mpn6,
        bi.make_7 AS make7,
        bi.mpn_7 AS mpn7,
        bi.make_8 AS make8,
        bi.mpn_8 AS mpn8,
        bi.quantity
      FROM changeover_sessions cs
      LEFT JOIN boms bh ON cs.bom_id = bh.id
      LEFT JOIN users operator_user ON operator_user.id = (cs.operator_id::text)::uuid
      LEFT JOIN users qa_user ON qa_user.id = NULLIF(to_jsonb(cs)->>'qa_id', '')::uuid
      LEFT JOIN users supervisor_user ON supervisor_user.id = NULLIF(to_jsonb(cs)->>'supervisor_id', '')::uuid
      LEFT JOIN feeder_scans fs ON fs.session_id = cs.id
      LEFT JOIN bom_items bi ON bi.feeder_number = fs.feeder_number AND bi.bom_id = cs.bom_id
      WHERE cs.id = ${sessionId}
      ORDER BY fs.scanned_at ASC NULLS LAST
    `);

  const joinedRows: any[] = Array.isArray(changeoverJoinResult?.rows)
    ? changeoverJoinResult.rows
    : (Array.isArray(changeoverJoinResult) ? changeoverJoinResult : []);

  if (joinedRows.length > 0) {
    const first = joinedRows[0];
    const scansOnly = joinedRows
      .filter((r) => r.feederNumber != null)
      .map((r) => {
        const normalizedScanStatus = String(r.scanStatus ?? "").toLowerCase();
        const status = normalizedScanStatus === "verified"
          ? "verified"
          : normalizedScanStatus === "failed"
            ? "failed"
            : "missing";

        return {
          ...r,
          status,
          matchedAs: formatMatchedAs(r.matchedField, r.matchedMake),
          verificationMode: r.verificationMode,
          packageType: r.packageType ?? r.packageDescription ?? null,
        };
      });
    const passCount = scansOnly.filter((r) => String(r.scanStatus).toLowerCase() === "verified").length;
    const failCount = scansOnly.filter((r) => String(r.scanStatus).toLowerCase() === "failed").length;
    const warnCount = scansOnly.filter((r) => String(r.scanStatus).toLowerCase() === "duplicate").length;
    const durationMinutes = first.completedAt
      ? Math.round((new Date(first.completedAt).getTime() - new Date(first.startedAt).getTime()) / 60000)
      : 0;

    const payload: SessionReportPayload = {
      session: {
        id: first.id,
        startedAt: first.startedAt,
        completedAt: first.completedAt,
        status: first.status,
        verificationMode: first.verificationMode,
        panelId: first.panelId,
        shift: first.shift,
        customer: first.customer,
        machine: first.machine,
        pcbPartNumber: first.pcbPartNumber,
        line: first.line,
        bomVersion: first.bomVersion,
        operatorName: first.operatorName,
        qaName: first.qaName,
        supervisorName: first.supervisorName,
        qaVerificationMethod: first.qaVerificationMethod ?? null,
        durationMinutes,
        // Phase 1.4 — both null for a human submission, which is every session but the abandoned
        // ones the stale-session job promoted.
        autoSubmittedAt: (first as { autoSubmittedAt?: Date | null }).autoSubmittedAt ?? null,
        autoSubmittedMissingCount:
          (first as { autoSubmittedMissingCount?: number | null }).autoSubmittedMissingCount ?? null,
      },
      summary: {
        sessionId,
        totalBomItems: scansOnly.length,
        scannedCount: scansOnly.length,
        okCount: passCount,
        rejectCount: failCount,
        warningCount: warnCount,
        missingCount: 0,
        completionPercent: scansOnly.length > 0 ? Math.round((passCount / scansOnly.length) * 100) : 0,
        durationMinutes,
        // Rendered here rather than by each consumer, so PDF, xlsx and the client badge cannot
        // disagree about the wording. Null when a human submitted it.
        autoSubmitNote: (first as { autoSubmittedAt?: Date | null }).autoSubmittedAt
          ? autoSubmitLabel((first as { autoSubmittedMissingCount?: number | null }).autoSubmittedMissingCount)
          : null,
      },
      reportRows: scansOnly,
      handovers: await loadHandoverSegments(sessionId),
      deviations: await loadReportDeviations(sessionId),
    };

    // Enrich with machine/line from sessions table if missing
    if (!first.machine || !first.line) {
      const [sessionEnrich] = await db
        .select({ machineName: sessionsTable.machineName, lineName: sessionsTable.lineName })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId));
      if (sessionEnrich) {
        payload.session.machine ??= sessionEnrich.machineName;
        payload.session.line ??= sessionEnrich.lineName;
      }
    }
    return payload;
  }

  const sessions = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
  const [session] = sessions;
  if (!session) return null;

  const scans = await db
    .select()
    .from(scanRecordsTable)
    .where(eq(scanRecordsTable.sessionId, sessionId))
    .orderBy(scanRecordsTable.scannedAt);
  const bomItems = await sessionBomItems(session);
  const [bom] = session.bomId
    ? await db.select().from(bomsTable).where(eq(bomsTable.id, session.bomId))
    : [null];

  // Free Scan Mode has no BOM items, so the scanned feeders are the only "total"
  // the report can report against; fall back to the scan count so the header's
  // Feeders / completion figures aren't stuck at zero for free-scan sessions.
  const totalBomItems = bomItems.length > 0 ? bomItems.length : scans.length;
  const okCount = scans.filter((s) => s.status === "ok").length;
  const rejectCount = scans.filter((s) => s.status === "reject").length;
  const scannedFeederNumbers = new Set(
    scans.filter((s) => s.status === "ok").map((s) => normalizeFeederNumber(s.feederNumber)),
  );
  const missingCount = bomItems.filter(
    (item) => !scannedFeederNumbers.has(normalizeFeederNumber(item.feederNumber)),
  ).length;
  const completionPercent = completionPercentFrom(totalBomItems, missingCount);
  const start = new Date(session.startTime);
  const end = session.endTime ? new Date(session.endTime) : new Date();
  const durationMinutes = Math.round((end.getTime() - start.getTime()) / 60000);

  const reportRows = bomItems.length === 0
    // Free Scan Mode: no BOM to drive the rows off, so each scan record becomes a
    // row on its own. BOM-derived columns (ref-des, expected MPN, package, internal
    // P/N) stay blank because there is no BOM to compare the scan against.
    ? scans.map((scan: any) => {
        const scannedVal = scan.spoolBarcode ?? scan.internalIdScanned ?? scan.scannedMpn ?? null;
        const scanStatus = scan.status === "ok" ? "verified" : scan.status === "reject" ? "failed" : null;
        return {
          id: sessionId,
          startedAt: session.startTime,
          completedAt: session.endTime,
          status: scanStatus ?? "missing",
          verificationMode: scan.verificationMode ?? session.verificationMode ?? "manual",
          panelId: session.panelName,
          shift: session.shiftName,
          customer: session.customerName,
          machine: session.machineName ?? null,
          pcbPartNumber: session.panelName,
          line: session.lineName ?? null,
          bomVersion: null,
          operatorName: session.operatorName,
          qaName: session.qaName ?? null,
          supervisorName: session.supervisorName,
          feederNumber: scan.feederNumber,
          scannedValue: scannedVal,
          matchedField: null,
          matchedMake: null,
          matchedAs: formatMatchedAs(null, null),
          lotCode: scan.lotNumber ?? null,
          scanStatus,
          scannedAt: scan.scannedAt ?? null,
          quantity: null,
          referenceLocation: scan.location ?? null,
          description: scan.description ?? null,
          value: null,
          packageDescription: null,
          packageType: null,
          internalPartNumber: null,
          make1: null, mpn1: null, make2: null, mpn2: null,
          make3: null, mpn3: null, make4: null, mpn4: null,
          make5: null, mpn5: null, make6: null, mpn6: null,
          make7: null, mpn7: null, make8: null, mpn8: null,
        };
      })
    : bomItems.map((item: any) => {
    const feederScan = scans.find((s: any) => sameFeederNumber(s.feederNumber, item.feederNumber));
    
    // Determine scanned value and matched field
    const scannedVal = feederScan?.spoolBarcode ?? feederScan?.internalIdScanned ?? feederScan?.scannedMpn ?? null;
    
    // Match the scanned value against BOM MPNs to determine matched field and make
    let matchedField: "internalPartNumber" | "mpn1" | "mpn2" | "mpn3" | "mpn4" | "mpn5" | "mpn6" | "mpn7" | "mpn8" | null = null;
    let matchedMake: string | null = null;
    
    if (scannedVal && feederScan?.status === "ok") {
      const normalizedScanned = String(scannedVal).trim().toUpperCase();

      // Check internal part number — the ONE tokenization, shared with the live scan path
      // (lib/scanMatch). This block used to keep a whitespace-only copy of its own, which meant the
      // report resolved a different field than the live path for a slash-separated internal P/N.
      if (item.internalPartNumber) {
        const internalTokens = internalPartNumberCandidates(item.internalPartNumber);
        if (internalTokens.some((token) => matchesBomValue(normalizedScanned, token))) {
          matchedField = "internalPartNumber";
          matchedMake = null;
        }
      }

      // Check MPN 1..8, in order. A label carrying a configured vendor prefix matches here too.
      for (const column of MPN_COLUMNS) {
        if (matchedField) break;
        if (!matchesBomValue(normalizedScanned, item[column.field])) continue;
        matchedField = column.field;
        matchedMake = item[column.makeField] ?? null;
      }
    }
    
    return {
      id: sessionId,
      startedAt: session.startTime,
      completedAt: session.endTime,
      status: feederScan?.status === "ok" ? "verified" : feederScan?.status === "reject" ? "failed" : "missing",
      verificationMode: session.verificationMode ?? "manual",
      panelId: session.panelName,
      shift: session.shiftName,
      customer: session.customerName,
      machine: session.machineName ?? null,
      pcbPartNumber: session.panelName,
      line: session.lineName ?? null,
      bomVersion: bom?.name ?? null,
      operatorName: session.operatorName,
      qaName: session.qaName ?? null,
      supervisorName: session.supervisorName,
      feederNumber: item.feederNumber,
      scannedValue: scannedVal,
      matchedField: matchedField,
      matchedMake: matchedMake,
      matchedAs: formatMatchedAs(matchedField, matchedMake),
      lotCode: feederScan?.lotNumber ?? null,
      scanStatus: feederScan?.status === "ok" ? "verified" : feederScan?.status === "reject" ? "failed" : null,
      scannedAt: feederScan?.scannedAt ?? null,
      quantity: item.quantity,
      referenceLocation: item.referenceLocation,
      description: item.description ?? item.itemName,
      value: item.values ?? item.value ?? null,
      packageDescription: item.packageDescription,
      packageType: item.packageDescription,
      internalPartNumber: item.internalPartNumber,
      make1: item.make1,
      mpn1: item.mpn1,
      make2: item.make2,
      mpn2: item.mpn2,
      make3: item.make3,
      mpn3: item.mpn3,
      make4: item.make4,
      mpn4: item.mpn4,
      make5: item.make5,
      mpn5: item.mpn5,
      make6: item.make6,
      mpn6: item.mpn6,
      make7: item.make7,
      mpn7: item.mpn7,
      make8: item.make8,
      mpn8: item.mpn8,
    };
  });

  return {
    session: {
      id: session.id,
      startedAt: session.startTime,
      completedAt: session.endTime,
      status: session.status,
      verificationMode: session.verificationMode ?? "manual",
      panelId: session.panelName,
      shift: session.shiftName,
      customer: session.customerName,
      machine: session.machineName ?? null,
      pcbPartNumber: session.panelName,
      line: session.lineName ?? null,
      bomVersion: bom?.name ?? null,
      operatorName: session.operatorName,
      qaName: session.qaName ?? null,
      supervisorName: session.supervisorName,
      qaVerificationMethod: null,
      durationMinutes,
      // Phase 1.4 — the LEGACY branch, which is the only one that can carry these: the
      // stale-session job promotes rows in `sessions`, and a changeover session never reaches
      // terminal status at all. Null for a human submission, which is every session but the
      // abandoned ones.
      autoSubmittedAt: session.autoSubmittedAt ?? null,
      autoSubmittedMissingCount: session.autoSubmittedMissingCount ?? null,
      // Module 3/6: production figures captured at closure, surfaced in reports.
      totalProductionQuantity: session.totalProductionQuantity ?? null,
      currentCycleTime: session.currentCycleTime ?? null,
      totalOutputUnits: session.totalOutputUnits ?? null,
    },
    summary: {
      sessionId,
      totalBomItems,
      scannedCount: scans.length,
      okCount,
      rejectCount,
      warningCount: 0,
      missingCount,
      completionPercent,
      durationMinutes,
      // Rendered once here so the PDF, the xlsx header and the client badge print the same words.
      // Null — not a zero-count sentence — when a human submitted it.
      autoSubmitNote: session.autoSubmittedAt
        ? autoSubmitLabel(session.autoSubmittedMissingCount)
        : null,
    },
    reportRows,
    // Spec 4.7 — shift segments. Empty when the changeover never changed hands.
    handovers: await loadHandoverSegments(sessionId),
    deviations: await loadReportDeviations(sessionId),
  };
}

// Static routes
router.get("/sessions", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const actor = req.actor!;
    // Module 2.2: operators see only changeovers they own — creator or handover
    // co-owner via changeover_operators (accepted). QA/Supervisor/Admin see
    // everything. The legacy operator_name == actor.name arm was removed: it
    // stored employee_ids and never matched a display name (see
    // requireLegacySessionOwnership).
    const isPrivileged = ["qa", "supervisor", "admin"].includes(actor.role);

    let where = isNull(sessionsTable.deletedAt);
    if (!isPrivileged) {
      const owned = await db
        .select({ sessionId: changeoverOperatorsTable.sessionId })
        .from(changeoverOperatorsTable)
        .where(
          and(
            eq(changeoverOperatorsTable.operatorId, actor.id),
            eq(changeoverOperatorsTable.status, "accepted"),
          ),
        );
      const ownedIds = owned.map((o) => o.sessionId);
      where = and(
        isNull(sessionsTable.deletedAt),
        ownedIds.length > 0 ? inArray(sessionsTable.id, ownedIds) : sql`false`,
      )!;
    }

    // The list endpoint serves dashboards, history tables and pickers. None of
    // them read bomSnapshot (the frozen full-BOM JSON per row — reports fetch
    // it through the detail/report paths), so the list selects explicit
    // columns instead of `*`: payload used to grow by the whole snapshot for
    // every completed changeover.
    const sessions = await db
      .select({
        id: sessionsTable.id,
        bomId: sessionsTable.bomId,
        companyName: sessionsTable.companyName,
        customerName: sessionsTable.customerName,
        panelName: sessionsTable.panelName,
        pcbName: sessionsTable.pcbName,
        supervisorName: sessionsTable.supervisorName,
        operatorName: sessionsTable.operatorName,
        qaName: sessionsTable.qaName,
        engineerName: sessionsTable.engineerName,
        shiftName: sessionsTable.shiftName,
        shiftDate: sessionsTable.shiftDate,
        logoUrl: sessionsTable.logoUrl,
        productionCount: sessionsTable.productionCount,
        verificationMode: sessionsTable.verificationMode,
        status: sessionsTable.status,
        autoSubmittedAt: sessionsTable.autoSubmittedAt,
        autoSubmittedMissingCount: sessionsTable.autoSubmittedMissingCount,
        startTime: sessionsTable.startTime,
        endTime: sessionsTable.endTime,
        splicingSubmittedAt: sessionsTable.splicingSubmittedAt,
        machineName: sessionsTable.machineName,
        lineName: sessionsTable.lineName,
        lineId: sessionsTable.lineId,
        machineId: sessionsTable.machineId,
        programId: sessionsTable.programId,
        splicingQaRequired: sessionsTable.splicingQaRequired,
        splicingQaMode: sessionsTable.splicingQaMode,
        loadingQaRequired: sessionsTable.loadingQaRequired,
        loadingQaMode: sessionsTable.loadingQaMode,
        bomVerificationSkipped: sessionsTable.bomVerificationSkipped,
        bomSkipApproverRole: sessionsTable.bomSkipApproverRole,
        bomSkipApproverName: sessionsTable.bomSkipApproverName,
        bomSkipApprovalAt: sessionsTable.bomSkipApprovalAt,
        bomSkipApprovalRemarks: sessionsTable.bomSkipApprovalRemarks,
        totalProductionQuantity: sessionsTable.totalProductionQuantity,
        currentCycleTime: sessionsTable.currentCycleTime,
        totalOutputUnits: sessionsTable.totalOutputUnits,
        createdAt: sessionsTable.createdAt,
      })
      .from(sessionsTable)
      .where(where)
      .orderBy(sessionsTable.createdAt);

    const bomIds = [...new Set(sessions.map((s) => s.bomId).filter((id): id is number => id !== null))];
    let bomMap = new Map<number, string>();
    if (bomIds.length > 0) {
      // `bomIds` was computed and then ignored — this read every BOM in the table
      // to answer a lookup that only ever asks about the ids already in hand.
      const boms = await db
        .select({ id: bomsTable.id, name: bomsTable.name })
        .from(bomsTable)
        .where(inArray(bomsTable.id, bomIds));
      bomMap = new Map(boms.map((b) => [b.id, b.name]));
    }
    const result = sessions.map((s) => ({
      ...s,
      bomName: s.bomId ? (bomMap.get(s.bomId) ?? "") : "",
    }));
    res.json(result);
  } catch (err) {
    req.log.error({ err }, "Failed to list sessions");
    res.status(500).json({ error: "Failed to list sessions" });
  }
});

router.get("/sessions/latest", requireRole("operator", "qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const actor = req.actor!;
    // Module 2.2: operators only see their own latest changeover (owned via the
    // changeover_operators join); privileged roles see the globally-latest.
    // Mirrors GET /sessions scoping.
    const isPrivileged = ["qa", "supervisor", "admin"].includes(actor.role);
    let where = isNull(sessionsTable.deletedAt);
    if (!isPrivileged) {
      const owned = await db
        .select({ sessionId: changeoverOperatorsTable.sessionId })
        .from(changeoverOperatorsTable)
        .where(
          and(
            eq(changeoverOperatorsTable.operatorId, actor.id),
            eq(changeoverOperatorsTable.status, "accepted"),
          ),
        );
      const ownedIds = owned.map((o) => o.sessionId);
      where = and(
        isNull(sessionsTable.deletedAt),
        ownedIds.length > 0 ? inArray(sessionsTable.id, ownedIds) : sql`false`,
      )!;
    }

    const [latest] = await db
      .select()
      .from(sessionsTable)
      .where(where)
      .orderBy(desc(sessionsTable.startTime), desc(sessionsTable.id))
      .limit(1);

    if (!latest) {
      res.json({ session: null });
      return;
    }

    let bomName = "";
    if (latest.bomId) {
      const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, latest.bomId));
      bomName = bom?.name ?? "";
    }

    res.json({
      session: {
        ...latest,
        startedAt: latest.startTime,
        bomName,
      },
    });
  } catch (err) {
    req.log.error({ err }, "Failed to fetch latest session");
    res.status(500).json({ error: "Failed to fetch latest session" });
  }
});

// Starting a changeover is production's job — the New Session page and this guard
// now agree on supervisor/operator (lib/access.ts). qa/admin could previously call
// this without being able to open the page. Its only caller is NewSession.tsx via
// useCreateSession (generated client, POST /api/sessions).
// Shared 409 body for the single-active-changeover gate — used by the fast
// pre-insert check and by the in-lock re-check below.
function respondBlockingSession(res: Response, blockingSession: BlockingSession) {
  res.status(409).json({
    error: `You already have a changeover in progress (#${blockingSession.id}${
      blockingSession.lineName ? ` on ${blockingSession.lineName}` : ""
    }${
      blockingSession.panelName ? ` — ${blockingSession.panelName}` : ""
    }). Submit its splicing to QA before starting the next one.`,
    blockingSession: {
      id: blockingSession.id,
      status: blockingSession.status,
      lineName: blockingSession.lineName,
      panelName: blockingSession.panelName,
    },
  });
}

router.post("/sessions", requireRole("supervisor", "operator"), async (req: AuthRequest, res) => {
  try {
    const {
      bomId, companyName, customerName, panelName, supervisorName,
      operatorName, qaName, engineerName, shiftName, shiftDate, logoUrl, productionCount,
      machineName, lineName, verificationMode, pcbName, programId,
      bomVerificationSkipped,
    } = req.body;

    // Allow bomId to be 0 (free scan) or a valid BOM ID, but not null/undefined
    if (bomId == null || !companyName || !panelName || !supervisorName || !operatorName || !shiftName || !shiftDate) {
      res.status(400).json({ error: "Missing required fields" });
      return;
    }

    // Module 1.1: line number is required to start a changeover.
    if (!lineName || (typeof lineName === "string" && !lineName.trim())) {
      res.status(400).json({ error: "lineName is required" });
      return;
    }

    // Trial (skip-BOM, data-collection) changeovers: only a supervisor may start
    // one, and no separate approval is required — the supervisor is the authority.
    const skipped = bomVerificationSkipped === true;
    if (skipped && req.actor?.role !== "supervisor") {
      res.status(403).json({ error: "Only a supervisor can start a trial (skip-BOM) changeover" });
      return;
    }

    // Convert bomId = 0 (free scan mode) to null for database storage
    const finalBomId = bomId === 0 ? null : bomId;

    // Revision lifecycle: a locked/held BOM cannot start a new verification session.
    if (finalBomId !== null) {
      const [bom] = await db
        .select({ status: bomsTable.status })
        .from(bomsTable)
        .where(eq(bomsTable.id, finalBomId));
      if (!bom) {
        res.status(404).json({ error: "BOM not found" });
        return;
      }
      if ((bom.status ?? "active") !== "active") {
        res.status(409).json({ error: "This BOM revision is locked or on hold and cannot be used for a new session." });
        return;
      }
    }

    // Single-active-changeover gate, scoped PER LOGIN (replaces the old Module
    // 2.1 "at most 2 active per line" count). A user may run at most one
    // changeover at a time: if they already own a session in a BLOCKING status
    // (active → active_splicing, i.e. before its splicing has been submitted to
    // QA), they cannot start another. The unlock point is splicing_pending_qa —
    // once this user has submitted splicing to QA, the next changeover may begin
    // while QA reviews. Different logins on different lines are independent.
    const creatingActor = req.actor;
    const blockingSession = creatingActor?.id ? await findBlockingSession(creatingActor.id) : null;
    if (blockingSession) {
      respondBlockingSession(res, blockingSession);
      return;
    }

    // Use server timestamp for session creation
    const timestamps = TimestampService.createSessionTimestamps();

    // Verification mode is chosen at creation (New Changeover screen). AUTO_LEGACY
    // pre-loads feeders in BOM order so the operator scans only MPN + lot; it still
    // validates strictly like AUTO on the server. Anything unknown falls back to AUTO.
    const normalizedMode = String(verificationMode ?? "AUTO").trim().toUpperCase();
    const finalVerificationMode = ["AUTO", "AUTO_LEGACY"].includes(normalizedMode)
      ? normalizedMode
      : "AUTO";

    // The operator of a changeover is always the login who started it. Store the
    // person's REAL name (users.name), not the login/employee id that the client
    // auth context puts in user.name — otherwise the report's Approvals & Sign-off
    // shows a username ("4849"/"engineer1") instead of "Suraj Gurav". Supervisor
    // and QA keep whatever engineer name was chosen from the Approvers roster.
    let storedOperatorName = operatorName;
    if (creatingActor?.id) {
      const [opUser] = await db
        .select({ name: usersTable.name })
        .from(usersTable)
        .where(eq(usersTable.id, creatingActor.id));
      if (opUser?.name && opUser.name.trim()) storedOperatorName = opUser.name.trim();
    }

    // ── Line → Machine chain ─────────────────────────────────────────────────────
    // The line and machine pickers have always been advisory: the API accepted any string,
    // so nothing stopped a machine being paired with a line it does not belong to. This is
    // where the chain becomes a rule. Both names are resolved against their rosters, and
    // when BOTH resolve and the machine is mapped to a different line, the changeover is
    // refused.
    //
    // Free text resolves to nothing and is accepted exactly as before — that covers "Other"
    // in the picker and every session created before this existed, which is what keeps
    // historical and un-migrated flows working. A machine with no line mapping at all is
    // also allowed: it is unassigned, not misassigned.
    const [lineRow] = lineName
      ? await db
          .select({ id: approversTable.id, name: approversTable.name })
          .from(approversTable)
          .where(and(eq(approversTable.category, "line"), eq(approversTable.name, String(lineName).trim())))
      : [];
    const [machineRow] = machineName
      ? await db
          .select({ id: masterListsTable.id, value: masterListsTable.value })
          .from(masterListsTable)
          .where(and(eq(masterListsTable.category, "machine"), eq(masterListsTable.value, String(machineName).trim())))
      : [];

    if (lineRow && machineRow) {
      const [mapped] = await db
        .select({ lineId: lineMachinesTable.lineId })
        .from(lineMachinesTable)
        .where(eq(lineMachinesTable.machineId, machineRow.id));
      // `!mapped` is refused as well as a mismatch: a machine on no line's roster used to be
      // accepted here, which let a changeover run on a pairing that means nothing. This is the
      // same rule validateLineMachine applies when tagging a BOM (routes/bom.ts), kept
      // deliberately identical so a BOM can never carry a pairing a changeover would refuse.
      if (!mapped || mapped.lineId !== lineRow.id) {
        res.status(409).json({
          error: `Machine "${machineRow.value}" is not configured on line ${lineRow.name} — pick a machine belonging to that line.`,
        });
        return;
      }
    }

    // A tagged-BOM guard used to sit here: it refused (409) a session whose line or machine
    // disagreed with the tagged BOM it named. It was removed deliberately — step 3 now filters
    // the BOM list by the selected line, and a BOM/machine mismatch is allowed through. The
    // line ↔ machine roster check above is a different rule and still applies.

    // The program must be one of that machine's programs. This is the last link in
    // line → machine → program: the picker is already filtered, but the API is what makes
    // "a program from another machine/line" impossible rather than merely inconvenient.
    let programRow: { id: string; programName: string; machineId: number | null } | undefined;
    if (programId && machineRow) {
      const [found] = await db
        .select({ id: programsTable.id, programName: programsTable.programName, machineId: programsTable.machineId })
        .from(programsTable)
        .where(and(eq(programsTable.id, String(programId)), isNull(programsTable.deletedAt)));
      if (!found) {
        res.status(400).json({ error: "Unknown program" });
        return;
      }
      if (found.machineId !== machineRow.id) {
        res.status(409).json({
          error: `Program "${found.programName}" does not belong to machine "${machineRow.value}".`,
        });
        return;
      }
      programRow = found;
    }

    // Snapshot the BOM now, so editing it later cannot rewrite THIS changeover's report. Captured
    // with the same query the report uses as its live fallback, so a session read from its
    // snapshot and one read from the live BOM produce identical rows. Free-scan sessions have no
    // BOM — null, which the report already handles.
    const bomSnapshot =
      finalBomId === null
        ? null
        : await db
            .select()
            .from(bomItemsTable)
            .where(
              and(
                eq(bomItemsTable.bomId, finalBomId),
                isNull(bomItemsTable.deletedAt),
                sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
              ),
            );

    const createResult = await db.transaction(
      async (tx): Promise<{ session: typeof sessionsTable.$inferSelect } | { conflict: BlockingSession }> => {
        if (creatingActor?.id) {
          // The early findBlockingSession above is check-then-insert, so two
          // rapid creates could both pass it. Serialize per login with a
          // transaction-scoped advisory lock and re-check inside the lock;
          // the lock releases when this transaction commits.
          await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${creatingActor.id})::bigint)`);
          const conflict = await findBlockingSession(creatingActor.id, tx);
          if (conflict) return { conflict };
        }

        const [created] = await tx
          .insert(sessionsTable)
          .values({
            bomId: finalBomId, companyName, customerName, panelName, supervisorName,
            bomSnapshot,
            // Free-scan sessions (no BOM) carry a manually-entered PCB name; BOM
            // sessions leave it null and derive the name from the BOM.
            pcbName: finalBomId === null && typeof pcbName === "string" && pcbName.trim() ? pcbName.trim() : null,
            operatorName: storedOperatorName, qaName, engineerName: engineerName ?? null, shiftName, shiftDate, logoUrl,
            productionCount: productionCount ?? 0,
            machineName: machineName ?? null,
            lineName: lineName ?? null,
            // Resolved above; null when the value was free text or not in the roster.
            lineId: lineRow?.id ?? null,
            machineId: machineRow?.id ?? null,
            programId: programRow?.id ?? null,
            verificationMode: finalVerificationMode,
            bomVerificationSkipped: skipped,
            // Trial sessions are supervisor-authorized at creation; the creating
            // supervisor is recorded as the authority (no separate approval step).
            bomSkipApproverRole: skipped ? "supervisor" : null,
            bomSkipApproverName: skipped ? (req.actor?.name ?? null) : null,
            bomSkipApprovalAt: skipped ? timestamps.createdAt : null,
            bomSkipApprovalRemarks: null,
            status: "active",
            startTime: timestamps.startTime,
            createdAt: timestamps.createdAt,
          })
          .returning();

        // Module 2.2: record the creator as an owner so operator-level access
        // filtering (and later handover co-ownership) can join on this table.
        if (creatingActor?.id) {
          await tx
            .insert(changeoverOperatorsTable)
            .values({ sessionId: created.id, operatorId: creatingActor.id, role: "creator" })
            .onConflictDoNothing();
        }

        return { session: created };
      },
    );

    if ("conflict" in createResult) {
      respondBlockingSession(res, createResult.conflict);
      return;
    }
    const session = createResult.session;

    let bomName = "";
    if (finalBomId !== null) {
      const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, finalBomId));
      bomName = bom?.name ?? "";
    }

    // Module 9.2: audit the changeover creation. When BOM verification was
    // skipped, record a separate bom_skip_approved event carrying the approver.
    const actor = req.actor;
    if (actor?.id) {
      await auditDomainEvent({
        entityType: "session",
        entityId: String(session.id),
        action: "changeover_created",
        changedBy: actor.id,
        actorRole: actor.role,
        newValue: JSON.stringify({ id: session.id, lineName: session.lineName, bomId: finalBomId, bomName, verificationMode: finalVerificationMode }),
        description: `Changeover #${session.id} created on line ${session.lineName ?? "?"} by ${actor.name}`,
      });
      if (skipped) {
        await auditDomainEvent({
          entityType: "session",
          entityId: String(session.id),
          action: "bom_skip_approved",
          changedBy: actor.id,
          actorRole: actor.role,
          newValue: JSON.stringify({
            approverRole: session.bomSkipApproverRole,
            approverName: session.bomSkipApproverName,
            remarks: session.bomSkipApprovalRemarks,
          }),
          description: `Trial (skip-BOM) changeover #${session.id} started by ${session.bomSkipApproverName} (supervisor) for data collection`,
        });
      }
    }

    res.status(201).json({ ...session, bomName });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to create session" });
  }
});

// Module 4: shift handover on the live changeover. The recipient operator is
// added as a co-owner (role "handover") in changeover_operators so both the
// original operator and the recipient retain access (Module 2.2 access
// filtering joins on this table). Any owner-operator or a supervisor/qa/admin
// may initiate. This is the end-to-end transfer for the sessionsTable flow.
router.post("/sessions/:sessionId/handover", requireAuth, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId)) {
      res.status(400).json({ error: "Invalid session id" });
      return;
    }
    const toOperatorId = String(req.body?.toOperatorId ?? "").trim();
    const toSupervisorId = String(req.body?.toSupervisorId ?? "").trim();
    const notes = String(req.body?.notes ?? "").trim();
    const actor = req.actor!;

    if (!toOperatorId) {
      res.status(400).json({ error: "toOperatorId is required" });
      return;
    }

    // The outgoing operator records what THEIR shift produced, as the changeover leaves them.
    // Required, and refused with a readable 400 rather than by a NOT NULL column: a column
    // constraint would reject the statement, and the route could not tell that apart from any
    // other database failure to explain it. Blank and null are both "not answered" — Number('')
    // is 0, which would otherwise sail through as a legitimate zero.
    const rawProductionQty = req.body?.productionQty;
    const productionQty =
      rawProductionQty === undefined || rawProductionQty === null || rawProductionQty === ""
        ? NaN
        : Number(rawProductionQty);
    if (!Number.isInteger(productionQty) || productionQty < 0) {
      res.status(400).json({
        error:
          "productionQty is required — enter the quantity this shift produced before handing the changeover over.",
      });
      return;
    }

    const [session] = await db
      .select({ id: sessionsTable.id, status: sessionsTable.status })
      .from(sessionsTable)
      .where(and(eq(sessionsTable.id, sessionId), isNull(sessionsTable.deletedAt)));
    if (!session) {
      res.status(404).json({ error: "Changeover not found" });
      return;
    }
    if (TERMINAL_STATUSES.includes(session.status as (typeof TERMINAL_STATUSES)[number])) {
      res.status(409).json({ error: "Cannot hand over a closed changeover" });
      return;
    }

    // Authz: an ACCEPTED OWNER only — privilege is not enough.
    //
    // actor.id is what gets written as changeover_operators.from_operator_id, and the guards
    // read that column as "the operator being relieved": it is what makes the giver read-only
    // and what releases them from the single-active block. Letting a supervisor initiate on an
    // operator's behalf therefore named the wrong person — the operator kept write access to a
    // changeover someone else was now running (two people recording work against one session),
    // the supervisor was wrongly locked out of a session they never ran, and the accept
    // notification went to the supervisor instead of to whoever lost the changeover.
    //
    // Supervisors can still RECEIVE a handover (the optional toSupervisorId recipient below);
    // they just cannot start one on someone else's behalf.
    const [owner] = await db
      .select({ id: changeoverOperatorsTable.id })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, sessionId),
          eq(changeoverOperatorsTable.operatorId, actor.id),
          eq(changeoverOperatorsTable.status, "accepted"),
        ),
      );
    if (!owner) {
      res.status(403).json({
        error:
          "Only the operator running this changeover can hand it over. A supervisor can be named as the handover recipient instead.",
      });
      return;
    }

    // Resolve recipient(s). The incoming operator is required; a supervisor is
    // optional. Both become co-owners so the handover is visible immediately.
    const recipientIds = [toOperatorId, toSupervisorId].filter(Boolean);
    const recipients = await db
      .select({ id: usersTable.id, name: usersTable.name, role: usersTable.role, isActive: usersTable.is_active })
      .from(usersTable)
      .where(inArray(usersTable.id, recipientIds));
    const toOperator = recipients.find((r) => r.id === toOperatorId);
    if (!toOperator) {
      res.status(404).json({ error: "Incoming operator not found" });
      return;
    }
    // The picker offers active operators only, but the route is the trust boundary. A
    // deactivated account cannot log in to accept, and there is no withdraw route — the giver
    // would stay read-only forever. The optional supervisor recipient is a separate field.
    if (!toOperator.isActive || toOperator.role !== "operator") {
      res.status(400).json({ error: "The incoming operator must be an active operator account." });
      return;
    }

    // Module 4: the incoming operator is added as a PENDING co-owner and gains
    // access only once they Accept (status→'accepted'). An optional supervisor
    // recipient is added directly as 'accepted' (supervisors are privileged and
    // bypass the ownership filters anyway). onConflictDoUpdate re-arms a fresh
    // pending handover if the same operator was previously handed this session
    // and rejected it.
    //
    // Exception — handing to someone who ALREADY owns the changeover, typically
    // handing it back to the creator: that unconditional write used to rewrite their
    // creator/'accepted' row to handover/'pending'. That stripped their read access
    // (ownership only honours 'accepted') until they accepted, and destroyed the
    // creator role permanently. Leave such a row's role and status alone and record
    // only who it came from: they could already work the changeover, so there is
    // nothing to accept — while from_operator_id is what makes the giver read-only
    // (outgoingHandover) and releases them from the single-active guard.
    const [existingRecipient] = await db
      .select({ id: changeoverOperatorsTable.id, status: changeoverOperatorsTable.status })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, sessionId),
          eq(changeoverOperatorsTable.operatorId, toOperatorId),
        ),
      );

    if (existingRecipient?.status === "accepted") {
      // Two writes that must agree, so they go together. Without the second one the session
      // kept reporting whoever gave it away: A → B (B accepts, operator_name = B), then B hands
      // back to A — A already had an accepted row, so this branch ran and updated only A's row,
      // leaving the report's Operator field naming B while A was the one running it. The accept
      // handler updates operator_name to the ACCEPTING operator; this is the same rule for the
      // hand-back case, which never goes through accept.
      await db.transaction(async (tx) => {
        await tx
          .update(changeoverOperatorsTable)
          .set({ fromOperatorId: actor.id, notes: notes || null, productionQty })
          .where(eq(changeoverOperatorsTable.id, existingRecipient.id));

        await tx
          .update(sessionsTable)
          .set({ operatorName: toOperator.name })
          .where(eq(sessionsTable.id, sessionId));
      });
    } else {
      await db
        .insert(changeoverOperatorsTable)
        .values({
          sessionId,
          operatorId: toOperatorId,
          role: "handover",
          status: "pending",
          fromOperatorId: actor.id,
          notes: notes || null,
          productionQty,
          acceptedAt: null,
        })
        .onConflictDoUpdate({
          target: [changeoverOperatorsTable.sessionId, changeoverOperatorsTable.operatorId],
          set: { role: "handover", status: "pending", fromOperatorId: actor.id, notes: notes || null, productionQty, acceptedAt: null },
        });
    }
    if (toSupervisorId) {
      await db
        .insert(changeoverOperatorsTable)
        .values({ sessionId, operatorId: toSupervisorId, role: "handover", status: "accepted" })
        .onConflictDoNothing();
    }

    await auditDomainEvent({
      entityType: "session",
      entityId: String(sessionId),
      action: "handover_added",
      changedBy: actor.id,
      newValue: JSON.stringify({ sessionId, toOperatorId, toSupervisorId: toSupervisorId || null, notes: notes || null }),
      description: `Handover of changeover #${sessionId} to ${toOperator.name ?? toOperatorId} by ${actor.name}`,
    });

    await pushNotification({
      type: "info",
      message: `Changeover #${sessionId} handed over to ${toOperator.name ?? "operator"}`,
      detail: notes || undefined,
      entityId: String(sessionId),
      createdBy: actor.id,
      eventClass: "handover",
      targetUserId: String(toOperatorId),
      relatedEntityType: "session",
      relatedEntityId: String(sessionId),
      createdByUserId: actor.id,
    });

    // Supervisors see handovers too — a changeover changing hands mid-shift is an
    // operational event they are accountable for, and the recipient's acceptance is not
    // guaranteed to happen quickly.
    await pushNotification({
      type: "info",
      message: `Changeover #${sessionId} handed over to ${toOperator.name ?? "operator"}`,
      detail: `From ${actor.name}${notes ? ` — ${notes}` : ""}`,
      entityId: String(sessionId),
      createdBy: actor.id,
      eventClass: "handover",
      targetRole: "supervisor",
      relatedEntityType: "session",
      relatedEntityId: String(sessionId),
      createdByUserId: actor.id,
    });

    res.status(201).json({ success: true, sessionId, toOperatorId, toSupervisorId: toSupervisorId || null });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to initiate handover" });
  }
});

// Deleted sessions route (must be before parametric routes to avoid :sessionId shadowing)
router.get("/sessions/deleted", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const deleted = await db
      .select()
      .from(sessionsTable)
      .where(isNotNull(sessionsTable.deletedAt))
      .orderBy(desc(sessionsTable.deletedAt));

    return res.json(deleted);
  } catch (err) {
    req.log.error(err);
    return res.status(500).json({ error: "Failed to fetch deleted sessions" });
  }
});

// Trash bin routes (must be before parametric routes to avoid :sessionId shadowing)
router.get("/sessions/trash/all", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const deletedSessions = await db
      .select()
      .from(sessionsTable)
      .where((sess) => sql`${sess.deletedAt} IS NOT NULL`)
      .orderBy(sessionsTable.deletedAt);

    const bomIds = [...new Set(deletedSessions.map((s) => s.bomId).filter(Boolean))];
    let bomMap = new Map<number, string>();
    if (bomIds.length > 0) {
      const boms = await db.select().from(bomsTable);
      bomMap = new Map(boms.map((b) => [b.id, b.name]));
    }

    const result = deletedSessions.map((s) => ({
      ...s,
      bomName: bomMap.get(s.bomId ?? 0) ?? "",
    }));
    res.json(result);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list deleted sessions" });
  }
});

router.patch("/sessions/:sessionId/recover", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);

    // Check if session exists and is deleted
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    if (!session.deletedAt) {
      res.status(400).json({ error: "Session is not deleted" });
      return;
    }

    // Restore: set deletedAt to null
    const [restored] = await db
      .update(sessionsTable)
      .set({ deletedAt: null })
      .where(eq(sessionsTable.id, sessionId))
      .returning();

    let bomName = "";
    if (restored && restored.bomId) {
      const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, restored.bomId));
      bomName = bom?.name ?? "";
    }
    res.json({ ...restored, bomName });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to recover session" });
  }
});

// Catch `/active` before it falls through to parametric `:sessionId` (NaN → 500)
router.get("/sessions/active", requireAuth, async (_req: AuthRequest, res) => {
  res.json({ session: null });
});

// Parametric routes
router.get("/sessions/:sessionId", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Module 2.2: operators may only open changeovers they own (join-table
    // membership). Privileged roles bypass. (requireLegacySessionOwnership above
    // already enforces this; the check is repeated because this route fetches
    // extra data and audits the denial.)
    const actor = req.actor!;
    if (!["qa", "supervisor", "admin"].includes(actor.role)) {
      const [membership] = await db
        .select({ id: changeoverOperatorsTable.id })
        .from(changeoverOperatorsTable)
        .where(
          and(
            eq(changeoverOperatorsTable.sessionId, sessionId),
            eq(changeoverOperatorsTable.operatorId, actor.id),
            eq(changeoverOperatorsTable.status, "accepted"),
          ),
        );
      if (!membership) {
        await auditLog({
          event: "UNAUTHORIZED_ACCESS",
          operatorId: actor.id,
          sessionId: String(sessionId),
          ip: req.ip,
          detail: `Operator ${actor.name} denied access to changeover #${sessionId} (not an owner)`,
        });
        res.status(403).json({ error: "You do not have access to this changeover" });
        return;
      }
    }

    const scans = await db.select().from(scanRecordsTable).where(eq(scanRecordsTable.sessionId, sessionId)).orderBy(scanRecordsTable.scannedAt);
    
    // Only query BOM if not in free scan mode (bomId is not NULL)
    let bomName = "";
    let bomItemCount = 0;
    if (session.bomId !== null) {
      const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, session.bomId));
      bomName = bom?.name ?? "";
      
      // DISTINCT feeders, not raw item rows. The client uses this as its progress
      // denominator and scans are keyed per feeder, so a BOM with a duplicated
      // feeder_number would otherwise make 100% unreachable — and it would disagree
      // with the pending_qa auto-transition below and with getSessionProgress,
      // which both count distinct. Same expression as verificationService.ts:305.
      const [{ count: itemCount }] = await db
        .select({ count: sql<number>`count(distinct ${bomItemsTable.feederNumber})` })
        .from(bomItemsTable)
        .where(and(eq(bomItemsTable.bomId, session.bomId), isNull(bomItemsTable.deletedAt)));
      bomItemCount = Number(itemCount ?? 0);
    }
    
    // If the caller has handed this changeover over, say so: the write routes are read-only
    // for them now (blockIfHandedOver), and the UI should explain that instead of letting
    // them scan into a 409.
    const handoverGivenAway = await outgoingHandover(sessionId, actor.id);

    res.json({ ...session, bomName, bomItemCount, scans, handoverGivenAway });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get session" });
  }
});

router.get("/sessions/:sessionId/scans", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const [session] = await db
      .select({ id: sessionsTable.id, bomId: sessionsTable.bomId })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId));

    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    const scans = await db
      .select({
        id: scanRecordsTable.id,
        feederNumber: scanRecordsTable.feederNumber,
        scannedValue: scanRecordsTable.spoolBarcode,
        internalIdScanned: scanRecordsTable.internalIdScanned,
        scannedMpn: scanRecordsTable.scannedMpn,
        matchedField: scanRecordsTable.validationResult,
        matchedMake: scanRecordsTable.description,
        lotCode: scanRecordsTable.lotNumber,
        status: scanRecordsTable.status,
        verificationMode: scanRecordsTable.verificationMode,
        scannedAt: scanRecordsTable.scannedAt,
        refDes: bomItemsTable.referenceLocation,
        componentDesc: bomItemsTable.description,
        packageSize: bomItemsTable.packageDescription,
        internalPartNumber: bomItemsTable.internalPartNumber,
        mpn1: bomItemsTable.mpn1,
        make1: bomItemsTable.make1,
        mpn2: bomItemsTable.mpn2,
        make2: bomItemsTable.make2,
        mpn3: bomItemsTable.mpn3,
        make3: bomItemsTable.make3,
        mpn4: bomItemsTable.mpn4,
        make4: bomItemsTable.make4,
        mpn5: bomItemsTable.mpn5,
        make5: bomItemsTable.make5,
        mpn6: bomItemsTable.mpn6,
        make6: bomItemsTable.make6,
        mpn7: bomItemsTable.mpn7,
        make7: bomItemsTable.make7,
        mpn8: bomItemsTable.mpn8,
        make8: bomItemsTable.make8,
      })
      .from(scanRecordsTable)
      .leftJoin(
        bomItemsTable,
        session.bomId === null
          ? sql`1 = 0`
          // Both sides normalised: a scan recorded as "FL-32" must still join to the BOM item
          // now written "FL32", or the detail view shows the scan with no BOM row beside it.
          : and(
              eq(sqlFeederExpr(bomItemsTable.feederNumber), sqlFeederExpr(scanRecordsTable.feederNumber)),
              eq(bomItemsTable.bomId, session.bomId),
              isNull(bomItemsTable.deletedAt),
              sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
            ),
      )
      .where(eq(scanRecordsTable.sessionId, sessionId))
      .orderBy(desc(scanRecordsTable.scannedAt));

    res.json({
      sessionId,
      scans: scans.map((row) => ({
        id: row.id,
        feederNumber: row.feederNumber,
        scannedValue: row.scannedValue ?? row.internalIdScanned ?? row.scannedMpn ?? "—",
        matchedField: row.matchedField,
        matchedMake: row.matchedMake,
        lotCode: row.lotCode,
        status: row.status,
        verificationMode: row.verificationMode,
        scannedAt: new Date(row.scannedAt).toISOString(),
        bom: {
          refDes: row.refDes ?? null,
          componentDesc: row.componentDesc ?? null,
          packageSize: row.packageSize ?? null,
          internalPartNumber: row.internalPartNumber ?? null,
          expectedMpns: [row.internalPartNumber, row.mpn1, row.mpn2, row.mpn3, row.mpn4, row.mpn5, row.mpn6, row.mpn7, row.mpn8].filter(
            (value): value is string => Boolean(value && value.trim()),
          ),
          makes: [row.make1, row.make2, row.make3, row.make4, row.make5, row.make6, row.make7, row.make8].filter(
            (value): value is string => Boolean(value && value.trim()),
          ),
        },
      })),
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list session scans" });
  }
});

router.patch("/sessions/:sessionId", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const { endTime, productionCount, status, logoUrl, verificationMode, totalProductionQuantity, currentCycleTime } = req.body;

    // Reject any status outside the known changeover lifecycle so garbage
    // strings can't be written straight to the column.
    const ALLOWED_STATUSES = new Set([
      "active", "pending_qa", "qa_in_review", "qa_confirmed",
      "active_splicing", "splicing_pending_qa", "completed", "cancelled", "incomplete",
    ]);
    if (status !== undefined && !ALLOWED_STATUSES.has(String(status))) {
      res.status(400).json({ error: "Invalid status" });
      return;
    }

    // QA 200% splicing gate (commit 674c76f): a changeover that has any splices
    // must be closed by QA via POST /verification/qa-queue/:id/complete (which
    // enforces every splice is verified), never by a direct status→completed
    // PATCH. Without this an operator could PATCH {status:"completed"} and skip
    // the 200% reverification. No-splice changeovers still close directly here
    // (the intended path). Splices are keyed by the SMT changeover id derived
    // from the session's start date + numeric id — the same derivation the QA
    // close path uses to count them.
    if (status === "completed") {
      const [current] = await db
        .select({
          status: sessionsTable.status,
          startTime: sessionsTable.startTime,
          // The loading gate below reads these; the projection was two fields wide
          // before it existed.
          bomId: sessionsTable.bomId,
          bomSnapshot: sessionsTable.bomSnapshot,
          bomVerificationSkipped: sessionsTable.bomVerificationSkipped,
          bomSkipApprovalAt: sessionsTable.bomSkipApprovalAt,
        })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId));
      if (!current) {
        res.status(404).json({ error: "Session not found" });
        return;
      }
      if (current.status !== "completed") {
        const changeoverId = formatSmtSessionId(current.startTime, sessionId);
        const [spliceRow] = await db
          .select({ n: count() })
          .from(spliceRecordsTable)
          .where(eq(spliceRecordsTable.changeoverId, changeoverId));
        if (Number(spliceRow?.n ?? 0) > 0) {
          res.status(409).json({
            error: "Changeover has splices; close it through QA 200% splicing verification, not a direct status update.",
            status: current.status,
          });
          return;
        }

        // FIFO close: an earlier changeover must be fully verified (completed /
        // cancelled / incomplete) before this one may be closed directly.
        const earlierUnfinished = await findEarlierUnfinished(sessionId);
        if (earlierUnfinished) {
          res.status(409).json({
            error: `Changeover #${earlierUnfinished.id} must be completed by QA before changeover #${sessionId} can be closed.`,
            earlierUnfinished: {
              id: earlierUnfinished.id,
              status: earlierUnfinished.status,
            },
          });
          return;
        }

        // Deviations gate closure: using a non-BOM component is allowed, closing the
        // changeover while that use is still unapproved is not.
        const pendingDeviations = await countPendingDeviations(sessionId);
        if (pendingDeviations > 0) {
          res.status(409).json({
            error: `This changeover has ${pendingDeviations} deviation${pendingDeviations === 1 ? "" : "s"} awaiting QA approval and cannot be closed yet.`,
            pendingDeviations,
          });
          return;
        }

        // Loading gate: a changeover whose BOM still has unverified feeders has not
        // finished loading, so it must not be recorded as finished — otherwise the
        // report freezes a missing count as though the operator had completed it.
        // This is the server half of the END interlock on the loading screen; a
        // disabled button is bypassable by PATCHing the status directly, the same
        // "the UI hides it, the API still serves it" gap closed for the trash bin.
        //
        // Counted by FEEDER, not BOM row, matching both the screen's interlock and
        // the report's own `missingCount` below.
        //
        // Two exemptions. Free Scan Mode has no BOM (bomId null), so there is
        // nothing that can be missing. And an APPROVED BOM-verification skip is
        // exempt by design: Module 1 exists so a QA officer or supervisor can
        // authorise proceeding without full verification, and this gate must not
        // override its own escape hatch.
        const bomSkipApproved =
          current.bomVerificationSkipped === true && current.bomSkipApprovalAt != null;
        if (current.bomId != null && !bomSkipApproved) {
          const closingBomItems = await sessionBomItems(current);
          if (closingBomItems.length > 0) {
            const verifiedFeederNumbers = new Set(
              (
                await db
                  .select({ feederNumber: scanRecordsTable.feederNumber })
                  .from(scanRecordsTable)
                  .where(
                    and(
                      eq(scanRecordsTable.sessionId, sessionId),
                      eq(scanRecordsTable.status, "ok"),
                    ),
                  )
              ).map((s) => normalizeFeederNumber(s.feederNumber)),
            );
            const unverifiedFeederCount = closingBomItems.filter(
              (item: { feederNumber?: string | null }) =>
                !verifiedFeederNumbers.has(normalizeFeederNumber(item.feederNumber)),
            ).length;
            if (unverifiedFeederCount > 0) {
              res.status(409).json({
                error: `This changeover has ${unverifiedFeederCount} feeder${unverifiedFeederCount === 1 ? "" : "s"} not yet verified and cannot be closed.`,
                missingCount: unverifiedFeederCount,
              });
              return;
            }
          }
        }
      }
    }

    const updates: Record<string, unknown> = {};
    if (endTime !== undefined) updates.endTime = new Date(endTime);
    if (productionCount !== undefined) updates.productionCount = productionCount;
    if (status !== undefined) updates.status = status;

    // Freeze the BOM on THIS close path too.
    //
    // WHY THIS WAS MISSING. `280b2f1` ("freeze the BOM at close") added the call to the two terminal
    // transitions — the splicing auto-approve below and QA `complete` in verification.ts — but not to
    // this one. PATCH is not a corner case: its own guard above calls it "the intended path" for a
    // changeover with no splices, and the QA-only 200% gate only diverts sessions that HAVE splices.
    //
    // The consequence was the exact defect the snapshot exists to prevent. `sessionBomItems` returns
    // the snapshot once a session is `completed`, so a session closed here kept reading its
    // CREATION-time BOM: correct a feeder mid-changeover, scan the corrected one, close via PATCH,
    // and the finished report shows the original feeder missing and the corrected one present — the
    // summary disagreeing with the verification the server had just accepted.
    //
    // Written in the SAME update as the status change, so a session cannot become completed without
    // its snapshot.
    //
    // `length > 0` IS LOAD-BEARING, not defensive padding. `freezeBomSnapshot` returns `undefined`
    // for a session with no BOM but an EMPTY ARRAY for a BOM with no live items — and `[]` is
    // truthy. Storing it would give `bomSnapshot = []`, which `sessionBomItems` then returns in
    // preference to the live BOM, so the report would read an empty BOM instead of falling back.
    // Caught by operator-scope.test.ts, whose session has a BOM id and no items.
    if (updates.status === "completed" || updates.status === "incomplete") {
      const frozenBom = await freezeBomSnapshot(sessionId);
      if (frozenBom && frozenBom.length > 0) updates.bomSnapshot = frozenBom;
    }
    // `incomplete` is terminal, so it needs an end time even when the caller did not supply one —
    // otherwise the row keeps reading as in-flight to any code that filters on end_time.
    if (updates.status === "incomplete" && updates.endTime === undefined) {
      updates.endTime = new Date();
    }
    if (logoUrl !== undefined) updates.logoUrl = logoUrl;
    if (verificationMode !== undefined) {
      const normalizedMode = String(verificationMode).trim().toUpperCase();
      if (!['AUTO', 'AUTO_LEGACY'].includes(normalizedMode)) {
        res.status(400).json({ error: "verificationMode must be 'AUTO' or 'AUTO_LEGACY'" });
        return;
      }
      updates.verificationMode = normalizedMode;
    }

    // Module 3: at closure the operator supplies production quantity + cycle time.
    // total_output_units = total_production_quantity * bom.cavity_count (server-computed).
    if (totalProductionQuantity !== undefined) {
      const qty = Number(totalProductionQuantity);
      if (!Number.isInteger(qty) || qty < 0) {
        res.status(400).json({ error: "totalProductionQuantity must be a non-negative integer" });
        return;
      }
      updates.totalProductionQuantity = qty;

      const [current] = await db
        .select({ bomId: sessionsTable.bomId })
        .from(sessionsTable)
        .where(eq(sessionsTable.id, sessionId));
      let cavityCount = 1;
      if (current?.bomId != null) {
        const [bom] = await db
          .select({ cavityCount: bomsTable.cavityCount })
          .from(bomsTable)
          .where(eq(bomsTable.id, current.bomId));
        cavityCount = bom?.cavityCount ?? 1;
      }
      updates.totalOutputUnits = qty * cavityCount;
    }
    if (currentCycleTime !== undefined) {
      const cycle = Number(currentCycleTime);
      if (!Number.isFinite(cycle) || cycle < 0) {
        res.status(400).json({ error: "currentCycleTime must be a non-negative number" });
        return;
      }
      updates.currentCycleTime = cycle;
    }

    const updated = await db
      .update(sessionsTable)
      .set(updates)
      .where(eq(sessionsTable.id, sessionId))
      .returning();

    if (!updated || updated.length === 0) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    const session = updated[0];
    let bomName = "";
    if (session.bomId) {
      const [bom] = await db.select().from(bomsTable).where(eq(bomsTable.id, session.bomId));
      bomName = bom?.name ?? "";
    }

    // Module 9.2: audit changeover closure when this update completes it.
    const actor = req.actor;
    if (actor?.id && status === "incomplete") {
      await auditDomainEvent({
        entityType: "session",
        entityId: String(sessionId),
        action: "session_marked_incomplete",
        changedBy: actor.id,
        actorRole: actor.role,
        newValue: JSON.stringify({ sessionId, status: "incomplete", markedBy: actor.id }),
        description: `Session #${sessionId} marked as incomplete by ${actor.name}`,
      });
    }
    if (actor?.id && status === "completed") {
      await auditDomainEvent({
        entityType: "session",
        entityId: String(sessionId),
        action: "changeover_closed",
        changedBy: actor.id,
        actorRole: actor.role,
        newValue: JSON.stringify({
          status: session.status,
          totalProductionQuantity: session.totalProductionQuantity ?? null,
          totalOutputUnits: session.totalOutputUnits ?? null,
        }),
        description: `Changeover #${sessionId} closed by ${actor.name} (output units: ${session.totalOutputUnits ?? "n/a"})`,
      });
    }

    res.json({ ...session, bomName });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to update session" });
  }
});

router.patch("/sessions/:sessionId/mode", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const mode = String(req.body?.mode ?? req.body?.verificationMode ?? "").trim().toUpperCase();

    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    if (!['AUTO', 'AUTO_LEGACY'].includes(mode)) {
      res.status(400).json({ error: "mode must be 'AUTO' or 'AUTO_LEGACY'" });
      return;
    }

    const [updated] = await db
      .update(sessionsTable)
      .set({ verificationMode: mode })
      .where(eq(sessionsTable.id, sessionId))
      .returning();

    if (!updated) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    res.json({ sessionId, mode, session: updated });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to update verification mode" });
  }
});

// Operator explicitly submits a completed loading verification for QA quality
// confirmation. Idempotent: moves an active session to pending_qa (or leaves an
// already-pending one unchanged) and fires a cross-dashboard notification so QA
/**
 * Completion as a percentage of BOM rows RESOLVED, derived from `missingCount` rather than from a
 * separate count of ok scans.
 *
 * The old formula was `okScans / bomRows`, which mixed two different units: a scan is per FEEDER,
 * and one feeder can cover several BOM rows. Scanning all 7 feeders of a 10-row BOM yielded
 * "70% complete" alongside "missing: 0" on the same report — two numbers that contradicted each
 * other. Deriving from missingCount makes them consistent by construction.
 */
function completionPercentFrom(totalBomItems: number, missingCount: number): number {
  if (totalBomItems <= 0) return 0;
  return Math.round(((totalBomItems - missingCount) / totalBomItems) * 100);
}

/**
 * Loading is complete — decide where the changeover goes, and record how the gate was satisfied.
 *
 * With the loading 200% gate ON (the default) this is the `pending_qa` transition it has always
 * been. With it OFF the load auto-confirms straight to `qa_confirmed` — which is also the status
 * that unlocks Splicing — and the session records loading_qa_mode='auto', so a report can never
 * mistake an auto-confirmed load for one a QA officer signed off.
 *
 * Mirrors the splicing gate's auto-approve (SPLICING_QA_AUTO_APPROVED) so the two behave
 * identically. Called from EVERY path that completes loading: the explicit submit-qa route and
 * both automatic after-scan transitions.
 */
// Exported so the stale-session job can reuse this exact transition rather than
// reimplement it — the point of the auto-submit is that it is indistinguishable
// from the operator pressing END, which is only true if it is the same code.
export async function completeLoadingStage(
  sessionId: number,
  session: { panelName?: string | null; operatorName?: string | null },
  actor: { id?: string; name?: string } | undefined,
  ip: string | undefined,
  // Phase 1.4. Present ONLY when the stale-session job is promoting an abandoned changeover. Its
  // presence is what makes the row an auto-submission, and `missingCount` is frozen here as a
  // historical fact — QA working the queue afterwards must not be able to erase the reason it was
  // flagged.
  //
  // `forceQa` is for a PARTIAL load (some feeders verified, some not). A partial load is not a
  // clean submission, so it must reach a QA officer even when the loading gate is switched off —
  // otherwise the auto-confirm branch would mark it qa_confirmed and hide the missing feeders
  // behind a clean-looking row. A fully verified load keeps the gate's own behaviour.
  autoSubmit?: { missingCount: number; forceQa?: boolean },
): Promise<"pending_qa" | "qa_confirmed" | null> {
  const loadingQaRequired = (await getQaRequired("loadingQaRequired")) || autoSubmit?.forceQa === true;

  // The mark rides the SAME conditional UPDATE as the status change, so a session cannot be
  // promoted without it — and a promotion that loses the race to a status change writes neither.
  const autoSubmitPatch = autoSubmit
    ? { autoSubmittedAt: new Date(), autoSubmittedMissingCount: autoSubmit.missingCount }
    : {};

  // Both transitions are conditional on the session still being `active`. Every caller already
  // guards for that, so this cannot change a legitimate path — it closes the window where it is
  // NOT true any more: a session closed between a caller's read and this write would otherwise be
  // dragged back out of `completed` into the QA queue. The stale-session job had the same window
  // and only narrowed it by re-reading; this closes it for every caller at once.
  //
  // A null return means nothing was written — the session had already moved on — and callers must
  // not report a transition that did not happen.
  if (loadingQaRequired) {
    const moved = await db
      .update(sessionsTable)
      .set({
        status: "pending_qa",
        loadingQaRequired: true,
        loadingQaMode: "qa",
        ...autoSubmitPatch,
      })
      .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.status, "active")))
      .returning({ id: sessionsTable.id });
    if (moved.length === 0) return null;
    queueSessionReportArchive(sessionId);
    return "pending_qa";
  }

  const moved = await db
    .update(sessionsTable)
    .set({
      status: "qa_confirmed",
      loadingQaRequired: false,
      loadingQaMode: "auto",
      ...autoSubmitPatch,
    })
    .where(and(eq(sessionsTable.id, sessionId), eq(sessionsTable.status, "active")))
    .returning({ id: sessionsTable.id });

  // Nothing written, so there is no auto-approval to audit or announce.
  if (moved.length === 0) return null;

  await auditLog({
    event: "LOADING_QA_AUTO_APPROVED",
    operatorId: actor?.id,
    sessionId: String(sessionId),
    detail:
      "Loading 200% QA verification is disabled — the load auto-confirmed and the changeover moved on without a QA officer.",
    ip,
  });

  // QA still hears about it, but informationally: nothing is waiting on them.
  await pushNotification({
    type: "info",
    message: `Session #${sessionId} — loading auto-confirmed (200% QA verification is OFF)`,
    detail: [session.panelName, session.operatorName].filter(Boolean).join(" · ") || undefined,
    entityId: String(sessionId),
    createdBy: actor?.name,
    eventClass: "qa_request",
    targetRole: "qa",
    relatedEntityType: "session",
    relatedEntityId: String(sessionId),
    createdByUserId: actor?.id,
  });

  // The submit is committed — file the report even if nobody downloads it.
  queueSessionReportArchive(sessionId);
  return "qa_confirmed";
}

// sees it on their queue. QA then confirms from their own dashboard.
router.post("/sessions/:sessionId/submit-qa", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    if (session.status !== "active" && session.status !== "pending_qa") {
      res.status(409).json({ error: "Session is not awaiting QA submission", status: session.status });
      return;
    }

    // Fail policy 'block': do not commit the submit when the archive share is
    // offline. Only the transition that archives is gated (active → pending_qa);
    // re-submitting a pending_qa session archives nothing new.
    if (session.status === "active") {
      const blocked = await blockReasonForArchive();
      if (blocked) {
        res.status(503).json({ error: "archive_unavailable", message: blocked });
        return;
      }
    }

    if (session.status === "active") {
      const next = await completeLoadingStage(sessionId, session, req.actor, req.ip);
      if (next === null) {
        // Moved on between the read above and the write (QA closed it, or another submit landed).
        // Reporting "pending_qa" here would be a lie, and would notify QA about nothing.
        res.status(409).json({ error: "This changeover has already moved on." });
        return;
      }
      if (next === "qa_confirmed") {
        // The gate is off — nothing is queued, so there is no "awaiting QA" warning to send.
        res.json({ sessionId, status: "qa_confirmed", loadingQaMode: "auto" });
        return;
      }
    }

    await pushNotification({
      type: "warning",
      message: `Session #${sessionId} — loading complete, awaiting QA quality confirmation`,
      detail: [session.panelName, session.operatorName].filter(Boolean).join(" · ") || undefined,
      entityId: String(sessionId),
      createdBy: req.actor?.name,
      eventClass: "qa_request",
      targetRole: "qa",
      relatedEntityType: "session",
      relatedEntityId: String(sessionId),
      createdByUserId: req.actor?.id,
    });

    res.json({ sessionId, status: "pending_qa" });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to submit for QA" });
  }
});

// Operator submits the completed splicing (spool replacements) for QA 200%
// reverification. Mirrors submit-qa but for the splicing phase: the session has
// already passed loading QA (status qa_confirmed) and now must be QA-verified
// again before the changeover can be closed. Moves qa_confirmed → splicing_pending_qa
// and notifies QA. Idempotent if already splicing_pending_qa.
router.post("/sessions/:sessionId/submit-splicing-qa", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    if (session.status !== "qa_confirmed" && session.status !== "active_splicing" && session.status !== "splicing_pending_qa") {
      res.status(409).json({ error: "Session is not ready for splicing QA submission", status: session.status });
      return;
    }

    if (session.status === "qa_confirmed" || session.status === "active_splicing") {
      // Stamp the submit time only on the first transition — the 2h QA-confirmation
      // clock starts here. Repeat calls (already splicing_pending_qa) skip this block,
      // so the original deadline is preserved.
      //
      // The 200% gate is READ here and snapshotted onto the session, so an admin flipping
      // the setting later cannot retroactively change a changeover already in the queue.
      const qaRequired = await getSplicingQaRequired();

      if (!qaRequired) {
        // OFF: satisfy the gate without a QA officer. Auto-approving (rather than skipping
        // the step) keeps one shape of record — every splice carries a qa_verified_at — and
        // the session says HOW it was satisfied, so a report can never present an
        // auto-accepted changeover as QA-verified.
        await db.transaction(async (tx) => {
          await tx
            .update(spliceRecordsTable)
            .set({ qaResult: "pass", qaVerifiedById: null, qaVerifiedAt: new Date() })
            .where(
              and(
                eq(spliceRecordsTable.changeoverId, String(sessionId)),
                isNull(spliceRecordsTable.qaResult),
              ),
            );

          // The session closes here, so freeze the BOM as it actually ran — corrections the
          // operator made while the changeover was open are included from this moment on, and
          // later BOM edits stop reaching this report.
          const frozenBom = await freezeBomSnapshot(sessionId);

          await tx
            .update(sessionsTable)
            .set({
              status: "completed",
              endTime: new Date(),
              splicingQaRequired: false,
              splicingQaMode: "auto",
              ...(frozenBom ? { bomSnapshot: frozenBom } : {}),
            })
            .where(eq(sessionsTable.id, sessionId));
        });

        await auditLog({
          event: "SPLICING_QA_AUTO_APPROVED",
          operatorId: req.actor?.id,
          sessionId: String(sessionId),
          detail: `200% QA verification is disabled — splices auto-approved and changeover closed without QA.`,
          ip: req.ip,
        });

        // QA still hears about it, but informationally: nothing is waiting on them.
        await pushNotification({
          type: "info",
          message: `Session #${sessionId} closed — splicing auto-approved (200% QA verification is OFF)`,
          detail: [session.panelName, session.operatorName].filter(Boolean).join(" · ") || undefined,
          entityId: String(sessionId),
          createdBy: req.actor?.name,
          eventClass: "qa_request",
          targetRole: "qa",
          relatedEntityType: "session",
          relatedEntityId: String(sessionId),
          createdByUserId: req.actor?.id,
        });

        res.json({ sessionId, status: "completed", splicingQaMode: "auto" });
        return;
      }

      await db
        .update(sessionsTable)
        .set({ status: "splicing_pending_qa", splicingSubmittedAt: new Date(), splicingQaRequired: true })
        .where(eq(sessionsTable.id, sessionId));
    }

    await pushNotification({
      type: "warning",
      message: `Session #${sessionId} — splicing complete, awaiting QA 200% verification`,
      detail: [session.panelName, session.operatorName].filter(Boolean).join(" · ") || undefined,
      entityId: String(sessionId),
      createdBy: req.actor?.name,
      eventClass: "qa_request",
      targetRole: "qa",
      relatedEntityType: "session",
      relatedEntityId: String(sessionId),
      createdByUserId: req.actor?.id,
    });

    res.json({ sessionId, status: "splicing_pending_qa" });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to submit splicing for QA" });
  }
});

// Utility function for case normalization
function normalizeInput(input?: string | null): string | undefined {
  return input ? input.trim().toUpperCase() : undefined;
}

// TRD §5.4 — validate the scan body at route entry. Mirrors the real client
// contract (ScanFeederRequest): only feederNumber is required, the rest are
// optional. verificationMode stays a loose string because the handler
// normalizes it (upper-cases, defaults to AUTO) — an enum here would 400
// values the handler already tolerates. selectedItemId accepts number|string
// to preserve today's lenient match against the numeric bom_item id.
const ScanBodySchema = z.object({
  feederNumber: z.string().min(1, "feederNumber is required"),
  mpnOrInternalId: z.string().optional(),
  lotCode: z.string().optional(),
  internalIdType: z.string().optional(),
  verificationMode: z.string().optional(),
  spoolBarcode: z.string().optional(),
  selectedItemId: z.union([z.number(), z.string()]).optional(),
});

router.post("/sessions/:sessionId/scans", scanLimiter, requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    // === PERFORMANCE: Track validation time ===
    const validationStartTime = Date.now();
    
    const sessionId = Number(req.params.sessionId);

    const parsed = ScanBodySchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid scan payload", details: parsed.error.flatten() });
      return;
    }
    const {
      feederNumber,
      mpnOrInternalId,
      lotCode,
      internalIdType = "mpn",
      verificationMode: requestedVerificationMode,
      spoolBarcode,
      selectedItemId,
    } = parsed.data;

    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Auto-transition to pending_qa if all BOM feeders are scanned
    if (session.status === "active" && session.bomId) {
      try {
        const [{ count: totalItems }] = await db
          .select({ count: sql<number>`count(distinct ${bomItemsTable.feederNumber})` })
          .from(bomItemsTable)
          .where(and(eq(bomItemsTable.bomId, session.bomId), isNull(bomItemsTable.deletedAt)));
        const [{ count: scannedItems }] = await db
          .select({ count: sql<number>`count(distinct ${scanRecordsTable.feederNumber})` })
          .from(scanRecordsTable)
          .where(and(eq(scanRecordsTable.sessionId, sessionId), eq(scanRecordsTable.status, "ok")));
        const total = Number(totalItems ?? 0);
        const scanned = Number(scannedItems ?? 0);
        if (total > 0 && scanned >= total) {
          const next = await completeLoadingStage(sessionId, session, req.actor, req.ip);
          // null = it was no longer active, so nothing was written. Leave the in-memory copy alone.
          if (next) {
            session.status = next;
            req.log.info({ sessionId, status: next }, "Legacy session auto-transitioned on load completion");
          }
        }
      } catch (_e) {
        req.log.warn({ sessionId }, "Auto-transition check failed");
      }
    }

    const verificationMode = String(session.verificationMode ?? requestedVerificationMode ?? "AUTO").trim().toUpperCase() === "MANUAL"
      ? "MANUAL"
      : "AUTO";

    // === STEP 1: CASE NORMALIZATION ===
    const normalizedFeeder = normalizeFeederNumber(feederNumber);
    const normalizedMpnId = normalizeInput(mpnOrInternalId);
    const normalizedLotCode = normalizeInput(lotCode);
    const normalizedSpool = normalizeInput(spoolBarcode);

    // Track if case was converted for UI feedback
    const caseConverted = 
      (feederNumber !== normalizedFeeder) || 
      (mpnOrInternalId && mpnOrInternalId !== normalizedMpnId);

    // === STEP 2: DUPLICATE DETECTION ===
    const existingScan = await db
      .select()
      .from(scanRecordsTable)
      .where(
        and(
          eq(scanRecordsTable.sessionId, sessionId),
          eq(sqlFeederExpr(scanRecordsTable.feederNumber), normalizedFeeder),
          eq(scanRecordsTable.status, "ok")
        )
      );

    if (existingScan.length > 0) {
      return res.status(400).json({
        status: "reject",
        isDuplicate: true,
        message: `⚠️ Feeder ${normalizedFeeder} already scanned`,
        validationDetails: {
          isDuplicate: true,
          feederNumberMatched: true,
          mpnMatched: false,
          internalIdMatched: false,
          caseConverted: false,
        },
      });
    }

    // === STEP 3: BOM VALIDATION ===
    const isFreeScanMode = session.bomId === null;
    // Trial Session (skip-BOM, data collection): feeder must still exist in the
    // BOM, but any MPN is accepted — the part-number match is skipped.
    const bomVerificationSkipped = session.bomVerificationSkipped === true;
    let scanStatus = "ok";
    let selectedItem: BomItem | null = null;
    let primaryItems: BomItem[] = [];
    let alternateItems: BomItem[] = [];
    let message = "";
    let mpnMatched = false;
    let internalIdMatched = false;
    let verificationMatch: MatchResult = null;
    let expectedMpnValues: string[] = [];

    if (isFreeScanMode) {
      // Free Scan Mode: Accept any feeder, no BOM validation
      scanStatus = "ok";
      message = `Feeder ${normalizedFeeder} scanned (Free Scan Mode — no BOM validation)`;
    } else {
      // BOM Validation Mode: Check against BOM
      const bomItems = await db
        .select()
        .from(bomItemsTable)
        .where(
          and(
            eq(bomItemsTable.bomId, session.bomId),
            isNull(bomItemsTable.deletedAt),
            sql`COALESCE(${bomItemsTable.isDeleted}, FALSE) = FALSE`,
          ),
        );

      // Find primary item and alternates. Formatting-insensitive, so a BOM item restyled from
      // "FL-32" to "FL32" still matches the feeder the operator scanned.
      primaryItems = bomItems.filter(
        (item) => sameFeederNumber(item.feederNumber, normalizedFeeder) && !item.isAlternate
      );

      alternateItems = bomItems.filter(
        (item) => sameFeederNumber(item.feederNumber, normalizedFeeder) && item.isAlternate
      );

      // Determine which item was selected
      selectedItem = primaryItems[0];
      let usedAlternate = false;

      if (selectedItemId) {
        const specified = bomItems.find((item) => item.id === selectedItemId);
        if (specified && sameFeederNumber(specified.feederNumber, normalizedFeeder)) {
          selectedItem = specified;
          usedAlternate = specified.isAlternate ?? false;
        }
      }

      // Step 1: Check if feeder exists in BOM
      if (!selectedItem) {
        scanStatus = "reject";
        message = `❌ FEEDER NOT FOUND: ${normalizedFeeder} NOT in BOM — REJECTED`;
      } else {
        // Several rows can share one feeder number — a duplicated row, or alternates.
        // The client offers every one of those rows' MPNs for the feeder
        // (buildLegacyCandidates), so checking only primaryItems[0] rejected scans the
        // operator's screen had already accepted, and an AUTO_LEGACY feeder could never
        // advance past it. With no row named explicitly — AUTO_LEGACY never names one —
        // accept any row of this feeder; an explicit selectedItemId keeps the strict
        // single-row check. hasExpectedMpn deliberately still reflects the recorded row,
        // so "does this feeder require an MPN at all" is unchanged.
        const feederRows = selectedItemId ? [selectedItem] : [...primaryItems, ...alternateItems];
        const hasExpectedMpn = buildExpectedMpnValues(selectedItem).length > 0;
        expectedMpnValues = Array.from(
          new Set(feederRows.flatMap((row) => buildExpectedMpnValues(row))),
        );

        let matchedRow: BomItem | null = null;
        if (normalizedMpnId) {
          for (const row of feederRows) {
            const result = verifyMPN(normalizedMpnId, row);
            if (result) {
              matchedRow = row;
              verificationMatch = result;
              break;
            }
          }
        }

        // Attribute the scan to the row it actually matched, so an accepted alternate is
        // not recorded against the primary row (partNumber/description/location below).
        if (matchedRow && matchedRow !== selectedItem) {
          selectedItem = matchedRow;
          usedAlternate = matchedRow.isAlternate ?? false;
        }

        // Trial Session (skip-BOM, data collection): feeder exists (checked above);
        // accept ANY MPN — no part-number match required.
        if (bomVerificationSkipped) {
          mpnMatched = verificationMatch !== null;
          internalIdMatched = verificationMatch?.matchedField === "internalPartNumber";
          scanStatus = "ok";
          message = `✅ Feeder ${normalizedFeeder} recorded (Trial Session — MPN not validated)`;
        }
        // Step 2: Validate MPN/Internal ID using strict exact matching only
        else if (normalizedMpnId) {
          mpnMatched = verificationMatch !== null;
          internalIdMatched = verificationMatch?.matchedField === "internalPartNumber";

          // Determine scan status based on mode
          if (verificationMode === "AUTO") {
            // AUTO mode: MUST match if BOM has expected value
            if (hasExpectedMpn) {
              if (!verificationMatch) {
                scanStatus = "reject";
                message = `❌ MPN mismatch for feeder ${normalizedFeeder}.\nScanned: ${normalizedMpnId}\nExpected one of: ${expectedMpnValues.join(" | ")}`;
              } else {
                scanStatus = "ok";
                message = `✅ VERIFIED (EXACT): Feeder ${normalizedFeeder} with ${internalIdType} ${normalizedMpnId} PASSED validation`;
              }
            } else {
              // BOM doesn't require validation, but user provided value - accept it
              scanStatus = "ok";
              message = `✅ Feeder ${normalizedFeeder} with ${internalIdType} ${normalizedMpnId} ACCEPTED`;
            }
          } else if (verificationMode === "MANUAL") {
            // MANUAL mode: Strict exact validation
            if (verificationMatch) {
              scanStatus = "ok";
              message = `✅ VERIFIED (EXACT): Feeder ${normalizedFeeder} with ${internalIdType} ${normalizedMpnId} PASSED`;
            } else {
              // STRICT: Reject if user provided insufficient/incorrect MPN/ID but BOM requires validation
              if (hasExpectedMpn) {
                scanStatus = "reject";
                message = `❌ MPN mismatch for feeder ${normalizedFeeder}.\nScanned: ${normalizedMpnId}\nExpected one of: ${expectedMpnValues.join(" | ")}`;
              } else {
                // BOM doesn't require validation, so accept the provided value
                scanStatus = "ok";
                message = `✅ Feeder ${normalizedFeeder} with provided ${internalIdType} '${normalizedMpnId}' ACCEPTED (no validation required in BOM)`;
              }
            }
          }
        } else {
          // No MPN/Internal ID provided - check if validation was required
          if (hasExpectedMpn) {
            // BOM requires validation but user didn't provide it
            if (verificationMode === "AUTO" || verificationMode === "MANUAL") {
              scanStatus = "reject";
              message = `❌ MPN mismatch for feeder ${normalizedFeeder}.\nScanned: ${normalizedMpnId ?? ""}\nExpected one of: ${expectedMpnValues.join(" | ")}`;
            }
          } else {
            // No expected validation in BOM for this feeder - accept as is
            scanStatus = "ok";
            message = `✅ Feeder ${normalizedFeeder} VERIFIED${usedAlternate ? " (ALTERNATE)" : ""} — No validation required`;
          }
        }
      }
    }

    // An APPROVED deviation for this feeder naming exactly this component stands in for the BOM
    // match: QA has already accepted this substitution, on THIS changeover only. PENDING and
    // REJECTED ones deliberately do not — that is what the approval gate is for, and a rejected
    // deviation that still let the part through would make the decision decorative.
    //
    // Placed here, after the mode branches, so one rule covers every MPN-reject path instead of
    // four. It never touches the bypass (bomVerificationSkipped) or the alternate-row logic
    // above: those already accepted the scan, so scanStatus is not "reject" and this is skipped.
    let matchedByDeviation: string | null = null;
    if (scanStatus === "reject" && normalizedMpnId) {
      const approvedHere = await db
        .select({
          id: componentDeviationsTable.id,
          feederNumber: componentDeviationsTable.feederNumber,
          deviationComponent: componentDeviationsTable.deviationComponent,
          qaApproverName: componentDeviationsTable.qaApproverName,
        })
        .from(componentDeviationsTable)
        .where(
          and(
            eq(componentDeviationsTable.sessionId, sessionId),
            eq(componentDeviationsTable.qaStatus, "approved"),
          ),
        );

      // Matched in JS with the same feeder comparison the BOM rows use, so "FL-33" and "FL33" are
      // one feeder here as they are everywhere else. A changeover carries a handful of these.
      const standing = approvedHere.find(
        (d) =>
          sameFeederNumber(d.feederNumber, normalizedFeeder) &&
          normalizeInput(d.deviationComponent) === normalizedMpnId,
      );

      if (standing) {
        matchedByDeviation = standing.id;
        scanStatus = "ok";
        mpnMatched = false;
        message = `✅ ACCEPTED UNDER DEVIATION — feeder ${normalizedFeeder}, ${normalizedMpnId} approved by ${standing.qaApproverName ?? "QA"}`;
      }
    }

    // === STEP 4: SAVE TO DATABASE ===
    let scan: any;
    let idempotentRetry = false;
    try {
      // @ts-ignore - Drizzle returning type inference issue
      const inserted = await db
        .insert(scanRecordsTable)
        .values({
          sessionId,
          feederNumber: normalizedFeeder!,
          spoolBarcode: normalizedSpool ?? null,
          internalIdScanned: normalizedMpnId ?? null,
          lotNumber: normalizedLotCode ?? null,
          status: scanStatus,
          partNumber: selectedItem?.partNumber ?? null,
          description: selectedItem?.description ?? null,
          location: selectedItem?.location ?? null,
          verificationMode,
          matchScore: verificationMatch ? 100 : null,
          // "deviation" is recorded so the scan itself says why a non-BOM part was accepted;
          // without it the row is indistinguishable from a clean BOM match.
          matchingAlgorithm: verificationMatch ? "exact" : matchedByDeviation ? "deviation" : null,
          expectedValue: expectedMpnValues.length > 0 ? expectedMpnValues.join(" | ") : null,
          suggestions: null,
          scannedAt: TimestampService.createScanTimestamp(),
        })
        .returning();
      scan = inserted[0];
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      idempotentRetry = true;
      req.log.warn(
        { sessionId, feederNumber: normalizedFeeder, spool: normalizedSpool },
        "/sessions/:id/scans idempotent retry: unique violation absorbed",
      );
      const [existing] = await db
        .select()
        .from(scanRecordsTable)
        .where(
          and(
            eq(scanRecordsTable.sessionId, sessionId),
            eq(sqlFeederExpr(scanRecordsTable.feederNumber), normalizedFeeder),
          ),
        )
        .orderBy(desc(scanRecordsTable.scannedAt))
        .limit(1);
      scan = existing;
    }

    // === NEW: AUDIT LOGGING (skipped on idempotent retry) ===
    if (idempotentRetry) {
      const validationTimeMs = Date.now() - validationStartTime;
      return res.json({
        scan,
        status: scanStatus,
        isDuplicate: true,
        idempotent: true,
        caseConverted,
        message,
        validationTimeMs,
        performanceOk: validationTimeMs < 200,
        validationDetails: {
          isDuplicate: true,
          feederNumberMatched: !!selectedItem,
          mpnMatched,
          internalIdMatched,
          verificationMode,
          internalIdType,
          caseConverted,
          normalizedFeeder,
          normalizedMpnId: normalizedMpnId || null,
        },
      });
    }

    // U6 / COMMON-ERRORS Error 13 — route the scan audit row through the
    // HMAC-chained auditLog() instead of a raw insert, so it joins the
    // tamper-evident chain. The structured payload (previously stored in
    // newValue) is preserved in `detail`; changedBy is now the authenticated
    // actor's id rather than the session's free-text operator name.
    await auditLog({
      event: scanStatus === "ok" ? "SCAN_VERIFIED" : "SCAN_REJECTED",
      operatorId: req.actor?.id,
      sessionId: String(sessionId),
      ip: req.ip,
      detail: `${verificationMode} mode scan: Feeder ${normalizedFeeder} - Status: ${scanStatus === "ok" ? "PASSED" : "REJECTED"}${normalizedMpnId ? ` - ${internalIdType}: ${normalizedMpnId}` : ""} | ${JSON.stringify({
        sessionId,
        feederNumber: normalizedFeeder,
        mpnOrInternalId: normalizedMpnId || null,
        internalIdType,
        status: scanStatus,
        verificationMode,
        isDuplicate: existingScan.length > 0,
        caseConverted,
        operatorName: session.operatorName || "UNKNOWN",
      })}`,
    });

    // After-save auto-transition (catches the last scan just saved)
    if (session.bomId && session.status === "active") {
      try {
        const [{ count: totalItems }] = await db
          .select({ count: sql<number>`count(distinct ${bomItemsTable.feederNumber})` })
          .from(bomItemsTable)
          .where(and(eq(bomItemsTable.bomId, session.bomId), isNull(bomItemsTable.deletedAt)));
        const [{ count: scannedItems }] = await db
          .select({ count: sql<number>`count(distinct ${scanRecordsTable.feederNumber})` })
          .from(scanRecordsTable)
          .where(and(eq(scanRecordsTable.sessionId, sessionId), eq(scanRecordsTable.status, "ok")));
        const total = Number(totalItems ?? 0);
        const scanned = Number(scannedItems ?? 0);
        if (total > 0 && scanned >= total) {
          const next = await completeLoadingStage(sessionId, session, req.actor, req.ip);
          if (next) {
            session.status = next;
            req.log.info({ sessionId, status: next }, "Legacy session auto-transitioned on load completion (after-save)");
          }
        }
      } catch (_e) {
        req.log.warn({ sessionId }, "After-save auto-transition check failed");
      }
    }

    // === STEP 6: PREPARE RESPONSE ===
    const validationTimeMs = Date.now() - validationStartTime;
    
    res.json({
      // @ts-ignore - scan object properties
      scan,
      status: scanStatus,
      isDuplicate: existingScan.length > 0,
      caseConverted,
      message,
      validationTimeMs,
      performanceOk: validationTimeMs < 200, // Track if under 200ms threshold
      validationDetails: {
        isDuplicate: existingScan.length > 0,
        feederNumberMatched: !!selectedItem,
        mpnMatched,
        internalIdMatched,
        verificationMode,
        internalIdType,
        caseConverted,
        normalizedFeeder,
        normalizedMpnId: normalizedMpnId || null,
      },
      availableOptions: {
        primary: primaryItems.map((item) => ({
          id: item.id,
          mpn: item.mpn,
          partNumber: item.partNumber,
          manufacturer: item.manufacturer,
          packageSize: item.packageSize,
          cost: item.cost,
          leadTime: item.leadTime,
          description: item.description,
        })),
        alternates: alternateItems.map((item) => ({
          id: item.id,
          mpn: item.mpn,
          partNumber: item.partNumber,
          manufacturer: item.manufacturer,
          packageSize: item.packageSize,
          cost: item.cost,
          leadTime: item.leadTime,
          description: item.description,
          isAlternate: true,
        })),
      },
      selectedId: selectedItem?.id,
      selectedIsAlternate: selectedItem?.isAlternate ?? false,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to scan feeder" });
  }
});

router.get("/sessions/:sessionId/splices", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    const changeoverId = formatSmtSessionId(session.startTime ?? session.createdAt ?? null, session.id);
    const splices = await safeListSpliceRecords(changeoverId);

    const spliceEntityIds = splices.map((splice) => `splice_${splice.id}`);
    const auditLogs = spliceEntityIds.length > 0
      ? await db
          .select()
          .from(auditLogsTable)
          .where(
            and(
              eq(auditLogsTable.entityType, "feeder_splice"),
              // Only "splice_recorded" carries the match snapshot (status/matchedAs).
              // QA "splice_approved"/"splice_rejected" logs reuse the same entityId
              // but omit those fields; without this filter the newer QA log clobbers
              // the snapshot on read and every approved splice renders as FAILED / "-".
              eq(auditLogsTable.action, "splice_recorded"),
              inArray(auditLogsTable.entityId, spliceEntityIds),
            ),
          )
      : [];

    const auditPayloadMap = new Map<string, SpliceAuditPayload>();
    for (const auditLog of auditLogs) {
      const payload = parseSpliceAuditPayload(auditLog.newValue ?? auditLog.oldValue ?? null);
      if (payload) {
        auditPayloadMap.set(auditLog.entityId, payload);
      }
    }

    const bomItems = session.bomId
      ? await db
          .select()
          .from(bomItemsTable)
          .where(and(eq(bomItemsTable.bomId, session.bomId), isNull(bomItemsTable.deletedAt)))
      : [];

    const bomItemMap = new Map<string, (typeof bomItems)[number]>();
    for (const item of bomItems) {
      bomItemMap.set(item.id.toString(), item); // Map by ID for lineItemId lookup
      bomItemMap.set(normalizeExact(item.feederNumber), item); // Also map by feeder number
    }

    res.json(
      splices.map((splice) => {
        // Extract session ID from changeover ID (SMT_YYYYMMDD_NNNNNN)
        const sessionIdMatch = splice.changeoverId.match(/SMT_\d{8}_(\d{6})$/);
        const extractedSessionId = sessionIdMatch ? parseInt(sessionIdMatch[1], 10) : sessionId;

        // Look up BOM item by lineItemId, or fall back to feeder number from splice record
        const bomItem = splice.lineItemId ? bomItemMap.get(splice.lineItemId) ?? null : null;
        const feederNumber = bomItem?.feederNumber ?? splice.feederNumber ?? "UNKNOWN";

        // Map database fields to API fields
        const apiSplice = {
          id: splice.id, // This is now a string (UUID), but API expects number - may need to convert
          sessionId: extractedSessionId,
          feederNumber,
          operatorId: splice.splicedBy ?? "",
          oldSpoolBarcode: splice.oldSpoolMpn ?? "",
          newSpoolBarcode: splice.newSpoolMpn ?? "",
          splicedAt: splice.splicedAt.toISOString(),
          durationSeconds: splice.durationSeconds ?? null,
        };

        const payload = auditPayloadMap.get(`splice_${splice.id}`) ?? null;

        return buildSpliceResponse(apiSplice, bomItem, payload);
      })
    );
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to list splices" });
  }
});

// Part C4: PATCH /sessions/:sessionId/splices/:spliceId/verify
// QA/Supervisor marks a single splice pass/fail. Mirrors the approve/reject
// endpoints under /verification but on the session-scoped path.
router.patch(
  "/sessions/:sessionId/splices/:spliceId/verify",
  requireRole("qa", "supervisor", "admin"),
  async (req: AuthRequest, res) => {
    try {
      const spliceId = String(req.params.spliceId ?? "").trim();
      const actor = req.actor!;
      const rawResult = String(req.body?.result ?? "").trim().toLowerCase();
      const notes = String(req.body?.notes ?? "").trim();

      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(spliceId)) {
        res.status(400).json({ error: "Invalid splice ID" });
        return;
      }

      if (rawResult !== "pass" && rawResult !== "fail") {
        res.status(400).json({ error: "result must be 'pass' or 'fail'" });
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

      await db
        .update(spliceRecordsTable)
        .set({
          qaResult: rawResult as "pass" | "fail",
          qaVerifiedById: actor.id,
          qaVerifiedAt: new Date(),
        })
        .where(eq(spliceRecordsTable.id, spliceId));

      await auditDomainEvent({
        entityType: "feeder_splice",
        entityId: `splice_${spliceId}`,
        action: rawResult === "pass" ? "splice_approved" : "splice_rejected",
        changedBy: actor.id,
        oldValue: JSON.stringify({ qaResult: splice.qaResult }),
        newValue: JSON.stringify({ qaResult: rawResult, verifiedBy: actor.id, notes }),
        description: `Splice ${spliceId} for feeder ${splice.feederNumber} marked ${rawResult} by ${actor.name}${notes ? `: ${notes}` : ""}`,
      });

      res.json({ success: true, qaResult: rawResult });
    } catch (err) {
      req.log.error(err);
      res.status(500).json({ error: "Failed to verify splice" });
    }
  },
);

router.post("/sessions/:sessionId/splices", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const {
      feederNumber,
      operatorId,
      newSpoolBarcode,
      scannedValue,
      lotCode,
      verificationMode,
      oldSpoolBarcode,
      durationSeconds,
      matchedAs,
      matchedField,
      status,
      newLotCode,
      oldSpool: oldSpoolPayload,
      newSpool: newSpoolPayload,
    } = req.body;

    // === Normalize spool shapes (new structured payload, with backward-compat fallbacks) ===
    const newSpoolObj = (newSpoolPayload && typeof newSpoolPayload === "object")
      ? {
          barcode: String(newSpoolPayload.barcode ?? newSpoolBarcode ?? scannedValue ?? "").trim(),
          label: newSpoolPayload.label ?? null,
          lotCode: newSpoolPayload.lotCode ?? null,
        }
      : {
          barcode: String(scannedValue ?? newSpoolBarcode ?? "").trim(),
          label: null,
          lotCode: lotCode ?? null,
        };

    const oldSpoolObj = (oldSpoolPayload && typeof oldSpoolPayload === "object")
      ? {
          barcode: String(oldSpoolPayload.barcode ?? oldSpoolBarcode ?? "").trim(),
          label: oldSpoolPayload.label ?? null,
          lotCode: oldSpoolPayload.lotCode ?? null,
        }
      : (oldSpoolBarcode
        ? { barcode: String(oldSpoolBarcode).trim(), label: null, lotCode: lotCode ?? null }
        : null);

    if (!feederNumber || !operatorId || !newSpoolObj.barcode) {
      res.status(400).json({ error: "feederNumber, operatorId, and newSpool.barcode are required" });
      return;
    }

    // === STEP 1: Validate Session Exists ===
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Finish Splicing is a one-way lock: once the operator has submitted for QA
    // (or the session is closed) no further splices may be recorded. active /
    // qa_confirmed / active_splicing still accept inserts.
    if (
      session.status === "splicing_pending_qa" ||
      TERMINAL_STATUSES.includes(session.status as (typeof TERMINAL_STATUSES)[number])
    ) {
      res.status(409).json({ error: "Splicing is closed for this session", status: session.status });
      return;
    }

    // === STEP 2: Verify Feeder Was Scanned & Verified ===
    const normalizedFeeder = String(feederNumber).trim().toUpperCase(); // for messages
    const feederKey = normalizeFeederNumber(feederNumber); // for MATCHING — punctuation-insensitive
    const normalizedOperatorId = String(operatorId).trim();
    const feederScans = await db
      .select()
      .from(scanRecordsTable)
      .where(
        and(
          eq(scanRecordsTable.sessionId, sessionId),
          // Normalised on both sides: a BOM edited from "FL-32" to "FL32" must not stop the
          // operator's scans from finding their own history.
          eq(sqlFeederExpr(scanRecordsTable.feederNumber), feederKey),
          eq(scanRecordsTable.status, "ok")
        )
      );

    // BOM verification bypass (Trial Session): the feeder number must still exist
    // in the BOM (enforced below), but the old/new-spool MPN gates fall back to
    // acceptance — any MPN is recorded. Only the part-number match is skipped.
    const bypassBom = session.bomVerificationSkipped === true;

    const [bomItem] = session.bomId != null
      ? await db
          .select()
          .from(bomItemsTable)
          .where(and(eq(bomItemsTable.bomId, session.bomId), eq(sqlFeederExpr(bomItemsTable.feederNumber), feederKey), isNull(bomItemsTable.deletedAt)))
      : [];

    if (!bomItem) {
      return res.status(404).json({ error: `Feeder ${normalizedFeeder} not found in BOM` });
    }

    const bomRowForMatch = bomItem ? {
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
    } : null;

    // An APPROVED deviation for this feeder naming exactly this spool stands in for the BOM
    // match, on this changeover only — the same rule the scan route applies. Without it the
    // operator reaches this save with a spool the loading screen already accepted, and is refused
    // here: the client is not the only gate on splicing, and the two must agree.
    const approvedDeviationFor = async (barcode: string) => {
      const needle = normalizeInput(barcode);
      if (!needle) return null;
      const rows = await db
        .select({
          feederNumber: componentDeviationsTable.feederNumber,
          deviationComponent: componentDeviationsTable.deviationComponent,
          qaApproverName: componentDeviationsTable.qaApproverName,
        })
        .from(componentDeviationsTable)
        .where(
          and(
            eq(componentDeviationsTable.sessionId, sessionId),
            eq(componentDeviationsTable.qaStatus, "approved"),
          ),
        );
      return (
        rows.find(
          (d) =>
            sameFeederNumber(d.feederNumber, normalizedFeeder) &&
            normalizeInput(d.deviationComponent) === needle,
        ) ?? null
      );
    };

    // Mirrors the bypass shape exactly, so everything downstream treats it as an accepted
    // alternate; `matchedAs` names the deviation so the record says WHY it was accepted.
    const deviationMatchFor = (deviation: {
      deviationComponent: string;
      qaApproverName: string | null;
    }): SpliceMatch => ({
      matchedField: "internalPartNumber",
      matchedAs: `Deviation — ${deviation.deviationComponent}${deviation.qaApproverName ? ` (${deviation.qaApproverName})` : ""}`,
      matchedMake: "",
      status: "alternate",
    });

    // === STEP 3: Old spool - check it matches the BOM (allocated to feeder) ===
    let oldMatch: SpliceMatch | null = null;
    if (oldSpoolObj && oldSpoolObj.barcode && bomRowForMatch) {
      oldMatch = verifySpliceMpn(oldSpoolObj.barcode, bomRowForMatch);
      if (!oldMatch && !bypassBom) {
        // The substituted reel was loaded during the loading phase, so it is exactly what the
        // OLD spool scan presents — this is the spool a deviation is most likely to cover.
        const oldDeviation = await approvedDeviationFor(oldSpoolObj.barcode);
        if (!oldDeviation) {
          return res.status(400).json({
            error: `Old spool does not match BOM for feeder ${normalizedFeeder}.`,
            code: "OLD_SPOOL_BOM_MISMATCH",
            status: "failed",
          });
        }
        oldMatch = deviationMatchFor(oldDeviation);
      }
    }

    // === STEP 4: New spool - check it matches the BOM AND is allocated to the same feeder ===
    let newMatch = bomRowForMatch ? verifySpliceMpn(newSpoolObj.barcode, bomRowForMatch) : null;

    if (!newMatch) {
      if (!bypassBom) {
        const newDeviation = await approvedDeviationFor(newSpoolObj.barcode);
        if (newDeviation) {
          newMatch = deviationMatchFor(newDeviation);
        } else {
          return res.status(400).json({
            error: `New spool is not allocated to feeder ${normalizedFeeder}. Expected: ${[bomItem?.mpn1, bomItem?.mpn2, bomItem?.mpn3, bomItem?.mpn4, bomItem?.mpn5, bomItem?.mpn6, bomItem?.mpn7, bomItem?.mpn8].filter(Boolean).join(" / ") || bomItem?.internalPartNumber || "No part configured"}`,
            code: "WRONG_FEEDER_ALLOCATION",
            status: "failed",
            expectedMpns: [bomItem?.mpn1, bomItem?.mpn2, bomItem?.mpn3, bomItem?.mpn4, bomItem?.mpn5, bomItem?.mpn6, bomItem?.mpn7, bomItem?.mpn8].filter(Boolean),
            expectedInternalPartNumber: bomItem?.internalPartNumber ?? null,
            expectedFeeder: normalizedFeeder,
          });
        }
      }
      // Bypass: no BOM match required — record the scanned new spool as-is.
      newMatch = {
        matchedField: "internalPartNumber",
        matchedAs: String(newSpoolObj.barcode).trim(),
        matchedMake: "",
        status: "alternate",
      };
    }

    // === STEP 5: LOT code — OPTIONAL (operator may skip). Preference order:
    // 1) explicit newLotCode from the step-4 capture, 2) newSpoolObj.lotCode from
    // the parsed label, 3) legacy lotCode body field. Approved change: a missing
    // new-spool lot code no longer rejects the splice — it is recorded without a
    // lot and flagged as a warning (the record + QA 200% flow still work).
    const effectiveNewLotCode = String(newLotCode ?? newSpoolObj.lotCode ?? lotCode ?? "").trim() || null;

    const validationWarnings: string[] = [];
    if (oldSpoolObj && !oldSpoolObj.lotCode) {
      validationWarnings.push("OLD_SPOOL_LOT_CODE_MISSING");
    }
    if (!effectiveNewLotCode) {
      validationWarnings.push("NEW_SPOOL_LOT_CODE_MISSING");
    }
    const newLotLabel = effectiveNewLotCode ?? "SKIPPED";

    const feederWasVerified = feederScans.length > 0;
    const verificationModeValue = String(verificationMode ?? session.verificationMode ?? "AUTO").toUpperCase() === "MANUAL" ? "MANUAL" : "AUTO";
    const splicedAt = TimestampService.createOperationTimestamp();
    const spliceOperatorId = randomUUID();

    // === STEP 6: Record Splice with Audit Log ===
    const changeoverId = formatSmtSessionId(session.startTime ?? session.createdAt ?? null, session.id);
    const normalizedNewSpoolMpn = String(newSpoolObj.barcode).trim();
    let splice: any;
    let idempotentSpliceRetry = false;
    try {
      const inserted = await db
        .insert(spliceRecordsTable)
        .values({
          changeoverId,
          feederNumber: normalizedFeeder,
          lineItemId: null,
          oldSpoolMpn: oldSpoolObj?.barcode
            ? String(oldMatch?.matchedAs ?? oldSpoolObj.barcode).trim()
            : String(matchedAs ?? newMatch.matchedAs).trim(),
          oldSpoolLot: oldSpoolObj?.lotCode ?? null,
          newSpoolMpn: normalizedNewSpoolMpn,
          newSpoolLot: effectiveNewLotCode,
          splicedBy: spliceOperatorId,
          splicedAt,
          oldSpoolLotCode: oldSpoolObj?.lotCode ?? null,
          newSpoolLotCode: effectiveNewLotCode,
          oldSpoolMatchedField: oldMatch?.matchedField ?? null,
          newSpoolMatchedField: newMatch.matchedField,
          allocationVerified: true,
          oldSpoolPayload: oldSpoolObj?.label ?? oldSpoolObj ?? null,
          newSpoolPayload: newSpoolObj.label ?? newSpoolObj,
          validationWarnings: validationWarnings.length > 0 ? validationWarnings : [],
          durationSeconds: durationSeconds != null ? Number(durationSeconds) : null,
          qaResult: "pending",
        })
        .returning();
      splice = inserted[0];
    } catch (err) {
      if (!isUniqueViolation(err)) throw err;
      idempotentSpliceRetry = true;
      req.log.warn(
        { changeoverId, feederNumber: normalizedFeeder, newSpoolMpn: normalizedNewSpoolMpn },
        "/sessions/:id/splices idempotent retry: unique violation absorbed",
      );
      const [existing] = await db
        .select()
        .from(spliceRecordsTable)
        .where(
          and(
            eq(spliceRecordsTable.changeoverId, changeoverId),
            eq(spliceRecordsTable.newSpoolMpn, normalizedNewSpoolMpn),
          ),
        )
        .orderBy(desc(spliceRecordsTable.splicedAt))
        .limit(1);
      splice = existing;
    }

    // === STEP 7: Create Comprehensive Audit Log for Splice ===
    const operatorName = session.operatorName || "UNKNOWN";
    const auditPayload: SpliceAuditPayload = {
      feederNumber: normalizedFeeder,
      scannedValue: newSpoolObj.barcode,
      matchedAs: newMatch.matchedAs,
      matchedField: newMatch.matchedField,
      lotCode: effectiveNewLotCode,
      status: newMatch.status,
      verificationMode: verificationModeValue,
      operatorId: normalizedOperatorId,
      splicedAt: new Date(splicedAt).toISOString(),
    };

    if (!idempotentSpliceRetry) {
      await auditDomainEvent({
        entityType: "feeder_splice",
        entityId: `splice_${splice.id}`,
        action: "splice_recorded",
        oldValue: JSON.stringify({
          feederNumber: normalizedFeeder,
          scannedValue: newSpoolObj.barcode,
          oldSpool: oldSpoolObj,
        }),
        newValue: JSON.stringify(auditPayload),
        changedBy: operatorName,
        description: `Feeder ${normalizedFeeder} splice recorded: ${newMatch.matchedAs} (${newMatch.status.toUpperCase()})${feederWasVerified ? "" : " [before feeder verification]"}${durationSeconds ? ` (Duration: ${durationSeconds}s)` : ""} [LOT: ${newLotLabel}]`,
      });
    }

    // First recorded splice moves the session into the live-splicing lane so it
    // surfaces in the QA queue immediately (qa_confirmed = loading done but not yet
    // splicing). Finish Splicing later flips active_splicing → splicing_pending_qa.
    if (session.status === "qa_confirmed") {
      await db.update(sessionsTable)
        .set({ status: "active_splicing" })
        .where(eq(sessionsTable.id, sessionId));
    }

    // === STEP 8: Return Response ===
    res.status(idempotentSpliceRetry ? 200 : 201).json({
      ...buildSpliceResponse(splice, bomItem, auditPayload),
      message: feederWasVerified
        ? `✅ Splice Approved — ${newMatch.matchedAs} (LOT: ${newLotLabel})`
        : `⚠ Splice Approved — ${newMatch.matchedAs} (feeder not previously verified) [LOT: ${newLotLabel}]`,
      feederVerified: feederWasVerified,
      auditLogged: !idempotentSpliceRetry,
      ...(idempotentSpliceRetry ? { idempotent: true } : {}),
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to record splice" });
  }
});

router.get("/sessions/:sessionId/summary", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Same snapshot-first read as the report: this endpoint exposes totalBomItems and
    // completionPercent, which drifted with every BOM edit before the snapshot existed.
    const bomItems = await sessionBomItems(session);
    const scans = await db.select().from(scanRecordsTable).where(eq(scanRecordsTable.sessionId, sessionId));

    const totalBomItems = bomItems.length;
    const scannedCount = scans.length;
    const okCount = scans.filter((s) => s.status === "ok").length;
    const rejectCount = scans.filter((s) => s.status === "reject").length;

    const scannedFeederNumbers = new Set(
      scans.filter((s) => s.status === "ok").map((s) => normalizeFeederNumber(s.feederNumber))
    );
    const missingCount = bomItems.filter(
      (item) => !scannedFeederNumbers.has(normalizeFeederNumber(item.feederNumber))
    ).length;

    const completionPercent = completionPercentFrom(totalBomItems, missingCount);

    const now = new Date();
    const start = new Date(session.startTime);
    const end = session.endTime ? new Date(session.endTime) : now;
    const durationMinutes = Math.round((end.getTime() - start.getTime()) / 60000);

    res.json({
      sessionId,
      totalBomItems,
      scannedCount,
      okCount,
      rejectCount,
      missingCount,
      completionPercent,
      durationMinutes,
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get session summary" });
  }
});

router.get("/sessions/:sessionId/report", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const reportPayload = await buildSessionReportPayload(sessionId);
    if (!reportPayload) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    res.json(reportPayload);
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to get session report" });
  }
});

/** An HTTP-shaped failure raised from the shared renderer. */
class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "HttpError";
  }
}

/**
 * Render the classic landscape report to memory. The HTTP download and the
 * submit-time archive call this same function, so the operator's copy and the
 * archived copy are the same bytes.
 */
export async function renderSessionReportPdf(
  sessionId: number,
  log: Pick<AuthRequest["log"], "warn" | "error">,
  preloaded?: SessionReportPayload,
): Promise<{ data: Buffer; fileName: string; csv: string }> {
  try {
    if (!Number.isFinite(sessionId)) throw new HttpError(400, "Invalid sessionId");

    const reportPayload = preloaded ?? await buildSessionReportPayload(sessionId);
    if (!reportPayload) throw new HttpError(404, "Session not found");

    const { session: reportSession, summary, reportRows, deviations, handovers } = reportPayload;

    const [baseSession] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    const [bom] = baseSession?.bomId
      ? await db.select().from(bomsTable).where(eq(bomsTable.id, baseSession.bomId))
      : [null];

    // Determine the changeover identifier to query splice records.
    // Legacy sessions derive their SMT changeover code from date + numeric id.
    let rawSplices: any[] = [];
    try {
      const changeoverId = formatSmtSessionId(reportSession.startedAt ?? null, sessionId);
      rawSplices = await safeListSpliceRecords(changeoverId);
    } catch (e) {
      log.warn({ err: e }, "Unable to list splice_records for session; continuing without splice rows");
      rawSplices = [];
    }

    const safeText = (value: any): string => String(value ?? "").trim() || "—";

    const formatPDFDuration = (start: any, end: any): string => {
      if (!start) return "N/A";
      const s = new Date(start).getTime();
      const e = end ? new Date(end).getTime() : Date.now();
      if (Number.isNaN(s) || Number.isNaN(e)) return "N/A";
      const totalSec = Math.max(0, Math.round((e - s) / 1000));
      const h = Math.floor(totalSec / 3600);
      const m = Math.floor((totalSec % 3600) / 60);
      const sec = totalSec % 60;
      if (h >= 24) {
        const d = Math.floor(h / 24);
        return `${d}d ${String(h % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
      }
      return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
    };

    // ── print hygiene ───────────────────────────────────────────────────────
    // An empty value prints as an em dash rather than a blank cell, and a name
    // recorded in shouty capitals is re-cased so the record reads like a record.
    const dash = (value: unknown): string => {
      const text = String(value ?? "").trim();
      return text === "" ? "—" : text;
    };
    // Only an ALL-CAPS name is re-cased ("SURAJ GURAV" -> "Suraj Gurav"); a name that
    // already carries a lower-case letter keeps the form it was recorded in.
    const titleCase = (value: unknown): string => {
      const text = String(value ?? "").trim();
      if (!text) return "—";
      if (text !== text.toUpperCase()) return text;
      return text.toLowerCase().replace(/(^|\s)([a-z])/g, (_match, lead, ch) => lead + ch.toUpperCase());
    };
    const fmtTime = (value: unknown): string => {
      if (!value) return "—";
      const date = new Date(value as string);
      if (Number.isNaN(date.getTime())) return "—";
      return date.toLocaleTimeString("en-US", { hour12: true });
    };
    const fmtDate = (value: unknown): string => {
      if (!value) return "—";
      const date = new Date(value as string);
      if (Number.isNaN(date.getTime())) return "—";
      const pad = (n: number) => String(n).padStart(2, "0");
      return `${pad(date.getDate())}/${pad(date.getMonth() + 1)}/${date.getFullYear()}`;
    };
    const fmtStamp = (value: unknown): string => {
      if (!value) return "—";
      const date = new Date(value as string);
      if (Number.isNaN(date.getTime())) return "—";
      return date.toLocaleString("en-US", { hour12: true });
    };
    // The printed row is built from the same BOM + scan data as before; only the shape
    // changes, so the Expected MPN cell can carry exactly ONE option on a verified
    // feeder and the FULL option list on a missed one.
    const verifRows = reportRows.map((row: any, rowIndex: number) => {
      const scanStatus = String(row.scanStatus ?? row.status ?? "").toLowerCase();
      const verified = scanStatus === "verified" || scanStatus === "pass" || scanStatus === "ok";
      const failed = scanStatus === "failed" || scanStatus === "reject";
      const matchedField = String(row.matchedField ?? "").toLowerCase();

      // Every BOM option, in BOM order.
      const mpnByColumn = new Map<string, string>();
      for (const column of MPN_COLUMNS) {
        const value = row[column.field];
        if (value && String(value).trim()) mpnByColumn.set(column.field, String(value).trim().toUpperCase());
      }
      const allOptions = MPN_COLUMNS
        .map((column) => mpnByColumn.get(column.field))
        .filter((value): value is string => Boolean(value));

      // The one option the scan actually matched. An internal P/N match is not a BOM
      // MPN, so it falls back to the primary MPN.
      const matchedOption = mpnByColumn.get(matchedField) ?? mpnByColumn.get("mpn1") ?? null;
      const isAlternate = /^mpn[2-8]$/.test(matchedField);
      const status = verified ? (isAlternate ? "ALT" : "PASS") : "MISS";

      const scannedValue = String(row.scannedValue ?? "").trim().toUpperCase();
      const matchedAs = matchedField === "internalpartnumber"
        ? "INTERNAL P/N"
        : matchedField === "expectedmpn"
          ? "EXPECTED MPN"
          : /^mpn[1-8]$/.test(matchedField)
            ? `MPN${matchedField.slice(3)}`
            : "—";

      return {
        rowIndex,
        feederNumber: dash(row.feederNumber).toUpperCase(),
        refDes: dash(row.referenceLocation).toUpperCase(),
        description: dash(row.description),
        value: dash(row.value),
        pkgSize: dash(row.packageDescription ?? row.packageType),
        internalPartNo: dash(row.internalPartNumber).toUpperCase(),
        // A verified feeder prints the option that matched; a missed one prints every
        // option the BOM allowed, so the reader can see what was on offer.
        expectedMpns: verified ? (matchedOption ? [matchedOption] : []) : allOptions,
        scannedSpool: scannedValue === "" ? "—" : scannedValue,
        hasScan: scannedValue !== "",
        matchedAs,
        status,
        isMiss: status === "MISS",
        isFailed: failed,
        scannedAt: fmtTime(row.scannedAt),
      };
    });

    const spliceRows = rawSplices.map((splice: any, rowIndex: number) => ({
      rowIndex,
      splicedAt: splice?.splicedAt
        ? new Date(splice.splicedAt).toLocaleTimeString("en-US", { hour12: true })
        : "—",
      feederNumber: safeText(splice?.feederNumber),
      oldSpoolBarcode: safeText(splice?.oldSpoolMpn ?? splice?.oldSpoolBarcode),
      newSpoolBarcode: safeText(splice?.newSpoolMpn ?? splice?.newSpoolBarcode),
      newSpoolLot: safeText(splice?.newSpoolLot ?? splice?.newSpoolLotCode),
      matchedField: splice?.newSpoolMatchedField ?? "—",
      durationText: splice?.durationSeconds != null ? `${Number(splice.durationSeconds)}s` : "—",
    }));

    const reportSessionId = formatSmtSessionId(
      reportSession.startedAt ? new Date(reportSession.startedAt) : new Date(),
      reportSession.id,
    );

    const CO_NAME = process.env.COMPANY_NAME ?? process.env.VITE_COMPANY_NAME ?? baseSession?.companyName ?? "Your Company";
    // ─────────────────────────────────────────────────────────────────────────
    // PDF rendering — the classic landscape report, rebuilt for a clean read.
    //
    // A typical changeover fits on ONE page: the grid carries the facts, the table
    // carries the verification, and every fact is printed exactly once — the
    // changeover ID lives in the header box, the names in the sign-off.
    // ─────────────────────────────────────────────────────────────────────────
    const C = {
      navy: "#0F1B2D",
      navy2: "#1B2A41",
      ink: "#0F1B2D",
      muted: "#5B6B82",
      line: "#D5DCE6",
      line2: "#E8ECF2",
      rowAlt: "#F4F6F9",
      blue: "#2B4A9E",
      blueSoft: "#EEF2FB",
      orange: "#C2540A",
      orangeLight: "#FFB27A",
      pass: "#16794C",
      passSoft: "#E6F4EC",
      alt: "#9A5B00",
      miss: "#B42318",
      missSoft: "#FDF1F0",
      headerSub: "#C5D0E0",
      headerSub2: "#9FB0C8",
      boxBorder: "#3A4C68",
      headerSep: "#2A3B57",
      white: "#FFFFFF",
    } as const;

    const doc = new PDFDocument({
      size: "A4",
      layout: "landscape",
      margins: { top: 20, bottom: 32, left: 28, right: 28 },
      bufferPages: true,
    });
    // The renderer writes to memory, not to the response: the archive job and
    // the download must produce the same bytes from the same code path.
    const chunks: Buffer[] = [];
    const sink = new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
    });
    doc.pipe(sink);

    const PAGE_W = doc.page.width;
    const PAGE_H = doc.page.height;
    const LEFT = 28;
    const RIGHT = PAGE_W - 28;
    const CONTENT_W = RIGHT - LEFT;      // 785 pt of content on A4 landscape
    const CONTENT_BOTTOM = PAGE_H - 32;  // the footer sits below this line
    const TOP = 20;
    let y = TOP;

    // Logo: the real UCAL mark shipped in the SPA bundle, loaded once per render.
    // The drawn fallback keeps the report complete on installs without the asset.
    let logoPng: Buffer | null = null;
    try {
      const staticRoot = process.env.STATIC_ROOT
        ? path.resolve(process.env.STATIC_ROOT)
        : path.resolve(__dirname, "../../feeder-scanner/dist/public");
      logoPng = await fs.promises.readFile(path.join(staticRoot, "assets", "ucal-logo.png"));
    } catch (e) {
      log.warn("Session report: UCAL logo asset not readable; using drawn fallback");
    }

    const getModeLabel = () =>
      `Mode: ${String(reportSession.verificationMode ?? baseSession?.verificationMode ?? "AUTO").toUpperCase()} — STRICT`;

    // ── page furniture ──────────────────────────────────────────────────────
    const newPage = () => {
      doc.addPage({ size: "A4", layout: "landscape", margins: { top: 20, bottom: 32, left: 28, right: 28 } });
      y = TOP;
      // Slim running header, so a continuation page is identifiable at a glance.
      const h = 22;
      doc.fillColor(C.navy).rect(LEFT, y, CONTENT_W, h).fill();
      doc.fillColor(C.orange).rect(LEFT, y, 4, h).fill();
      doc.fillColor(C.white).font("Helvetica-Bold").fontSize(9)
        .text("SMT CHANGEOVER VERIFICATION REPORT", LEFT + 12, y + 7, { width: CONTENT_W * 0.6 });
      doc.fillColor(C.headerSub).font("Courier-Bold").fontSize(9)
        .text(reportSessionId, RIGHT - CONTENT_W * 0.4, y + 7, { width: CONTENT_W * 0.4 - 12, align: "right" });
      y += h + 6;
    };

    // A section title bar must never be stranded at the foot of a page: the bar, its
    // header row and at least one data row have to fit together.
    const ensureSpace = (needed: number) => {
      if (y + needed > CONTENT_BOTTOM) {
        newPage();
        return true;
      }
      return false;
    };

    // ── header band (page 1 only) ───────────────────────────────────────────
    const drawHeaderBand = () => {
      const bandH = 58;
      doc.roundedRect(LEFT, y, CONTENT_W, bandH, 3).fill(C.navy);
      doc.fillColor(C.orange).rect(LEFT, y, 4, bandH).fill();

      // Logo: real mark when the asset is readable, else the drawn fallback.
      const logoSize = 36;
      const logoX = LEFT + 14;
      const logoY = y + (bandH - logoSize) / 2;
      doc.roundedRect(logoX, logoY, logoSize, logoSize, 3).fill(C.white);
      if (logoPng) {
        doc.image(logoPng, logoX + 3, logoY + 3, { fit: [logoSize - 6, logoSize - 6] });
      } else {
        doc.fillColor(C.navy).font("Helvetica-Bold").fontSize(9)
          .text("UCAL", logoX, logoY + 12, { width: logoSize, align: "center" });
      }

      const textX = logoX + logoSize + 12;
      const idBoxW = 190;
      const textW = CONTENT_W - (textX - LEFT) - idBoxW - 24;

      doc.fillColor(C.white).font("Helvetica-Bold").fontSize(15)
        .text("SMT CHANGEOVER VERIFICATION REPORT", textX, y + 9, { width: textW });
      doc.fillColor(C.headerSub).font("Helvetica").fontSize(8.5)
        .text(`${CO_NAME}  •  SMT Manufacturing Quality System`, textX, y + 30, { width: textW });
      doc.fillColor(C.headerSub2).font("Helvetica").fontSize(7.5)
        .text(`Generated  ${fmtDate(new Date())}`, textX, y + 43, { width: textW });

      // The changeover ID is printed HERE and nowhere else.
      const boxH = 46;
      const boxX = RIGHT - idBoxW;
      const boxY = y + 6;
      doc.roundedRect(boxX, boxY, idBoxW, boxH, 3).fill(C.navy2);
      doc.strokeColor(C.boxBorder).lineWidth(1).roundedRect(boxX, boxY, idBoxW, boxH, 3).stroke();
      doc.fillColor(C.headerSub2).font("Helvetica-Bold").fontSize(7)
        .text("CHANGEOVER ID", boxX + 12, boxY + 7, { width: idBoxW - 24, characterSpacing: 0.6 });
      doc.fillColor(C.white).font("Courier-Bold").fontSize(11.5)
        .text(reportSessionId, boxX + 12, boxY + 18, { width: idBoxW - 24 });
      doc.fillColor(C.headerSub).font("Helvetica").fontSize(7.5)
        .text(getModeLabel(), boxX + 12, boxY + 33, { width: idBoxW - 74 });
      doc.fillColor(C.orangeLight).font("Helvetica-Bold").fontSize(7.5)
        .text("PAGE 1", boxX + idBoxW - 62, boxY + 33, { width: 50, align: "right" });

      y += bandH + 6;
    };

    // A changeover the machine submitted on its own, with feeders still missing, is not the
    // same record as one a person closed. The sentence is the server's own
    // `summary.autoSubmitNote` — the same string the xlsx header and the on-screen badge use,
    // so the three cannot drift apart. Absent entirely for a human submission.
    const drawAutoSubmitNotice = () => {
      if (!summary.autoSubmitNote) return;
      const noticeH = 13;
      doc.fillColor("#FDF3E7").rect(LEFT, y, CONTENT_W, noticeH).fill();
      doc.fillColor(C.orange).rect(LEFT, y, 3, noticeH).fill();
      doc.fillColor(C.orange).font("Helvetica-Bold").fontSize(6.8)
        .text(summary.autoSubmitNote.toUpperCase(), LEFT + 8, y + 3, { width: CONTENT_W - 16 });
      y += noticeH + 6;
    };

    // ── info grid (6 x 2) ───────────────────────────────────────────────────
    const drawInfoGrid = () => {
      const duration = formatPDFDuration(
        reportSession.startedAt ?? baseSession?.startTime,
        reportSession.completedAt ?? baseSession?.endTime,
      );
      const cells = [
        { label: "Panel ID", value: dash(reportSession.panelId ?? baseSession?.panelName), accent: C.pass },
        { label: "PCB / Part No.", value: dash(reportSession.pcbPartNumber ?? reportSession.panelId ?? baseSession?.panelName), accent: C.pass },
        { label: "Customer", value: dash(reportSession.customer ?? baseSession?.customerName), accent: C.pass },
        { label: "BOM Version", value: dash(reportSession.bomVersion ?? bom?.name), accent: C.blue },
        { label: "Shift", value: dash(reportSession.shift ?? baseSession?.shiftName), accent: C.blue },
        { label: "Shift Date", value: dash(baseSession?.shiftDate), accent: C.blue },
        { label: "Start Time", value: fmtTime(reportSession.startedAt ?? baseSession?.startTime), accent: C.blue },
        { label: "End Time", value: fmtTime(reportSession.completedAt ?? baseSession?.endTime), accent: C.blue },
        { label: "Duration", value: duration === "N/A" ? "—" : duration, accent: C.blue },
        { label: "Machine", value: dash(reportSession.machine), accent: C.orange },
        { label: "Line", value: dash(reportSession.line), accent: C.orange },
        { label: "Feeders", value: `${reportRows.length} total`, accent: C.orange },
      ];

      const cols = 6;
      const gap = 4;
      const cellW = (CONTENT_W - gap * (cols - 1)) / cols;
      const cellH = 25;

      cells.forEach((cell, index) => {
        const cx = LEFT + (index % cols) * (cellW + gap);
        const cy = y + Math.floor(index / cols) * (cellH + gap);
        doc.roundedRect(cx, cy, cellW, cellH, 3).fill(C.white);
        doc.strokeColor(C.line).lineWidth(1).roundedRect(cx, cy, cellW, cellH, 3).stroke();
        doc.fillColor(cell.accent).rect(cx, cy, 3, cellH).fill();
        doc.fillColor(C.muted).font("Helvetica-Bold").fontSize(6.8)
          .text(cell.label.toUpperCase(), cx + 8, cy + 4, { width: cellW - 13, characterSpacing: 0.3 });
        doc.fillColor(C.ink).font("Helvetica-Bold").fontSize(8.8)
          .text(cell.value, cx + 8, cy + 13, { width: cellW - 13 });
      });

      y += 2 * cellH + gap + 6;
    };

    // ── shared table pieces ─────────────────────────────────────────────────
    const drawColumnHeader = (
      columns: ReadonlyArray<{ label: string; w: number; blue?: boolean }>,
      height: number,
    ) => {
      let x = LEFT;
      for (const column of columns) {
        const w = (column.w / 100) * CONTENT_W;
        doc.fillColor(column.blue ? C.blue : C.navy).rect(x, y, w, height).fill();
        doc.strokeColor(C.headerSep).lineWidth(0.5).moveTo(x, y).lineTo(x, y + height).stroke();
        doc.fillColor(C.white).font("Helvetica-Bold").fontSize(6.8)
          .text(column.label.toUpperCase(), x + 4, y + (height - 8) / 2, { width: w - 8 });
        x += w;
      }
      doc.strokeColor(C.headerSep).lineWidth(0.5).moveTo(x, y).lineTo(x, y + height).stroke();
      y += height;
    };

    // A navy bar with rounded top corners and a square foot, so it sits flush on
    // the table header that follows it.
    const drawTitleBar = (title: string, subtitle: string) => {
      const h = 22;
      doc.roundedRect(LEFT, y, CONTENT_W, h, 3).fill(C.navy);
      doc.rect(LEFT, y + h - 4, CONTENT_W, 4).fill(C.navy);
      doc.fillColor(C.orange).rect(LEFT, y, 4, h).fill();
      doc.fillColor(C.white).font("Helvetica-Bold").fontSize(10.5)
        .text(title, LEFT + 12, y + 5, { width: CONTENT_W - 24 });
      const titleWidth = doc.widthOfString(title);
      doc.fillColor(C.headerSub2).font("Helvetica").fontSize(7.8)
        .text(subtitle, LEFT + 22 + titleWidth, y + 9, { width: CONTENT_W - titleWidth - 40 });
      y += h;
    };

    // A small rounded status chip ("APPROVED", "ACCEPTED").
    const drawPill = (
      text: string,
      px: number,
      py: number,
      maxWidth: number,
      tone: { fg: string; bg: string },
    ) => {
      const size = 6.5;
      const textWidth = doc.font("Helvetica-Bold").fontSize(size).widthOfString(text);
      const pillW = Math.min(maxWidth, textWidth + 14);
      const pillH = 11;
      doc.roundedRect(px, py, pillW, pillH, 9).fill(tone.bg);
      doc.fillColor(tone.fg).font("Helvetica-Bold").fontSize(size)
        .text(text, px, py + 2.5, { width: pillW, align: "center", lineBreak: false });
      return pillH;
    };

    // ── component verification table ─────────────────────────────────────────
    const VERIF_COLUMNS = [
      {
        label: "Feeder", w: 5, font: "Helvetica-Bold", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.feederNumber,
        color: () => C.ink,
      },
      {
        label: "Ref / Des", w: 12, font: "Helvetica", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.refDes,
        color: () => C.ink,
      },
      {
        label: "Description", w: 10.5, font: "Helvetica", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.description,
        color: () => C.ink,
      },
      {
        label: "Value", w: 8, font: "Helvetica", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.value,
        color: () => C.ink,
      },
      {
        label: "Pkg", w: 7, font: "Helvetica", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.pkgSize,
        color: () => C.ink,
      },
      {
        label: "Internal P/N", w: 9.5, font: "Helvetica", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.internalPartNo,
        color: () => C.ink,
      },
      {
        label: "Expected MPN", w: 15.5, font: "Courier", size: 7, align: "left" as const, blue: true,
        get: (r: (typeof verifRows)[number]) => (r.expectedMpns.length ? r.expectedMpns.join("\n") : "—"),
        color: (r: (typeof verifRows)[number]) => (r.expectedMpns.length ? C.blue : C.muted),
      },
      {
        label: "Scanned Spool", w: 12, font: "Courier-Bold", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.scannedSpool,
        color: (r: (typeof verifRows)[number]) =>
          !r.hasScan ? C.muted : r.status === "MISS" ? C.miss : C.pass,
      },
      {
        label: "Matched As", w: 8, font: "Helvetica", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.matchedAs,
        color: (r: (typeof verifRows)[number]) => (r.matchedAs === "—" ? C.muted : C.ink),
      },
      {
        label: "Status", w: 5, font: "Helvetica-Bold", size: 7.5, align: "center" as const,
        get: (r: (typeof verifRows)[number]) => r.status,
        color: (r: (typeof verifRows)[number]) =>
          r.status === "PASS" ? C.pass : r.status === "ALT" ? C.alt : C.miss,
      },
      {
        label: "Time", w: 7.5, font: "Courier", size: 7.5, align: "left" as const,
        get: (r: (typeof verifRows)[number]) => r.scannedAt,
        color: () => C.ink,
      },
    ];
    const verifWidths = VERIF_COLUMNS.map((column) => (column.w / 100) * CONTENT_W);

    // The feeder id gets its own size. The column is narrow, and a feeder number
    // broken across two lines ("YSMF02" / "1") reads as two different feeders.
    const verifCells = (row: (typeof verifRows)[number]) => {
      const feederWidth = verifWidths[0] - 8;
      let feederSize = 7.5;
      while (
        feederSize > 5.5 &&
        doc.font("Helvetica-Bold").fontSize(feederSize).widthOfString(row.feederNumber) > feederWidth
      ) {
        feederSize -= 0.5;
      }
      return VERIF_COLUMNS.map((column, index) => ({
        text: column.get(row),
        font: column.font,
        size: index === 0 ? feederSize : column.size,
        color: column.color(row),
        align: column.align,
      }));
    };

    const drawVerifHeader = () => drawColumnHeader(VERIF_COLUMNS, 13);

    const drawVerifRow = (row: (typeof verifRows)[number]) => {
      const cells = verifCells(row).map((cell, index) => ({
        ...cell,
        height: doc
          .font(cell.font)
          .fontSize(cell.size)
          .heightOfString(cell.text, { width: verifWidths[index] - 8 }),
      }));
      const rowH = Math.max(14, Math.ceil(Math.max(...cells.map((cell) => cell.height)) + 4));

      const background = row.isMiss ? C.missSoft : row.rowIndex % 2 === 0 ? C.white : C.rowAlt;
      doc.fillColor(background).rect(LEFT, y, CONTENT_W, rowH).fill();

      let x = LEFT;
      cells.forEach((cell, index) => {
        const w = verifWidths[index];
        // The Expected MPN column keeps its own tint even on a missed row.
        if (index === 6) doc.fillColor(C.blueSoft).rect(x, y, w, rowH).fill();
        doc.fillColor(cell.color).font(cell.font).fontSize(cell.size).text(cell.text, x + 4, y + 2, {
          width: w - 8,
          align: cell.align,
          lineBreak: true,
          characterSpacing: index === 9 ? 0.4 : 0,
        });
        x += w;
      });

      doc.strokeColor(C.line2).lineWidth(0.5).moveTo(LEFT, y + rowH).lineTo(RIGHT, y + rowH).stroke();
      y += rowH;
    };

    const drawVerificationTable = () => {
      // Section title: a short orange dash, then the name.
      doc.fillColor(C.orange).rect(LEFT, y + 3, 14, 3).fill();
      doc.fillColor(C.ink).font("Helvetica-Bold").fontSize(10.5)
        .text("Component Verification Details", LEFT + 20, y, { width: CONTENT_W - 20 });
      y += 16;

      drawVerifHeader();
      for (const row of verifRows) {
        const probe = verifCells(row).map((cell, index) =>
          doc.font(cell.font).fontSize(cell.size).heightOfString(cell.text, {
            width: verifWidths[index] - 8,
          }),
        );
        const rowH = Math.max(14, Math.ceil(Math.max(...probe) + 4));
        // A row is never split across pages: it moves whole to the next one.
        if (y + rowH > CONTENT_BOTTOM) {
          newPage();
          drawVerifHeader();
        }
        drawVerifRow(row);
      }
    };

    // ── legend ──────────────────────────────────────────────────────────────
    const drawLegend = () => {
      const items = [
        { color: C.pass, label: "Verified — Primary MPN matched" },
        { color: C.alt, label: "Alternate — BOM-approved MPN2/MPN3" },
        { color: C.miss, label: "Mismatch — rejected (no BOM match)" },
        { color: C.blue, label: "Expected MPN — matched option only; all BOM options are listed for missed feeders" },
      ];
      const swatch = 9;
      const pad = 5;
      const size = 7.5;
      const widths = items.map((item) => doc.font("Helvetica").fontSize(size).widthOfString(item.label));
      const used = widths.reduce((sum, width) => sum + width + swatch + pad, 0);
      const gap = Math.max(10, (CONTENT_W - used) / (items.length - 1));

      let x = LEFT;
      items.forEach((item, index) => {
        doc.roundedRect(x, y + 1, swatch, swatch, 2).fill(item.color);
        doc.fillColor(C.muted).font("Helvetica").fontSize(size)
          .text(item.label, x + swatch + pad, y, { width: widths[index] + 1, lineBreak: false });
        x += swatch + pad + widths[index] + gap;
      });
      y += 14;
    };

    // ── splicing records ────────────────────────────────────────────────────
    const drawSpliceTable = () => {
      if (spliceRows.length === 0) return;

      ensureSpace(22 + 13 + 20);
      drawTitleBar(
        "Splicing Records",
        `${spliceRows.length} material continuity event(s) recorded during this changeover`,
      );

      const columns = [
        { label: "Time", w: 9 },
        { label: "Feeder", w: 9 },
        { label: "Old Spool", w: 20 },
        { label: "New Spool", w: 20 },
        { label: "Lot Code", w: 15 },
        { label: "Match Field", w: 14 },
        { label: "Duration", w: 13 },
      ];
      const widths = columns.map((column) => (column.w / 100) * CONTENT_W);
      const drawSpliceHeader = () => drawColumnHeader(columns, 13);

      drawSpliceHeader();
      spliceRows.forEach((row, index) => {
        const values = [
          dash(row.splicedAt),
          dash(row.feederNumber),
          dash(row.oldSpoolBarcode),
          dash(row.newSpoolBarcode),
          dash(row.newSpoolLot),
          dash(row.matchedField),
          dash(row.durationText),
        ];
        const rowH = Math.max(16, Math.ceil(Math.max(...values.map((value, i) =>
          doc.font("Helvetica").fontSize(7.5).heightOfString(value, { width: widths[i] - 12 }),
        )) + 4));

        if (y + rowH > CONTENT_BOTTOM) {
          newPage();
          drawSpliceHeader();
        }

        doc.fillColor(index % 2 === 0 ? C.white : C.rowAlt).rect(LEFT, y, CONTENT_W, rowH).fill();
        let x = LEFT;
        values.forEach((value, i) => {
          doc.fillColor(C.ink).font(i === 1 ? "Helvetica-Bold" : "Helvetica").fontSize(7.5)
            .text(value, x + 6, y + 2, { width: widths[i] - 12, align: i === 6 ? "center" : "left" });
          x += widths[i];
        });
        doc.strokeColor(C.line2).lineWidth(0.5).moveTo(LEFT, y + rowH).lineTo(RIGHT, y + rowH).stroke();
        y += rowH;
      });
      y += 6;
    };

    // ── component deviations ────────────────────────────────────────────────
    const drawDeviationTable = () => {
      if (deviations.length === 0) return;

      ensureSpace(22 + 13 + 34);
      drawTitleBar(
        "Component Deviations",
        `${deviations.length} substituted component(s) recorded against this changeover`,
      );

      const columns = [
        { label: "Feeder", w: 5 },
        { label: "BOM Requires", w: 17 },
        { label: "Using Instead", w: 12 },
        { label: "Reason", w: 9 },
        { label: "Remarks", w: 17 },
        { label: "Reference", w: 9 },
        { label: "Raised By", w: 7 },
        { label: "QA", w: 9 },
        { label: "QA Detail", w: 15 },
      ];
      const widths = columns.map((column) => (column.w / 100) * CONTENT_W);
      const drawDeviationHeader = () => drawColumnHeader(columns, 13);

      drawDeviationHeader();
      const tableTop = y;
      for (const deviation of deviations) {
        const remark = dash(deviation.remarks);
        const qaRemark = deviation.qaRemarks ? `QA: ${deviation.qaRemarks}` : "";
        const values = [
          dash(deviation.feederNumber),
          dash(deviation.standardComponent),
          dash(deviation.deviationComponent),
          dash(deviation.reason),
          remark,
          dash(deviation.referenceNumber),
          dash(deviation.raisedByName),
          deviation.qaStatus,
          dash(deviation.qaDetail),
        ];
        const fonts = ["Helvetica-Bold", "Helvetica", "Courier-Bold", "Helvetica", "Helvetica", "Courier", "Helvetica", "Helvetica", "Helvetica"];
        const heights = values.map((value, index) =>
          doc.font(fonts[index]).fontSize(7).heightOfString(value, { width: widths[index] - 8 }),
        );
        const qaRemarkHeight = qaRemark
          ? doc.font("Helvetica").fontSize(7).heightOfString(qaRemark, { width: widths[4] - 8 })
          : 0;
        const rowH = Math.max(16, Math.ceil(Math.max(...heights) + qaRemarkHeight + 4));

        if (y + rowH > CONTENT_BOTTOM) {
          newPage();
          drawDeviationHeader();
        }

        doc.fillColor(C.white).rect(LEFT, y, CONTENT_W, rowH).fill();
        let x = LEFT;
        values.forEach((value, index) => {
          const w = widths[index];
          if (index === 7) {
            const status = value.toLowerCase();
            const tone = status === "approved"
              ? { fg: C.pass, bg: C.passSoft }
              : status === "rejected"
                ? { fg: C.miss, bg: C.missSoft }
                : { fg: C.alt, bg: "#FDF3E7" };
            drawPill(value.toUpperCase(), x + 3, y + 2, w - 6, tone);
          } else {
            doc.fillColor(C.ink).font(fonts[index]).fontSize(7)
              .text(value, x + 4, y + 2, { width: w - 8 });
            // QA's decision note rides with the operator's remark.
            if (index === 4 && qaRemark) {
              const remarkHeight = doc.font("Helvetica").fontSize(7).heightOfString(value, { width: w - 8 });
              doc.fillColor(C.muted).font("Helvetica").fontSize(7)
                .text(qaRemark, x + 4, y + 2 + remarkHeight, { width: w - 8 });
            }
          }
          x += w;
        });
        let separator = LEFT;
        widths.forEach((w, index) => {
          if (index > 0) {
            doc.strokeColor(C.line).lineWidth(0.5).moveTo(separator, y).lineTo(separator, y + rowH).stroke();
          }
          separator += w;
        });
        doc.strokeColor(C.line).lineWidth(0.5).moveTo(LEFT, y + rowH).lineTo(RIGHT, y + rowH).stroke();
        y += rowH;
      }
      // The table is framed, but the title bar above it already draws the top edge.
      doc.strokeColor(C.line).lineWidth(1)
        .moveTo(LEFT, tableTop).lineTo(LEFT, y).lineTo(RIGHT, y).lineTo(RIGHT, tableTop).stroke();
      y += 6;
    };

    // ── shift handovers ─────────────────────────────────────────────────────
    const drawHandoverTable = () => {
      if (handovers.length === 0) return;

      ensureSpace(22 + 13 + 30);
      drawTitleBar(
        "Shift Handovers",
        `${handovers.length} handover(s) recorded during this changeover`,
      );

      const columns = [
        { label: "Initiated", w: 15 },
        { label: "From Operator", w: 10 },
        { label: "To Operator", w: 11 },
        { label: "Shift Output", w: 8 },
        { label: "Remark", w: 20 },
        { label: "Supervisor", w: 12 },
        { label: "QA", w: 12 },
        { label: "Status", w: 12 },
      ];
      const widths = columns.map((column) => (column.w / 100) * CONTENT_W);
      const drawHandoverHeader = () => drawColumnHeader(columns, 13);

      drawHandoverHeader();
      const tableTop = y;
      for (const handover of handovers) {
        const values = [
          fmtStamp(handover.initiatedAt),
          titleCase(handover.fromOperatorName),
          titleCase(handover.toOperatorName),
          handover.productionQty != null ? String(handover.productionQty) : "—",
          dash(handover.remarks),
          titleCase(handover.supervisorName),
          titleCase(handover.qaName),
          handover.status,
        ];
        const fonts = ["Courier", "Helvetica-Bold", "Helvetica-Bold", "Helvetica-Bold", "Helvetica", "Helvetica", "Helvetica", "Helvetica"];
        const rowH = Math.max(16, Math.ceil(Math.max(...values.map((value, index) =>
          doc.font(fonts[index]).fontSize(7).heightOfString(value, { width: widths[index] - 8 }),
        )) + 4));

        if (y + rowH > CONTENT_BOTTOM) {
          newPage();
          drawHandoverHeader();
        }

        doc.fillColor(C.white).rect(LEFT, y, CONTENT_W, rowH).fill();
        let x = LEFT;
        values.forEach((value, index) => {
          const w = widths[index];
          if (index === 7) {
            const accepted = value.toLowerCase() === "accepted";
            drawPill(
              value.toUpperCase(),
              x + w / 2 - 26,
              y + 2,
              52,
              accepted ? { fg: C.pass, bg: C.passSoft } : { fg: C.alt, bg: "#FDF3E7" },
            );
          } else {
            doc.fillColor(C.ink).font(fonts[index]).fontSize(7).text(value, x + 4, y + 2, {
              width: w - 8,
              align: index === 3 ? "center" : "left",
            });
          }
          x += w;
        });
        let separator = LEFT;
        widths.forEach((w, index) => {
          if (index > 0) {
            doc.strokeColor(C.line).lineWidth(0.5).moveTo(separator, y).lineTo(separator, y + rowH).stroke();
          }
          separator += w;
        });
        doc.strokeColor(C.line).lineWidth(0.5).moveTo(LEFT, y + rowH).lineTo(RIGHT, y + rowH).stroke();
        y += rowH;
      }
      doc.strokeColor(C.line).lineWidth(1)
        .moveTo(LEFT, tableTop).lineTo(LEFT, y).lineTo(RIGHT, y).lineTo(RIGHT, tableTop).stroke();
      y += 6;
    };

    // ── approvals & sign-off ────────────────────────────────────────────────
    const drawApprovals = () => {
      // The title bar and the table belong on the same page (title 22 + header 13 + 4 rows).
      ensureSpace(22 + 13 + 4 * 20);
      drawTitleBar("Approvals & Sign-off", "Acknowledged by the listed roles under standard changeover protocol");

      // Wet-ink sheet: the name column carries the system data, while Signature and Date
      // stay ruled writing lines the signer fills by hand — a printed name on the writing
      // line read as if it were the signature.
      const startStamp = reportSession.startedAt ?? baseSession?.startTime;
      const endStamp = reportSession.completedAt ?? baseSession?.endTime;
      const startDay = fmtDate(startStamp);
      const endDay = fmtDate(endStamp);
      const roles = [
        { label: "Supervisor", name: reportSession.supervisorName ?? baseSession?.supervisorName, date: startDay },
        { label: "Operator", name: reportSession.operatorName ?? baseSession?.operatorName, date: startDay },
        { label: "QA Engineer", name: reportSession.qaName ?? baseSession?.qaName, date: endDay },
        { label: "Production Manager", name: "", date: "" },
      ];

      const columns = [
        { label: "Role", w: 22 },
        { label: "Printed Name", w: 28 },
        { label: "Signature", w: 30 },
        { label: "Date", w: 20 },
      ];
      const widths = columns.map((column) => (column.w / 100) * CONTENT_W);
      const rowH = 20;

      drawColumnHeader(columns, 13);
      roles.forEach((role, index) => {
        doc.fillColor(index % 2 === 0 ? C.white : C.rowAlt).rect(LEFT, y, CONTENT_W, rowH).fill();
        const cells = [role.label, dash(titleCase(role.name)), "", dash(role.date)];
        let x = LEFT;
        cells.forEach((cell, cellIndex) => {
          const w = widths[cellIndex];
          doc.fillColor(C.ink).font("Helvetica").fontSize(7.5)
            .text(cell, x + 4, y + (rowH - 9) / 2, { width: w - 8, lineBreak: false });
          x += w;
        });
        // The ruled line sits inside the Signature column only.
        doc.strokeColor(C.line).lineWidth(0.7)
          .moveTo(LEFT + widths[0] + widths[1] + 4, y + rowH - 5)
          .lineTo(LEFT + widths[0] + widths[1] + widths[2] - 4, y + rowH - 5).stroke();
        doc.strokeColor(C.line2).lineWidth(0.5)
          .moveTo(LEFT, y + rowH).lineTo(RIGHT, y + rowH).stroke();
        y += rowH;
      });
    };

    // ── footer on every page ────────────────────────────────────────────────
    const drawFooters = () => {
      const range = doc.bufferedPageRange();
      for (let index = range.start; index < range.start + range.count; index += 1) {
        doc.switchToPage(index);
        // The footer is drawn at the very bottom of the page, so auto-paging must be
        // switched off for it — otherwise PDFKit can start a blank page of its own.
        const bottomMargin = doc.page.margins.bottom;
        doc.page.margins.bottom = 0;
        doc.fillColor(C.muted).font("Helvetica").fontSize(7.5)
          .text(`SMT Changeover Verification Report · ${reportSessionId}`, LEFT, PAGE_H - 24, {
            width: CONTENT_W / 2,
            lineBreak: false,
          });
        doc.fillColor(C.muted).font("Helvetica").fontSize(7.5)
          .text(`Page ${index - range.start + 1} of ${range.count}`, RIGHT - CONTENT_W / 2, PAGE_H - 24, {
            width: CONTENT_W / 2,
            align: "right",
            lineBreak: false,
          });
        doc.page.margins.bottom = bottomMargin;
      }
    };

    drawHeaderBand();
    drawAutoSubmitNotice();
    drawInfoGrid();
    drawVerificationTable();
    drawLegend();
    drawSpliceTable();
    drawDeviationTable();
    drawHandoverTable();
    drawApprovals();
    drawFooters();
    doc.end();
    await new Promise<void>((resolve, reject) => {
      sink.on("finish", () => resolve());
      sink.on("error", reject);
    });

    // UTF-8 BOM + ISO timestamps: Excel opens it as UTF-8 and every column sorts.
    const csvCell = (value: unknown): string => {
      const text = value == null ? "" : String(value);
      return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const isoTimestamp = (value: unknown): string => {
      if (!value) return "";
      const date = new Date(value as string);
      return Number.isNaN(date.getTime()) ? "" : date.toISOString();
    };
    const csvHeader = [
      "Changeover ID", "Session ID", "Started At", "Completed At", "Changeover Status",
      "Customer", "Machine", "Line", "Shift", "Operator", "Supervisor", "QA",
      "Feeder", "Ref / Des", "Description", "Value", "Package", "Internal P/N",
      "Expected MPN", "Scanned Spool", "Matched As", "Verification Status", "Scanned At",
    ];
    const csvMeta = [
      reportSessionId, sessionId, isoTimestamp(reportSession.startedAt), isoTimestamp(reportSession.completedAt),
      reportSession.status ?? "", reportSession.customer ?? "", reportSession.machine ?? "",
      reportSession.line ?? "", reportSession.shift ?? "",
      reportSession.operatorName ?? "", reportSession.supervisorName ?? "", reportSession.qaName ?? "",
    ];
    const csvLines = [
      csvHeader,
      ...verifRows.map((row) => [
        ...csvMeta,
        row.feederNumber, row.refDes, row.description, row.value, row.pkgSize, row.internalPartNo,
        row.expectedMpns.join(" | "), row.scannedSpool, row.matchedAs, row.status,
        isoTimestamp(reportRows[row.rowIndex]?.scannedAt),
      ]),
    ].map((cells) => cells.map(csvCell).join(",")).join("\r\n");

    return {
      data: Buffer.concat(chunks),
      fileName: `SMT_Report_${reportSessionId}.pdf`,
      csv: `\uFEFF${csvLines}\r\n`,
    };
  } catch (err) {
    log.error(err);
    throw err;
  }
}

/** Everything the archive writes for one session, in one place. */
export async function buildSessionReportFiles(sessionId: number): Promise<{
  pdf: Buffer; csv: Buffer; baseName: string;
}> {
  const rendered = await renderSessionReportPdf(sessionId, logger);
  return {
    pdf: rendered.data,
    csv: Buffer.from(rendered.csv, "utf8"),
    baseName: rendered.fileName.replace(/\.pdf$/i, ""),
  };
}

/** Archive one session report to the primary root and the mirror. */
export async function archiveSessionReport(sessionId: number): Promise<ArchiveResult> {
  const files = await buildSessionReportFiles(sessionId);
  return archiveReport({
    reportType: "session-report",
    entityId: String(sessionId),
    baseName: files.baseName,
    files: [
      { name: `${files.baseName}.pdf`, data: files.pdf },
      { name: `${files.baseName}.csv`, data: files.csv },
    ],
  });
}

/**
 * Fire the archive after a submit has committed. The request does not wait for
 * a NAS: a failed copy is retried by the background sweeper.
 */
export function queueSessionReportArchive(sessionId: number): void {
  setImmediate(() => {
    void archiveSessionReport(sessionId).catch((err) => {
      logger.error({ err, sessionId }, "submit-time report archive failed");
    });
  });
}

// The retry job rebuilds a failed report through the same renderer.
registerArchiveSource(async (entityId) => {
  const sessionId = Number(entityId);
  if (!Number.isFinite(sessionId)) return null;
  const files = await buildSessionReportFiles(sessionId);
  return {
    reportType: "session-report",
    entityId,
    baseName: files.baseName,
    files: [
      { name: `${files.baseName}.pdf`, data: files.pdf },
      { name: `${files.baseName}.csv`, data: files.csv },
    ],
  };
});

router.get("/sessions/:sessionId/report/pdf", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    // The archive is canonical: serve its bytes so a download can never drift
    // from what was filed at submit time.
    const archived = await readArchivedReport("session-report", String(sessionId), "pdf");
    if (archived) {
      res.setHeader("Content-Type", "application/pdf");
      res.setHeader("Content-Disposition", `attachment; filename="${archived.fileName}"`);
      res.end(archived.data);
      return;
    }

    const rendered = await renderSessionReportPdf(sessionId, req.log);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${rendered.fileName}"`);
    res.end(rendered.data);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    req.log.error(err);
    res.status(500).json({ error: "Failed to generate session report PDF" });
  }
});

router.get("/sessions/:sessionId/report/csv", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isFinite(sessionId)) {
      res.status(400).json({ error: "Invalid sessionId" });
      return;
    }

    const archived = await readArchivedReport("session-report", String(sessionId), "csv");
    if (archived) {
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${archived.fileName}"`);
      res.end(archived.data);
      return;
    }

    const rendered = await renderSessionReportPdf(sessionId, req.log);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${rendered.fileName.replace(/\.pdf$/i, ".csv")}"`);
    res.end(rendered.csv);
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    req.log.error(err);
    res.status(500).json({ error: "Failed to generate session report CSV" });
  }
});

// ─── Per-report archive status + retry ─────────────────────────────────
// The admin report page shows exactly where this report was filed (primary and
// mirror), its checksum and attempt state; a supervisor can retry a missing
// copy without touching the settings page.
router.get("/sessions/:sessionId/report/archive", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  const sessionId = Number(req.params.sessionId);
  if (!Number.isInteger(sessionId)) {
    res.status(400).json({ error: "Invalid session id" });
    return;
  }
  const [row] = await db
    .select()
    .from(reportArchiveRecordTable)
    .where(and(
      eq(reportArchiveRecordTable.reportType, "session-report"),
      eq(reportArchiveRecordTable.relatedEntityId, String(sessionId)),
    ))
    .limit(1);
  res.json({ archive: row ?? null });
});

router.post("/sessions/:sessionId/report/archive/retry", requireRole("supervisor", "admin"), async (req: AuthRequest, res) => {
  const sessionId = Number(req.params.sessionId);
  if (!Number.isInteger(sessionId)) {
    res.status(400).json({ error: "Invalid session id" });
    return;
  }
  const result = await retryArchiveRecord("session-report", String(sessionId));
  if (!result.found) {
    res.status(404).json({ error: "archive_record_not_found" });
    return;
  }
  if (!result.retried) {
    res.status(409).json({ error: "archive_retry_failed", message: result.error ?? "Archive could not be rebuilt." });
    return;
  }
  res.json(result);
});

// Module 6: Excel export of the final changeover report. Two sheets — a
// Summary (header + counts + production figures) and a Components table
// mirroring the PDF report rows.
router.get("/sessions/:sessionId/report/xlsx", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    if (!Number.isInteger(sessionId)) {
      res.status(400).json({ error: "Invalid session id" });
      return;
    }
    const payload = await buildSessionReportPayload(sessionId);
    if (!payload) {
      res.status(404).json({ error: "Session not found" });
      return;
    }
    const { session: s, summary, reportRows, deviations, handovers } = payload;
    const reportId = formatSmtSessionId(s.startedAt ? new Date(s.startedAt) : new Date(), s.id);

    const wb = new ExcelJS.Workbook();
    wb.creator = "SMT Verification";
    wb.created = new Date();

    const fmt = (v: unknown) => (v === null || v === undefined || v === "" ? "—" : String(v));
    const summarySheet = wb.addWorksheet("Summary");
    summarySheet.columns = [
      { header: "Field", key: "field", width: 26 },
      { header: "Value", key: "value", width: 40 },
    ];
    const infoRows: [string, unknown][] = [
      ["Changeover ID", reportId],
      ["Status", s.status],
      ["Panel / PCB", s.panelId ?? s.pcbPartNumber],
      ["Customer", s.customer],
      ["BOM Version", s.bomVersion],
      ["Line", s.line],
      ["Machine", s.machine],
      ["Shift", s.shift],
      ["Verification Mode", s.verificationMode],
      ["Operator", s.operatorName],
      ["Supervisor", s.supervisorName],
      ["QA", s.qaName],
      ["Started At", s.startedAt ? new Date(s.startedAt).toLocaleString() : null],
      ["Completed At", s.completedAt ? new Date(s.completedAt).toLocaleString() : null],
      ["Duration (min)", s.durationMinutes],
      ["Total BOM Items", summary.totalBomItems],
      ["Scanned", summary.scannedCount],
      ["Verified (OK)", summary.okCount],
      ["Rejected", summary.rejectCount],
      ["Missing", summary.missingCount],
      ["Completion %", summary.completionPercent],
      // Phase 1.4. A SUMMARY row, not a per-row column — so it cannot repeat down the sheet, and it
      // prints the server-rendered sentence rather than the renderer inventing its own wording.
      ...(summary.autoSubmitNote ? ([["Auto-submitted", summary.autoSubmitNote]] as [string, unknown][]) : []),
      ["Total Production Quantity", s.totalProductionQuantity],
      ["Current Cycle Time (s)", s.currentCycleTime],
      ["Total Output Units", s.totalOutputUnits],
    ];
    for (const [field, value] of infoRows) {
      summarySheet.addRow({ field, value: fmt(value) });
    }
    summarySheet.getRow(1).font = { bold: true };

    const comp = wb.addWorksheet("Components");
    comp.columns = [
      { header: "#", key: "idx", width: 5 },
      { header: "Feeder", key: "feeder", width: 12 },
      { header: "Ref/Location", key: "ref", width: 16 },
      { header: "Description", key: "desc", width: 30 },
      { header: "Value", key: "value", width: 14 },
      { header: "Package", key: "pkg", width: 14 },
      { header: "Internal Part No", key: "ipn", width: 18 },
      { header: "MPN1", key: "mpn1", width: 18 },
      { header: "Scanned Value", key: "scanned", width: 20 },
      { header: "Matched Field", key: "matched", width: 14 },
      { header: "Matched Make", key: "make", width: 14 },
      { header: "Lot Code", key: "lot", width: 14 },
      { header: "Status", key: "status", width: 10 },
      { header: "Scanned At", key: "at", width: 22 },
    ];
    reportRows.forEach((row: any, i: number) => {
      comp.addRow({
        idx: i + 1,
        feeder: fmt(row.feederNumber),
        ref: fmt(row.referenceLocation),
        desc: fmt(row.description),
        value: fmt(row.value),
        pkg: fmt(row.packageDescription ?? row.packageType),
        ipn: fmt(row.internalPartNumber),
        mpn1: fmt(row.mpn1),
        scanned: fmt(row.scannedValue),
        matched: fmt(row.matchedField),
        make: fmt(row.matchedMake),
        lot: fmt(row.lotCode),
        status: row.scanStatus === "verified" ? "PASS" : row.scanStatus === "failed" ? "FAIL" : "MISS",
        at: row.scannedAt ? new Date(row.scannedAt).toLocaleString() : "—",
      });
    });
    comp.getRow(1).font = { bold: true };

    // Only when there is something to show — a changeover with no deviations keeps the two-sheet
    // workbook it has always had.
    if (deviations.length > 0) {
      const dev = wb.addWorksheet("Deviations");
      dev.columns = [
        { header: "#", key: "idx", width: 5 },
        { header: "Feeder", key: "feeder", width: 12 },
        { header: "BOM Requires", key: "standard", width: 24 },
        { header: "Using Instead", key: "used", width: 24 },
        { header: "Reason", key: "reason", width: 32 },
        { header: "Remarks", key: "remarks", width: 32 },
        { header: "QA Remarks", key: "qaRemarks", width: 32 },
        { header: "Reference", key: "ref", width: 16 },
        { header: "Raised By", key: "raisedBy", width: 18 },
        { header: "QA", key: "qa", width: 12 },
        { header: "QA Approver", key: "approver", width: 18 },
        { header: "QA Detail", key: "detail", width: 50 },
      ];
      deviations.forEach((d, i: number) => {
        dev.addRow({
          idx: i + 1,
          feeder: fmt(d.feederNumber),
          standard: fmt(d.standardComponent),
          used: fmt(d.deviationComponent),
          reason: fmt(d.reason),
          remarks: fmt(d.remarks),
          qaRemarks: fmt(d.qaRemarks),
          ref: fmt(d.referenceNumber),
          raisedBy: fmt(d.raisedByName),
          qa: fmt(d.qaStatus),
          approver: fmt(d.qaApproverName),
          detail: fmt(d.qaDetail),
        });
      });
      dev.getRow(1).font = { bold: true };
    }

    // The session row names one operator/supervisor/QA — the LAST pair, because each handover
    // accept rewrites it. The shifts that ran before that are only in this list.
    if (handovers.length > 0) {
      const ho = wb.addWorksheet("Handovers");
      ho.columns = [
        { header: "#", key: "idx", width: 5 },
        { header: "Initiated", key: "initiated", width: 22 },
        { header: "From Operator", key: "from", width: 20 },
        { header: "To Operator", key: "to", width: 20 },
        { header: "Shift Output", key: "qty", width: 12 },
        { header: "Remark", key: "remarks", width: 32 },
        { header: "Supervisor (at accept)", key: "supervisor", width: 22 },
        { header: "QA (at accept)", key: "qa", width: 22 },
        { header: "Accepted", key: "accepted", width: 22 },
        { header: "Status", key: "status", width: 12 },
      ];
      const when = (value: string | Date | null) =>
        value && !Number.isNaN(new Date(value).getTime()) ? new Date(value).toLocaleString() : "—";
      handovers.forEach((h, i: number) => {
        ho.addRow({
          idx: i + 1,
          initiated: when(h.initiatedAt),
          from: fmt(h.fromOperatorName),
          to: fmt(h.toOperatorName),
          qty: fmt(h.productionQty),
          remarks: fmt(h.remarks),
          supervisor: fmt(h.supervisorName),
          qa: fmt(h.qaName),
          accepted: when(h.acceptedAt),
          status: fmt(h.status),
        });
      });
      ho.getRow(1).font = { bold: true };
    }

    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", `attachment; filename="SMT_Report_${reportId}.xlsx"`);
    await wb.xlsx.write(res);
    res.end();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to generate session report Excel" });
  }
});

// Upper bound on one bulk delete. The client's tick list is capped far below
// this; the limit exists so a hand-rolled request cannot ask for an unbounded
// UPDATE. Recoverable either way — this is the same soft delete as the
// single-session route below.
const MAX_BULK_DELETE = 500;

/** `deletedBy` is a display name, not an id — resolved from the acting user. */
async function resolveDeletedBy(req: AuthRequest): Promise<string> {
  const actorId = req.actor?.userId;
  if (!actorId) return "unknown";
  const [user] = await db
    .select({ name: usersTable.name })
    .from(usersTable)
    .where(eq(usersTable.id, actorId));
  return user?.name || "unknown";
}

// Session History's tick-and-delete. One request and one UPDATE: looping the
// single-session route would spend N round trips against the shared 200/min
// per-IP limiter, and a failure part-way through would leave the batch half
// deleted with no count to report. Soft, like the route below — rows land in
// Trash and stay recoverable, and audit_logs rows are never touched.
router.post("/sessions/bulk-delete", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const ids = (req.body as { sessionIds?: unknown } | undefined)?.sessionIds;
    if (!Array.isArray(ids) || ids.length === 0) {
      res.status(400).json({ error: "sessionIds must be a non-empty array" });
      return;
    }
    if (ids.length > MAX_BULK_DELETE) {
      res.status(400).json({ error: `Cannot delete more than ${MAX_BULK_DELETE} sessions at once` });
      return;
    }
    const sessionIds = ids.map(Number);
    if (sessionIds.some((id) => !Number.isInteger(id) || id <= 0)) {
      res.status(400).json({ error: "sessionIds must be positive integers" });
      return;
    }

    const deletedByName = await resolveDeletedBy(req);
    const deleted = await db
      .update(sessionsTable)
      .set({ deletedAt: new Date(), deletedBy: deletedByName })
      .where(inArray(sessionsTable.id, sessionIds))
      .returning({ id: sessionsTable.id });

    res.json({ deleted: deleted.length });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete sessions" });
  }
});

router.delete("/sessions/:sessionId", requireRole("qa", "supervisor", "admin"), async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const deletedByName = await resolveDeletedBy(req);

    // Check if session exists
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Soft delete: set deletedAt timestamp and deletedBy instead of hard deleting
    await db
      .update(sessionsTable)
      .set({ deletedAt: new Date(), deletedBy: deletedByName })
      .where(eq(sessionsTable.id, sessionId));

    res.status(204).send();
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to delete session" });
  }
});

router.delete("/sessions/:sessionId/scans", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const userId = req.actor?.username || "unknown";

    // Check if session exists
    const [session] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    if (!session) {
      res.status(404).json({ error: "Session not found" });
      return;
    }

    // Hard delete all scan records for this session
    const result = await db
      .delete(scanRecordsTable)
      .where(eq(scanRecordsTable.sessionId, sessionId));

    // Log the action
    req.log.info({ sessionId, deletedBy: userId }, "Session scans cleared");

    // This is an irreversible evidence wipe (scans bypass the trash bin), so
    // it gets a chained audit row like every other permanent delete.
    const actor = req.actor;
    await auditDomainEvent({
      entityType: "session",
      entityId: String(sessionId),
      action: "session_scans_cleared",
      changedBy: actor?.id ?? null,
      actorRole: actor?.role ?? null,
      newValue: JSON.stringify({ sessionId, deletedCount: result.rowCount || 0 }),
      description: `All ${result.rowCount || 0} scan record(s) of changeover #${sessionId} permanently cleared by ${actor?.name ?? userId}`,
    });

    res.json({ deletedCount: result.rowCount || 0 });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to clear session scans" });
  }
});

// --- Changeover splice-workflow lock (server-persisted) -----------------------
// The Splicing screen locks a changeover after RETRY_LIMIT failed scans on one
// step. These routes persist that lock against the session so logout/login or a
// page reload can no longer clear it — only a supervisor/QA override
// (splice-clear mode=override, which also unlocks the failed step) or a
// successfully saved splice (mode=save, resets every step) does. Gated exactly
// like the splice POST above: an operator must own the changeover, privileged
// roles pass.
const SPLICE_RETRY_LIMIT = 5; // keep in sync with RETRY_LIMIT in Splicing.tsx

router.get("/sessions/:sessionId/splice-state", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const [row] = await db.select().from(splicingLockStateTable).where(eq(splicingLockStateTable.sessionId, sessionId));
    res.json({
      locked: row?.locked ?? false,
      failure: row?.locked
        ? { step: row.step, code: row.code, message: row.message, feederNumber: row.feederNumber }
        : null,
      retryCounts: (row?.retryCounts as Record<string, number> | null | undefined) ?? {},
    });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to read splice lock state" });
  }
});

router.post("/sessions/:sessionId/splice-failure", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const body = req.body ?? {};
    const step = typeof body.step === "string" ? body.step.trim() : "";
    if (!step || step.length > 60) {
      res.status(400).json({ error: "step is required" });
      return;
    }
    const code = typeof body.code === "string" ? body.code.slice(0, 120) : "";
    const message = typeof body.message === "string" ? body.message.slice(0, 500) : "";
    const feederNumber = typeof body.feederNumber === "string" ? body.feederNumber.slice(0, 120) : "";

    const [existing] = await db.select().from(splicingLockStateTable).where(eq(splicingLockStateTable.sessionId, sessionId));
    const prev = (existing?.retryCounts as Record<string, number> | null | undefined) ?? {};
    const next = { ...prev, [step]: (prev[step] ?? 0) + 1 };
    const crossed = next[step] >= SPLICE_RETRY_LIMIT;
    // The first step to cross the limit wins the lock; later failures on other
    // steps keep counting (so a reload can't reset them) but never overwrite
    // which step/code/message the changeover is locked on.
    const becameLocked = !existing?.locked && crossed;
    const now = new Date();

    const values = {
      locked: existing?.locked || crossed,
      step: becameLocked ? step : (existing?.step ?? null),
      code: becameLocked ? code : (existing?.code ?? null),
      message: becameLocked ? message : (existing?.message ?? null),
      feederNumber: becameLocked ? feederNumber : (existing?.feederNumber ?? null),
      retryCounts: next,
      lockedAt: becameLocked ? now : (existing?.lockedAt ?? null),
      updatedAt: now,
    };
    if (existing) {
      await db.update(splicingLockStateTable).set(values).where(eq(splicingLockStateTable.sessionId, sessionId));
    } else {
      await db.insert(splicingLockStateTable).values({ sessionId, ...values });
    }
    res.json({ locked: values.locked, retryCounts: next });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to record splice failure" });
  }
});

router.post("/sessions/:sessionId/splice-clear", requireRole("operator", "qa", "supervisor", "admin"), requireLegacySessionOwnership, blockIfHandedOver, async (req: AuthRequest, res) => {
  try {
    const sessionId = Number(req.params.sessionId);
    const body = req.body ?? {};
    const mode = body.mode === "override" ? "override" : "save";
    const step = typeof body.step === "string" ? body.step : "";

    const [existing] = await db.select().from(splicingLockStateTable).where(eq(splicingLockStateTable.sessionId, sessionId));
    if (!existing) {
      res.json({ ok: true });
      return;
    }

    let retryCounts: Record<string, number>;
    if (mode === "override" && step) {
      // Supervisor/QA approved the override: unlock and reset only the failed
      // step so the operator resumes there; other steps keep their counts.
      retryCounts = { ...(existing.retryCounts as Record<string, number> | null | undefined) };
      retryCounts[step] = 0;
    } else {
      // A splice was saved (or any non-override clear): the whole feeder is
      // done, so every step resets and the lock lifts.
      retryCounts = {};
    }
    await db.update(splicingLockStateTable).set({
      locked: false,
      step: null,
      code: null,
      message: null,
      feederNumber: null,
      lockedAt: null,
      retryCounts,
      updatedAt: new Date(),
    }).where(eq(splicingLockStateTable.sessionId, sessionId));

    res.json({ ok: true, retryCounts });
  } catch (err) {
    req.log.error(err);
    res.status(500).json({ error: "Failed to clear splice lock state" });
  }
});

export default router;
