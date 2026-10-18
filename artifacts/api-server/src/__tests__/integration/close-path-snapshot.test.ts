import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Two defects found by arena reviewers, each verified against the code before being fixed.
//
// 1. The BOM snapshot was refreshed at two of the three close paths. `PATCH /sessions/:id` — which
//    its own handler calls "the intended path" for a changeover with no splices — set `completed`
//    without freezing, so a session closed that way kept reading its CREATION-time BOM. Correct a
//    feeder mid-changeover, scan the corrected one, close via PATCH, and the finished report showed
//    the original feeder missing and the corrected one present.
//
// 2. `POST /trash/empty` deleted expired BOMs with a bare `DELETE`, bypassing the
//    linked-session guard that `DELETE /trash/:type/:id` and `POST /trash/bulk` both enforce — on
//    the most destructive of the three paths.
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
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let signReauthToken: typeof import("../../lib/authTokens")["signReauthToken"];

let supId = "";
let supCookie = "";
const bomIds: number[] = [];
const sessionIds: number[] = [];

describe.runIf(runIntegration)("close-path snapshot and empty-trash guard", () => {
  const stamp = Date.now();

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray, sql } = await import("drizzle-orm"));
    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    usersTable = schema.usersTable;
    ({ signAccessToken, signReauthToken } = await import("../../lib/authTokens"));

    app.set("trust proxy", 1);
    supId = randomUUID();
    await db.insert(usersTable).values({
      id: supId,
      name: "Arena Sup",
      role: "supervisor",
      employee_id: `arena-sup-${stamp}`,
    });
    supCookie = [
      `smt_token=${signAccessToken({
        userId: supId,
        username: `arena-sup-${stamp}`,
        name: "Arena Sup",
        role: "supervisor",
        mustChangePassword: false,
        jti: randomUUID(),
      })}`,
      `smt_reauth=${signReauthToken(supId)}`,
    ].join("; ");
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    if (bomIds.length > 0) {
      await db.delete(bomItemsTable).where(inArray(bomItemsTable.bomId, bomIds));
      await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    }
    if (supId) await db.delete(usersTable).where(eq(usersTable.id, supId));
  });

  async function newBom(label: string, feeders: string[]): Promise<number> {
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `arena-${label}-${stamp}` })
      .returning({ id: bomsTable.id });
    bomIds.push(bom.id);
    await db.insert(bomItemsTable).values(
      feeders.map((f, i) => ({
        bomId: bom.id,
        feederNumber: f,
        srNo: String(i + 1),
        internalPartNumber: `ARENA-IPN-${f}`,
        mpn1: `ARENA-MPN-${f}`,
        requiredQty: "1",
        quantity: 1,
      })) as never
    );
    return bom.id;
  }

  // The loading interlock refuses to close an unfinished changeover (409). Its exemption needs BOTH
  // `bomVerificationSkipped` AND `bomSkipApprovalAt` — the flag alone is not enough, which cost a
  // run to discover. Set together, the session is an APPROVED skip and may close unscanned.
  async function activeSession(bomId: number | null): Promise<number> {
    const [s] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status: "active",
        companyName: "Arena Co",
        panelName: "ARENA-PANEL",
        supervisorName: "Arena Sup",
        operatorName: "Arena Op",
        shiftName: "A",
        shiftDate: "2026-10-14",
        bomVerificationSkipped: true,
        bomSkipApprovalAt: new Date(),
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(s.id);
    return s.id;
  }

  test("closing via PATCH freezes the BOM as it is AT CLOSE, not as it was at creation", async () => {
    const bomId = await newBom("close", ["1"]);
    const sessionId = await activeSession(bomId);

    // The snapshot written at creation holds feeder "1". Now correct the BOM in place — the exact
    // mid-changeover correction the snapshot exists to follow.
    await db.update(bomItemsTable).set({ feederNumber: "12" }).where(eq(bomItemsTable.bomId, bomId));

    const res = await request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", supCookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({ status: "completed" });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    expect(row.status).toBe("completed");

    const feederNumbers = (row.bomSnapshot as Array<{ feederNumber: string }> | null)
      ?.map((i) => i.feederNumber)
      .sort();
    // Before the fix this was ["1"] — the creation-time BOM — while the operator had scanned 12.
    expect(feederNumbers).toEqual(["12"]);
  });

  test("a free-scan session (no BOM) closes without gaining a snapshot", async () => {
    // A free-scan session has NO BOM — inserted as null, not patched afterwards (a 0 placeholder
    // violates the FK to boms and throws before the request is even made).
    const sessionId = await activeSession(null);

    const res = await request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", supCookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({ status: "completed" });
    expect(res.status).toBe(200);

    const [row] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    expect(row.bomSnapshot).toBeNull();
  });

  test("empty-trash will not destroy a BOM a session still references", async () => {
    const bomId = await newBom("linked", ["1"]);
    const sessionId = await activeSession(bomId); // the session that references it

    // Soft-deleted past the retention window, so the sweep will pick it up.
    await db
      .update(bomsTable)
      .set({ deletedAt: sql`now() - interval '90 days'` } as never)
      .where(eq(bomsTable.id, bomId));

    const res = await request(app)
      .post("/api/trash/empty")
      .set("Cookie", supCookie)
      .set("X-Requested-With", "XMLHttpRequest")
      .send({ retentionDays: 30 });
    expect(res.status).toBe(200);

    // Before the fix the BOM was deleted outright, leaving the session pointing at nothing.
    const survivors = await db.select({ id: bomsTable.id }).from(bomsTable).where(eq(bomsTable.id, bomId));
    expect(survivors, "a session-linked BOM must survive").toHaveLength(1);
    expect(res.body.skippedLinkedBoms).toContain(bomId);

    // And the reference is intact.
    const [s] = await db.select({ bomId: sessionsTable.bomId }).from(sessionsTable).where(eq(sessionsTable.id, sessionId));
    expect(s.bomId).toBe(bomId);
  });
});
