import { verifyActivationKey, type ActivationFailure, type ActivationPayload } from "./verify";
import type { LicenseStatus } from "../licensing/types";

/**
 * ActivationGuard, wearing the status vocabulary the rest of the app already speaks.
 *
 * WHY AN ADAPTER RATHER THAN A REWRITE. `use-license`, the blocking overlay, the banners and
 * `LicenseGuard` all branch on `LicenseStatus` strings. Changing the mechanism underneath them does
 * not require changing any of that, and rewriting four consumers at once is how a licence gate ends
 * up half-swapped — which here means either an app that will not open, or one that opens when it
 * should not. So the new verification is translated into the old vocabulary at a single boundary,
 * and everything downstream is untouched.
 *
 * The mapping is total and deliberate; every failure has a destination, so a new failure mode
 * cannot silently fall through to "active":
 *
 *   ok                 -> active
 *   expired            -> expired          the only status that means "renew"
 *   not_yet_valid      -> expired          a future-dated key must not unlock the app early
 *   wrong_install      -> wrong_machine    the same meaning the old key binding had
 *   bad_signature      -> invalid_signature
 *   wrong_product      -> invalid_signature  a key for another product is a wrong key, not a bug
 *   malformed          -> invalid_schema     unparseable input, matching the old schema rejection
 */
const FAILURE_TO_STATUS: Record<ActivationFailure, LicenseStatus> = {
  expired: "expired",
  not_yet_valid: "expired",
  wrong_install: "wrong_machine",
  bad_signature: "invalid_signature",
  wrong_product: "invalid_signature",
  malformed: "invalid_schema",
};

export interface ActivationCheck {
  status: LicenseStatus;
  payload: ActivationPayload | null;
  reason: ActivationFailure | null;
}

/**
 * Verify a stored activation key. Pass `null` when the install has never been activated — that is
 * `not_activated`, which is what the lock screen shows, and is distinct from an invalid key.
 */
export async function activationStatus(
  key: string | null | undefined,
  opts: { publicKeyPem: string; installId: string; product: string; now?: Date }
): Promise<ActivationCheck> {
  if (!key || !String(key).trim()) {
    return { status: "not_activated", payload: null, reason: null };
  }

  const result = await verifyActivationKey(String(key), { ...opts, now: opts.now ?? new Date() });
  if (result.ok) return { status: "active", payload: result.payload, reason: null };

  return { status: FAILURE_TO_STATUS[result.reason], payload: null, reason: result.reason };
}
