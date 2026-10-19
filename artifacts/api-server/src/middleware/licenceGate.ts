import type { NextFunction, Request, Response } from "express";
import { randomBytes } from "node:crypto";
import { verifyLicence } from "../lib/licence/verify";
import { computeDeviceFingerprint } from "../lib/licence/device-id";
import { logger } from "../lib/logger";
import { renderLicenceErrorPage } from "./licenceErrorPage";

/**
 * Fail-closed licence gate.
 *
 * The app cannot grant itself access: it only holds a public key, and this runs before the admin
 * router, the API routers and the static SPA. A missing, corrupt, tampered, expired or wrong-machine
 * `.lic` file leaves exactly one reachable surface — the error page and the device-id endpoint it
 * needs for renewal. Deleting a DB row, clearing localStorage or patching the browser bundle changes
 * nothing here.
 *
 * EXEMPT (and why):
 *   - /api/health, /api/healthz — infrastructure probes. They expose no application data, and a
 *     service manager that sees "unhealthy" during a licence lapse reports the wrong failure.
 *   - /api/licence/device-id, /api/licence/status — the renewal path. The device id is a hash of
 *     public hardware identifiers; the status carries only the expiry, never a credential.
 *   - OPTIONS — CORS preflight carries no data; blocking it turns a browser error into a mystery.
 *
 * The verdict is cached for 60s inside verifyLicence(), so this is one disk read and one ECDSA
 * verify per minute, not per request.
 */
const EXEMPT_PATHS = new Set([
  "/api/health",
  "/api/healthz",
  "/api/licence/device-id",
  "/api/licence/status",
  "/favicon.ico",
  "/robots.txt",
]);

let lastLoggedReason: string | null = null;

export function licenceGate(req: Request, res: Response, next: NextFunction): void {
  if (req.method === "OPTIONS" || EXEMPT_PATHS.has(req.path)) {
    next();
    return;
  }

  const result = verifyLicence();
  if (result.valid) {
    lastLoggedReason = null;
    next();
    return;
  }

  // Log once per change of reason, not once per blocked request — a locked deployment otherwise
  // writes a warning for every asset the browser retries.
  if (lastLoggedReason !== result.reason) {
    lastLoggedReason = result.reason;
    logger.warn({ reason: result.reason }, "licence gate blocked requests");
  }

  if (req.path.startsWith("/api/")) {
    res.status(403).json({
      error: "licence_required",
      reason: result.reason,
      message: result.message,
    });
    return;
  }

  // UI requests get the self-contained error page. It is served directly (no redirect) so the
  // original URL is preserved and there is no redirect loop with the SPA fallback.
  const nonce = randomBytes(16).toString("base64");
  res.status(403);
  res.setHeader(
    "Content-Security-Policy",
    `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'`,
  );
  res.type("html").send(renderLicenceErrorPage(result, computeDeviceFingerprint(), nonce));
}
