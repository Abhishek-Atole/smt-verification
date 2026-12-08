import request from "supertest";
import { randomUUID } from "crypto";
import type { Test } from "supertest";
import { beforeAll, describe, expect, test } from "vitest";

// Pins the role x endpoint access matrix for the endpoints whose guards were
// narrowed so they stop answering for roles the navigation hides.
//
// The failure this guards against is quiet and one-directional: a guard that is
// *too tight* breaks a real workflow (operator can no longer raise a deviation
// mid-scan), and a guard that is *too loose* leaves a hidden surface served —
// which is exactly how `trash.ts` ended up as `requireAuth` on all six routes,
// permanent delete included, while the Trash Bin page was supervisor-only.
//
// So both halves are asserted:
//   * every listed case 403s each excluded role, and
//   * the "still open" block asserts the deliberately-broad runtime endpoints
//     did NOT get swept up in the narrowing.
//
// No rows are seeded. attachActor resolves the actor from the signed cookie with
// no database lookup, and a requireRole rejection happens before the handler, so
// a 403/not-403 verdict needs no data — which keeps this file free of fixtures
// and free of cleanup. An allowed role may legitimately get 200/400/404/500
// depending on the payload; the assertion is only that it is not 403.
//
// Every non-GET call carries `X-Requested-With` because `requireXmlHttpRequest`
// (middleware/csrf.ts) 403s state-changing requests without it — and it runs
// globally, before the router guards. Skipping the header would make these tests
// pass for the wrong reason on the reject half and fail on the allow half.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

type Role = "operator" | "qa" | "supervisor" | "admin" | "storekeeper";
type Method = "get" | "post" | "patch" | "delete";

const ALL_ROLES: Role[] = ["operator", "qa", "supervisor", "admin", "storekeeper"];
// The privileged set: the Trash Bin page's roles, and the QA-review guard's roles.
const QA_SUP_ADMIN = ["qa", "supervisor", "admin"] as const;
const QA_ONLY: Role[] = ["qa"];
// Deviation reads: a supervisor oversees the substitution record but does not decide it.
const QA_READER = ["qa", "supervisor"] as const;

interface AccessCase {
  name: string;
  method: Method;
  path: string;
  allowed: readonly Role[];
}

