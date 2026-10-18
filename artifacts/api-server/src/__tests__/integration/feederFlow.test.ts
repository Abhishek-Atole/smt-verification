import { afterAll, beforeAll, describe, expect, test } from "vitest";
import request from "supertest";
import jwt from "jsonwebtoken";
import { randomUUID } from "crypto";
import { eq } from "drizzle-orm";

const testDatabaseUrl = process.env.DATABASE_URL_TEST;

if (testDatabaseUrl) {
  process.env.DATABASE_URL = testDatabaseUrl;
}

// Must be >= 32 chars. At 23 the guards rejected every token it produced, so every authed
// request in this file 401ed — and since `??=` only assigns when the var is unset, whichever
// file ran FIRST in a worker decided the secret for the rest of that worker. That made the
// failure order-dependent rather than deterministic. Matches the other integration files.
process.env.JWT_SECRET ??= "integration-test-secret-0123456789";
process.env.ALLOWED_ORIGINS ??= "http://localhost:5173";

const runIntegration = Boolean(process.env.DATABASE_URL_TEST);

describe.runIf(runIntegration)("verification feeder flow integration", () => {
  let app: Awaited<typeof import("../../app")>["default"];
  let db: Awaited<typeof import("@workspace/db")>["db"];
  let usersTable: Awaited<typeof import("@workspace/db/schema")>["usersTable"];
  let bomsTable: Awaited<typeof import("@workspace/db/schema")>["bomsTable"];
  let bomItemsTable: Awaited<typeof import("@workspace/db/schema")>["bomItemsTable"];
  let changeoverSessionsTable: Awaited<typeof import("@workspace/db/schema")>["changeoverSessionsTable"];
  let feederScansTable: Awaited<typeof import("@workspace/db/schema")>["feederScansTable"];
  let generateSessionId: Awaited<typeof import("../../lib/generateSessionId")>["generateSessionId"];

  let operatorId = "";
  let otherOperatorId = "";
  let bomId = 0;
  let sessionId = "";
  let operatorCookie = "";
  let otherOperatorCookie = "";

  beforeAll(async () => {
    const appModule = await import("../../app");
    app = appModule.default;

    const dbModule = await import("@workspace/db");
    db = dbModule.db;

    const schemaModule = await import("@workspace/db/schema");
    usersTable = schemaModule.usersTable;
    bomsTable = schemaModule.bomsTable;
    bomItemsTable = schemaModule.bomItemsTable;
    changeoverSessionsTable = schemaModule.changeoverSessionsTable;
    feederScansTable = schemaModule.feederScansTable;

    const genModule = await import("../../lib/generateSessionId");
    generateSessionId = genModule.generateSessionId;

    const [operator] = await db
      .insert(usersTable)
      .values({
        name: `it-operator-${Date.now()}`,
        employee_id: `it-operator-${Date.now()}`,
        password_hash: "testpass",
        role: "operator",
      })
      .returning({ id: usersTable.id });

    const [otherOperator] = await db
      .insert(usersTable)
      .values({
        name: `it-operator-other-${Date.now()}`,
        employee_id: `it-operator-other-${Date.now()}`,
        password_hash: "testpass",
        role: "operator",
      })
      .returning({ id: usersTable.id });

    operatorId = operator.id;
    otherOperatorId = otherOperator.id;

    const [bom] = await db
      .insert(bomsTable)
      .values({
        name: `it-bom-${Date.now()}`,
        description: "Integration feeder flow BOM",
      })
      .returning({ id: bomsTable.id });

    bomId = bom.id;

    await db.insert(bomItemsTable).values({
      bomId,
      feederNumber: "YSM-001",
      itemName: "CAPACITOR",
      internalPartNumber: "RDSCAP0353 RDSCAP0312",
      make1: "KEMET",
      mpn1: "C0603C472K5RACAUTO",
      make2: "YAGEO",
      mpn2: "CC0603KRX7R9BB472",
      partNumber: "PN-IT-001",
      quantity: 1,
    });

    const [session] = await db
      .insert(changeoverSessionsTable)
      .values({
        id: await generateSessionId(),
        operatorId,
        bomId,
        status: "active",
      })
      .returning({ id: changeoverSessionsTable.id });

    sessionId = session.id;

    const token = jwt.sign(
      {
        userId: operatorId,
        username: "it-operator",
        name: "it-operator",
        role: "operator",
        mustChangePassword: false,
        jti: randomUUID(),
      },
      process.env.JWT_SECRET as string,
      { expiresIn: "1h" },
    );

    const otherToken = jwt.sign(
      {
        userId: otherOperatorId,
        username: "it-other-operator",
        name: "it-other-operator",
        role: "operator",
        mustChangePassword: false,
        jti: randomUUID(),
      },
      process.env.JWT_SECRET as string,
      { expiresIn: "1h" },
    );

    operatorCookie = `smt_token=${token}`;
    otherOperatorCookie = `smt_token=${otherToken}`;
  });

  afterAll(async () => {
    if (!db) {
      return;
    }

    if (sessionId) {
      await db
        .delete(feederScansTable)
        .where(eq(feederScansTable.sessionId, sessionId));

      await db
        .delete(changeoverSessionsTable)
        .where(eq(changeoverSessionsTable.id, sessionId));
    }

    if (bomId) {
      await db
        .delete(bomItemsTable)
        .where(eq(bomItemsTable.bomId, bomId));

      await db
        .delete(bomsTable)
        .where(eq(bomsTable.id, bomId));
    }

    if (operatorId) {
      await db.delete(usersTable).where(eq(usersTable.id, operatorId));
    }

    if (otherOperatorId) {
      await db.delete(usersTable).where(eq(usersTable.id, otherOperatorId));
    }
  });

  test("verifies valid scan, computes progress, and blocks non-owner scans", async () => {
    const scanRes = await request(app)
      .post("/api/verification/scan")
      .set("Cookie", [operatorCookie])
      .set("X-Requested-With", "XMLHttpRequest")
      .send({
        sessionId,
        feederNumber: "YSM-001",
        scannedValue: "C0603C472K5RACAUTO",
        lotCode: "LOT-001",
      });

    expect(scanRes.status).toBe(200);
    expect(scanRes.body.status).toBe("pass");
    expect(scanRes.body.matchedField).toBe("mpn1");
    expect(scanRes.body.progress).toEqual({ verified: 1, total: 1, percent: 100 });

    const progressRes = await request(app)
      .get(`/api/verification/sessions/${sessionId}/progress`)
      .set("Cookie", [operatorCookie]);

    expect(progressRes.status).toBe(200);
    expect(progressRes.body.verified).toBe(1);
    expect(progressRes.body.total).toBe(1);
    expect(progressRes.body.percent).toBe(100);
    expect(progressRes.body.verifiedFeeders).toContain("YSM-001");

    const duplicateRes = await request(app)
      .post("/api/verification/scan")
      .set("Cookie", [operatorCookie])
      .set("X-Requested-With", "XMLHttpRequest")
      .send({
        sessionId,
        feederNumber: "YSM-001",
        scannedValue: "C0603C472K5RACAUTO",
      });

    // Once every feeder is verified the session auto-transitions to pending_qa,
    // so a re-scan of the same feeder no longer advances progress — distinct
    // verified-feeder progress stays capped at total (no double-count).
    expect(duplicateRes.status).toBe(200);
    expect(duplicateRes.body.progress).toEqual({ verified: 1, total: 1, percent: 100 });

    const forbiddenRes = await request(app)
      .post("/api/verification/scan")
      .set("Cookie", [otherOperatorCookie])
      .set("X-Requested-With", "XMLHttpRequest")
      .send({
        sessionId,
        feederNumber: "YSM-001",
        scannedValue: "CC0603KRX7R9BB472",
      });

    expect(forbiddenRes.status).toBe(403);
  });
});

test.skipIf(runIntegration)("requires DATABASE_URL_TEST to run real DB integration tests", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
