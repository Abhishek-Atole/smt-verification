type AuditEvent =
  | "LOGIN_SUCCESS"
  | "LOGIN_FAILURE"
  | "LOGOUT"
  | "SCAN_VERIFIED"
  | "SCAN_REJECTED"
  | "SCAN_DUPLICATE"
  | "SESSION_STARTED"
  | "SESSION_COMPLETED"
  | "SPLICE_RECORDED"
  | "UNAUTHORIZED_ACCESS"
  | "BOM_IMPORTED"
  // A re-import DELETES the previous line items outright, so it gets its own event rather than
  // hiding inside BOM_IMPORTED: this entry is the only surviving record of what was replaced.
  | "BOM_REIMPORTED"
  // 2.2 — an irreversible delete performed through the Trash Bin. It had NO audit record at all
  // until this: the whole trash router wrote nothing to the chain, so the only evidence a BOM had
  // been permanently destroyed was the absence of the row.
  | "TRASH_PERMANENT_DELETE"
  | "BOM_CREATED"
  // A completely separate copy (own lineage root, items copied) — deliberately
  // distinct from a revision, which joins the source's parent_bom_id lineage.
  | "BOM_DUPLICATED"
  | "BOM_UPDATED"
  | "BOM_DELETED"
  | "BOM_RESTORED"
  | "BOM_PERMANENTLY_DELETED"
  | "BOM_LOCKED"
  | "BOM_RELEASED"
  | "BOM_HELD"
  | "PASTE_JAR_CREATED"
  | "PASTE_JAR_UPDATED"
  | "PASTE_JAR_DELETED"
  | "PASTE_JAR_ALLOCATED"
  | "PASTE_JAR_RETURNED"
  | "PASTE_JAR_STAGE_SCAN"
  | "SESSION_MARKED_INCOMPLETE"
  | "SECURITY_ACCOUNT_LOCKED"
  | "SECURITY_ADMIN_LOCKED"
  | "USER_CREATED"
  | "USER_UPDATED"
  | "USER_PASSWORD_RESET"
  | "USER_DELETED"
  | "ADMIN_CREDENTIALS_CHANGED"
  | "SESSION_REVOKED"
  // Module 10 — device / IP restriction & security settings
  | "SECURITY_DEVICE_BLOCKED"
  | "SECURITY_DEVICE_LOOKUP_UNAVAILABLE"
  | "SECURITY_ORIGIN_REJECTED"
  | "SECURITY_MAINTENANCE_BLOCK"
  | "SECURITY_LOGIN_DEVICE_MISMATCH"
  | "DEVICE_CREATED"
  | "DEVICE_UPDATED"
  | "DEVICE_DELETED"
  | "SECURITY_SETTINGS_UPDATED"
  // Module 12.3 — database backup run + retention prune audit trail
  | "BACKUP_STARTED"
  | "BACKUP_SUCCEEDED"
  | "BACKUP_FAILED"
  | "BACKUP_PRUNED"
  // Module 14 — admin notification broadcast
  | "NOTIFICATION_BROADCAST"
  // Module 15b — report output destinations (client folder policy + archive root)
  | "REPORT_OUTPUT_SETTINGS_UPDATED"
  | "REPORT_ARCHIVED"
  | "REPORT_ARCHIVE_INCOMPLETE"
  | "REPORT_ARCHIVE_REARCHIVE"
  // Line → Machine configuration: which machines belong to a production line
  | "LINE_MACHINES_UPDATED"
  // Machine programs (line → machine → program)
  | "PROGRAM_CREATED"
  | "PROGRAM_UPDATED"
  | "PROGRAM_DELETED"
  // Deviation components (non-BOM part used under approval)
  | "DEVIATION_RAISED"
  | "DEVIATION_APPROVED"
  | "DEVIATION_REJECTED"
  | "DEVIATION_ATTACHMENT_ADDED"
  | "DEVIATION_ATTACHMENT_REMOVED"
  | "DEVIATION_UPDATED"
  // Admin 200% QA verification toggle (splicing gate)
  | "QA_VERIFICATION_SETTINGS_UPDATED"
  | "SPLICING_QA_AUTO_APPROVED"
  // The loading gate's equivalent — a completed load auto-confirmed without a QA officer.
  | "LOADING_QA_AUTO_APPROVED"
  // A changeover left untouched for hours, submitted to QA by the background job rather
  // than by a person. Recorded so an auto-submission is never mistaken for a deliberate
  // one when someone reads the changeover's history.
  | "SESSION_AUTO_SUBMITTED_STALE";

import crypto from "node:crypto";
import { desc, isNotNull } from "drizzle-orm";
import { db } from "@workspace/db";
import { auditLogsTable } from "@workspace/db/schema";
import { logger } from "./logger";
import { TimestampService } from "../services/timestamp-service";

// U6 — HMAC-SHA256 chain hash for audit log integrity.
// chain_hash(N) = HMAC(secret, prev_hash || canonical(row))
// Genesis row uses prev_hash = "" (empty string). Verifier recomputes the chain.

const GENESIS_PREV = "";
let chainPromise: Promise<string> = (async () => {
  try {
    const [last] = await db.select({ chainHash: auditLogsTable.chainHash })
      .from(auditLogsTable)
      .where(isNotNull(auditLogsTable.chainHash))
      .orderBy(desc(auditLogsTable.id))
      .limit(1);
    return last?.chainHash ?? GENESIS_PREV;
  } catch {
    return GENESIS_PREV;
  }
})();

