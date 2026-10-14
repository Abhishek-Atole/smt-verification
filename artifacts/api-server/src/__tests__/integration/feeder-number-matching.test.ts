import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Feeder-number formatting must not decide whether a changeover is complete.
//
// THE BUG. Reports compared the CURRENT bom_items against the scans taken at the time using
// `trim().toLowerCase()` on both sides — case-insensitive, but NOT punctuation-insensitive. So a
// BOM item restyled from "ysmf-135" to "ysmf135" matched none of the scans recorded under the old
// spelling. The scans were still present and still `ok`, but they matched no BOM item, so the
// completed changeover reported that feeder as MISSING and read as incomplete. Restoring the old
// spelling made it complete again — the same class of failure as editing the BOM, by another route.
//
// The invariant: restyling a feeder number (case, hyphens, underscores, spaces) never changes what
// a session reports. Leading zeros are deliberately NOT collapsed — "F01" and "F1" can be
// genuinely different slots.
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

const csrf = "XMLHttpRequest";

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

const supervisorId = randomUUID();
const createdBomIds: number[] = [];
const createdSessionIds: number[] = [];
const createdUserIds: string[] = [];

function cookie(userId: string, name: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `fn-${role}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("feeder-number formatting does not decide completeness", () => {
  const stamp = Date.now();
  let supervisorCookie = "";
  let bomId = 0;
  let sessionId = 0;

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    await db.insert(usersTable).values({
      id: supervisorId,
      name: "FN Supervisor",
      role: "supervisor",
      employee_id: `FN-S-${stamp}`,
    });
    supervisorCookie = cookie(supervisorId, "FN Supervisor", "supervisor");

    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `fn-bom-${stamp}` })
      .returning({ id: bomsTable.id });
    bomId = bom.id;
    createdBomIds.push(bom.id);

    // The item is stored HYPHENATED; the scan below is recorded the same way. This is the state
    // the changeover actually ran in.
    await db.insert(bomItemsTable).values({
      bomId,
      srNo: "1",
      feederNumber: "ysmf-135",
      internalPartNumber: `IPN-${stamp}`,
      quantity: 1,
    });

    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        companyName: "FN Co",
        panelName: `FN-PANEL-${stamp}`,
        supervisorName: "FN Supervisor",
        operatorName: "FN Operator",
        shiftName: "A",
        shiftDate: "2026-09-20",
        status: "completed",
      })
      .returning({ id: sessionsTable.id });
    sessionId = session.id;
    createdSessionIds.push(session.id);

    await db.insert(scanRecordsTable).values({
      sessionId,
      feederNumber: "ysmf-135",
      status: "ok",
    });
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
    if (createdUserIds.length > 0) {
      await db.delete(usersTable).where(inArray(usersTable.id, createdUserIds));
    }
    await db.delete(usersTable).where(eq(usersTable.id, supervisorId));
  });

  test("the report is complete while the BOM still matches the scan", async () => {
    const res = await request(app)
      .get(`/api/sessions/${sessionId}/report`)
      .set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    expect(res.body.summary.missingCount).toBe(0);
    expect(res.body.reportRows.map((r: { feederNumber: string }) => r.feederNumber)).toContain("ysmf-135");
  });

  test("restyling the BOM item's feeder number does NOT invalidate the scan", async () => {
    // Exactly the reported case: ysmf-135 -> ysmf135. Same slot, different spelling.
    await db.update(bomItemsTable).set({ feederNumber: "YSMF135" }).where(eq(bomItemsTable.bomId, bomId));

    const res = await request(app)
      .get(`/api/sessions/${sessionId}/report`)
      .set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    // Before the normaliser this was 1 and the row read "missing" — the completed changeover
    // showed as incomplete purely because of a hyphen.
    expect(res.body.summary.missingCount).toBe(0);
    expect(res.body.reportRows[0].status).toBe("verified");
    expect(res.body.summary.completionPercent).toBe(100);
  });

  test("the summary endpoint agrees", async () => {
    const res = await request(app)
      .get(`/api/sessions/${sessionId}/summary`)
      .set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    expect(res.body.missingCount).toBe(0);
    expect(res.body.completionPercent).toBe(100);
  });

  test("a genuinely different feeder is still missing", async () => {
    // The looser match must not swallow real differences — otherwise every BOM would look complete.
    await db.update(bomItemsTable).set({ feederNumber: "YSMF-136" }).where(eq(bomItemsTable.bomId, bomId));

    const res = await request(app)
      .get(`/api/sessions/${sessionId}/report`)
      .set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    expect(res.body.summary.missingCount).toBe(1);
  });

  test("one feeder covering two BOM rows still reads 100% complete", async () => {
    // Its own BOM and session: the tests above mutate every row of theirs, so this neither
    // depends on nor disturbs that chain.
    //
    // A scan is per FEEDER; a BOM row is not — one feeder can carry two components. The old
    // `okScans / bomRows` formula mixed those units and reported "50% complete" alongside
    // "missing: 0" on the same report, two figures contradicting each other. This is the
    // assertion that formula fails, and the reason completion is now derived from missingCount.
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `fn-multi-${stamp}` })
      .returning({ id: bomsTable.id });
    createdBomIds.push(bom.id);
    await db.insert(bomItemsTable).values([
      { bomId: bom.id, srNo: "1", feederNumber: "MULTI-01", internalPartNumber: `IPN-M1-${stamp}`, quantity: 1 },
      { bomId: bom.id, srNo: "2", feederNumber: "MULTI-01", internalPartNumber: `IPN-M2-${stamp}`, quantity: 1 },
    ]);

    const [multiSession] = await db
      .insert(sessionsTable)
      .values({
        bomId: bom.id,
        companyName: "FN Co",
        panelName: `FN-MULTI-${stamp}`,
        supervisorName: "FN Supervisor",
        operatorName: "FN Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        status: "active",
      })
      .returning({ id: sessionsTable.id });
    createdSessionIds.push(multiSession.id);
    // ONE scan, because there is one feeder — and two BOM rows it has to satisfy.
    await db.insert(scanRecordsTable).values({
      sessionId: multiSession.id,
      feederNumber: "MULTI-01",
      status: "ok",
    });

    const res = await request(app)
      .get(`/api/sessions/${multiSession.id}/report`)
      .set("Cookie", supervisorCookie);

    expect(res.status).toBe(200);
    expect(res.body.summary.missingCount).toBe(0);
    expect(res.body.summary.completionPercent).toBe(100);
  });
});

test.skipIf(runIntegration)("feeder-number matching requires DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
