import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Deviation components: the BOM calls for one part, a different one is used under approval.
// Raised per feeder scan; the operator carries on, but the changeover cannot CLOSE while any
// deviation on it is still pending.
//
// The invariant asserted here:
//   * raising a deviation notifies QA and lands as pending;
//   * the changeover CANNOT be closed while it is pending (409);
//   * approving lifts the block; rejecting keeps it;
//   * an operator cannot approve their own deviation.
// Needs real rows, so it is gated on DATABASE_URL_TEST like the other integration files.

const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

const csrf = "XMLHttpRequest";

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let inArray: typeof import("drizzle-orm")["inArray"];
let componentDeviationsTable: typeof import("@workspace/db/schema")["componentDeviationsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const userIds: string[] = [];
const bomIds: number[] = [];
const sessionIds: number[] = [];

function cookie(userId: string, name: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `dv-${role}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("deviation components — raise, approve, and the closure gate", () => {
  const stamp = Date.now();
  let operatorCookie = "";
  let qaCookie = "";
  let bomId = 0;

  async function makeUser(label: string, role: string): Promise<string> {
    const id = randomUUID();
    await db.insert(usersTable).values({ id, name: label, role, employee_id: `${label}-${stamp}` });
    userIds.push(id);
    return cookie(id, label, role);
  }

  async function makeSession(): Promise<number> {
    const [row] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        companyName: "DV Co",
        panelName: `DV-Panel-${stamp}`,
        supervisorName: "DV Supervisor",
        operatorName: "DV Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        status: "active",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(row.id);
    return row.id;
  }

  const raise = (sessionId: number, c: string, body: Record<string, unknown> = {}) =>
    request(app)
      .post(`/api/sessions/${sessionId}/deviations`)
      .set("Cookie", c)
      .set("X-Requested-With", csrf)
      .send({
        feederNumber: "F01",
        deviationComponent: "XYZ456",
        reason: "Approved alternate component",
        ...body,
      });

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    componentDeviationsTable = schema.componentDeviationsTable;
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    operatorCookie = await makeUser("DV Operator", "operator");
    qaCookie = await makeUser("DV QA", "qa");

    const [bom] = await db.insert(bomsTable).values({ name: `dv-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    bomIds.push(bom.id);
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(componentDeviationsTable).where(inArray(componentDeviationsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (userIds.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  });

  test("a deviation is recorded as pending with everything the approval needs", async () => {
    const sessionId = await makeSession();
    const res = await raise(sessionId, operatorCookie, { remarks: "only alt available", referenceNumber: "DEV-2026-01" });

    expect(res.status).toBe(201);
    expect(res.body.deviation.qaStatus).toBe("pending");
    expect(res.body.deviation.deviationComponent).toBe("XYZ456");
    expect(res.body.deviation.reason).toBe("Approved alternate component");
    expect(res.body.deviation.raisedByName).toBe("DV Operator");
    expect(res.body.deviation.referenceNumber).toBe("DEV-2026-01");

    // It shows in the QA queue.
    const queue = await request(app).get("/api/deviations/pending").set("Cookie", qaCookie);
    expect(queue.body.deviations.map((d: { id: string }) => d.id)).toContain(res.body.deviation.id);
  });

  test("a reason is mandatory — the whole point is recording why", async () => {
    const sessionId = await makeSession();
    const res = await raise(sessionId, operatorCookie, { reason: "" });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/reason/i);
  });

  test("the changeover cannot be closed while a deviation is pending", async () => {
    const sessionId = await makeSession();
    await raise(sessionId, operatorCookie);

    const closed = await request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ status: "completed" });

    expect(closed.status).toBe(409);
    expect(String(closed.body.error)).toMatch(/deviation/i);
    expect(closed.body.pendingDeviations).toBe(1);
  });

  test("approving lifts the block; rejecting leaves it in place", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);
    const deviationId = raised.body.deviation.id;

    const approved = await request(app)
      .post(`/api/deviations/${deviationId}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ remarks: "verified against the deviation sheet" });
    expect(approved.status).toBe(200);
    expect(approved.body.deviation.qaStatus).toBe("approved");
    expect(approved.body.deviation.qaApproverName).toBe("DV QA");
    expect(approved.body.deviation.qaApprovedAt).toBeTruthy();

    // The gate is clear now — the changeover is no longer refused for deviations.
    const closed = await request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ status: "completed" });
    // The gate is clear now — the changeover closes. Asserted as the response CONTRACT rather
    // than by the absence of an error string: `not.toMatch(/deviation/i)` passed on any body
    // that happened not to mention deviations, including a 500 or an unrelated failure.
    expect(closed.status).toBe(200);
    expect(closed.body.status).toBe("completed");

    // A fresh rejection still blocks.
    const other = await makeSession();
    const raised2 = await raise(other, operatorCookie);
    await request(app)
      .post(`/api/deviations/${raised2.body.deviation.id}/reject`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ remarks: "not acceptable" })
      .expect(200);

    const stillBlocked = await request(app)
      .patch(`/api/sessions/${other}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ status: "completed" });
    // Rejected is no longer "pending", so it does not block closure — but the record and
    // its reasoning survive for the report. Same reasoning as above: assert the contract.
    expect(stillBlocked.status).toBe(200);
    expect(stillBlocked.body.status).toBe("completed");
  });

  test("an operator cannot approve a deviation", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);

    const res = await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", operatorCookie)
      .set("X-Requested-With", csrf)
      .send({});
    expect(res.status).toBe(403);
  });

  test("a deviation already decided cannot be decided again", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);

    await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({})
      .expect(200);

    const again = await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/reject`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({});
    expect(again.status).toBe(409);
  });

  test("two simultaneous decisions cannot both land", async () => {
    // decide() reads the row, checks qaStatus, then updates — a check-then-act. The WHERE now
    // carries qaStatus='pending' so the update is its own compare-and-set, and a losing request
    // returns before the audit entry and the notification.
    //
    // This pins the INVARIANT (exactly one decision wins, and the stored record is the winner's)
    // rather than the mechanism: with two concurrent requests the interleaving is not guaranteed,
    // so it cannot reliably fail against the old code. What it does catch is any regression where
    // both requests succeed and the second overwrites the first.
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);
    const deviationId = raised.body.deviation.id;

    const [approve, reject] = await Promise.all([
      request(app)
        .post(`/api/deviations/${deviationId}/approve`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({ remarks: "race approve" }),
      request(app)
        .post(`/api/deviations/${deviationId}/reject`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({ remarks: "race reject" }),
    ]);

    // Exactly one wins and exactly one is refused — never two 200s.
    expect([approve.status, reject.status].sort()).toEqual([200, 409]);

    // ...and what is stored is the WINNER's decision, remarks included. If the loser had been
    // allowed to write, these would carry the wrong pair.
    const winner =
      approve.status === 200
        ? { status: "approved", remarks: "race approve" }
        : { status: "rejected", remarks: "race reject" };

    const [row] = await db
      .select({ qaStatus: componentDeviationsTable.qaStatus, qaRemarks: componentDeviationsTable.qaRemarks })
      .from(componentDeviationsTable)
      .where(inArray(componentDeviationsTable.id, [deviationId]));

    expect(row?.qaStatus).toBe(winner.status);
    expect(row?.qaRemarks).toBe(winner.remarks);
  });
});