// The probe ids below are 99999999 — deliberately UNALLOCATABLE, not "1". verify.sh runs every
// integration file against ONE scratch DB, so a real id here is whichever fixture another file
// created first: a role probe that passes would then MUTATE it (qa-queue manual-confirm/complete
// write qa_confirmed with an id-only WHERE), which is how loading-interlock's session was flipped
// to qa_confirmed mid-test. Allowed roles get 404 (fine — the assertion is "not role-blocked"),
// denied roles still get 403 from the role gate before any lookup.
const CASES: AccessCase[] = [
  // --- Trash Bin: every route was requireAuth, so operator/storekeeper could
  // list, recover, and PERMANENTLY DELETE. The nav said supervisor. ---
  { name: "GET /trash/items", method: "get", path: "/api/trash/items", allowed: QA_SUP_ADMIN },
  { name: "GET /trash/stats", method: "get", path: "/api/trash/stats", allowed: QA_SUP_ADMIN },
  { name: "POST /trash/session/1/recover", method: "post", path: "/api/trash/session/1/recover", allowed: QA_SUP_ADMIN },
  { name: "DELETE /trash/session/1", method: "delete", path: "/api/trash/session/1", allowed: QA_SUP_ADMIN },
  { name: "POST /trash/bulk", method: "post", path: "/api/trash/bulk", allowed: QA_SUP_ADMIN },
  { name: "POST /trash/empty", method: "post", path: "/api/trash/empty", allowed: QA_SUP_ADMIN },

  // --- Deviations: READS are qa + supervisor (a supervisor oversees the substitution
  // record), WRITES are qa alone — approving a deviation IS the quality gate. Two of these
  // reads had no guard at all before, so operator/storekeeper could fetch a deviation and its
  // paperwork by id. ---
  { name: "GET /deviations/pending", method: "get", path: "/api/deviations/pending", allowed: QA_READER },
  { name: "GET /deviations/1", method: "get", path: "/api/deviations/1", allowed: QA_READER },
  { name: "GET /deviations/1/attachments", method: "get", path: "/api/deviations/1/attachments", allowed: QA_READER },
  { name: "GET /deviations/1/attachments/1", method: "get", path: "/api/deviations/1/attachments/1", allowed: QA_READER },
  { name: "POST /deviations/1/approve", method: "post", path: "/api/deviations/1/approve", allowed: QA_ONLY },
  { name: "POST /deviations/1/reject", method: "post", path: "/api/deviations/1/reject", allowed: QA_ONLY },
  { name: "PATCH /deviations/1", method: "patch", path: "/api/deviations/1", allowed: QA_ONLY },
  { name: "DELETE /deviations/1/attachments/1", method: "delete", path: "/api/deviations/1/attachments/1", allowed: QA_ONLY },

  // --- QA Rejections: the three reads were requireAuth; the three writes were
  // qa/supervisor/admin. All QA-only now. ---
  { name: "GET /qa-rejections", method: "get", path: "/api/qa-rejections", allowed: QA_ONLY },
  { name: "GET /qa-rejections/summary", method: "get", path: "/api/qa-rejections/summary", allowed: QA_ONLY },
  { name: "GET /qa-rejections/dashboard", method: "get", path: "/api/qa-rejections/dashboard", allowed: QA_ONLY },
  { name: "POST /qa-rejections", method: "post", path: "/api/qa-rejections", allowed: QA_ONLY },
  { name: "PATCH /qa-rejections/1", method: "patch", path: "/api/qa-rejections/1", allowed: QA_ONLY },
  { name: "DELETE /qa-rejections/1", method: "delete", path: "/api/qa-rejections/1", allowed: QA_ONLY },

  // --- Bypass log: the read was requireAuth. ---
  { name: "GET /bypass-log", method: "get", path: "/api/bypass-log", allowed: QA_ONLY },
  { name: "POST /bypass-log", method: "post", path: "/api/bypass-log", allowed: QA_ONLY },

  // --- Session create: was operator/qa/supervisor/admin; qa and admin could call
  // it but had no page for it. Now matches New Session exactly. ---
  { name: "POST /sessions", method: "post", path: "/api/sessions", allowed: ["supervisor", "operator"] },

  // --- Verification: the QA Queue family. DELIBERATELY LEFT MULTI-ROLE. ---
  // The QA Queue *page* is qa-only in the nav, but the confirmation endpoints keep
  // admitting supervisors and admins, because a supervisor completing a review is
  // designed behaviour — `qa-name-attribution.test.ts` exists precisely to pin what
  // a supervisor's confirmation records. Narrowing these to qa was tried and reverted
  // after that test failed; this is the documented case of the API being wider than
  // the nav on purpose. Operator and storekeeper are still excluded.
  { name: "GET /verification/qa-queue", method: "get", path: "/api/verification/qa-queue", allowed: QA_SUP_ADMIN },
  { name: "GET /verification/qa-queue/99999999", method: "get", path: "/api/verification/qa-queue/99999999", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/qa-queue/99999999/lock", method: "post", path: "/api/verification/qa-queue/99999999/lock", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/qa-queue/99999999/manual-confirm", method: "post", path: "/api/verification/qa-queue/99999999/manual-confirm", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/qa-queue/99999999/rescan", method: "post", path: "/api/verification/qa-queue/99999999/rescan", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/qa-queue/99999999/complete", method: "post", path: "/api/verification/qa-queue/99999999/complete", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/sessions/99999999/mark-incomplete", method: "post", path: "/api/verification/sessions/99999999/mark-incomplete", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/splices/99999999/approve", method: "post", path: "/api/verification/splices/99999999/approve", allowed: QA_SUP_ADMIN },
  { name: "POST /verification/splices/99999999/reject", method: "post", path: "/api/verification/splices/99999999/reject", allowed: QA_SUP_ADMIN },

  // --- 2d sweep follow-up: the three scan endpoints carry attachActor but no
  // role guard, and the matrix never exercised them. They are pinned as
  // multi-role here. #2's soft gate logs (but does not yet block) a role
  // outside the scanning set, so no role may turn 403; unauthenticated → 401
  // is covered by the shared block below.
  { name: "POST /verification/check-feeder", method: "post", path: "/api/verification/check-feeder", allowed: ALL_ROLES },
  { name: "POST /verification/validate-mpn", method: "post", path: "/api/verification/validate-mpn", allowed: ALL_ROLES },
  { name: "POST /verification/save-scan", method: "post", path: "/api/verification/save-scan", allowed: ALL_ROLES },

  // --- Tiers the pre-2d extractor missed (const aliases / router-level guards).
  // One representative per distinct tier, not every route.
  { name: "GET /lines (attachActor only)", method: "get", path: "/api/lines", allowed: ALL_ROLES },
  { name: "GET /programs (attachActor only)", method: "get", path: "/api/programs", allowed: ALL_ROLES },
  { name: "POST /programs (qa/sup/admin)", method: "post", path: "/api/programs", allowed: QA_SUP_ADMIN },
  { name: "GET /dashboard/kpi (operator+)", method: "get", path: "/api/dashboard/kpi", allowed: ["operator", "qa", "supervisor", "admin"] },
  { name: "GET /dashboard/operator (qa/sup/admin)", method: "get", path: "/api/dashboard/operator", allowed: QA_SUP_ADMIN },
  { name: "GET /verification-settings (attachActor only)", method: "get", path: "/api/verification-settings", allowed: ALL_ROLES },
  { name: "PATCH /verification-settings (admin)", method: "patch", path: "/api/verification-settings", allowed: ["admin"] },
];

