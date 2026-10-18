import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The deviation features added on top of the workflow: the searchable register, bulk decisions,
// the reminder for a deviation left blocking a closure, and the register export.
//
// Fixtures are back-dated with SQL (`now() - make_interval(...)`) rather than a JS Date. That is
// not tidiness: the reminder window is deliberately computed in the DATABASE's clock domain, and a
// fixture that back-dated from JS would be off by the local offset — testing a different window
// from the one that ships.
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
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let componentDeviationsTable: typeof import("@workspace/db/schema")["componentDeviationsTable"];
let notificationsTable: typeof import("@workspace/db/schema")["notificationsTable"];
let auditLogsTable: typeof import("@workspace/db/schema")["auditLogsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let remindPendingDeviations: () => Promise<void>;

const userIds: string[] = [];
const bomIds: number[] = [];
const sessionIds: number[] = [];

describe.runIf(runIntegration)("deviation register, bulk decisions, reminders and export", () => {
  const stamp = Date.now();
  let qaCookie = "";
  let supervisorCookie = "";
  let bomId = 0;
  let sessionId = 0;
  let pendingId = "";
  let decidedId = "";
  let freshId = "";
  let agedOutId = "";

  const raise = (sid: number, body: Record<string, unknown> = {}) =>
    request(app)
      .post(`/api/sessions/${sid}/deviations`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({
        feederNumber: "F01",
        deviationComponent: "ALT-PART-1",
        reason: "BOM part unavailable",
        ...body,
      });

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ sql, eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));
    ({ remindPendingDeviations } = await import("../../services/admin-background-jobs"));

    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    componentDeviationsTable = schema.componentDeviationsTable;
    notificationsTable = schema.notificationsTable;
    auditLogsTable = schema.auditLogsTable;
    usersTable = schema.usersTable;

    const qaId = randomUUID();
    const supId = randomUUID();
    await db.insert(usersTable).values([
      { id: qaId, name: "REG QA", role: "qa", employee_id: `REG-QA-${stamp}` },
      { id: supId, name: "REG Supervisor", role: "supervisor", employee_id: `REG-SUP-${stamp}` },
    ]);
    userIds.push(qaId, supId);
    qaCookie = `smt_token=${signAccessToken({
      userId: qaId, username: `reg-qa-${stamp}`, name: "REG QA",
      role: "qa" as never, mustChangePassword: false, jti: randomUUID(),
    })}`;
    supervisorCookie = `smt_token=${signAccessToken({
      userId: supId, username: `reg-sup-${stamp}`, name: "REG Supervisor",
      role: "supervisor" as never, mustChangePassword: false, jti: randomUUID(),
    })}`;

    const [bom] = await db.insert(bomsTable).values({ name: `reg-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    bomIds.push(bom.id);

    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId, companyName: "REG Co", panelName: `REG-Panel-${stamp}`,
        supervisorName: "REG Supervisor", operatorName: "REG Operator",
        shiftName: "A", shiftDate: "2026-10-01", status: "active",
      })
      .returning({ id: sessionsTable.id });
    sessionId = session.id;
    sessionIds.push(session.id);

    // One pending, one already decided, one too recent to chase, one past the chase window.
    const raised = await raise(sessionId, { deviationComponent: "REG-PENDING" });
    pendingId = raised.body.deviation.id;
    const decided = await raise(sessionId, { deviationComponent: "REG-DECIDED" });
    decidedId = decided.body.deviation.id;
    const fresh = await raise(sessionId, { deviationComponent: "REG-FRESH" });
    freshId = fresh.body.deviation.id;
    const aged = await raise(sessionId, { deviationComponent: "REG-AGED-OUT" });
    agedOutId = aged.body.deviation.id;

    await request(app)
      .post(`/api/deviations/${decidedId}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({ remarks: "agreed" })
      .expect(200);

    // Back-date inside the DATABASE, the same clock domain the reminder compares in.
    await db.execute(sql`UPDATE component_deviations SET raised_at = now() - make_interval(mins => 10::int) WHERE id = ${freshId}::uuid`);
    await db.execute(sql`UPDATE component_deviations SET raised_at = now() - make_interval(mins => 540::int) WHERE id = ${agedOutId}::uuid`);
    // The pending one sits at 3h: past the 2h threshold, inside the 8h cap.
    await db.execute(sql`UPDATE component_deviations SET raised_at = now() - make_interval(mins => 180::int) WHERE id = ${pendingId}::uuid`);
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(componentDeviationsTable).where(inArray(componentDeviationsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (userIds.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
    await db.delete(notificationsTable).where(inArray(notificationsTable.entityId, [pendingId, freshId, agedOutId, decidedId]));
  });

  const register = (query: string, cookie = qaCookie) =>
    request(app).get(`/api/deviations?${query}`).set("Cookie", cookie);

  describe("the register", () => {
    test("defaults to pending — the queue's meaning — so a caller that omits status is safe", async () => {
      const res = await register(`sessionId=${sessionId}`);
      expect(res.status).toBe(200);
      const ids = res.body.deviations.map((d: { id: string }) => d.id);
      expect(ids).toContain(pendingId);
      expect(ids).not.toContain(decidedId);
    });

    test("status=all returns the whole record, decision included", async () => {
      const res = await register(`status=all&sessionId=${sessionId}`);
      const ids = res.body.deviations.map((d: { id: string }) => d.id);
      expect(ids).toEqual(expect.arrayContaining([pendingId, decidedId]));
      const decided = res.body.deviations.find((d: { id: string }) => d.id === decidedId);
      expect(decided.qaStatus).toBe("approved");
      expect(decided.qaApproverName).toBe("REG QA");
      expect(res.body.total).toBeGreaterThanOrEqual(4);
    });

    test("status=approved isolates the decisions, newest first", async () => {
      const res = await register(`status=approved&sessionId=${sessionId}`);
      expect(res.body.deviations.map((d: { id: string }) => d.id)).toEqual([decidedId]);
    });

    test("feeder is matched normalised, so a-formatting difference still finds it", async () => {
      const res = await register(`status=all&feeder=f-01&sessionId=${sessionId}`);
      expect(res.body.deviations.length).toBeGreaterThanOrEqual(4);
      const miss = await register(`status=all&feeder=F99&sessionId=${sessionId}`);
      expect(miss.body.deviations).toEqual([]);
    });

    test("free-text search reaches the substituted component", async () => {
      const res = await register(`status=all&q=REG-DECIDED`);
      expect(res.body.deviations.map((d: { id: string }) => d.id)).toEqual([decidedId]);
    });

    test("pagination pages without losing the total", async () => {
      const first = await register(`status=all&sessionId=${sessionId}&limit=1&offset=0`);
      const second = await register(`status=all&sessionId=${sessionId}&limit=1&offset=1`);
      expect(first.body.deviations).toHaveLength(1);
      expect(second.body.deviations).toHaveLength(1);
      expect(first.body.deviations[0].id).not.toBe(second.body.deviations[0].id);
      expect(first.body.total).toBe(second.body.total);
    });

    test("a supervisor may read the register", async () => {
      const res = await register(`status=all&sessionId=${sessionId}`, supervisorCookie);
      expect(res.status).toBe(200);
      expect(res.body.deviations.length).toBeGreaterThan(0);
    });

    test("an operator may not — the register is QA and supervisor only", async () => {
      const operatorId = randomUUID();
      await db.insert(usersTable).values({
        id: operatorId, name: "REG Operator", role: "operator", employee_id: `REG-OP-${stamp}`,
      });
      userIds.push(operatorId);
      const operatorCookie = `smt_token=${signAccessToken({
        userId: operatorId, username: `reg-op-${stamp}`, name: "REG Operator",
        role: "operator" as never, mustChangePassword: false, jti: randomUUID(),
      })}`;
      const res = await register(`status=all`, operatorCookie);
      expect(res.status).toBe(403);
    });
  });

  describe("bulk decide", () => {
    test("a supervisor cannot decide — reads are oversight, decisions are QA's", async () => {
      const res = await request(app)
        .post("/api/deviations/bulk-decide")
        .set("Cookie", supervisorCookie)
        .set("X-Requested-With", "XMLHttpRequest")
        .send({ ids: [pendingId], decision: "approved" });
      expect(res.status).toBe(403);
    });

    test("decides several rows, auditing EACH rather than writing one summary entry", async () => {
      const a = await raise(sessionId, { deviationComponent: "REG-BULK-A" });
      const b = await raise(sessionId, { deviationComponent: "REG-BULK-B" });
      const ids = [a.body.deviation.id, b.body.deviation.id];

      const res = await request(app)
        .post("/api/deviations/bulk-decide")
        .set("Cookie", qaCookie)
        .set("X-Requested-With", "XMLHttpRequest")
        .send({ ids, decision: "rejected", remarks: "batch review" });

      expect(res.status).toBe(200);
      expect(res.body.decided).toBe(2);
      expect(res.body.failed).toBe(0);

      const rows = await db
        .select({ qaStatus: componentDeviationsTable.qaStatus })
        .from(componentDeviationsTable)
        .where(inArray(componentDeviationsTable.id, ids));
      expect(rows.every((r) => r.qaStatus === "rejected")).toBe(true);

      const audits = await db
        .select({ action: auditLogsTable.action })
        .from(auditLogsTable)
        .where(eq(auditLogsTable.entityId, String(sessionId)));
      expect(audits.filter((r) => r.action === "DEVIATION_REJECTED").length).toBe(2);
    });

    test("a partial batch reports the row it could not decide, instead of failing silently", async () => {
      // Deliberately its own fixtures, NOT `pendingId` — deciding it here would consume the row
      // the reminder tests below depend on being still pending.
      const alreadyDecided = (await raise(sessionId, { deviationComponent: "REG-PARTIAL-DONE" })).body.deviation.id;
      await request(app)
        .post(`/api/deviations/${alreadyDecided}/approve`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", "XMLHttpRequest")
        .send({ remarks: "done earlier" })
        .expect(200);
      const stillPending = (await raise(sessionId, { deviationComponent: "REG-PARTIAL-PENDING" })).body.deviation.id;

      const res = await request(app)
        .post("/api/deviations/bulk-decide")
        .set("Cookie", qaCookie)
        .set("X-Requested-With", "XMLHttpRequest")
        .send({ ids: [alreadyDecided, stillPending], decision: "approved", remarks: "mixed" });

      expect(res.status).toBe(200);
      expect(res.body.failed).toBe(1);
      const failed = res.body.results.find((r: { ok: boolean }) => !r.ok);
      expect(failed.id).toBe(alreadyDecided);
      expect(String(failed.error)).toMatch(/already/i);

      // The row that could be decided, was — a partial batch is not an all-or-nothing failure.
      const [ok] = await db
        .select({ qaStatus: componentDeviationsTable.qaStatus })
        .from(componentDeviationsTable)
        .where(eq(componentDeviationsTable.id, stillPending));
      expect(ok.qaStatus).toBe("approved");
    });
  });

  describe("the reminder", () => {
    test("chases one past the threshold, and only one", async () => {
      await remindPendingDeviations();

      const pushed = await db
        .select({ entityId: notificationsTable.entityId })
        .from(notificationsTable)
        .where(eq(notificationsTable.eventClass, "qa_request"));
      const pushedIds = pushed.map((r) => r.entityId);

      // 3h pending: chased. 10 minutes old: too soon. 9h old: past the cap, the shift is gone.
      expect(pushedIds).toContain(pendingId);
      expect(pushedIds).not.toContain(freshId);
      expect(pushedIds).not.toContain(agedOutId);
    });

    test("never chases a deviation that has already been decided", async () => {
      await remindPendingDeviations();
      const pushed = await db
        .select({ entityId: notificationsTable.entityId })
        .from(notificationsTable)
        .where(eq(notificationsTable.eventClass, "qa_request"));
      expect(pushed.map((r) => r.entityId)).not.toContain(decidedId);
    });
  });

  describe("the register export", () => {
    test("the report generator returns the deviations for the range", async () => {
      const res = await request(app)
        .get("/api/reports/deviations?dateFilter=last7")
        .set("Cookie", qaCookie);
      expect(res.status).toBe(200);
      const rows = res.body.report as Array<{ deviationComponent: string; qaStatus: string }>;
      // The back-dated fixtures are ~3h old, comfortably inside a 7-day window.
      expect(rows.some((r) => r.deviationComponent === "REG-PENDING")).toBe(true);
    });

    test("`deviations` is a valid export type", async () => {
      // An unrecognised report type is rejected as "Invalid report type" BEFORE the format is
      // even looked at, so getting the FORMAT error proves the type passed the allowlist — and
      // avoids writing a file just to find out.
      const res = await request(app)
        .post("/api/reports/export/deviations")
        .set("Cookie", qaCookie)
        .set("X-Requested-With", "XMLHttpRequest")
        .send({ format: "not-a-format", filters: { dateFilter: "last7" } });
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toMatch(/export format/i);
    });
  });
});

test.skipIf(runIntegration)("deviation register tests require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
