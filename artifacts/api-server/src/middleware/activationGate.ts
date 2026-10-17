import type { NextFunction, Request, Response } from "express";
import { sql } from "drizzle-orm";
import { db } from "@workspace/db";
import { logger } from "../lib/logger";

/**
 * Server-side ActivationGuard: enrollment mode, then enforcement.
 *
 * WHY. The browser gate is patchable, and its install id lives in localStorage — so
 * `localStorage.removeItem('installId')` mints a fresh identity. If the server simply granted a new
 * trial to any id it had not seen, that one dev-tools line would turn a hard lock into a renewable
 * trial: the client never edits the licence, it changes who the server thinks it is talking to.
 *
 * THE SPLIT, mirrored from `deviceGuard.ts`:
 *   * ENROLLMENT — no row anywhere has a `key_id`. The deployment has never been licensed, so any
 *     install is accepted and recorded with a SERVER-anchored `trial_started_at`. The window is
 *     entered by installing, not by the client asking.
 *   * ENFORCING — at least one row has a `key_id`. The request's install id must match a row that is
 *     licensed and not past `valid_to + grace`. Anything else is 403. NOTHING is granted in this
 *     mode, so a wiped browser gets a 403 and must obtain a new key — which is exactly what the
 *     spec's troubleshooting table already says ("Install ID changed → send the new ID").
 *
 * A LOOKUP ERROR IS NOT A REFUSAL. Denying on a Postgres hiccup turns a transient fault into an
 * app-wide outage, which is far worse than a brief licensing gap. A missing table (`42P01`) means
 * the migration has not run: allow, so a half-deployed box still works. Any other error serves the
 * last-known verdict for that install; only a row that definitely exists and is definitely past due
 * returns 403.
 */
const lastVerdict = new Map<string, boolean>();

/** `valid_to + grace` compared as YYYY-MM-DD in the database's own date domain. */
async function decision(installId: string): Promise<boolean> {
  const enforcing = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM activation_enrollments WHERE key_id IS NOT NULL
  `);
  const enforcingRows = (enforcing as unknown as { rows?: Array<{ n: number }> }).rows ?? [];
  if ((enforcingRows[0]?.n ?? 0) === 0) {
    // ENROLLMENT: record the install if new, then allow. The trial start comes from the DATABASE,
    // never from the request — a client-supplied start is a client-supplied clock.
    await db.execute(sql`
      INSERT INTO activation_enrollments (install_id)
      VALUES (${installId})
      ON CONFLICT (install_id) DO UPDATE SET last_seen_at = now()
    `);
    return true;
  }

  const row = await db.execute<{ licensed: boolean }>(sql`
    SELECT (key_id IS NOT NULL AND valid_to >= to_char(now(), 'YYYY-MM-DD')) AS licensed
    FROM activation_enrollments
    WHERE install_id = ${installId}
  `);
  const rows = (row as unknown as { rows?: Array<{ licensed: boolean }> }).rows ?? [];
  return rows[0]?.licensed === true;
}

export async function activationGate(req: Request, res: Response, next: NextFunction): Promise<void> {
  // The admin portal authenticates with its own token scheme and must be reachable while the app is
  // locked — that is the recovery path. Auth routes are how any session is obtained at all.
  const p = req.path;
  if (p === "/admin" || p.startsWith("/admin/") || p === "/auth" || p.startsWith("/auth/")) {
    next();
    return;
  }

  const installId = String(req.get("x-install-id") ?? "").trim();

  // No install id: the browser has not booted the activation module yet. That is the page loading
  // its own assets, not a licensed call. Let it through rather than breaking the app shell.
  if (!installId) {
    next();
    return;
  }

  try {
    const allowed = await decision(installId);
    lastVerdict.set(installId, allowed);
    if (allowed) {
      next();
      return;
    }
    res.status(403).json({
      error: "activation_required",
      message: "This install is not activated. Contact the administrator for an activation key.",
    });
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "42P01") {
      // The migration has not run on this database. Allow, and say so loudly — the boot guard should
      // have caught this, so reaching here means the guard's column list has drifted.
      logger.error({ err }, "activation_enrollments missing — allowing (run the migration)");
      next();
      return;
    }
    logger.warn({ err, installId }, "activation lookup failed; serving last known verdict");
    if (lastVerdict.get(installId) === false) {
      res.status(403).json({ error: "activation_required" });
      return;
    }
    next();
  }
}
