/**
 * Soft role gate for the three standalone scan endpoints
 * (`/verification/check-feeder`, `/validate-mpn`, `/save-scan`).
 *
 * WHY SOFT. These routes sit in the live hardware-scan path. A wrong 403 stops
 * the line, so this release only LOGS a role outside the floor set and lets the
 * request through. The hard 403 follows after 48 hours of warnings showing no
 * legitimate role was blocked.
 *
 * The set is the roles that work the floor. A storekeeper is deliberately
 * outside it — a storekeeper scan should be visible in the logs, not silent.
 */
export const VERIFICATION_SCAN_ROLES = new Set<string>([
  "operator",
  "qa",
  "supervisor",
  "admin",
]);

export function verificationRoleWouldWarn(role: string): boolean {
  return !VERIFICATION_SCAN_ROLES.has(role);
}
