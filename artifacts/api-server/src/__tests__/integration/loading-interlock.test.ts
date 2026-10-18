import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The loading interlock: a changeover cannot be recorded as finished while its BOM
// still has unverified feeders.
//
// The screen half is a disabled END button, which is bypassable by PATCHing the
// status directly — so this pins the server half, the same "the UI hides it, the API
// still serves it" gap that was closed for the trash bin. The three inline close
// gates that already existed (splices, FIFO, pending deviations) sit ABOVE this one,
// so the assertions check for the specific `missingCount` body rather than a bare 409:
// a bare 409 could be the FIFO gate firing and would pass for the wrong reason.
//
// FIFO is kept out of the way by construction: sessions here have NO accepted
// `changeover_operators` row, and `findEarlierUnfinished` returns null when a session
// has no owners — so the FIFO gate is inert and this gate is the only one that can
// refuse. That also keeps the test independent of whatever other test files leave in
// the shared scratch database.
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

const supervisorId = randomUUID();
const bomIds: number[] = [];
const sessionIds: number[] = [];

describe.runIf(runIntegration)("a changeover cannot be closed before its BOM is fully verified", () => {
  const stamp = Date.now();
  let cookie = "";
  let bomId = 0;
  let partialId = 0;
  let freeScanId = 0;
  let skippedId = 0;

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
      id: supervisorId,
      name: "IL Supervisor",
      role: "supervisor",
      employee_id: `IL-S-${stamp}`,
    });
    cookie = `smt_token=${signAccessToken({
      userId: supervisorId,
      username: `il-sup-${stamp}`,
      name: "IL Supervisor",
      role: "supervisor" as never,
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;

    const [bom] = await db.insert(bomsTable).values({ name: `il-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    bomIds.push(bom.id);

    await db.insert(bomItemsTable).values([
      { bomId, srNo: "1", feederNumber: "F1", internalPartNumber: `IL-A-${stamp}`, quantity: 1 },
      { bomId, srNo: "2", feederNumber: "F2", internalPartNumber: `IL-B-${stamp}`, quantity: 1 },
    ]);

    const makeSession = async (panel: string, values: Record<string, unknown>) => {
      const [row] = await db
        .insert(sessionsTable)
        .values({
          companyName: "IL Co",
          panelName: panel,
          supervisorName: "IL Supervisor",
          operatorName: "IL Operator",
          shiftName: "A",
          shiftDate: "2026-10-01",
          status: "active",
          ...values,
        })
        .returning({ id: sessionsTable.id });
      sessionIds.push(row.id);
      return row.id;
    };

    partialId = await makeSession(`IL-PARTIAL-${stamp}`, { bomId });
    freeScanId = await makeSession(`IL-FREE-${stamp}`, { bomId: null });
    // Module 1's escape hatch: a QA/supervisor has authorised proceeding without full
    // verification. The loading gate must not override that.
    skippedId = await makeSession(`IL-SKIP-${stamp}`, {
      bomId,
      bomVerificationSkipped: true,
      bomSkipApprovalAt: new Date(),
      bomSkipApproverRole: "supervisor",
      bomSkipApproverName: "IL Supervisor",
    });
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
    await db.delete(usersTable).where(eq(usersTable.id, supervisorId));
  });

  const close = (sessionId: number) =>
    request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", cookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({ status: "completed" });

  test("closing is refused while every BOM feeder is unverified, and says how many", async () => {
    const res = await close(partialId);

    expect(res.status).toBe(409);
    // Asserting the SPECIFIC gate: a bare 409 could be the FIFO gate above this one.
    expect(res.body.missingCount).toBe(2);
    expect(String(res.body.error)).toMatch(/not yet verified/);
  });

  test("still refused with one feeder short, and the count follows the scans", async () => {
    await db.insert(scanRecordsTable).values({ sessionId: partialId, feederNumber: "F1", status: "ok" });

    const res = await close(partialId);

    expect(res.status).toBe(409);
    expect(res.body.missingCount).toBe(1);
  });

  test("a rejected scan does not count as verification", async () => {
    // F2 is scanned but REJECTED — a reject is not a verification, so the gate must
    // still refuse and still report one feeder outstanding.
    await db.insert(scanRecordsTable).values({ sessionId: partialId, feederNumber: "F2", status: "reject" });

    const res = await close(partialId);

    expect(res.status).toBe(409);
    expect(res.body.missingCount).toBe(1);
  });

  test("closes once every BOM feeder has an ok scan", async () => {
    await db.insert(scanRecordsTable).values({ sessionId: partialId, feederNumber: "F2", status: "ok" });

    const res = await close(partialId);

    expect(res.status).toBe(200);
    const [row] = await db
      .select({ status: sessionsTable.status })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, partialId));
    expect(row.status).toBe("completed");
  });

  test("a free-scan session has no BOM, so nothing can be missing — it closes", async () => {
    const res = await close(freeScanId);

    expect(res.status).toBe(200);
    const [row] = await db
      .select({ status: sessionsTable.status })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, freeScanId));
    expect(row.status).toBe("completed");
  });

  test("an approved BOM-verification skip is exempt — the gate yields to its own escape hatch", async () => {
    const res = await close(skippedId);

    expect(res.status).toBe(200);
    const [row] = await db
      .select({ status: sessionsTable.status })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, skippedId));
    expect(row.status).toBe("completed");
  });
});

test.skipIf(runIntegration)("loading interlock tests require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
