import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { mkdir, stat, readdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { desc, eq, sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { backupRunsTable, reportArchiveRecordTable } from "@workspace/db/schema";
import { logger } from "../lib/logger";
import { auditLog } from "../lib/auditLogger";
import { pushNotification } from "../lib/notify";
import { getReportOutputSettings } from "../lib/reportOutputStore";

// Backup service uses pg_dump to write a plain-SQL file into the configured
// backup folder. On success, the row's status flips to 'success' and
// file_path/size_bytes are filled. On failure, status='failed' with
// error_message captured and an admin alert raised.
//
// Restore is intentionally NOT exposed via API (per PRD §8 — manual psql only).
//
// Module 12 hardening (2026-08-30):
//   • No implicit ./backups default — an unset folder is a hard error, because
//     ./backups sits on the same disk as the live DB (spec §12.1).
//   • verifyBackupStorage() refuses to schedule backups when the folder resolves
//     to the same physical disk as the Postgres data directory, unless the
//     operator sets BACKUP_ALLOW_SAME_DISK=true (which only downgrades to a warn).
//   • pruneOldBackups() never deletes the most-recent successful snapshot (§12.2).
//   • Every run (start/success/failure) and every prune deletion is audit-logged (§12.3).
//
// The folder, schedule and retention are editable from Settings → Report Output
// and stored in report_output_settings; the environment (BACKUP_DIR etc.) is the
// fallback for installs that predate the card.

export interface BackupConfig {
  enabled: boolean;
  dir: string | null;
  hour: number;
  minute: number;
  retentionDays: number;
  includeArchiveIndex: boolean;
}

function envHour(): number {
  const hour = Number(process.env.BACKUP_HOUR_LOCAL ?? 2);
  return Number.isFinite(hour) ? Math.max(0, Math.min(23, Math.trunc(hour))) : 2;
}

let backupConfig: BackupConfig = {
  enabled: true,
  dir: process.env.BACKUP_DIR?.trim() || null,
  hour: envHour(),
  minute: 0,
  retentionDays: Number(process.env.BACKUP_RETENTION_DAYS ?? 30) || 30,
  includeArchiveIndex: false,
};

export function getBackupConfig(): BackupConfig {
  // The environment stays a live fallback: installs that predate the settings
  // card set BACKUP_DIR and expect the scheduler to see it without a settings row.
  return { ...backupConfig, dir: backupConfig.dir ?? process.env.BACKUP_DIR?.trim() ?? null };
}

/** "HH:MM" → hour/minute; anything malformed falls back to 02:00. */
export function parseBackupSchedule(value: string | null | undefined): { hour: number; minute: number } {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return { hour: 2, minute: 0 };
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour > 23 || minute > 59) return { hour: 2, minute: 0 };
  return { hour, minute };
}

/**
 * Refresh the in-memory config from the settings row. Called at boot and after
 * the settings PATCH so the scheduler and the run path see the new values
 * without a restart.
 */
export async function configureBackupFromSettings(): Promise<BackupConfig> {
  try {
    const settings = await getReportOutputSettings();
    const schedule = parseBackupSchedule(settings.backupSchedule);
    backupConfig = {
      enabled: settings.backupEnabled,
      dir: settings.backupFolder?.trim() || null,
      hour: schedule.hour,
      minute: schedule.minute,
      retentionDays: settings.backupRetentionDays > 0 ? settings.backupRetentionDays : 30,
      includeArchiveIndex: settings.backupIncludeArchiveIndex,
    };
  } catch (err) {
    logger.warn({ err }, "could not load backup settings; keeping environment defaults");
  }
  return backupConfig;
}

export function backupDir(): string {
  const dir = getBackupConfig().dir;
  if (!dir || !dir.trim()) {
    // No silent ./backups fallback: that would put snapshots on the same disk
    // as the DB they are meant to survive. Force an explicit, off-disk path.
    throw new Error("Backup folder must be set (no implicit ./backups; backups must live off the DB's disk)");
  }
  return dir;
}

function databaseUrl(): string {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL must be set");
  return url;
}

// Ask Postgres where its data directory lives so we can compare physical disks.
// Requires the connecting role to see `data_directory` (superuser or granted);
// on any error we return null and the caller treats the disk as unverifiable.
async function dbDataDirectory(): Promise<string | null> {
  try {
    const result = await db.execute<{ data_directory: string }>(sql`SHOW data_directory`);
    const rows = (result as unknown as { rows?: Array<{ data_directory?: string }> }).rows ?? [];
    return rows[0]?.data_directory ?? null;
  } catch {
    return null;
  }
}

export interface BackupStorageCheck {
  ok: boolean;
  reason?: string;
}

/**
 * Startup guard (spec §12.1). Verifies BACKUP_DIR is set and does not sit on the
 * same physical disk as the Postgres data directory. Returns { ok:false } (and
 * logs loudly) when misconfigured so the caller can refuse to schedule backups —
 * the app keeps running, but we never silently write snapshots to a disk whose
 * failure would take the backups down with the DB.
 *
 * BACKUP_ALLOW_SAME_DISK=true is an explicit escape hatch (single-disk clients):
 * it downgrades the same-disk block to a warning but still lets backups run.
 */
export async function verifyBackupStorage(): Promise<BackupStorageCheck> {
  let dir: string;
  try {
    dir = backupDir();
  } catch (err) {
    logger.error({ err }, "BACKUP_DIR is not configured — scheduled backups DISABLED");
    return { ok: false, reason: "BACKUP_DIR unset" };
  }

  await mkdir(dir, { recursive: true }).catch(() => undefined);

  const allowSameDisk = process.env.BACKUP_ALLOW_SAME_DISK === "true";
  const dataDir = await dbDataDirectory();
  if (!dataDir) {
    // Remote DB or insufficient privilege to read data_directory — cannot prove
    // same-disk. Treat as off-disk (safe) but note it for the operator.
    logger.info({ backupDir: dir }, "Could not resolve DB data directory; skipping same-disk backup check");
    return { ok: true };
  }

  const [backupStat, dataStat] = await Promise.all([
    stat(dir).catch(() => null),
    stat(dataDir).catch(() => null),
  ]);
  // If the DB data dir is not locally visible (e.g. DB on another host), its
  // stat fails → different disk by definition. Same-disk only when both resolve
  // to the same device id.
  const sameDisk =
    backupStat != null && dataStat != null && backupStat.dev === dataStat.dev;

  if (sameDisk && !allowSameDisk) {
    logger.error(
      { backupDir: dir, dataDir },
      "BACKUP_DIR is on the SAME physical disk as the Postgres data directory — scheduled backups DISABLED. " +
        "Point BACKUP_DIR at a second disk / NAS / cloud mount, or set BACKUP_ALLOW_SAME_DISK=true to override.",
    );
    return { ok: false, reason: "BACKUP_DIR on same disk as DB" };
  }
  if (sameDisk && allowSameDisk) {
    logger.warn(
      { backupDir: dir, dataDir },
      "BACKUP_DIR is on the same disk as the DB but BACKUP_ALLOW_SAME_DISK=true — proceeding. " +
        "This protects against corruption but NOT disk failure; move backups off-disk when possible.",
    );
  }
  return { ok: true };
}

// Exported for tests — the retention floor (§12.2) is the critical invariant
// and is covered directly rather than through the pg_dump-driven happy path.
export async function pruneOldBackups(retentionDays: number): Promise<void> {
  if (retentionDays <= 0) return;
  const dir = backupDir();

  // Retention floor (spec §12.2): never delete the most-recent successful
  // snapshot, even if the retention window would otherwise remove it — there
  // must always be at least one restorable backup on disk.
  let protectedPath: string | null = null;
  try {
    const [latest] = await db
      .select({ filePath: backupRunsTable.filePath })
      .from(backupRunsTable)
      .where(eq(backupRunsTable.status, "success"))
      .orderBy(desc(backupRunsTable.finishedAt))
      .limit(1);
    protectedPath = latest?.filePath ? path.resolve(latest.filePath) : null;
  } catch (err) {
    // If we cannot determine the newest good backup, prune nothing rather than
    // risk deleting the only restorable snapshot.
    logger.warn({ err }, "backup prune skipped — could not resolve latest successful backup");
    return;
  }

  try {
    const cutoff = Date.now() - retentionDays * 24 * 60 * 60 * 1000;
    const files = await listFilesRecursive(dir);
    for (const full of files) {
      const base = path.basename(full);
      // Both the pre-card flat names and the dated ucal_db_ names, plus sidecars.
      if (!/^(backup-|ucal_db_).*\.sql(\.sha256)?$/.test(base)) continue;
      const resolved = path.resolve(full);
      if (protectedPath && (resolved === protectedPath || resolved === `${protectedPath}.sha256`)) continue;
      const st = await stat(full).catch(() => null);
      if (st && st.mtimeMs < cutoff) {
        try {
          await unlink(full);
          void auditLog({ event: "BACKUP_PRUNED", detail: `Pruned expired backup ${base} (retention ${retentionDays}d)` });
        } catch {
          /* best-effort; a failed unlink just leaves the file for the next run */
        }
      }
    }
  } catch (err) {
    logger.warn({ err }, "backup prune failed");
  }
}

/** Dumps now live under YYYY/MM/DD, so the prune has to walk the tree. */
async function listFilesRecursive(dir: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (at: string): Promise<void> => {
    const entries = await readdir(at, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push(full);
    }
  };
  await walk(dir);
  return out;
}

export interface BackupRunResult {
  id: string;
  status: "running" | "success" | "failed";
  filePath: string | null;
  sizeBytes: number | null;
}

function two(n: number): string {
  return String(n).padStart(2, "0");
}

/** `<folder>/<YYYY>/<MM>/<DD>` — one day per directory, as the spec asks. */
export function backupDayDir(dir: string, date: Date): string {
  return path.join(dir, String(date.getFullYear()), two(date.getMonth() + 1), two(date.getDate()));
}

function backupStamp(date: Date): string {
  return `${date.getFullYear()}${two(date.getMonth() + 1)}${two(date.getDate())}_${two(date.getHours())}${two(date.getMinutes())}`;
}

function sha256File(file: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("data", (chunk) => hash.update(chunk))
      .on("error", reject)
      .on("end", () => resolve(hash.digest("hex")));
  });
}

