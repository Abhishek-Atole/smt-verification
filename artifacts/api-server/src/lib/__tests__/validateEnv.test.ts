import { describe, expect, test } from "vitest";
import { checkProxyCookieSafety, checkProxyTrustAdvisory } from "../validateEnv";

// Security audit Item 2 — the boot guard that refuses to start when the server
// trusts X-Forwarded-For (TRUST_PROXY active) AND serves cookies over plaintext
// HTTP (COOKIE_SECURE=false). Tested via the pure checkProxyCookieSafety(env)
// helper so we assert the decision without spawning/exiting a process.

describe("checkProxyCookieSafety — dangerous combinations block startup", () => {
  test("TRUST_PROXY=true + COOKIE_SECURE=false → error message", () => {
    const msg = checkProxyCookieSafety({ TRUST_PROXY: "true", COOKIE_SECURE: "false" });
    expect(msg).not.toBeNull();
    expect(msg).toContain("Refusing to start");
  });

  test("TRUST_PROXY=<hop count> + COOKIE_SECURE=false → error message", () => {
    expect(checkProxyCookieSafety({ TRUST_PROXY: "1", COOKIE_SECURE: "false" })).not.toBeNull();
    expect(checkProxyCookieSafety({ TRUST_PROXY: "2", COOKIE_SECURE: "false" })).not.toBeNull();
  });

  test("TRUST_PROXY=<subnet spec> + COOKIE_SECURE=false → error message", () => {
    // A subnet/IP trust value still enables XFF trust; combined with plaintext
    // cookies it is the same dangerous shape.
    expect(checkProxyCookieSafety({ TRUST_PROXY: "10.0.0.0/8", COOKIE_SECURE: "false" })).not.toBeNull();
  });
});

describe("checkProxyCookieSafety — safe combinations start normally", () => {
  test("both unset → null", () => {
    expect(checkProxyCookieSafety({})).toBeNull();
  });

  test("TRUST_PROXY active but COOKIE_SECURE not 'false' → null", () => {
    expect(checkProxyCookieSafety({ TRUST_PROXY: "true" })).toBeNull();
    expect(checkProxyCookieSafety({ TRUST_PROXY: "true", COOKIE_SECURE: "true" })).toBeNull();
  });

  test("COOKIE_SECURE=false alone (no proxy trust) → null", () => {
    expect(checkProxyCookieSafety({ COOKIE_SECURE: "false" })).toBeNull();
  });

  test("TRUST_PROXY=false / '0' are not active → null even with COOKIE_SECURE=false", () => {
    // "false" = no proxy; "0" = trust 0 hops (req.ip stays the socket IP).
    expect(checkProxyCookieSafety({ TRUST_PROXY: "false", COOKIE_SECURE: "false" })).toBeNull();
    expect(checkProxyCookieSafety({ TRUST_PROXY: "0", COOKIE_SECURE: "false" })).toBeNull();
  });

  test("whitespace-only TRUST_PROXY is treated as unset → null", () => {
    expect(checkProxyCookieSafety({ TRUST_PROXY: "  ", COOKIE_SECURE: "false" })).toBeNull();
  });
});

// 2b-1 — the TRUST_PROXY risk on an install whose cookies ARE secure, which the check above
// deliberately does not refuse. This one WARNS: whether a real proxy is present is a deployment
// fact the process cannot observe, so it states the precondition and leaves the call to the
// operator. It has to fire on the legitimate proxy install too, which is why it is keyed on
// "is proxy trust active", not on "is this wrong".
describe("checkProxyTrustAdvisory — TRUST_PROXY always states its precondition", () => {
  test("any active trust value produces the advisory", () => {
    for (const value of ["true", "1", "2", "10.0.0.0/8", "loopback"]) {
      const msg = checkProxyTrustAdvisory({ TRUST_PROXY: value });
      expect(msg, `TRUST_PROXY="${value}"`).not.toBeNull();
    }
  });

  test("the advisory names the actual risk and the actual fix", () => {
    const msg = checkProxyTrustAdvisory({ TRUST_PROXY: "true" }) as string;
    // The header that is trusted, the guard that depends on it, and what makes it safe.
    expect(msg).toContain("X-Forwarded-For");
    expect(msg).toContain("device guard");
    expect(msg).toContain("reverse proxy");
    expect(msg).toContain("TRUST_PROXY unset");
    // It must NOT read as a refusal — the correct reverse-proxy install sees this too.
    expect(msg).not.toContain("Refusing to start");
  });

  test("fire even when cookies are secure — the case the cookie check leaves open", () => {
    // checkProxyCookieSafety returns null here, which is exactly the gap 2b-1 is about.
    expect(checkProxyCookieSafety({ TRUST_PROXY: "true", COOKIE_SECURE: "true" })).toBeNull();
    expect(checkProxyTrustAdvisory({ TRUST_PROXY: "true", COOKIE_SECURE: "true" })).not.toBeNull();
  });

  test("unset, 'false', '0' and whitespace are not active → no advisory", () => {
    for (const env of [{}, { TRUST_PROXY: "" }, { TRUST_PROXY: "  " }, { TRUST_PROXY: "false" }, { TRUST_PROXY: "0" }]) {
      expect(checkProxyTrustAdvisory(env), JSON.stringify(env)).toBeNull();
    }
  });
});
