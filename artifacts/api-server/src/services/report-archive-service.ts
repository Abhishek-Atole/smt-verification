import { createHash } from "node:crypto";
import { link, mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { and, desc, eq, isNotNull, lte, or, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { reportArchiveRecordTable } from "@workspace/db/schema";
import { getReportOutputSettings } from "../lib/reportOutputStore";
import { logger } from "../lib/logger";
import { pushNotification } from "../lib/notify";
import { auditLog } from "../lib/auditLogger";

// Module 15 — server-side report archive.
//
// A report is written by the API host, never by an operator's browser. Both the
// canonical copy and (optionally) a mirror on a mounted network share are written
// when the report is submitted, so a report exists even if nobody downloads it.
//
// Layout (both roots, by the report's submit date in the plant's local time):
//   <root>/<YYYY>/<MM>/<DD>/<report type>/<name>.pdf
//                                            <name>.csv
//                                            <name>.pdf.sha256
//
// Files are written to a temp name, fsynced, then hard-linked into place: a
// half-written file is never visible and an existing name is never overwritten
// (the writer falls through to _v2, _v3, ...). The same-file check is atomic —
// link() fails with EEXIST where rename() would silently clobber.

export type ArchiveStatus = "ok" | "pending" | "incomplete" | "disabled";

export interface ArchiveFile {
  name: string;
  data: Buffer;
}

export interface ArchiveInput {
  reportType: string;
  entityId: string;
  /** Base file name without extension, e.g. SMT_Report_SMT_20260923_000106 */
  baseName: string;
  /** Files in the order they are written (PDF first). */
  files: ArchiveFile[];
  /** Submit time used for the tree and the record. Defaults to now. */
  submittedAt?: Date;
}

export interface ArchiveResult {
  status: ArchiveStatus;
  recordId?: string;
  primaryPath: string | null;
  mirrorPath: string | null;
  error?: string;
}

/** A blocked submit: fail policy is 'block' and a copy could not be written. */
export class ArchiveBlockedError extends Error {
  constructor(message: string, readonly result: ArchiveResult) {
    super(message);
    this.name = "ArchiveBlockedError";
  }
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,39}$/;
const SAFE_NAME = /^[A-Za-z0-9._-]{1,160}$/;
const RETRY_MINUTES = [1, 5, 15, 60];

function sha256(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Path segment from user data: never "..", never a separator. */
function safeSegment(value: string, fallback: string): string {
  const text = String(value ?? "").trim();
  if (!text || text === "." || text === ".." || /[/\\]/.test(text) || text.includes("\0")) return fallback;
  return text;
}

function safeName(name: string, fallback: string): string {
  const base = path.basename(String(name ?? "").trim());
  return SAFE_NAME.test(base) ? base : fallback;
}

function dateSegments(date: Date): [string, string, string] {
  return [
    String(date.getFullYear()),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ];
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function writeFileSync(filePath: string, data: Buffer): Promise<void> {
  const fh = await open(filePath, "wx");
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/**
 * Publish `data` under the first free name in `dir` (name, name_v2, ...).
 * Returns the final path. Temp-file + hard-link: atomic and never overwrites.
 */
async function publish(dir: string, name: string, data: Buffer): Promise<string> {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  for (let version = 1; version <= 999; version += 1) {
    const candidate = version === 1 ? name : `${stem}_v${version}${ext}`;
    const final = path.join(dir, candidate);
    const tmp = path.join(dir, `.${candidate}.${process.pid}.${Date.now()}.tmp`);
    await writeFileSync(tmp, data);
    try {
      await link(tmp, final);
      await unlink(tmp).catch(() => undefined);
      return final;
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
      // Filesystem without hard links (some SMB mounts): the pre-check is all we
      // have, so fall back to rename only when the target is absent.
      if (await exists(final)) continue;
      const tmp2 = path.join(dir, `.${candidate}.${process.pid}.${Date.now()}.tmp`);
      await writeFileSync(tmp2, data);
      await rename(tmp2, final);
      return final;
    }
  }
  throw new Error(`no free version for ${name} in ${dir}`);
}

interface DestinationResult {
  ok: boolean;
  error?: string;
  /** PDF path for the record; all files share the same version suffix. */
  pdfPath: string | null;
}

async function writeToRoot(root: string, reportType: string, when: Date, input: ArchiveInput): Promise<DestinationResult> {
  const [year, month, day] = dateSegments(when);
  const dir = path.join(root, year, month, day, reportType);
  try {
    await mkdir(dir, { recursive: true });

    // One version for the whole set, so pdf/csv/sha256 stay in step.
    const names = input.files.map((file) => safeName(file.name, `${input.baseName}.bin`));
    let version = 1;
    while (
      (await Promise.all(names.map((name) => exists(path.join(dir, withVersion(name, version)))))).some(Boolean)
    ) {
      version += 1;
      if (version > 999) throw new Error(`too many versions in ${dir}`);
    }

    let pdfPath: string | null = null;
    for (let index = 0; index < input.files.length; index += 1) {
      const file = input.files[index];
      const name = withVersion(names[index], version);
      const final = await publish(dir, name, file.data);
      if (name.toLowerCase().endsWith(".pdf")) pdfPath = final;
      else if (!pdfPath) pdfPath = final; // exports with no PDF: first file is the record path
      const written = await readFile(final);
      const expected = sha256(file.data);
      if (sha256(written) !== expected) throw new Error(`checksum mismatch for ${final}`);
      await publish(dir, `${name}.sha256`, Buffer.from(`${expected}  ${name}\n`, "utf8"));
    }
    return { ok: true, pdfPath };
  } catch (err) {
    return {
      ok: false,
      pdfPath: null,
      error: `${root}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function withVersion(name: string, version: number): string {
  if (version <= 1) return name;
  const ext = path.extname(name);
  return `${name.slice(0, name.length - ext.length)}_v${version}${ext}`;
}

function rootFor(value: string | null | undefined): string | null {
  const root = value?.trim();
  return root ? root : null;
}

/**
 * Write a report to the primary root and, when enabled, the network mirror.
 * Never throws for a policy of 'allow' — the caller gets a status. With
 * failPolicy='block' a failed copy throws ArchiveBlockedError.
 */
export async function archiveReport(input: ArchiveInput): Promise<ArchiveResult> {
  const settings = await getReportOutputSettings();
  const primaryRoot = settings.archiveEnabled ? rootFor(settings.archiveRoot) ?? rootFor(process.env.REPORT_ARCHIVE_ROOT) : null;
  if (!primaryRoot) return { status: "disabled", primaryPath: null, mirrorPath: null };

  const mirrorRoot = settings.mirrorEnabled ? rootFor(settings.networkRoot) : null;
  const reportType = SLUG.test(input.reportType) ? input.reportType : "report";
  const when = input.submittedAt ?? new Date();
  const pdf = input.files.find((f) => f.name.toLowerCase().endsWith(".pdf"));
  const contentHash = pdf ? sha256(pdf.data) : sha256(Buffer.concat(input.files.map((f) => f.data)));

  // Idempotency: identical content already archived on every enabled root.
  const [existing] = await db
    .select()
    .from(reportArchiveRecordTable)
    .where(and(
      eq(reportArchiveRecordTable.reportType, reportType),
      eq(reportArchiveRecordTable.relatedEntityId, input.entityId),
    ))
    .limit(1);

  const mirrorWanted = Boolean(mirrorRoot);
  const primaryDone = Boolean(
    existing &&
    existing.contentSha256 === contentHash &&
    existing.primaryStatus === "ok" &&
    existing.filePath &&
    (await exists(existing.filePath)),
  );
  const mirrorDone = Boolean(
    existing &&
    existing.contentSha256 === contentHash &&
    existing.mirrorStatus === "ok" &&
    existing.mirrorPath &&
    (await exists(existing.mirrorPath)),
  );
  if (primaryDone && (!mirrorWanted || mirrorDone)) {
    return {
      status: "ok",
      recordId: existing!.id,
      primaryPath: existing!.filePath,
      mirrorPath: existing!.mirrorPath,
    };
  }

  // Only write the copy that is missing: a retry after a NAS outage must not
  // file a second version of the primary copy.
  const primary = primaryDone
    ? { ok: true, pdfPath: existing!.filePath }
    : await writeToRoot(primaryRoot, reportType, when, input);
  const mirror = mirrorRoot
    ? (mirrorDone ? { ok: true, pdfPath: existing!.mirrorPath } : await writeToRoot(mirrorRoot, reportType, when, input))
    : null;

  const primaryOk = primary.ok;
  const mirrorOk = mirror ? mirror.ok : !mirrorWanted;
  const allOk = primaryOk && mirrorOk;
  const error = [primary.error, mirror?.error].filter(Boolean).join("; ") || null;
  const now = new Date();
  const attempts = (existing?.attempts ?? 0) + 1;
  const nextAttemptAt = allOk
    ? null
    : new Date(now.getTime() + RETRY_MINUTES[Math.min(attempts - 1, RETRY_MINUTES.length - 1)] * 60_000);

  const values = {
    reportType,
    relatedEntityId: input.entityId,
    filePath: primary.pdfPath ?? existing?.filePath ?? path.join(primaryRoot, "pending", `${input.baseName}.pdf`),
    fileName: pdf ? safeName(pdf.name, `${input.baseName}.pdf`) : existing?.fileName ?? null,
    fileSizeBytes: pdf ? pdf.data.length : null,
    checksum: contentHash,
    contentSha256: contentHash,
    primaryStatus: primaryOk ? "ok" : "failed",
    primaryAt: primaryOk ? now : null,
    mirrorPath: mirror?.pdfPath ?? null,
    mirrorStatus: mirror ? (mirrorOk ? "ok" : "failed") : "skipped",
    mirrorAt: mirror && mirrorOk ? now : null,
    attempts,
    nextAttemptAt,
    lastError: error,
    updatedAt: now,
  };

  const [row] = await db
    .insert(reportArchiveRecordTable)
    .values(values)
    .onConflictDoUpdate({
      target: [reportArchiveRecordTable.reportType, reportArchiveRecordTable.relatedEntityId],
      set: values,
    })
    .returning({ id: reportArchiveRecordTable.id });

  const status: ArchiveStatus = allOk ? "ok" : "incomplete";
  if (status === "incomplete") {
    logger.error({ reportType, entityId: input.entityId, error }, "report archive incomplete");
    void auditLog({
      event: "REPORT_ARCHIVE_INCOMPLETE",
      sessionId: reportType === "session-report" ? input.entityId : undefined,
      detail: `${reportType} ${input.entityId}: ${error}`,
    });
    await pushNotification({
      type: "error",
      message: "Report archive incomplete",
      detail: `${reportType} ${input.entityId}: ${error}`,
      eventClass: "report_archive_failed",
      targetRole: "admin",
    }).catch(() => undefined);
  } else {
    void auditLog({
      event: "REPORT_ARCHIVED",
      sessionId: reportType === "session-report" ? input.entityId : undefined,
      detail: `${reportType} ${input.entityId} → ${primary.pdfPath}${mirror?.pdfPath ? ` + ${mirror.pdfPath}` : ""} (${contentHash.slice(0, 12)})`,
    });
  }

  if (!allOk && settings.failPolicy === "block") {
    throw new ArchiveBlockedError(`Report archive failed: ${error}`, {
      status,
      recordId: row?.id,
      primaryPath: primary.pdfPath,
      mirrorPath: mirror?.pdfPath ?? null,
      error: error ?? undefined,
    });
  }

  return {
    status,
    recordId: row?.id,
    primaryPath: primary.pdfPath,
    mirrorPath: mirror?.pdfPath ?? null,
    error: error ?? undefined,
  };
}

/** The archived PDF for a report, when the primary copy still exists. */
export async function readArchivedReport(
  reportType: string,
  entityId: string,
  ext: "pdf" | "csv",
): Promise<{ data: Buffer; fileName: string } | null> {
  try {
    const [row] = await db
      .select()
      .from(reportArchiveRecordTable)
      .where(and(
        eq(reportArchiveRecordTable.reportType, reportType),
        eq(reportArchiveRecordTable.relatedEntityId, entityId),
      ))
      .limit(1);
    if (!row?.filePath || row.primaryStatus !== "ok") return null;
    const target = ext === "pdf" ? row.filePath : row.filePath.replace(/\.pdf$/i, ".csv");
    const data = await readFile(target);
    return { data, fileName: path.basename(target) };
  } catch {
    return null;
  }
}

/** Register how to rebuild a session report for the retry job. */
type ArchiveSource = (entityId: string) => Promise<ArchiveInput | null>;
let archiveSource: ArchiveSource | null = null;

export function registerArchiveSource(source: ArchiveSource): void {
  archiveSource = source;
}

/**
 * Retry one archive row: mirror the existing primary copy when it is there,
 * otherwise ask the registered source to rebuild the report. Returns false when
 * the row exists but nothing can rebuild it (e.g. a failed non-session export).
 */
async function retryArchiveRow(row: typeof reportArchiveRecordTable.$inferSelect): Promise<boolean> {
  // Prefer the copy that already exists: rebuilding the PDF would produce
  // new bytes (print clock) and file a second version. Regenerate only when
  // the primary itself is missing.
  let input: ArchiveInput | null = null;
  if (row.primaryStatus === "ok" && row.filePath) {
    try {
      const baseName = path.basename(row.filePath, path.extname(row.filePath));
      const files: ArchiveFile[] = [
        { name: path.basename(row.filePath), data: await readFile(row.filePath) },
      ];
      const csvPath = row.filePath.replace(/\.pdf$/i, ".csv");
      if (csvPath !== row.filePath) {
        try {
          files.push({ name: path.basename(csvPath), data: await readFile(csvPath) });
        } catch {
          // No CSV beside this file — mirror the PDF alone.
        }
      }
      input = {
        reportType: row.reportType,
        entityId: row.relatedEntityId,
        baseName,
        files,
        submittedAt: row.generatedAt,
      };
    } catch {
      input = null;
    }
  }
  if (!input) {
    if (row.reportType !== "session-report" || !archiveSource) return false;
    input = await archiveSource(row.relatedEntityId);
  }
  if (!input) return false;
  await archiveReport(input);
  return true;
}

/** Retry one report by type + entity id. Null when no archive row exists. */
export async function retryArchiveRecord(
  reportType: string,
  entityId: string,
): Promise<{ found: boolean; retried: boolean; error?: string }> {
  const [row] = await db
    .select()
    .from(reportArchiveRecordTable)
    .where(and(
      eq(reportArchiveRecordTable.reportType, reportType),
      eq(reportArchiveRecordTable.relatedEntityId, entityId),
    ))
    .limit(1);
  if (!row) return { found: false, retried: false };
  try {
    return { found: true, retried: await retryArchiveRow(row) };
  } catch (err) {
    // failPolicy='block' turns an incomplete copy into a throw; a manual retry
    // reports it instead of failing the request.
    if (err instanceof ArchiveBlockedError) return { found: true, retried: false, error: err.message };
    throw err;
  }
}

/** Rows whose primary or mirror copy failed, newest first. */
export async function listIncompleteArchives(limit = 50) {
  return db
    .select({
      id: reportArchiveRecordTable.id,
      reportType: reportArchiveRecordTable.reportType,
      entityId: reportArchiveRecordTable.relatedEntityId,
      fileName: reportArchiveRecordTable.fileName,
      primaryStatus: reportArchiveRecordTable.primaryStatus,
      mirrorStatus: reportArchiveRecordTable.mirrorStatus,
      filePath: reportArchiveRecordTable.filePath,
      mirrorPath: reportArchiveRecordTable.mirrorPath,
      lastError: reportArchiveRecordTable.lastError,
      attempts: reportArchiveRecordTable.attempts,
      nextAttemptAt: reportArchiveRecordTable.nextAttemptAt,
      updatedAt: reportArchiveRecordTable.updatedAt,
    })
    .from(reportArchiveRecordTable)
    .where(or(
      eq(reportArchiveRecordTable.primaryStatus, "failed"),
      eq(reportArchiveRecordTable.mirrorStatus, "failed"),
    ))
    .orderBy(desc(reportArchiveRecordTable.updatedAt))
    .limit(Math.max(1, Math.min(200, limit)));
}

/** Last success, incomplete count and a live probe of each enabled root. */
export async function getArchiveHealth() {
  const [last] = await db
    .select({ at: reportArchiveRecordTable.primaryAt })
    .from(reportArchiveRecordTable)
    .where(and(
      eq(reportArchiveRecordTable.primaryStatus, "ok"),
      isNotNull(reportArchiveRecordTable.primaryAt),
    ))
    .orderBy(desc(reportArchiveRecordTable.primaryAt))
    .limit(1);
  const [counts] = await db
    .select({ incomplete: sql<number>`count(*)::int` })
    .from(reportArchiveRecordTable)
    .where(or(
      eq(reportArchiveRecordTable.primaryStatus, "failed"),
      eq(reportArchiveRecordTable.mirrorStatus, "failed"),
    ));
  return {
    lastSuccessAt: last?.at?.toISOString() ?? null,
    incompleteCount: Number(counts?.incomplete ?? 0),
    destinations: await checkArchiveDestinations(),
  };
}

export interface DestinationProbe {
  field: "archiveRoot" | "networkRoot";
  path: string | null;
  ok: boolean;
  error?: string;
}

/**
 * Probe every enabled archive destination by writing and deleting a tiny file.
 * Does not touch report content. Also used as the block-policy pre-flight.
 */
export async function checkArchiveDestinations(): Promise<DestinationProbe[]> {
  const settings = await getReportOutputSettings();
  if (!settings.archiveEnabled) return [];

  const targets: Array<{ field: DestinationProbe["field"]; path: string | null }> = [
    { field: "archiveRoot", path: rootFor(settings.archiveRoot) ?? rootFor(process.env.REPORT_ARCHIVE_ROOT) },
  ];
  if (settings.mirrorEnabled) targets.push({ field: "networkRoot", path: rootFor(settings.networkRoot) });

  const results: DestinationProbe[] = [];
  for (const target of targets) {
    if (!target.path) {
      results.push({ ...target, ok: false, error: "not configured" });
      continue;
    }
    try {
      await mkdir(target.path, { recursive: true });
      const probe = path.join(target.path, `.write-probe-${process.pid}`);
      const fh = await open(probe, "w");
      await fh.close();
      await unlink(probe);
      results.push({ ...target, ok: true });
    } catch (err) {
      results.push({ ...target, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/**
 * Fail policy 'block': the caller refuses the submit when an enabled root is not
 * writable. Returns null when archiving is off, the policy is 'allow', or every
 * enabled root answers.
 */
export async function blockReasonForArchive(): Promise<string | null> {
  const settings = await getReportOutputSettings();
  if (!settings.archiveEnabled || settings.failPolicy !== "block") return null;
  const failed = (await checkArchiveDestinations()).find((entry) => !entry.ok);
  if (!failed) return null;
  return `${failed.field === "networkRoot" ? "Network archive" : "Archive"} destination ${failed.path ?? "(not configured)"} is not writable: ${failed.error}`;
}

/**
 * Retry rows whose primary or mirror copy failed. Backoff is 1/5/15/60 min;
 * a row that is due is rewritten from the primary copy when one exists, or
 * regenerated by the registered source when the primary itself failed.
 */
export async function sweepArchiveRetries(now: Date = new Date()): Promise<number> {
  try {
    const rows = await db
      .select()
      .from(reportArchiveRecordTable)
      .where(and(
        or(
          and(eq(reportArchiveRecordTable.primaryStatus, "failed"), lte(reportArchiveRecordTable.nextAttemptAt, now)),
          and(eq(reportArchiveRecordTable.mirrorStatus, "failed"), lte(reportArchiveRecordTable.nextAttemptAt, now)),
        ),
        // A row we cannot rebuild (an export whose primary write failed) would
        // otherwise be selected every minute forever.
        or(
          eq(reportArchiveRecordTable.reportType, "session-report"),
          eq(reportArchiveRecordTable.primaryStatus, "ok"),
        ),
      ))
      .limit(20);

    let retried = 0;
    for (const row of rows) {
      if (row.nextAttemptAt && row.nextAttemptAt > now) continue;
      if (await retryArchiveRow(row)) retried += 1;
    }
    return retried;
  } catch (err) {
    logger.warn({ err }, "report archive retry sweep failed");
    return 0;
  }
}

/** Start the retry loop: once at startup, then every minute. */
export function startArchiveRetryLoop(): NodeJS.Timeout {
  void sweepArchiveRetries();
  const timer = setInterval(() => void sweepArchiveRetries(), 60_000);
  timer.unref?.();
  return timer;
}

/**
 * Archive an already-written export file (BOM, FPY, OEE, ...). The file is read
 * into memory because the archive may mirror it to a second root.
 */
export async function archiveExistingFile(
  reportType: string,
  entityId: string,
  sourcePath: string,
  format: string,
): Promise<string | null> {
  try {
    const data = await readFile(sourcePath);
    const result = await archiveReport({
      reportType,
      entityId,
      baseName: path.basename(sourcePath, path.extname(sourcePath)),
      files: [{ name: path.basename(sourcePath), data }],
    });
    return result.primaryPath;
  } catch (err) {
    logger.error({ err, reportType, entityId }, "report archive (existing file) failed");
    return null;
  }
}
