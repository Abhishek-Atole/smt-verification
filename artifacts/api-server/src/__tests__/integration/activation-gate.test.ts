import request from "supertest";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Section 3.3b — enrollment mode, then enforcement.
//
// The defect this closes: the browser gate is patchable and its install id is a localStorage UUID,
// so `localStorage.removeItem('installId')` mints a fresh identity. If the server granted a trial to
// any id it had not seen, that one line would turn a hard lock into a renewable trial forever.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let sql: typeof import("drizzle-orm")["sql"];
const ids = ["enroll-new", "enforce-ok", "enforce-past", "enforce-unknown"];

describe.runIf(runIntegration)("activation gate — enrollment then enforcement", () => {
  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ sql } = await import("drizzle-orm"));
    await db.execute(sql`DELETE FROM activation_enrollments WHERE install_id IN ('enroll-new','enforce-ok','enforce-past','enforce-unknown')`);
  });

  afterAll(async () => {
    if (!db) return;
    await db.execute(sql`DELETE FROM activation_enrollments WHERE install_id IN ('enroll-new','enforce-ok','enforce-past','enforce-unknown')`);
  });

  // Any route that is behind the gate and does not need auth: 401 from requireApiAuth means the
  // gate let it through. What we assert is "not the gate's 403 activation_required".
  const call = (id?: string) => {
    const req = request(app).get("/api/lines").set("X-Requested-With", "XMLHttpRequest");
    return id ? req.set("x-install-id", id) : req;
  };

  test("ENROLLMENT: with no key_id anywhere, an unknown install is allowed and recorded", async () => {
    const res = await call("enroll-new");
    expect(res.status).not.toBe(403);

    const [row] = (await db.execute(sql`
      SELECT install_id, key_id, trial_started_at FROM activation_enrollments WHERE install_id = 'enroll-new'
    `) as unknown as { rows: Array<{ install_id: string; key_id: string | null; trial_started_at: string }> }).rows;
    expect(row.key_id).toBeNull();
    // Server-anchored, not client-supplied.
    expect(row.trial_started_at).toBeTruthy();
  });

  test("ENFORCING: once any row has a key_id, an unknown install is REFUSED", async () => {
    await db.execute(sql`
      INSERT INTO activation_enrollments (install_id, key_id, valid_to)
      VALUES ('enforce-ok', 'key-1', to_char(now() + interval '30 days', 'YYYY-MM-DD'))
      ON CONFLICT (install_id) DO UPDATE SET key_id = 'key-1'
    `);

    const res = await call("enforce-unknown");
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("activation_required");
  });

  test("ENFORCING: a licensed, in-date install is allowed", async () => {
    const res = await call("enforce-ok");
    expect(res.status).not.toBe(403);
  });

  test("ENFORCING: a past-due install is refused", async () => {
    await db.execute(sql`
      INSERT INTO activation_enrollments (install_id, key_id, valid_to)
      VALUES ('enforce-past', 'key-2', '2020-01-01')
      ON CONFLICT (install_id) DO UPDATE SET valid_to = '2020-01-01'
    `);
    const res = await call("enforce-past");
    expect(res.status).toBe(403);
  });

  test("a request with no install id is not gated — the shell must load", async () => {
    const res = await call();
    expect(res.status).not.toBe(403);
  });

  test("admin and auth paths are exempt — the recovery path must work while locked", async () => {
    for (const path of ["/api/admin/ping", "/api/auth/me"]) {
      const res = await request(app)
        .get(path)
        .set("X-Requested-With", "XMLHttpRequest")
        .set("x-install-id", "enforce-unknown");
      expect(res.body?.error, path).not.toBe("activation_required");
    }
  });
});