function csvCell(value: unknown): string {
  const text = value == null ? "" : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** Optional CSV snapshot of report_archive_record, written beside the dump. */
async function writeArchiveIndex(dir: string, date: Date): Promise<void> {
  const rows = await db.select().from(reportArchiveRecordTable).limit(100_000);
  const header = [
    "report_type", "entity_id", "file_name", "sha256",
    "primary_path", "primary_status", "mirror_path", "mirror_status",
  ];
  const lines = rows.map((row) => [
    row.reportType, row.relatedEntityId, row.fileName, row.checksum,
    row.filePath, row.primaryStatus, row.mirrorPath, row.mirrorStatus,
  ].map(csvCell).join(","));
  const target = path.join(dir, `report_archive_index_${backupStamp(date)}.csv`);
  await writeFile(target, `\uFEFF${header.join(",")}\r\n${lines.join("\r\n")}\r\n`, "utf8");
}

export async function runBackupNow(input: { triggeredBy?: string } = {}): Promise<BackupRunResult> {
  const dir = backupDir();
  const now = new Date();
  const dayDir = backupDayDir(dir, now);
  await mkdir(dayDir, { recursive: true });

  // Same-minute manual + scheduled run must not overwrite: ucal_db_..._v2.sql.
  // ponytail: plain .sql (restore is a documented manual psql), switch to .gz if dumps outgrow the backup disk.
  let file = path.join(dayDir, `ucal_db_${backupStamp(now)}.sql`);
  for (let version = 2; existsSync(file); version += 1) {
    file = path.join(dayDir, `ucal_db_${backupStamp(now)}_v${version}.sql`);
  }

  const [run] = await db.insert(backupRunsTable).values({
    triggeredBy: input.triggeredBy,
    status: "running",
  }).returning({ id: backupRunsTable.id });

  void auditLog({
    event: "BACKUP_STARTED",
    operatorId: input.triggeredBy,
    detail: `Backup started (${input.triggeredBy ? "manual" : "scheduled"}) → ${file}`,
  });

  // Fire pg_dump asynchronously; the API returns 202 immediately and the row
  // is updated when the child exits.
  void executeDump(run.id, file).then(async (result) => {
    await db.update(backupRunsTable).set({
      status: result.ok ? "success" : "failed",
      filePath: result.ok ? file : null,
      sizeBytes: result.ok ? result.sizeBytes : null,
      finishedAt: new Date(),
      errorMessage: result.ok ? null : result.error,
    }).where(eq(backupRunsTable.id, run.id));
    if (result.ok) {
      // Checksum sidecar, same convention as the report archive.
      try {
        const hash = await sha256File(file);
        await writeFile(`${file}.sha256`, `${hash}  ${path.basename(file)}\n`, "utf8");
      } catch (err) {
        logger.warn({ err, file }, "backup checksum sidecar failed");
      }
      if (backupConfig.includeArchiveIndex) {
        try {
          await writeArchiveIndex(dayDir, now);
        } catch (err) {
          logger.warn({ err }, "report archive index snapshot failed");
        }
      }
      void auditLog({
        event: "BACKUP_SUCCEEDED",
        operatorId: input.triggeredBy,
        detail: `Backup succeeded → ${file} (${result.sizeBytes} bytes)`,
      });
      await pruneOldBackups(backupConfig.retentionDays);
    } else {
      void auditLog({
        event: "BACKUP_FAILED",
        operatorId: input.triggeredBy,
        detail: `Backup failed: ${result.error}`,
      });
      await pushNotification({
        type: "error",
        message: "Database backup failed",
        detail: result.error,
        eventClass: "backup_failed",
        targetRole: "admin",
      }).catch(() => undefined);
    }
  }).catch((err) => logger.error({ err }, "backup post-processing failed"));

  return { id: run.id, status: "running", filePath: null, sizeBytes: null };
}

interface DumpResult { ok: true; sizeBytes: number; } interface DumpFail { ok: false; error: string; }

function executeDump(runId: string, file: string): Promise<DumpResult | DumpFail> {
  return new Promise((resolve) => {
    let stderr = "";
    const child = spawn("pg_dump", ["--no-owner", "--no-acl", "-f", file, databaseUrl()], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); });
    child.on("error", (err) => {
      logger.error({ err, runId }, "pg_dump spawn failed");
      resolve({ ok: false, error: err.message });
    });
    child.on("close", async (code) => {
      if (code !== 0) {
        resolve({ ok: false, error: stderr.trim() || `pg_dump exited ${code}` });
        return;
      }
      const st = await stat(file).catch(() => null);
      resolve(st ? { ok: true, sizeBytes: st.size } : { ok: false, error: "dump file missing" });
    });
  });
}

