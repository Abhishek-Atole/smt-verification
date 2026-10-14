import { logger } from "./logger";

const REQUIRED = ["DATABASE_URL", "JWT_SECRET", "ALLOWED_ORIGINS"];

// Security audit Item 2 — the one misconfiguration that actually defeats the
// Module 10 device model: trusting X-Forwarded-For without a real reverse proxy
// in front (so any client can spoof its source IP into the allow-list) while
// also serving session cookies over plaintext HTTP (COOKIE_SECURE=false).
//
// TRUST_PROXY is read here with the SAME semantics app.ts uses to call
// `app.set("trust proxy", …)`: proxy trust is ACTIVE for any value that is set,
// not "false", and not "0" (0 hops = don't trust XFF). That covers "true", a
// positive hop count, and an explicit IP/subnet/"loopback" spec. COOKIE_SECURE
// disables the Secure flag only on the exact string "false" (see routes/auth.ts).
//
// Returns a human-readable error string when the dangerous combination is
// present, else null. Pure (takes env explicitly) so it can be unit-tested
// without spawning a process.
export function checkProxyCookieSafety(
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const trustProxy = (env.TRUST_PROXY ?? "").trim();
  const proxyTrustActive = trustProxy !== "" && trustProxy !== "false" && trustProxy !== "0";
  const cookieInsecure = env.COOKIE_SECURE === "false";
  if (proxyTrustActive && cookieInsecure) {
    return (
      `Refusing to start: TRUST_PROXY="${trustProxy}" trusts X-Forwarded-For, but ` +
      `COOKIE_SECURE=false serves session cookies over plaintext HTTP. Together, a client ` +
      `can spoof X-Forwarded-For to an allow-listed IP and bypass device restriction (Module 10), ` +
      `and session cookies are interceptable on the wire. Fix ONE of these: put a real reverse ` +
      `proxy in front (one that overwrites X-Forwarded-For) and set COOKIE_SECURE=true, OR leave ` +
      `TRUST_PROXY unset for a direct-LAN install.`
    );
  }
  return null;
}

/**
 * Security audit Item 2b-1 — the TRUST_PROXY half the cookie check cannot cover.
 *
 * TRUST_PROXY makes Express believe X-Forwarded-For. The Module 10 device guard decides access from
 * the client's IP, so if nothing in front of the API actually overwrites that header, any client
 * can pick its own source IP and walk through the allow-list. `checkProxyCookieSafety` above only
 * catches this when the cookies are ALSO insecure, which leaves the combination reachable on an
 * otherwise-correct HTTPS install.
 *
 * A WARNING, not a refusal. Whether a real reverse proxy exists is a deployment fact the process
 * cannot observe from inside, and refusing would break the legitimate proxy install — which also
 * sets TRUST_PROXY. So this states the precondition plainly and leaves the decision where the
 * knowledge is. It fires on every trusted-proxy start, including the correct one, because the
 * warning is cheap and the failure it prevents is silent.
 *
 * Pure, so it can be unit-tested without spawning a process — same shape as the check above.
 */
export function checkProxyTrustAdvisory(env: NodeJS.ProcessEnv = process.env): string | null {
  const trustProxy = (env.TRUST_PROXY ?? "").trim();
  // Same semantics app.ts uses for `app.set("trust proxy", …)`: ACTIVE for any value that is set,
  // not "false", and not "0" (0 hops = don't trust XFF).
  const proxyTrustActive = trustProxy !== "" && trustProxy !== "false" && trustProxy !== "0";
  if (!proxyTrustActive) return null;

  return (
    `TRUST_PROXY="${trustProxy}" is set, so this build trusts the X-Forwarded-For header. The ` +
    `Module 10 device guard decides access from the client's IP — so this is only safe if a real ` +
    `reverse proxy sits in front of the API and overwrites X-Forwarded-For on EVERY request. ` +
    `A direct-LAN install must leave TRUST_PROXY unset; with it set, any client can spoof its ` +
    `source IP and bypass the allow-list.`
  );
}

export function validateEnv() {
  const missing = REQUIRED.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    logger.error({ missing }, "Missing required env vars");
    process.exit(1);
  }

  // Item 2 — hard-fail (not warn) on the IP-spoofing + plaintext-cookie combo.
  const unsafe = checkProxyCookieSafety();
  if (unsafe) {
    logger.error(unsafe);
    process.exit(1);
  }

  // Item 2b-1 — the same spoofing risk on an install whose cookies ARE secure, which the check
  // above deliberately does not refuse. Warned rather than fatal, because a correct reverse-proxy
  // deployment also sets TRUST_PROXY and the process cannot tell the two apart.
  const proxyAdvisory = checkProxyTrustAdvisory();
  if (proxyAdvisory) logger.warn(proxyAdvisory);
}
