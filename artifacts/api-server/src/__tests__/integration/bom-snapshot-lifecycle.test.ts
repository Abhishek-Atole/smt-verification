import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// WHEN a session's BOM is frozen, and what that means for the report.
//
// THE BUG. The snapshot was written when the session was CREATED. That fixed closed changeovers —
// a later BOM edit no longer rewrote them — but broke running ones. Correcting a wrong feeder
// number mid-changeover is normal: the operator fixes feeder 1 -> 12, the edit saves, they scan the
// physical feeder 12, and the report went on demanding feeder 1 and calling it missing. The scan of
// 12 appeared nowhere. Measured before the fix: `reportRows: [{feederNumber: "1", status:
// "missing"}]`, `missingCount: 1`, with the scan row itself untouched and still `ok`.
//
// THE INVARIANT, both halves:
//   - a running changeover follows BOM corrections (the report reads the live BOM), and
//   - a closed changeover does not (the report reads the snapshot taken at close).
//
// The snapshot is now written at close, so the corrected BOM is what a completed session keeps.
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
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let freezeBomSnapshot: typeof import("../../lib/bomSnapshot")["freezeBomSnapshot"];

const supervisorId = randomUUID();
const createdBomIds: number[] = [];
const createdSessionIds: number[] = [];

describe.runIf(runIntegration)("a running changeover follows BOM edits; a closed one does not", () => {
  const stamp = Date.now();
  let supervisorCookie = "";
  let bomId = 0;
  let sessionId = 0;
  let itemId = 0;

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));
    ({ freezeBomSnapshot } = await import("../../lib/bomSnapshot"));

    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    usersTable = schema.usersTable;

    await db.insert(usersTable).values({
      id: supervisorId,
      name: "BOM Supervisor",
      role: "supervisor",
      employee_id: `BS-S-${stamp}`,
    });
    supervisorCookie = `smt_token=${signAccessToken({
      userId: supervisorId,
      username: `bs-sup-${stamp}`,
      name: "BOM Supervisor",
      role: "supervisor" as never,
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;

    const [bom] = await db.insert(bomsTable).values({ name: `bs-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    createdBomIds.push(bom.id);

    const [item] = await db
      .insert(bomItemsTable)
      .values({ bomId, srNo: "1", feederNumber: "1", internalPartNumber: `IPN-${stamp}`, quantity: 1 })
      // Explicit column map: a bare .returning() widens to `any[] | QueryResult<never>`, which
      // destructuring cannot iterate.
      .returning({
        id: bomItemsTable.id,
        bomId: bomItemsTable.bomId,
        feederNumber: bomItemsTable.feederNumber,
        internalPartNumber: bomItemsTable.internalPartNumber,
        quantity: bomItemsTable.quantity,
      });
    itemId = item.id;

    // Created the way the real route creates one: ACTIVE, carrying a snapshot of the BOM as it
    // stood at creation.
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        bomSnapshot: [item],
        companyName: "BS Co",
        panelName: `BS-PANEL-${stamp}`,
        supervisorName: "BOM Supervisor",
        operatorName: "BOM Operator",
        shiftName: "A",
        shiftDate: "2026-09-27",
        status: "active",
      })
      .returning({ id: sessionsTable.id });
    sessionId = session.id;
    createdSessionIds.push(session.id);

    await db.insert(scanRecordsTable).values({ sessionId, feederNumber: "1", status: "ok" });
  });

  afterAll(async () => {
    if (!db) return;
    if (createdSessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, createdSessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, createdSessionIds));
    }
    if (createdBomIds.length > 0) {
      await db.delete(bomItemsTable).where(inArray(bomItemsTable.bomId, createdBomIds));
      await db.delete(bomsTable).where(inArray(bomsTable.id, createdBomIds));
    }
    await db.delete(usersTable).where(eq(usersTable.id, supervisorId));
  });

  test("the report follows a correction made while the changeover is running", async () => {
    // The operator's correction, saved to the live BOM...
    await db.update(bomItemsTable).set({ feederNumber: "12" }).where(eq(bomItemsTable.id, itemId));
    // ...and the physical feeder 12 scanned.
    await db.insert(scanRecordsTable).values({ sessionId, feederNumber: "12", status: "ok" });

    const res = await request(app).get(`/api/sessions/${sessionId}/report`).set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    // Before the fix this was ["1"] with status "missing" — the corrected feeder 12 was absent
    // from the report entirely.
    expect(res.body.reportRows.map((r: { feederNumber: string }) => r.feederNumber)).toEqual(["12"]);
    expect(res.body.reportRows[0].status).toBe("verified");
    expect(res.body.summary.missingCount).toBe(0);
  });

  test("the summary endpoint agrees with the report", async () => {
    const res = await request(app).get(`/api/sessions/${sessionId}/summary`).set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    expect(res.body.missingCount).toBe(0);
  });

  test("closing freezes the corrected BOM, not the one from creation", async () => {
    // What the close path does: freeze, then mark completed.
    const frozen = await freezeBomSnapshot(sessionId);
    expect(frozen?.map((i: { feederNumber: string }) => i.feederNumber)).toEqual(["12"]);

    await db.update(sessionsTable).set({ bomSnapshot: frozen, status: "completed" }).where(eq(sessionsTable.id, sessionId));
  });

  test("a later BOM edit does NOT rewrite the closed changeover's report", async () => {
    await db.update(bomItemsTable).set({ feederNumber: "13" }).where(eq(bomItemsTable.id, itemId));

    const res = await request(app).get(`/api/sessions/${sessionId}/report`).set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    expect(res.body.reportRows.map((r: { feederNumber: string }) => r.feederNumber)).toEqual(["12"]);
    expect(res.body.summary.missingCount).toBe(0);
  });
});

test.skipIf(runIntegration)("the BOM snapshot lifecycle requires DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