function canonicalize(row: {
  entityType: string;
  entityId: string;
  action: string;
  oldValue: string | null;
  newValue: string | null;
  changedBy: string | null;
  description: string | null;
  createdAt: Date | string;
}): string {
  // Stable key order — never reorder; downstream verifiers depend on this exact layout.
  const createdAtIso = row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt);
  return JSON.stringify({
    entityType:  row.entityType,
    entityId:    row.entityId,
    action:      row.action,
    oldValue:    row.oldValue,
    newValue:    row.newValue,
    changedBy:   row.changedBy,
    description: row.description,
    createdAt:   createdAtIso,
  });
}

export function computeChainHash(prevHash: string, canonical: string): string {
  const secret = process.env.AUDIT_HMAC_SECRET;
  if (!secret) throw new Error("AUDIT_HMAC_SECRET must be set");
  return crypto.createHmac("sha256", secret).update(prevHash + canonical).digest("hex");
}

interface AuditLog {
  event: AuditEvent;
  operatorId?: string;
  sessionId?: string;
  detail?: string;
  ip?: string;
  timestamp: string;
}

export async function auditLog(entry: Omit<AuditLog, "timestamp">) {
  const log: AuditLog = {
    ...entry,
    timestamp: new Date().toISOString(),
  };

  // Serialize chain extension through chainPromise so concurrent inserts
  // cannot interleave and produce two rows with the same prev_hash.
  const previous = chainPromise;
  chainPromise = (async () => {
    const prev = await previous.catch(() => GENESIS_PREV);
    const createdAt = TimestampService.createAuditTimestamp();
    const row = {
      entityType: "security_event",
      entityId: log.sessionId != null ? String(log.sessionId) : log.event,
      action: log.event,
      oldValue: null,
      newValue: JSON.stringify({
        detail: log.detail ?? null,
        ip: log.ip ?? null,
        timestamp: log.timestamp,
      }),
      changedBy: log.operatorId != null ? String(log.operatorId) : null,
      description: log.detail ?? log.event,
      createdAt,
    };
    let chainHash = prev;
    try {
      chainHash = computeChainHash(prev, canonicalize(row));
      await db.insert(auditLogsTable).values({ ...row, chainHash });
    } catch (error) {
      logger.warn({ err: error }, "Failed to persist audit event");
      // On failure, keep previous chain head so the next event chains from
      // the last successfully-inserted row (not from a row that never landed).
      return prev;
    }
    return chainHash;
  })();

  // Surface the chain failure to the caller's log but never throw — audit
  // logging must not break the request path.
  chainPromise.catch(() => undefined);

  logger.info({ audit: true, ...log }, "Audit event recorded");
}

export interface AuditChainMismatch {
  id: number;
  action: string;
  createdAt: string;
}

export interface AuditChainCheckResult {
  total: number;
  chained: number;
  okCount: number;
  brokenAt: { id: number; createdAt: string } | null;
  mismatches: AuditChainMismatch[];
}

/**
 * Verify the audit_logs chain by recomputing each row's HMAC and comparing
 * to the stored chain_hash.
 *
 * The walker chains from each chained row's STORED hash (not the last
 * verified one), so an anomalous historic row no longer hides later
 * anomalies — every row is attributed independently, and rows written after
 * an old-anomaly row still verify whenever they chain from the hashes as
 * stored, exactly the way their writer did. Rows with NULL chain_hash
 * (pre-Phase-1 backfill gap) are skipped without advancing the walker.
 */
export async function verifyAuditChain(): Promise<AuditChainCheckResult> {
  const rows = await db.select({
    id: auditLogsTable.id,
    entityType: auditLogsTable.entityType,
    entityId: auditLogsTable.entityId,
    action: auditLogsTable.action,
    oldValue: auditLogsTable.oldValue,
    newValue: auditLogsTable.newValue,
    changedBy: auditLogsTable.changedBy,
    description: auditLogsTable.description,
    chainHash: auditLogsTable.chainHash,
    createdAt: auditLogsTable.createdAt,
  })
    .from(auditLogsTable)
    .orderBy(auditLogsTable.id);

  let prevStored = GENESIS_PREV;
  const mismatches: AuditChainMismatch[] = [];
  let brokenAt: AuditChainCheckResult["brokenAt"] = null;
  let chained = 0;
  for (const row of rows) {
    if (row.chainHash == null) {
      continue; // unchained legacy row — skip but don't advance the walker
    }
    chained++;
    const expected = computeChainHash(prevStored, canonicalize({
      entityType: row.entityType,
      entityId: row.entityId,
      action: row.action,
      oldValue: row.oldValue,
      newValue: row.newValue,
      changedBy: row.changedBy,
      description: row.description,
      createdAt: row.createdAt,
    }));
    if (expected !== row.chainHash) {
      const at = (row.createdAt as Date).toISOString();
      mismatches.push({ id: row.id, action: row.action, createdAt: at });
      if (brokenAt === null) {
        brokenAt = { id: row.id, createdAt: at };
      }
    }
    prevStored = row.chainHash;
  }
  return { total: rows.length, chained, okCount: chained - mismatches.length, brokenAt, mismatches };
}