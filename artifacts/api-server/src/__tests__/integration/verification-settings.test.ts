import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Admin-controlled 200% QA verification — BOTH gates, loading and splicing. OFF auto-approves
// the step rather than skipping it, and each setting is snapshotted per session so flipping it
// cannot retroactively change a changeover already in the QA queue.
//
// The two gates are INDEPENDENT and live in one single-row config, so their tests share this
// file deliberately: a separate file would mutate the same row from another parallel worker and
// the two would corrupt each other's expectations.
//
// The safety property this file exists to protect: the DEFAULT is "required". A missing row
// or a NULL column must read as required, so turning a gate off can only ever be a
// deliberate admin act.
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
let verificationSettingsTable: typeof import("@workspace/db/schema")["verificationSettingsTable"];
let spliceRecordsTable: typeof import("@workspace/db/schema")["spliceRecordsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const userIds: string[] = [];
const bomIds: number[] = [];
const sessionIds: number[] = [];
const spliceIds: string[] = [];

function cookie(userId: string, name: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `vg-${role}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("200% QA verification setting", () => {
  const stamp = Date.now();
  let adminCookie = "";
  let supervisorCookie = "";
  let bomId = 0;

  async function makeUser(label: string, role: string): Promise<string> {
    const id = randomUUID();
    await db.insert(usersTable).values({ id, name: label, role, employee_id: `${label}-${stamp}` });
    userIds.push(id);
    return cookie(id, label, role);
  }

  /** A changeover sitting where the splicing gate applies, with one undecided splice. */
  async function makeSplicingSession(): Promise<number> {
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        companyName: "VG Co",
        panelName: `VG-Panel-${stamp}-${Math.random().toString(36).slice(2, 7)}`,
        supervisorName: "VG Supervisor",
        operatorName: "VG Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        status: "active_splicing",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(session.id);

    const [splice] = await db
      .insert(spliceRecordsTable)
      .values({
        changeoverId: String(session.id),
        feederNumber: "F01",
        oldSpoolBarcode: "OLD-1",
        newSpoolBarcode: "NEW-1",
        status: "verified",
        operatorId: supervisorIdForFixture(),
      } as never)
      .returning({ id: spliceRecordsTable.id });
    spliceIds.push(splice.id);

    return session.id;
  }

  // splice_records.operator_id is NOT NULL; reuse any fixture user.
  let fixtureUserId = "";
  const supervisorIdForFixture = () => fixtureUserId;

  /**
   * A changeover whose load has just COMPLETED — every feeder in its BOM already scanned ok — so
   * submitting it exercises the loading gate. Its own BOM, because the shared `bomId` has no items
   * and an itemless BOM never counts as fully loaded.
   */
  async function makeLoadedSession(): Promise<number> {
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `vg-loaded-${stamp}-${Math.random().toString(36).slice(2, 7)}` })
      .returning({ id: bomsTable.id });
    bomIds.push(bom.id);

    await db.insert(bomItemsTable).values([
      { bomId: bom.id, srNo: "1", feederNumber: "VG-01", internalPartNumber: "IPN-1", quantity: 1 },
      { bomId: bom.id, srNo: "2", feederNumber: "VG-02", internalPartNumber: "IPN-2", quantity: 1 },
    ]);

    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId: bom.id,
        companyName: "VG Co",
        panelName: `VG-Loaded-${stamp}-${Math.random().toString(36).slice(2, 7)}`,
        supervisorName: "VG Supervisor",
        operatorName: "VG Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        status: "active",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(session.id);

    await db.insert(scanRecordsTable).values([
      { sessionId: session.id, feederNumber: "VG-01", status: "ok" },
      { sessionId: session.id, feederNumber: "VG-02", status: "ok" },
    ]);

    return session.id;
  }

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    verificationSettingsTable = schema.verificationSettingsTable;
    spliceRecordsTable = schema.spliceRecordsTable;
    bomItemsTable = schema.bomItemsTable;
    scanRecordsTable = schema.scanRecordsTable;
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    fixtureUserId = randomUUID();
    await db.insert(usersTable).values({
      id: fixtureUserId,
      name: "VG Supervisor",
      role: "supervisor",
      employee_id: `VG-S-${stamp}`,
    });
    userIds.push(fixtureUserId);
    supervisorCookie = cookie(fixtureUserId, "VG Supervisor", "supervisor");

    adminCookie = await makeUser("VG Admin", "admin");

    const [bom] = await db.insert(bomsTable).values({ name: `vg-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    bomIds.push(bom.id);
  });

  afterAll(async () => {
    if (!db) return;
    if (spliceIds.length > 0) await db.delete(spliceRecordsTable).where(inArray(spliceRecordsTable.id, spliceIds));
    // scan_records FIRST: its FK to sessions is RESTRICT, so deleting the session while a scan
    // still points at it fails — and a failing afterAll reports as a file-level error, not as a
    // test failure, which makes it look like flakiness rather than a missing cleanup step.
    if (sessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (userIds.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
    // Leave BOTH gates REQUIRED — the safe default — whatever the tests did to them.
    await db
      .insert(verificationSettingsTable)
      .values({ id: true, loadingQaRequired: true, splicingQaRequired: true })
      .onConflictDoUpdate({
        target: verificationSettingsTable.id,
        set: { loadingQaRequired: true, splicingQaRequired: true },
      });
  });

  test("only an admin may change the setting", async () => {
    const res = await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ splicingQaRequired: false });
    expect(res.status).toBe(403);
  });

  test("the gate reads as REQUIRED when the config row is missing", async () => {
    // The safety property: absent config must never mean "gate off" — for EITHER gate.
    const [saved] = await db.select().from(verificationSettingsTable).where(eq(verificationSettingsTable.id, true));
    await db.delete(verificationSettingsTable).where(eq(verificationSettingsTable.id, true));

    try {
      const res = await request(app).get("/api/verification-settings").set("Cookie", supervisorCookie);
      expect(res.status).toBe(200);
      expect(res.body.settings.splicingQaRequired).toBe(true);
      expect(res.body.settings.loadingQaRequired).toBe(true);
    } finally {
      if (saved) {
        await db.insert(verificationSettingsTable).values({
          id: true,
          loadingQaRequired: saved.loadingQaRequired,
          splicingQaRequired: saved.splicingQaRequired,
        });
      }
    }
  });

  test("flipping one gate does NOT touch the other", async () => {
    // They are separate columns in one row. A full-object write would couple them, so this pins
    // the independence: switching loading OFF must leave splicing exactly as it was.
    await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", csrf)
      .send({ loadingQaRequired: true, splicingQaRequired: true })
      .expect(200);

    await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", csrf)
      .send({ loadingQaRequired: false })
      .expect(200);

    const [row] = await db.select().from(verificationSettingsTable).where(eq(verificationSettingsTable.id, true));
    expect(row.loadingQaRequired).toBe(false);
    expect(row.splicingQaRequired).toBe(true); // untouched
  });

  test("LOADING ON: a completed load still queues for QA", async () => {
    await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", csrf)
      .send({ loadingQaRequired: true })
      .expect(200);

    const sessionId = await makeLoadedSession();
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/submit-qa`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("pending_qa");

    const [row] = await db
      .select({ status: sessionsTable.status, mode: sessionsTable.loadingQaMode, required: sessionsTable.loadingQaRequired })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId));
    expect(row.status).toBe("pending_qa");
    expect(row.mode).toBe("qa");
    expect(row.required).toBe(true);
  });

  test("LOADING OFF: a completed load auto-confirms and moves straight on", async () => {
    await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", csrf)
      .send({ loadingQaRequired: false })
      .expect(200);

    const sessionId = await makeLoadedSession();
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/submit-qa`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({});

    expect(res.status).toBe(200);
    // qa_confirmed is also what UNLOCKS splicing — the operator moves straight on.
    expect(res.body.status).toBe("qa_confirmed");

    const [row] = await db
      .select({ status: sessionsTable.status, mode: sessionsTable.loadingQaMode, required: sessionsTable.loadingQaRequired })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId));
    expect(row.status).toBe("qa_confirmed");
    // ...and the session records that no QA officer was involved.
    expect(row.mode).toBe("auto");
    expect(row.required).toBe(false);
  });

  test("ON: submitting splicing queues for QA and snapshots required=true", async () => {
    await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", csrf)
      .send({ splicingQaRequired: true })
      .expect(200);

    const sessionId = await makeSplicingSession();
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/submit-splicing-qa`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("splicing_pending_qa");

    const [row] = await db
      .select({ status: sessionsTable.status, mode: sessionsTable.splicingQaMode, required: sessionsTable.splicingQaRequired })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId));
    expect(row.status).toBe("splicing_pending_qa");
    expect(row.required).toBe(true);
    expect(row.mode).toBeNull();
  });

  test("OFF: submitting auto-approves the splices and closes, recording the mode", async () => {
    await request(app)
      .patch("/api/verification-settings")
      .set("Cookie", adminCookie)
      .set("X-Requested-With", csrf)
      .send({ splicingQaRequired: false })
      .expect(200);

    const sessionId = await makeSplicingSession();
    const res = await request(app)
      .post(`/api/sessions/${sessionId}/submit-splicing-qa`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("completed");
    expect(res.body.splicingQaMode).toBe("auto");

    // The changeover closed WITHOUT a QA officer, and says so.
    const [row] = await db
      .select({ status: sessionsTable.status, mode: sessionsTable.splicingQaMode, required: sessionsTable.splicingQaRequired })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId));
    expect(row.status).toBe("completed");
    expect(row.mode).toBe("auto");
    expect(row.required).toBe(false);

    // The splice carries a verification record — auto-accepted, but recorded, and with no
    // user attached so it cannot be mistaken for a QA sign-off.
    const splices = await db
      .select({ qaResult: spliceRecordsTable.qaResult, qaVerifiedById: spliceRecordsTable.qaVerifiedById })
      .from(spliceRecordsTable)
      .where(eq(spliceRecordsTable.changeoverId, String(sessionId)));
    expect(splices).toHaveLength(1);
    expect(splices[0].qaResult).toBe("pass");
    expect(splices[0].qaVerifiedById).toBeNull();
  });
});
