import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Phase 2.3 — ownership is decided by the changeover_operators join, never by display name.
//
// THE DEFECT. The active board filtered operators with
// `or(eq(sessions.operator_name, actor.name), <join>)`. Because the name arm was OR'd in it could
// only ever WIDEN access, so two operators sharing a display name saw each other's production
// sessions. Measured on the dev database before this was changed: four duplicate-name groups,
// including two operators sharing "Suraj Gurav".
//
// The fixture makes the name arm indistinguishable by construction: BOTH operators carry the same
// display name, and both sessions store that same name in operator_name. Only the join can tell
// them apart — which is the whole point.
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
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let sql: typeof import("drizzle-orm")["sql"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let changeoverOperatorsTable: typeof import("@workspace/db/schema")["changeoverOperatorsTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const SHARED_NAME = "Shared Name Operator";
let opAId = "";
let opBId = "";
let cookieA = "";
const sessionIds: number[] = [];

describe.runIf(runIntegration)("2.3 — two operators sharing a display name", () => {
  const stamp = Date.now();

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray, sql } = await import("drizzle-orm"));
    const schema = await import("@workspace/db/schema");
    usersTable = schema.usersTable;
    sessionsTable = schema.sessionsTable;
    changeoverOperatorsTable = schema.changeoverOperatorsTable;
    ({ signAccessToken } = await import("../../lib/authTokens"));

    app.set("trust proxy", 1);

    // Same display name, byte for byte — nothing but the id distinguishes them.
    opAId = randomUUID();
    opBId = randomUUID();
    await db.insert(usersTable).values([
      { id: opAId, name: SHARED_NAME, role: "operator", employee_id: `shared-a-${stamp}` },
      { id: opBId, name: SHARED_NAME, role: "operator", employee_id: `shared-b-${stamp}` },
    ]);

    cookieA = `smt_token=${signAccessToken({
      userId: opAId,
      username: `shared-a-${stamp}`,
      name: SHARED_NAME,
      role: "operator",
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;

    // One active production session each, both storing the SAME operator_name.
    const rows = await db
      .insert(sessionsTable)
      .values(
        [0, 1].map((n) => ({
          status: "active",
          companyName: "Ownership Co",
          panelName: `OWN-${n}`,
          supervisorName: "Own Sup",
          operatorName: SHARED_NAME,
          shiftName: "A",
          shiftDate: "2026-10-13",
          bomVerificationSkipped: false,
        }))
      )
      .returning({ id: sessionsTable.id });

    sessionIds.push(rows[0].id, rows[1].id);

    // The join is the ONLY thing that says who owns what.
    await db.insert(changeoverOperatorsTable).values([
      { sessionId: rows[0].id, operatorId: opAId, role: "creator", status: "accepted" },
      { sessionId: rows[1].id, operatorId: opBId, role: "creator", status: "accepted" },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db
        .delete(changeoverOperatorsTable)
        .where(inArray(changeoverOperatorsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    const ids = [opAId, opBId].filter(Boolean);
    if (ids.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, ids));
  });

  test("operator A's board shows A's session and NOT B's", async () => {
    const res = await request(app)
      .get("/api/verification/sessions/active")
      .set("Cookie", cookieA)
      .set("X-Requested-With", "XMLHttpRequest");

    expect(res.status).toBe(200);

    const ids = (res.body.sessions ?? []).map((s: { id: number | string }) => Number(s.id));

    expect(ids, "A's own session must be present").toContain(sessionIds[0]);
    // Before the fix the name arm matched BOTH rows — same display name, same stored operator_name
    // — so B's session appeared here and this assertion failed.
    expect(ids, "B's session must not leak into A's board").not.toContain(sessionIds[1]);
  });

  test("the two sessions really are distinguishable only by the join", async () => {
    // Guards the test itself: if a future fixture change made operator_name differ, the assertion
    // above would pass for the wrong reason and stop testing anything.
    const rows = await db
      .select({ operatorName: sessionsTable.operatorName })
      .from(sessionsTable)
      .where(inArray(sessionsTable.id, sessionIds));

    expect(rows.map((r) => r.operatorName)).toEqual([SHARED_NAME, SHARED_NAME]);

    const owners = await db
      .select({ operatorId: changeoverOperatorsTable.operatorId })
      .from(changeoverOperatorsTable)
      .where(inArray(changeoverOperatorsTable.sessionId, sessionIds));

    expect(new Set(owners.map((o) => o.operatorId)).size).toBe(2);
    void eq;
    void sql;
  });
});
