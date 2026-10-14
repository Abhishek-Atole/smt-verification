import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Session History's tick-and-delete. Two things make this worth a real-database
// test rather than a mock:
//
//   * it is destructive, so the count it reports has to be the count it actually
//     changed — `returning()` is what makes that true, and nothing else verifies it
//   * it must stay a SOFT delete. The rows have to survive in the table with
//     deletedAt set, because that is what makes Trash recovery possible. A
//     hard-delete regression would look identical from the API's 200.
//
// Gated on DATABASE_URL_TEST like the other integration files.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

const csrf = "XMLHttpRequest";
const MAX_BULK_DELETE = 500;

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

let supervisorId = "";
let supervisorName = "";
let supervisorCookie = "";
let operatorCookie = "";

function cookie(userId: string, role: string, name: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `${name.toLowerCase().replace(/\s+/g, "-")}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("session bulk delete", () => {
  const stamp = Date.now();
  const sessionIds: number[] = [];

  async function newSession(label: string): Promise<number> {
    const [row] = await db
      .insert(sessionsTable)
      .values({
        bomId: null,
        companyName: "BD Co",
        panelName: `BD-Panel-${label}-${stamp}`,
        supervisorName,
        operatorName: "BD Operator",
        shiftName: "A",
        shiftDate: "2026-09-24",
        status: "completed",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(row.id);
    return row.id;
  }

  function rowsFor(ids: number[]) {
    return db
      .select({ id: sessionsTable.id, deletedAt: sessionsTable.deletedAt, deletedBy: sessionsTable.deletedBy })
      .from(sessionsTable)
      .where(inArray(sessionsTable.id, ids));
  }

  function bulkDelete(body: unknown) {
    return request(app)
      .post("/api/sessions/bulk-delete")
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send(body as object);
  }

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));
    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    supervisorId = randomUUID();
    supervisorName = `BD Supervisor ${stamp}`;
    await db.insert(usersTable).values({
      id: supervisorId,
      name: supervisorName,
      role: "supervisor",
      employee_id: `bd-sup-${stamp}`,
    });
    supervisorCookie = cookie(supervisorId, "supervisor", supervisorName);
    operatorCookie = cookie(randomUUID(), "operator", "BD Operator");
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    if (supervisorId) await db.delete(usersTable).where(eq(usersTable.id, supervisorId));
  });

  test("soft-deletes exactly the ticked sessions and stamps who did it", async () => {
    const [keep, dropA, dropB] = [await newSession("keep"), await newSession("a"), await newSession("b")];

    const res = await bulkDelete({ sessionIds: [dropA, dropB] });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 2 });

    const rows = await rowsFor([keep, dropA, dropB]);
    const byId = new Map(rows.map((r) => [r.id, r]));

    // The row is still there — that is what Trash recovery reads.
    expect(rows).toHaveLength(3);
    expect(byId.get(dropA)?.deletedAt).toBeInstanceOf(Date);
    expect(byId.get(dropB)?.deletedAt).toBeInstanceOf(Date);
    expect(byId.get(dropA)?.deletedBy).toBe(supervisorName);
    expect(byId.get(keep)?.deletedAt).toBeNull();
    expect(byId.get(keep)?.deletedBy).toBeNull();
  });

  test("reports the count it changed, not the count it was asked for", async () => {
    const real = await newSession("partial");
    const res = await bulkDelete({ sessionIds: [real, 999_999_999] });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ deleted: 1 });
  });

  test("an empty list is rejected without touching anything", async () => {
    for (const body of [{ sessionIds: [] }, {}, { sessionIds: "1,2,3" }, null]) {
      const res = await bulkDelete(body);
      expect(res.status, `body ${JSON.stringify(body)}`).toBe(400);
    }
  });

  test("ids that are not positive integers are rejected", async () => {
    const real = await newSession("bad-ids");
    for (const sessionIds of [[0], [-1], ["abc"], [real, "abc"], [1.5]]) {
      const res = await bulkDelete({ sessionIds });
      expect(res.status, `ids ${JSON.stringify(sessionIds)}`).toBe(400);
    }
    // Rejected means rejected: the valid id alongside "abc" must not have landed.
    const [row] = await rowsFor([real]);
    expect(row.deletedAt).toBeNull();
  });

  test("one request cannot delete an unbounded number of sessions", async () => {
    const ids = Array.from({ length: MAX_BULK_DELETE + 1 }, (_, i) => i + 1);
    const res = await bulkDelete({ sessionIds: ids });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(String(MAX_BULK_DELETE));
  });

  test("an operator may read the history but not delete it", async () => {
    const target = await newSession("role");
    const res = await request(app)
      .post("/api/sessions/bulk-delete")
      .set("Cookie", operatorCookie)
      .set("X-Requested-With", csrf)
      .send({ sessionIds: [target] });

    expect(res.status).toBe(403);
    const [row] = await rowsFor([target]);
    expect(row.deletedAt).toBeNull();
  });

  test("a state-changing request without the CSRF header is refused", async () => {
    const target = await newSession("csrf");
    const res = await request(app)
      .post("/api/sessions/bulk-delete")
      .set("Cookie", supervisorCookie)
      .send({ sessionIds: [target] });

    expect(res.status).toBe(403);
    const [row] = await rowsFor([target]);
    expect(row.deletedAt).toBeNull();
  });
});
