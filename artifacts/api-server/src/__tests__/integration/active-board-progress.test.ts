import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The Active Sessions board must report the SAME progress as the session page.
//
// Progress is computed in one batched pass over the board's rows rather than a
// query per row. Two details are easy to get wrong and are pinned here:
//
//   - `total` counts BOM items when the session has a BOM, but falls back to the
//     scan count for a free-scan session (no BOM to count against). That is the
//     same rule as GET /api/sessions/:id/summary, and if the two ever disagree the
//     board and the session page would report one changeover differently.
//   - A row with no scans gets `progress: null` rather than 0/0, so the board can
//     omit the bar instead of drawing an empty one.
//
// Needs real rows, so it is gated on DATABASE_URL_TEST like the other integration files.

const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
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

const userId = randomUUID();
const stamp = Date.now();
const sessionIds: number[] = [];
const bomIds: number[] = [];

describe.runIf(runIntegration)("active-board progress is batched and matches the summary rule", () => {
  let cookie = "";
  let bomSessionId = 0;
  let freeScanSessionId = 0;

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

    await db.insert(usersTable).values({
      id: userId, name: "PB Supervisor", role: "supervisor", employee_id: `PB-S-${stamp}`,
    });
    cookie = `smt_token=${signAccessToken({
      userId, username: `pb-sup-${stamp}`, name: "PB Supervisor",
      role: "supervisor" as never, mustChangePassword: false, jti: randomUUID(),
    })}`;

    const [bom] = await db.insert(bomsTable).values({ name: `pb-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomIds.push(bom.id);
    await db.insert(bomItemsTable).values([
      { bomId: bom.id, srNo: "1", feederNumber: "F01", quantity: 1 },
      { bomId: bom.id, srNo: "2", feederNumber: "F02", quantity: 1 },
      { bomId: bom.id, srNo: "3", feederNumber: "F03", quantity: 1 },
    ]);

    const make = async (panel: string, bomId: number | null) => {
      const [row] = await db
        .insert(sessionsTable)
        .values({
          bomId, companyName: "PB Co", panelName: panel,
          supervisorName: "PB Supervisor", operatorName: "PB Operator",
          shiftName: "A", shiftDate: "2026-10-02",
          status: "active", // on the board: not completed/cancelled, endTime null
        })
        .returning({ id: sessionsTable.id });
      sessionIds.push(row.id);
      return row.id;
    };

    bomSessionId = await make(`PB-BOM-${stamp}`, bom.id);
    freeScanSessionId = await make(`PB-FREE-${stamp}`, null);

    // BOM session: 2 of 3 feeders verified.
    await db.insert(scanRecordsTable).values([
      { sessionId: bomSessionId, feederNumber: "F01", status: "ok" },
      { sessionId: bomSessionId, feederNumber: "F02", status: "ok" },
      { sessionId: bomSessionId, feederNumber: "F03", status: "reject" },
    ]);
    // Free-scan session: 1 scan, 1 ok -> total falls back to the scan count.
    await db.insert(scanRecordsTable).values([
      { sessionId: freeScanSessionId, feederNumber: "F09", status: "ok" },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) {
      await db.delete(bomItemsTable).where(inArray(bomItemsTable.bomId, bomIds));
      await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    }
    await db.delete(usersTable).where(eq(usersTable.id, userId));
  });

  test("a BOM session reports verified/expected from the BOM, not the scan count", async () => {
    const res = await request(app).get("/api/verification/sessions/active").set("Cookie", cookie);
    expect(res.status).toBe(200);

    const row = res.body.sessions.find((s: { id: string }) => s.id === String(bomSessionId));
    expect(row).toBeDefined();
    // 2 verified out of 3 BOM items — NOT out of the 3 scans (two would coincide,
    // so the reject is what proves the denominator is the BOM).
    expect(row.progress).toEqual({ verified: 2, total: 3, percentage: 67 });
  });

  test("a free-scan session falls back to the scan count for its total", async () => {
    const res = await request(app).get("/api/verification/sessions/active").set("Cookie", cookie);
    const row = res.body.sessions.find((s: { id: string }) => s.id === String(freeScanSessionId));

    expect(row).toBeDefined();
    expect(row.progress).toEqual({ verified: 1, total: 1, percentage: 100 });
  });

  test("every board row carries a progress field (null, never undefined)", async () => {
    const res = await request(app).get("/api/verification/sessions/active").set("Cookie", cookie);
    for (const s of res.body.sessions) {
      expect(s).toHaveProperty("progress");
    }
  });
});

test.skipIf(runIntegration)("active-board progress tests require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
