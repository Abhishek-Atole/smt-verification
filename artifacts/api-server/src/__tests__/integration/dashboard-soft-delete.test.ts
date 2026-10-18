import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Every dashboard and analytics aggregate used to count soft-deleted rows.
//
// The scan-side endpoints make this non-obvious: `scan_records` carries no
// `deletedAt` of its own — a scan disappears with its session — so "is this scan
// still live?" can only be answered through the owning session. `routes/dashboard.ts`
// asked nothing at all, and `routes/analytics.ts` selected three tables unfiltered,
// so a changeover sitting in the Trash kept counting toward the KPIs. On the dev
// database that meant "Active Sessions" read 89 when the truth was 2.
//
// Assertions are INVARIANTS rather than deltas: the suite shares one scratch
// database and vitest runs files in parallel, so a before/after delta races with
// whatever another file is inserting. "The API never reports more than actually
// exist as live rows" is true now, was false before the fix, and concurrency only
// makes the live count larger — which cannot turn a real failure into a pass.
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

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let and: typeof import("drizzle-orm")["and"];
let isNull: typeof import("drizzle-orm")["isNull"];
let inArray: typeof import("drizzle-orm")["inArray"];
let sql: typeof import("drizzle-orm")["sql"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

let actorId = "";
let actorCookie = "";

describe.runIf(runIntegration)("dashboard soft-delete scoping", () => {
  const stamp = Date.now();
  const sessionIds: number[] = [];

  async function newSession(label: string, deleted: boolean): Promise<number> {
    const [row] = await db
      .insert(sessionsTable)
      .values({
        companyName: "DS Co",
        panelName: `DS-${label}-${stamp}`,
        supervisorName: "DS Supervisor",
        operatorName: "DS Operator",
        shiftName: "A",
        shiftDate: "2026-09-25",
        status: "active",
        deletedAt: deleted ? new Date() : null,
        deletedBy: deleted ? "DS Actor" : null,
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(row.id);
    return row.id;
  }

  async function newScan(sessionId: number, label: string): Promise<void> {
    await db.insert(scanRecordsTable).values({
      sessionId,
      feederNumber: `DS-${label}-${stamp}`,
      status: "ok",
    });
  }

  const one = async (q: Promise<Array<{ n: number }>>) => Number((await q)[0]?.n ?? 0);

  const liveSessions = () =>
    one(db.select({ n: sql<number>`count(*)::int` }).from(sessionsTable).where(isNull(sessionsTable.deletedAt)));

  const liveActiveSessions = () =>
    one(
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(sessionsTable)
        .where(and(isNull(sessionsTable.deletedAt), eq(sessionsTable.status, "active"))),
    );

  const liveScans = () =>
    one(
      db
        .select({ n: sql<number>`count(*)::int` })
        .from(scanRecordsTable)
        .where(sql`${scanRecordsTable.sessionId} in (select id from sessions where deleted_at is null)`),
    );

  const overview = async () =>
    (await request(app).get("/api/analytics/overview").set("Cookie", actorCookie)).body as Record<string, number>;

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, and, isNull, inArray, sql } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));
    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    actorId = randomUUID();
    await db.insert(usersTable).values({
      id: actorId,
      name: "DS Supervisor",
      role: "supervisor",
      employee_id: `ds-sup-${stamp}`,
    });
    actorCookie = `smt_token=${signAccessToken({
      userId: actorId,
      username: `ds-actor-${stamp}`,
      name: "DS Supervisor",
      role: "supervisor" as never,
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (actorId) await db.delete(usersTable).where(eq(usersTable.id, actorId));
  });

  test("the overview never reports more sessions than exist as live rows", async () => {
    // Two trashed rows guarantee there is something for the endpoint to exclude.
    await newSession("count-live", false);
    await newSession("count-dead-a", true);
    await newSession("count-dead-b", true);

    const body = await overview();
    const [live, liveActive] = [await liveSessions(), await liveActiveSessions()];

    // Before the fix these read the raw table lengths and would exceed the live
    // counts by however many rows were sitting in the Trash.
    expect(body.totalSessions).toBeLessThanOrEqual(live);
    expect(body.activeSessions).toBeLessThanOrEqual(liveActive);
    expect(body.completedSessions).toBeLessThanOrEqual(live);
  });

  test("the overview never reports more scans than belong to live sessions", async () => {
    const dead = await newSession("scan-dead", true);
    await newScan(dead, "scan-dead");
    const live = await newSession("scan-live", false);
    await newScan(live, "scan-live");

    const body = await overview();

    // The trashed session's scan is the one that used to leak in here. Note this
    // is exactly the case a `deletedAt` check on scan_records could not catch —
    // that column does not exist on the table.
    expect(body.totalScans).toBeLessThanOrEqual(await liveScans());
  });

  test("asking the KPI endpoint about a trashed session returns nothing", async () => {
    const deadId = await newSession("kpi-dead", true);
    await newScan(deadId, "kpi-dead");

    const liveId = await newSession("kpi-live", false);
    await newScan(liveId, "kpi-live");

    const dead = await request(app)
      .get(`/api/dashboard/kpi?sessionId=${deadId}`)
      .set("Cookie", actorCookie);
    expect(dead.status).toBe(200);
    expect(dead.body.totalScans).toBe(0);

    // Sanity: the same request against a live session does return its scan, so
    // the zero above is exclusion and not a broken endpoint.
    const live = await request(app)
      .get(`/api/dashboard/kpi?sessionId=${liveId}`)
      .set("Cookie", actorCookie);
    expect(live.status).toBe(200);
    expect(live.body.totalScans).toBe(1);
  });

  test("a trashed session's scans are not traceable", async () => {
    const deadId = await newSession("trace-dead", true);
    await db.insert(scanRecordsTable).values({
      sessionId: deadId,
      feederNumber: `DS-trace-${stamp}`,
      status: "ok",
    });

    const res = await request(app)
      .get(`/api/dashboard/traceability/DS-trace-${stamp}`)
      .set("Cookie", actorCookie);

    expect(res.status).toBe(200);
    expect(res.body.totalComponents).toBe(0);
  });

  test("efficiency reports no session for a trashed one", async () => {
    const deadId = await newSession("eff-dead", true);
    await newScan(deadId, "eff-dead");

    const res = await request(app)
      .get(`/api/dashboard/efficiency?sessionId=${deadId}`)
      .set("Cookie", actorCookie);

    expect(res.status).toBe(200);
    // A trashed session must not resolve to a real sessionInfo — otherwise the
    // endpoint reports a duration for work that was thrown away.
    expect(res.body.sessionStatus).toBe("unknown");
    expect(res.body.totalDurationMinutes).toBe(0);
  });
});