// Deliberately NOT narrowed. These keep a live changeover running, and a role
// sweep that caught them would stop work on the floor mid-session. Asserted so
// the next person narrowing guards knows these were a decision, not an oversight.
const STILL_OPEN: Array<{ name: string; method: Method; path: string; role: Role }> = [
  // The operator raises this mid-scan, with no role guard at all.
  { name: "operator raises a deviation mid-scan", method: "post", path: "/api/sessions/99999999/deviations", role: "operator" },
  { name: "operator reads a session's deviations", method: "get", path: "/api/sessions/99999999/deviations", role: "operator" },
  // Multi-role on purpose (qa/supervisor/admin/operator).
  { name: "operator reads pending splices", method: "get", path: "/api/verification/sessions/99999999/pending-splices", role: "operator" },
  // Unchanged reads the Active Sessions / history pages depend on.
  { name: "operator lists sessions", method: "get", path: "/api/sessions", role: "operator" },
  { name: "supervisor lists sessions", method: "get", path: "/api/sessions", role: "supervisor" },
];

let app: import("express").Express;
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

// This file now makes ~190 calls; the per-IP apiLimiter is 200/min, so a shared
// bucket answers 429 and masks the guard verdict. app.ts trusts one proxy hop
// (`app.set("trust proxy", 1)`), so a distinct X-Forwarded-For per request keeps
// every call in its own bucket — the same correction the 2b pentest required.
let clientSeq = 0;

/** supertest call with the CSRF header on unsafe methods and an optional session cookie. */
function call(method: Method, path: string, cookie?: string): Test {
  const n = clientSeq++;
  const req = request(app)[method](path)
    .set("X-Forwarded-For", `10.0.${Math.floor(n / 256) % 256}.${n % 256}`);
  if (method !== "get") req.set("X-Requested-With", "XMLHttpRequest");
  if (cookie) req.set("Cookie", cookie);
  return req;
}

describe.runIf(runIntegration)("role access matrix", () => {
  const cookies = new Map<Role, string>();

  beforeAll(async () => {
    app = (await import("../../app")).default;
    app.set("trust proxy", 1); // makes the per-request X-Forwarded-For above authoritative
    ({ signAccessToken } = await import("../../lib/authTokens"));

    for (const role of ALL_ROLES) {
      const userId = randomUUID();
      const token = signAccessToken({
        userId,
        username: `matrix-${role}`,
        name: `Matrix ${role}`,
        role: role as never,
        mustChangePassword: false,
        jti: randomUUID(),
      });
      cookies.set(role, `smt_token=${token}`);
    }
  });

  describe.each(CASES)("$name", ({ name, method, path, allowed }) => {
    const excluded = ALL_ROLES.filter((r) => !allowed.includes(r));

    test.each(allowed.map((r) => [r] as const))("allows %s", async (role) => {
      const res = await call(method, path, cookies.get(role)!);
      // Reachable BY ROLE means "the role guard did not turn it away" — not "it did the work".
      // The payload is meaningless here; the guard is not.
      //
      // 2.2 added requireStepUp to the permanent-delete and empty-trash routes, and that gate
      // answers 403 `reauth_required` when the caller has no fresh password. That is a SECOND gate
      // passing the role check, not the role check refusing: this file supplies no reauth cookie,
      // so without this distinction every step-up route would read as role-blocked. Any other 403
      // still fails, which is what keeps the assertion honest.
      const roleBlocked = res.status === 403 && res.body?.error !== "reauth_required";
      expect(
        roleBlocked,
        `${name} should be reachable by ${role}, but got 403 ${res.body?.error ?? ""}`
      ).toBe(false);
    });

    test.each(excluded.map((r) => [r] as const))("rejects %s", async (role) => {
      const res = await call(method, path, cookies.get(role)!);
      expect(res.status, `${name} should be 403 for ${role}`).toBe(403);
    });
  });

  describe("unauthenticated requests get 401, not 403", () => {
    test.each(CASES.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
      const res = await call(c.method, c.path);
      expect(res.status).toBe(401);
    });
  });

  describe("deliberately left open — the floor keeps running", () => {
    test.each(STILL_OPEN.map((c) => [c.name, c] as const))("%s", async (_name, c) => {
      const res = await call(c.method, c.path, cookies.get(c.role)!);
      expect(res.status, `${c.name} must not be role-blocked`).not.toBe(403);
    });
  });

  // NOTE ON WHAT THIS DOES NOT PROVE. app.ts's global `requireApiAuth` was expected to be
  // observable here — an unguarded route answering 401 where it previously did not. It is not:
  // every route reachable in this suite either carries its own guard, is on the public list, or
  // answers 401 for its own reason (verified by deleting the global mount and watching both probes
  // still pass). So the global default is defence-in-depth for FUTURE routes, not a change in
  // current behaviour — which is also why it broke none of the 439 integration tests.
  //
  // What that leaves worth testing is the allow-list itself: it is the part that can lock the app
  // out, because `/auth/login` being wrong means nobody can obtain a session at all. Tested
  // directly in lib/__tests__/requireApiAuth.test.ts rather than through HTTP.
});
