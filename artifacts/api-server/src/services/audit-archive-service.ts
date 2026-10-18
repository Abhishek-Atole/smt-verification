import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { getEffectiveArchiveRoot } from "../lib/reportOutputStore";
import { logger } from "../lib/logger";

// Daily audit-log archive — one CSV per calendar day under
//   report-archive/YYYY/MM/audit/audit-YYYY-MM-DD.csv
// same dated convention as the report archive (…/YYYY/MM/session), with a UTF-8 BOM so
// Excel opens it without mojibake.
//
// A day is written once it has ENDED. Re-running for a day whose file exists is a no-op,
// so the hourly tick doubles as catch-up: a machine that was off at midnight gets the
// missing file on its next boot. ponytail: fixed 90-day lookback; raise it if an install
// is ever down longer than that.
const LOOKBACK_DAYS = 90;

interface AuditRow {
  id: number;
  created_at: string;
  entity_type: string;
  entity_id: string;
  action: string;
  changed_by: string | null;
  actor_role: string | null;
  description: string | null;
  old_value: string | null;
  new_value: string | null;
  chain_hash: string | null;
}

const COLUMNS: Array<keyof AuditRow> = [
  "id",
  "created_at",
  "entity_type",
  "entity_id",
  "action",
  "changed_by",
  "actor_role",
  "description",
  "old_value",
  "new_value",
  "chain_hash",
];

function csvField(value: unknown): string {
  const s = value === null || value === undefined ? "" : String(value);
  // A description may legitimately start with "=" or "+". Prefixing keeps Excel from
  // executing it as a formula — the file is data, and it is meant to be opened in Excel.
  const safe = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

export function auditCsv(rows: AuditRow[]): string {
  const lines = [
    COLUMNS.join(","),
    ...rows.map((row) => COLUMNS.map((column) => csvField(row[column])).join(",")),
  ];
  return `﻿${lines.join("\r\n")}\r\n`;
}

async function archiveRoot(): Promise<string> {
  // Same root as report archival when one is configured — on the client that is
  // /srv/smt-reports, the only archive path the systemd unit grants write access to.
  const configured = await getEffectiveArchiveRoot();
  if (configured) return configured;

  // No root configured: a dev checkout gets the repo's own report-archive/ (the
  // same `cwd/../../` derivation resolveLogDir uses). On a locked client install
  // this directory is root-owned and ProtectSystem=strict makes it read-only, so
  // the mkdir fails loudly rather than letting the archive silently stop — the
  // fix is to configure the archive root on Admin > Report Output.
  const devRoot = path.resolve(process.cwd(), "..", "..", "report-archive");
  try {
    await mkdir(devRoot, { recursive: true, mode: 0o750 });
    return devRoot;
  } catch (err) {
    logger.error(
      { err, devRoot },
      "Audit archive disabled: no archive root configured and the default is not writable. " +
        "Set one on Admin > Report Output (e.g. /srv/smt-reports).",
    );
    throw err;
  }
}

/**
 * Archive one day (`YYYY-MM-DD`). Returns true when a file was written, false when the
 * day is already archived or had no rows.
 *
 * The day boundary is resolved IN THE DATABASE's clock domain. `created_at` is written by
 * defaultNow() — Postgres local wall-clock — so the range is sliced with SQL against the
 * date string. Passing a JS Date would send UTC and shift every boundary by the local
 * offset (the skew that silently broke the handover reminder).
 */
export async function archiveAuditLogsForDay(day: string): Promise<boolean> {
  const [year, month] = day.split("-");
  const dir = path.join(await archiveRoot(), year, month, "audit");
  const filePath = path.join(dir, `audit-${day}.csv`);
  if (existsSync(filePath)) return false;

  const result = await db.execute<Record<string, unknown>>(sql`
    SELECT id,
           to_char(created_at, 'YYYY-MM-DD HH24:MI:SS') AS created_at,
           entity_type, entity_id, action, changed_by, actor_role, description,
           old_value, new_value, chain_hash
    FROM audit_logs
    WHERE created_at >= ${day}::date
      AND created_at <  ${day}::date + interval '1 day'
    ORDER BY id
  `);
  const rows = (result as unknown as { rows?: AuditRow[] }).rows ?? [];
  if (rows.length === 0) return false;

  await mkdir(dir, { recursive: true, mode: 0o750 });
  // Write-then-rename: a half-written file must not satisfy the existsSync guard on the
  // next tick and be treated as the day's archive.
  const tmpPath = `${filePath}.tmp`;
  await writeFile(tmpPath, auditCsv(rows), { encoding: "utf8", mode: 0o640 });
  await rename(tmpPath, filePath);
  logger.info({ day, rows: rows.length, filePath }, "audit log archived");
  return true;
}

/** Archive every completed day in the lookback window that has rows and no file yet. */
export async function runAuditArchive(): Promise<number> {
  try {
    const result = await db.execute<{ day: string }>(sql`
      SELECT DISTINCT to_char(created_at, 'YYYY-MM-DD') AS day
      FROM audit_logs
      WHERE created_at >= now() - make_interval(days => ${LOOKBACK_DAYS}::int)
        AND created_at <  date_trunc('day', now())
      ORDER BY day
    `);
    const days = ((result as unknown as { rows?: Array<{ day: string }> }).rows ?? []).map((row) => row.day);

    let written = 0;
    for (const day of days) {
      if (await archiveAuditLogsForDay(day)) written += 1;
    }
    if (written > 0) logger.info({ written }, "audit log archive caught up");
    return written;
  } catch (err) {
    logger.warn({ err }, "runAuditArchive failed");
    return 0;
  }
}
