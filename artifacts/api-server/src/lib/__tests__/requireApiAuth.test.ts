import { beforeAll, describe, expect, test } from "vitest";

// middleware/auth imports @workspace/db, which builds a pg Pool at module load. No query runs here,
// but the module graph needs the env. Imported dynamically for the same reason: a static import is
// hoisted above these assignments.
process.env.DATABASE_URL = process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = "api-server-require-api-auth-test-secret";
process.env.JWT_ADMIN_SECRET = "api-server-require-api-auth-test-ADMIN-secret";
process.env.ALLOWED_ORIGINS = "http://localhost:5173";
process.env.NODE_ENV = "development";

let requireApiAuth: typeof import("../../middleware/auth")["requireApiAuth"];

beforeAll(async () => {
  ({ requireApiAuth } = await import("../../middleware/auth"));
});

// 2d sweep — the fail-closed default added to app.ts.
//
// WHAT THIS TESTS AND WHY IT IS A UNIT TEST. The mount itself has no observable effect yet (see the
// note in role-access-matrix.test.ts): every existing route already carries its own guard or is
// public, so deleting the mount changes no test outcome. The part that can actually break the app
// is the ALLOW-LIST — get `/auth/login` wrong and nobody can obtain a session at all — so that is
// what is pinned, at the function, without a database or an HTTP round trip.
function run(path: string) {
  const res = {
    statusCode: 0 as number,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(payload: unknown) {
      this.body = payload;
      return this;
    },
  };
  let passed = false;
  const req = { path, cookies: {} } as never;
  requireApiAuth(req, res as never, () => {
    passed = true;
  });
  return { passed, res };
}

describe("requireApiAuth — what is allowed through without a session", () => {
  test("login, refresh and logout are exempt — login IS how a session is obtained", () => {
    for (const p of ["/auth/login", "/auth/refresh", "/auth/logout"]) {
      expect(run(p).passed, `${p} must not require a session`).toBe(true);
    }
  });

  test("infrastructure probes are exempt", () => {
    for (const p of ["/health", "/healthz", "/ping", "/timestamp", "/timestamp/sync"]) {
      expect(run(p).passed, `${p} must not require a session`).toBe(true);
    }
  });

  test("the admin router is exempt — it authenticates with its own token scheme", () => {
    // Requiring a USER session here would lock the admin portal out entirely.
    expect(run("/admin/users").passed).toBe(true);
    expect(run("/admin").passed).toBe(true);
  });

  test("an ordinary route is NOT exempt — the default is fail-closed", () => {
    for (const p of ["/reports/fpy", "/lines", "/programs", "/sessions"]) {
      const { passed } = run(p);
      expect(passed, `${p} must require a session`).toBe(false);
    }
  });

  test("the three un-called scan endpoints are covered by the default", () => {
    // 2d sweep. These had no guard of their own, and no caller anywhere: not the SPA, not a script,
    // not lib/api-spec/openapi.yaml (14 paths, and its only scan route is
    // /sessions/{sessionId}/scans). They were left in place because a device outside this repo was
    // conceivable — but the fail-closed default closes them anyway, so the conceivability no longer
    // costs anything. Pinned here so they cannot quietly become reachable again.
    for (const p of [
      "/verification/save-scan",
      "/verification/validate-mpn",
      "/verification/check-feeder",
    ]) {
      expect(run(p).passed, `${p} must now require a session`).toBe(false);
    }
  });

  test("a path that merely STARTS with a public name is not exempt", () => {
    // The prefix match is segment-aware: `/auth/login-history` must not inherit `/auth/login`'s
    // exemption. Without the trailing-slash discipline, every `/auth/login*` route would be open.
    expect(run("/auth/login-as-someone").passed).toBe(false);
    expect(run("/healthz-backdoor").passed).toBe(false);
  });
});
