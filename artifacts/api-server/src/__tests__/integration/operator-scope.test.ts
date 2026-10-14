import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The operator "my work" endpoints must report the CALLER's own numbers, and only those.
//
// Two failure modes are pinned here:
//
//   1. Leakage. Accepting an `?operatorId=` and trusting it is an IDOR — any
//      operator could read a colleague's performance by editing the query
//      string. The param deliberately does not exist, and test 4 proves that
//      passing one changes nothing.
//
//   2. Trashed rows. A soft-deleted session keeps its scans, so counting them
//      keeps a thrown-away changeover in the operator's totals.
//
// Ownership is resolved through an ACCEPTED changeover_operators row, matching
// GET /api/sessions — not `sessions.operator_name`, which is a display name.
//
// Needs real rows, so it is gated on DATABASE_URL_TEST like the other integration files.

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
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let spliceRecordsTable: typeof import("@workspace/db/schema")["spliceRecordsTable"];
let changeoverOperatorsTable: typeof import("@workspace/db/schema")["changeoverOperatorsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const aliceId = randomUUID();
const bobId = randomUUID();
const sessionIds: number[] = [];

describe.runIf(runIntegration)("operator my-work endpoints report only the caller's own data", () => {
  const stamp = Date.now();
  let aliceCookie = "";
  let bobCookie = "";
  let aliceSessionId = 0;
  let bobSessionId = 0;
  let trashedSessionId = 0;

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    spliceRecordsTable = schema.spliceRecordsTable;
    changeoverOperatorsTable = schema.changeoverOperatorsTable;
    usersTable = schema.usersTable;

    await db.insert(usersTable).values([
      { id: aliceId, name: "OP Alice", role: "operator", employee_id: `OP-A-${stamp}` },
      { id: bobId, name: "OP Bob", role: "operator", employee_id: `OP-B-${stamp}` },
    ]);

    const mint = (id: string, name: string) =>
      `smt_token=${signAccessToken({
        userId: id,
        username: `op-${id.slice(0, 8)}`,
        name,
        role: "operator" as never,
        mustChangePassword: false,
        jti: randomUUID(),
      })}`;
    aliceCookie = mint(aliceId, "OP Alice");
    bobCookie = mint(bobId, "OP Bob");

    const makeSession = async (panel: string, deleted: boolean) => {
      const [row] = await db
        .insert(sessionsTable)
        .values({
          companyName: "OP Co",
          panelName: panel,
          supervisorName: "OP Supervisor",
          operatorName: "OP Operator",
          shiftName: "A",
          // TODAY, not a hardcoded date. `my-stats` windows its trend over the last N days, so a
          // literal date silently expires: "2026-10-01" was inside the 7-day window until
          // 2026-10-09 and outside it from then on, and this file started failing a week after it
          // was written with nothing having changed. Deriving it keeps the fixture true whenever
          // it runs.
          shiftDate: new Date().toISOString().slice(0, 10),
          status: "active",
          ...(deleted ? { deletedAt: new Date() } : {}),
        })
        .returning({ id: sessionsTable.id });
      sessionIds.push(row.id);
      return row.id;
    };

    aliceSessionId = await makeSession(`OP-ALICE-${stamp}`, false);
    bobSessionId = await makeSession(`OP-BOB-${stamp}`, false);
    trashedSessionId = await makeSession(`OP-TRASH-${stamp}`, true);

    // Alice owns two (one trashed), Bob owns one.
    await db.insert(changeoverOperatorsTable).values([
      { sessionId: aliceSessionId, operatorId: aliceId, status: "accepted" },
      { sessionId: trashedSessionId, operatorId: aliceId, status: "accepted" },
      { sessionId: bobSessionId, operatorId: bobId, status: "accepted" },
      // A pending row must NOT grant visibility.
      { sessionId: bobSessionId, operatorId: aliceId, status: "pending" },
    ]);

    // Alice: one pass, one reject. Trashed session: one pass that must not count.
    await db.insert(scanRecordsTable).values([
      { sessionId: aliceSessionId, feederNumber: "F01", status: "ok" },
      { sessionId: aliceSessionId, feederNumber: "F02", status: "reject" },
      { sessionId: trashedSessionId, feederNumber: "F03", status: "ok" },
    ]);

    await db.insert(spliceRecordsTable).values({
      changeoverId: String(aliceSessionId),
      splicedBy: aliceId,
      feederNumber: "F01",
    });
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(changeoverOperatorsTable).where(inArray(changeoverOperatorsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    await db.delete(spliceRecordsTable).where(eq(spliceRecordsTable.splicedBy, aliceId));
    await db.delete(usersTable).where(inArray(usersTable.id, [aliceId, bobId]));
  });

  test("today-summary counts the caller's live sessions and their scans", async () => {
    const res = await request(app)
      .get("/api/operator/today-summary")
      .set("Cookie", aliceCookie);

    expect(res.status).toBe(200);
    // Two owned, but one is trashed — only the live one counts.
    expect(res.body.summary.sessionsTotal).toBe(1);
    expect(res.body.summary.totalScansToday).toBe(2);
    expect(res.body.summary.scanFailsToday).toBe(1);
    expect(res.body.summary.splicesToday).toBe(1);
  });

  test("a different operator sees their own numbers, not Alice's", async () => {
    const res = await request(app)
      .get("/api/operator/today-summary")
      .set("Cookie", bobCookie);

    expect(res.status).toBe(200);
    // Bob's own session, and none of Alice's scans or splices.
    expect(res.body.summary.sessionsTotal).toBe(1);
    expect(res.body.summary.totalScansToday).toBe(0);
    expect(res.body.summary.splicesToday).toBe(0);
  });

  test("an ?operatorId= for someone else changes nothing", async () => {
    const plain = await request(app).get("/api/operator/today-summary").set("Cookie", aliceCookie);
    const spoofed = await request(app)
      .get(`/api/operator/today-summary?operatorId=${bobId}`)
      .set("Cookie", aliceCookie);

    expect(spoofed.status).toBe(200);
    // Identical to the un-spoofed call: the parameter is not read at all.
    expect(spoofed.body.summary).toEqual(plain.body.summary);
    expect(spoofed.body.summary.splicesToday).toBe(1); // Alice's splice, not Bob's 0
  });

  test("a pending (not accepted) operator row grants no access", async () => {
    // Alice has a PENDING row on Bob's session; it must not surface.
    const res = await request(app).get("/api/operator/my-stats?days=30").set("Cookie", aliceCookie);

    expect(res.status).toBe(200);
    expect(res.body.stats.total).toBe(1); // her own live session only
  });

  test("my-stats returns a chartable series without the trashed session", async () => {
    const res = await request(app)
      .get("/api/operator/my-stats?days=7")
      .set("Cookie", aliceCookie);

    expect(res.status).toBe(200);
    expect(res.body.dailyTrend).toHaveLength(7);
    const total = res.body.dailyTrend.reduce((n: number, d: { sessions: number }) => n + d.sessions, 0);
    // Include the response in the failure message: this assertion silently depends on the
    // DATABASE clock and the app process clock agreeing, so a bare "expected 0 to be 1" costs
    // a bisect to interpret. (Measured once at 5h30m apart in a sandbox with a drifting clock —
    // NOT a write/read timezone bug: `sessions.start_time` round-trips with a 0.0-minute delta.)
    expect(total, `trend: ${JSON.stringify(res.body.dailyTrend)} stats: ${JSON.stringify(res.body.stats)}`).toBe(1);
    // accuracyRate is Alice's 1 ok / 1 reject — the trashed session's "ok" excluded.
    expect(res.body.stats.accuracyRate).toBe(50);
  });

  test("days is clamped, not trusted", async () => {
    const res = await request(app)
      .get("/api/operator/my-stats?days=100000")
      .set("Cookie", aliceCookie);

    expect(res.status).toBe(200);
    expect(res.body.dailyTrend).toHaveLength(90); // hard ceiling
  });

  test("an operator who owns nothing gets zeros, not an error", async () => {
    const strangerId = randomUUID();
    await db.insert(usersTable).values({
      id: strangerId, name: "OP Stranger", role: "operator", employee_id: `OP-S-${stamp}`,
    });
    const cookie = `smt_token=${signAccessToken({
      userId: strangerId, username: `op-${strangerId.slice(0, 8)}`, name: "OP Stranger",
      role: "operator" as never, mustChangePassword: false, jti: randomUUID(),
    })}`;

    const res = await request(app).get("/api/operator/today-summary").set("Cookie", cookie);

    expect(res.status).toBe(200);
    expect(res.body.summary.sessionsTotal).toBe(0);

    await db.delete(usersTable).where(eq(usersTable.id, strangerId));
  });
});

test.skipIf(runIntegration)("operator scope tests require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