export interface BackupStorageStatus {
  configured: boolean;
  dir: string | null;
  /** The dir and the DB data directory share a physical disk. */
  sameDisk: boolean;
  allowSameDisk: boolean;
  reason: string | null;
}

/**
 * Non-logging read of backup storage health, for the admin Data Management page.
 * Mirrors verifyBackupStorage() (which logs at startup) but returns a status the
 * UI renders instead of emitting an error per page view.
 */
export async function getBackupStorageStatus(): Promise<BackupStorageStatus> {
  let dir: string;
  try {
    dir = backupDir();
  } catch {
    return { configured: false, dir: null, sameDisk: false, allowSameDisk: false, reason: "BACKUP_DIR unset" };
  }
  const allowSameDisk = process.env.BACKUP_ALLOW_SAME_DISK === "true";
  const dataDir = await dbDataDirectory();
  if (!dataDir) {
    // Remote DB / no privilege — cannot prove same-disk; treat as safe.
    return { configured: true, dir, sameDisk: false, allowSameDisk, reason: null };
  }
  const [backupStat, dataStat] = await Promise.all([
    stat(dir).catch(() => null),
    stat(dataDir).catch(() => null),
  ]);
  const sameDisk = backupStat != null && dataStat != null && backupStat.dev === dataStat.dev;
  if (sameDisk) {
    return {
      configured: true, dir, sameDisk: true, allowSameDisk,
      reason: allowSameDisk
        ? "BACKUP_DIR is on the same disk as the DB (running via BACKUP_ALLOW_SAME_DISK=true) — copy backups off this machine."
        : "BACKUP_DIR is on the same disk as the DB — scheduled backups are DISABLED until it is moved or BACKUP_ALLOW_SAME_DISK=true is set.",
    };
  }
  return { configured: true, dir, sameDisk: false, allowSameDisk, reason: null };
}

/** Next occurrence of the configured scheduled hour (local), from `from`. */
export function estimateNextBackupAt(scheduledHourLocal: number, scheduledMinute = 0, from: number = Date.now()): Date {
  const next = new Date(from);
  next.setHours(
    Math.max(0, Math.min(23, Math.trunc(scheduledHourLocal))),
    Math.max(0, Math.min(59, Math.trunc(scheduledMinute))),
    0,
    0,
  );
  if (next.getTime() <= from) next.setTime(next.getTime() + 24 * 60 * 60 * 1000);
  return next;
}
