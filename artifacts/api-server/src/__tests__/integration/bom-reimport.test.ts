import request from "supertest";
import { randomUUID } from "crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// BOM re-import (Feature 1) against a real database — the only way to prove the two claims that
// actually matter and that mocks cannot show:
//
//   * the preview writes NOTHING (so backing out at any step leaves the BOM as it was), and
//   * a confirmed replace is atomic — the old line items are gone, the new ones are all present,
//     and revision_number moved exactly once.
//
// This is also the destructive path: the previous items are hard-deleted by explicit decision, so
// the test asserts they really are gone rather than moved to Trash.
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

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let and: typeof import("drizzle-orm")["and"];
let inArray: typeof import("drizzle-orm")["inArray"];
let sql: typeof import("drizzle-orm")["sql"];
let auditLogsTable: typeof import("@workspace/db/schema")["auditLogsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let changeoverSessionsTable: typeof import("@workspace/db/schema")["changeoverSessionsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let feederScansTable: typeof import("@workspace/db/schema")["feederScansTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let signReauthToken: typeof import("../../lib/authTokens")["signReauthToken"];

let supervisorId = "";
let supervisorCookie = "";
const bomIds: number[] = [];
const sessionIds: string[] = [];
const legacySessionIds: number[] = [];

describe.runIf(runIntegration)("BOM re-import — replace in place", () => {
  const stamp = Date.now();

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ and, eq, inArray, sql } = await import("drizzle-orm"));
    ({ signAccessToken, signReauthToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    auditLogsTable = schema.auditLogsTable;
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    usersTable = schema.usersTable;
    changeoverSessionsTable = schema.changeoverSessionsTable;
    sessionsTable = schema.sessionsTable;
    feederScansTable = schema.feederScansTable;

    app.set("trust proxy", 1);

    supervisorId = randomUUID();
    await db.insert(usersTable).values({
      id: supervisorId,
      name: "RI Supervisor",
      role: "supervisor",
      employee_id: `ri-sup-${stamp}`,
    });
    supervisorCookie = `smt_token=${signAccessToken({
      userId: supervisorId,
      username: `ri-supervisor-${stamp}`,
      name: "RI Supervisor",
      role: "supervisor",
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;
  });

  afterAll(async () => {
    if (!db) return;
    // Order matters: changeover_sessions.bom_id is ON DELETE RESTRICT, so the history has to go
    // before the BOM it points at. audit_logs is deliberately NOT touched — its HMAC chain is
    // append-only.
    if (sessionIds.length > 0) {
      await db.delete(feederScansTable).where(inArray(feederScansTable.sessionId, sessionIds));
      await db.delete(changeoverSessionsTable).where(inArray(changeoverSessionsTable.id, sessionIds));
    }
    if (legacySessionIds.length > 0) {
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, legacySessionIds));
    }
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (supervisorId) await db.delete(usersTable).where(eq(usersTable.id, supervisorId));
  });

  /** A row exactly as the wizard/parser would hand it over. */
  function row(feederNumber: string, extra: Record<string, unknown> = {}) {
    return {
      feederNumber,
      // A stable, explicit Sr No by default, so a diff test is not confounded by Sr No
      // generation. Tests that want to exercise generation pass an explicit `srNo: ""`.
      srNo: feederNumber.replace(/\D/g, "") || feederNumber,
      internalPartNumber: `RI-IPN-${feederNumber}`,
      requiredQty: "1",
      mpn1: `RI-${stamp}-${feederNumber}`,
      make1: "Murata",
      ...extra,
    };
  }

  async function newBom(label: string, revisionNumber = 1): Promise<number> {
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `ri-bom-${label}-${stamp}`, revisionNumber })
      .returning({ id: bomsTable.id });
    bomIds.push(bom.id);
    return bom.id;
  }

  async function insertItems(bomId: number, rows: Array<Record<string, unknown>>) {
    await db.insert(bomItemsTable).values(
      rows.map((r) => ({
        bomId,
        feederNumber: String(r.feederNumber),
        srNo: String(r.srNo ?? ""),
        internalPartNumber: String(r.internalPartNumber ?? ""),
        mpn1: String(r.mpn1 ?? ""),
        // Write every field the row() helper produces, or the "stored" side is missing a column the
        // incoming side fills and every row reads as changed for a reason the test did not intend.
        make1: String(r.make1 ?? ""),
        requiredQty: "1",
        quantity: 1,
      })) as never
    );
  }

  function reimport(bomId: number, body: object) {
    return request(app)
      .post(`/api/bom/${bomId}/reimport`)
      .set("Cookie", [supervisorCookie, `smt_reauth=${signReauthToken(supervisorId)}`])
      .set("X-Requested-With", csrf)
      .send(body);
  }

  // The browser sends the FIRST reimport call (the diff preview) while the user is still at the
  // file-picker — no step-up proof exists yet. This helper pins that exact shape.
  function reimportNoStepUp(bomId: number, body: object) {
    return request(app)
      .post(`/api/bom/${bomId}/reimport`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send(body);
  }

  test("the FIRST call — the preview, before any password prompt — works without a step-up proof", async () => {
    const bomId = await newBom("preview-no-reauth", 1);
    await insertItems(bomId, [row("F1"), row("F2")]);

    const res = await reimportNoStepUp(bomId, {
      preview: true,
      items: [row("F1"), row("F3")],
    });

    expect(res.status).toBe(200);
    expect(res.body.preview).toBe(true);
    expect(res.body.removed.map((r: any) => r.feederNumber)).toEqual(["F2"]);
    // Still nothing written.
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1", "F2"]);
    expect(await revisionOf(bomId)).toBe(1);
  });

  test("the COMMIT without a step-up proof is refused with reauth_required, writes nothing", async () => {
    const bomId = await newBom("commit-no-reauth", 1);
    await insertItems(bomId, [row("F1")]);

    const res = await reimportNoStepUp(bomId, { preview: false, items: [row("F9")] });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("reauth_required");
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
    expect(await revisionOf(bomId)).toBe(1);
  });

  async function liveItems(bomId: number) {
    return db
      .select()
      .from(bomItemsTable)
      .where(eq(bomItemsTable.bomId, bomId))
      .orderBy(bomItemsTable.id);
  }

  async function revisionOf(bomId: number) {
    const [bom] = await db
      .select({ revisionNumber: bomsTable.revisionNumber })
      .from(bomsTable)
      .where(eq(bomsTable.id, bomId));
    return bom.revisionNumber;
  }

  function feederNumbers(rows: Array<{ feederNumber?: string | null }>) {
    return rows.map((r) => String(r.feederNumber ?? "")).sort();
  }

  test("the preview reports the diff and writes NOTHING", async () => {
    const bomId = await newBom("preview", 3);
    await insertItems(bomId, [row("F1"), row("F2"), row("F3")]);

    const res = await reimport(bomId, {
      preview: true,
      items: [row("F1"), row("F2", { mpn1: "CHANGED" }), row("F4")],
    });

    expect(res.status).toBe(200);
    expect(res.body.preview).toBe(true);
    expect(res.body.oldCount).toBe(3);
    expect(res.body.newCount).toBe(3);
    expect(res.body.added.map((r: any) => r.feederNumber)).toEqual(["F4"]);
    expect(res.body.removed.map((r: any) => r.feederNumber)).toEqual(["F3"]);
    expect(res.body.changed).toHaveLength(1);
    expect(res.body.changed[0].feederNumber).toBe("F2");
    // 3 -> 4 is presented, not applied.
    expect(res.body.currentRevision).toBe(3);
    expect(res.body.nextRevision).toBe(4);

    // Nothing was written: same rows, same revision.
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1", "F2", "F3"]);
    expect(await revisionOf(bomId)).toBe(3);
  });

  test("preview defaults to ON, so a request that forgets the flag still writes nothing", async () => {
    const bomId = await newBom("default-preview", 1);
    await insertItems(bomId, [row("F1")]);

    const res = await reimport(bomId, { items: [row("F9")] });

    expect(res.status).toBe(200);
    expect(res.body.preview).toBe(true);
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
    expect(await revisionOf(bomId)).toBe(1);
  });

  test("confirming replaces in place: added, removed and changed all land, revision bumps once", async () => {
    const bomId = await newBom("commit", 1);
    await insertItems(bomId, [
      row("F1", { srNo: "1" }),
      row("F2", { srNo: "2" }),
      row("F3", { srNo: "3" }),
    ]);
    const originalBom = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    const originalId = originalBom[0].id;
    const originalCreatedAt = originalBom[0].createdAt;

    const res = await reimport(bomId, {
      preview: false,
      items: [
        row("F1", { srNo: "1" }),
        row("F2", { srNo: "2", mpn1: "REVISED" }),
        row("F4", { srNo: "4" }),
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.preview).toBe(false);
    expect(res.body.revisionNumber).toBe(2);
    expect(res.body.replaced).toBe(3);
    expect(res.body.imported).toBe(3);

    // F3 is GONE (hard delete, not trashed) and F4 is present.
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1", "F2", "F4"]);

    const items = await liveItems(bomId);
    expect(items.find((i) => i.feederNumber === "F2")?.mpn1).toBe("REVISED");

    // The BOM's identity is kept: same id, same created date. Only the revision moved.
    const [after] = await db.select().from(bomsTable).where(eq(bomsTable.id, bomId));
    expect(after.id).toBe(originalId);
    expect(after.createdAt.getTime()).toBe(originalCreatedAt.getTime());
    expect(after.revisionNumber).toBe(2);
    expect(after.updatedAt).not.toBeNull();
  });

  test("an invalid row refuses the whole batch and leaves the old BOM untouched", async () => {
    const bomId = await newBom("invalid", 5);
    await insertItems(bomId, [row("F1"), row("F2")]);

    // Row 2 has no MPN at all, so it cannot be mapped.
    const res = await reimport(bomId, {
      preview: false,
      items: [row("F1"), { feederNumber: "F2", srNo: "", mpn1: "", internalPartNumber: "" }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/invalid rows/i);
    expect(res.body.errors[0]).toMatch(/Row 2/);

    // The refusal is total: no partial replace, no revision bump.
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1", "F2"]);
    expect(await revisionOf(bomId)).toBe(5);
  });

  test("a file whose header cannot be found is refused with the parser's own message", async () => {
    const bomId = await newBom("bad-csv", 1);
    await insertItems(bomId, [row("F1")]);

    const res = await reimport(bomId, {
      preview: false,
      csv: "alpha,beta\n1,2\n",
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/No recognisable header row/);
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
  });

  test("Sr No is generated for rows that lack one, and reported", async () => {
    const bomId = await newBom("srno", 1);
    await insertItems(bomId, [row("F1")]);

    const res = await reimport(bomId, {
      preview: false,
      items: [row("F1", { srNo: "1" }), row("F2", { srNo: "" }), row("F3", { srNo: "" })],
    });

    expect(res.status).toBe(200);
    const items = await liveItems(bomId);
    expect(items.map((i) => i.srNo).sort()).toEqual(["1", "2", "3"]);
  });

  test("existing scan history survives the replace and orphans are reported, not deleted", async () => {
    const bomId = await newBom("history", 1);
    await insertItems(bomId, [row("F1"), row("F2")]);

    // A changeover on this BOM with a scan against F2 — the feeder the re-import will drop.
    // Deliberately a TERMINAL status: this test is about scan history surviving, and a non-terminal
    // session is now refused outright by the re-import guard (see the guard suite below). Terminal
    // keeps the two concerns from being entangled.
    const sessionId = `SMT_RITEST_${stamp}`;
    sessionIds.push(sessionId);
    await db.insert(changeoverSessionsTable).values({
      id: sessionId,
      operatorId: supervisorId,
      bomId,
      verificationMode: "AUTO",
      status: "completed",
    });
    await db.insert(feederScansTable).values({
      sessionId,
      feederNumber: "F2",
      scannedValue: "RI-SCAN-KEEP-ME",
      status: "verified",
      operatorId: supervisorId,
    });

    const res = await reimport(bomId, { preview: false, items: [row("F1")] });

    expect(res.status).toBe(200);
    expect(res.body.orphanedHistory.total).toBe(1);
    expect(res.body.orphanedHistory.feeders).toContain("F2");

    // The scan row is untouched — there is nothing to re-link, and nothing was deleted.
    const scans = await db.select().from(feederScansTable).where(eq(feederScansTable.sessionId, sessionId));
    expect(scans).toHaveLength(1);
    expect(scans[0].feederNumber).toBe("F2");
    expect(scans[0].scannedValue).toBe("RI-SCAN-KEEP-ME");
    expect(scans[0].status).toBe("verified");

    // And F2 really is gone from the BOM itself.
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
  });

  test("a locked revision cannot be re-imported", async () => {
    const bomId = await newBom("locked", 1);
    await insertItems(bomId, [row("F1")]);
    await db.update(bomsTable).set({ status: "locked" }).where(eq(bomsTable.id, bomId));

    const res = await reimport(bomId, { preview: false, items: [row("F9")] });

    expect(res.status).toBe(409);
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
    expect(await revisionOf(bomId)).toBe(1);
  });

  test("a second preview of the file just committed reports nothing to do", async () => {
    // The user-visible promise, and the one that catches a phantom diff: if storing a value and
    // reading it back does not round-trip (numeric(12,2) turning "2" into "2.00", say), then every
    // re-import of an untouched file reports a change forever, and the button never stops asking.
    const bomId = await newBom("roundtrip", 1);
    await insertItems(bomId, [row("F1"), row("F2")]);

    const items = [row("F1"), row("F2", { mpn2: "CC0603KRX7R9BB472", make2: "YAGEO" }), row("F3")];

    const first = await reimport(bomId, { preview: false, items });
    expect(first.status).toBe(200);

    // Now ask again, from the DATABASE's copy of the rows rather than the ones we just sent.
    const second = await reimport(bomId, { preview: true, items });

    expect(second.status).toBe(200);
    expect(second.body.added).toHaveLength(0);
    expect(second.body.removed).toHaveLength(0);
    expect(second.body.changed).toHaveLength(0);
    expect(second.body.unchanged).toBe(3);
  });

  test("the customer's real CSV re-imports end to end, footer and all", async () => {
    // The whole Phase 0 report in one test: this file used to be refused outright ("errors") or
    // read as twenty fragments ("nothing changed"). It now yields its eight rows and drops the
    // sign-off block.
    const bomId = await newBom("real-csv", 1);
    await insertItems(bomId, [row("YSM-001")]);

    const csv = await readFile(
      path.resolve(
        fileURLToPath(new URL("../../../../../", import.meta.url)),
        "docs/samples/Intermittent Buzzer E-BOM-Rev-001_1 (1)1 (1).csv"
      ),
      "utf8"
    );

    const res = await reimport(bomId, { preview: false, csv });

    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(8);
    expect(feederNumbers(await liveItems(bomId))).toEqual([
      "YSM-001",
      "YSM-002",
      "YSM-003",
      "YSM-004",
      "YSM-005",
      "YSM-006",
      "YSM-007",
      "YSM-008",
    ]);

    // And a second preview of the same file has nothing left to do.
    const again = await reimport(bomId, { preview: true, csv });
    expect(again.body.changed).toHaveLength(0);
    expect(again.body.added).toHaveLength(0);
    expect(again.body.removed).toHaveLength(0);
    expect(again.body.unchanged).toBe(8);
  });

  // ---------------------------------------------------------------------------------------------
  // The re-import guard. A session reads the LIVE BOM unless it is finished, so replacing the line
  // items under one rewrites what it reports — a recorded scan can flip verified -> FAILED. All
  // non-terminal statuses on BOTH session models must refuse; terminal ones warn.
  // ---------------------------------------------------------------------------------------------

  /** Insert a legacy `sessions` row — the model with the snapshot column. */
  async function legacySession(bomId: number, status: string, withSnapshot: boolean) {
    const [row] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status,
        bomSnapshot: withSnapshot ? ([{ id: 1, feederNumber: "SNAP" }] as never) : null,
        companyName: "Guard Co",
        panelName: "Guard Panel",
        supervisorName: "Guard Sup",
        operatorName: "Guard Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
      } as never)
      .returning({ id: sessionsTable.id });
    legacySessionIds.push(row.id);
    return row.id;
  }

  test.each([
    "active",
    "qa_confirmed",
    "pending_qa",
    "qa_in_review",
    "handed_over",
    "active_splicing",
    "splicing_pending_qa",
  ])("a re-import is refused while a legacy session is %s", async (status) => {
    const bomId = await newBom(`guard-${status}`, 1);
    await insertItems(bomId, [row("F1")]);
    await legacySession(bomId, status, false);

    const res = await reimport(bomId, { preview: false, items: [row("F9")] });

    expect(res.status).toBe(409);
    // Nothing written.
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
    expect(await revisionOf(bomId)).toBe(1);
  });

  test("a re-import is refused while a modern changeover session is unfinished", async () => {
    const bomId = await newBom("guard-modern", 1);
    await insertItems(bomId, [row("F1")]);

    const sessionId = `SMT_GUARD_${stamp}`;
    sessionIds.push(sessionId);
    await db.insert(changeoverSessionsTable).values({
      id: sessionId,
      operatorId: supervisorId,
      bomId,
      verificationMode: "AUTO",
      status: "qa_confirmed",
    });

    const res = await reimport(bomId, { preview: false, items: [row("F9")] });

    expect(res.status).toBe(409);
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
  });

  test("the 409 names every blocking session, with its status and model", async () => {
    const bomId = await newBom("guard-names", 1);
    await insertItems(bomId, [row("F1")]);
    const legacyId = await legacySession(bomId, "active", false);

    const sessionId = `SMT_GUARDNAME_${stamp}`;
    sessionIds.push(sessionId);
    await db.insert(changeoverSessionsTable).values({
      id: sessionId,
      operatorId: supervisorId,
      bomId,
      verificationMode: "AUTO",
      status: "active",
    });

    const res = await reimport(bomId, { preview: true, items: [row("F9")] });

    expect(res.status).toBe(409);
    // Both rows named, by id and status, so an operator can find them.
    expect(res.body.error).toContain(String(legacyId));
    expect(res.body.error).toContain(sessionId);
    expect(res.body.error).toContain("active");
    expect(res.body.blockingSessions).toHaveLength(2);
    expect(res.body.blockingSessions.map((s: any) => s.model).sort()).toEqual(["changeover", "legacy"]);
  });

  test("the preview lists terminal sessions that still read the live BOM", async () => {
    // A cancelled session always reads live; a completed one only reads live when its snapshot is
    // missing. Both are warnings rather than blocks — the replace is legitimate, but the caller is
    // told whose history will move.
    const bomId = await newBom("guard-warn", 1);
    await insertItems(bomId, [row("F1")]);
    const cancelledId = await legacySession(bomId, "cancelled", true);
    const completedNoSnapId = await legacySession(bomId, "completed", false);

    // backfill-bom-snapshots.test.ts spawns the REAL table-wide migration script in parallel,
    // and "terminal with no snapshot" is exactly its filter — it can freeze this fixture before
    // the preview runs. Re-null so the warning is about this code path, not the migration's timing.
    await db.update(sessionsTable).set({ bomSnapshot: null }).where(eq(sessionsTable.id, completedNoSnapId));

    const res = await reimport(bomId, { preview: true, items: [row("F1"), row("F2")] });

    expect(res.status).toBe(200);
    expect(res.body.warnedSessions.map((s: any) => s.id).sort()).toEqual(
      [String(cancelledId), String(completedNoSnapId)].sort()
    );
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1"]);
  });

  test("a completed session with a snapshot is neither blocked nor warned", async () => {
    const bomId = await newBom("guard-frozen", 1);
    await insertItems(bomId, [row("F1")]);
    await legacySession(bomId, "completed", true);

    const res = await reimport(bomId, { preview: true, items: [row("F1"), row("F2")] });

    expect(res.status).toBe(200);
    expect(res.body.warnedSessions).toEqual([]);
  });

  test("an incomplete session with a snapshot is terminal and does not block", async () => {
    const bomId = await newBom("guard-incomplete", 1);
    await insertItems(bomId, [row("F1")]);
    await legacySession(bomId, "incomplete", true);

    const preview = await reimport(bomId, { preview: true, items: [row("F1"), row("F2")] });
    expect(preview.status).toBe(200);
    expect(preview.body.warnedSessions).toEqual([]);

    const applied = await reimport(bomId, { preview: false, items: [row("F1"), row("F2")] });
    expect(applied.status).toBe(200);
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1", "F2"]);
  });

  test("an incomplete session without a snapshot is warned, not blocked", async () => {
    const bomId = await newBom("guard-incomplete-nosnap", 1);
    await insertItems(bomId, [row("F1")]);
    const incompleteId = await legacySession(bomId, "incomplete", false);

    // Same re-null as the completed fixture above: the parallel backfill script freezes
    // terminal-without-snapshot rows table-wide.
    await db.update(sessionsTable).set({ bomSnapshot: null }).where(eq(sessionsTable.id, incompleteId));

    const res = await reimport(bomId, { preview: true, items: [row("F1"), row("F2")] });

    expect(res.status).toBe(200);
    // It still reads live until a snapshot exists, so the caller is told whose history will move.
    expect(res.body.warnedSessions.map((s: any) => s.id)).toEqual([String(incompleteId)]);
  });

  test("a completed session's frozen BOM is untouched by a re-import", async () => {
    // The promise the snapshot mechanism exists to keep, now that a re-import can replace the live
    // rows underneath a finished session. The snapshot is the session's history; the replace must
    // not reach it.
    const bomId = await newBom("guard-report", 1);
    await insertItems(bomId, [row("F1"), row("F2")]);
    const sessionRowId = await legacySession(bomId, "completed", true);

    const before = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionRowId));

    const commit = await reimport(bomId, { preview: false, items: [row("F1"), row("F3")] });
    expect(commit.status).toBe(200);
    // The live rows really did change...
    expect(feederNumbers(await liveItems(bomId))).toEqual(["F1", "F3"]);

    // ...and the session's record did not.
    const after = await db.select().from(sessionsTable).where(eq(sessionsTable.id, sessionRowId));
    expect(JSON.stringify(after[0].bomSnapshot)).toBe(JSON.stringify(before[0].bomSnapshot));
  });

  test("the audit trail records what was replaced", async () => {
    const bomId = await newBom("audit", 7);
    await insertItems(bomId, [row("F1"), row("F2")]);

    await reimport(bomId, { preview: false, items: [row("F1"), row("F3")] });

    // bom_items are gone, so this entry is the only surviving record of what they were.
    // The audit row stores the event in `action` and the human text in `description`.
    const [entry] = await db
      .select({ description: auditLogsTable.description })
      .from(auditLogsTable)
      .where(
        and(
          eq(auditLogsTable.action, "BOM_REIMPORTED"),
          sql`${auditLogsTable.description} LIKE ${`%BOM #${bomId}:%`}`
        )
      )
      .limit(1);

    expect(entry?.description).toContain(`BOM #${bomId}: re-imported`);
    expect(entry?.description).toContain("revision 7 -> 8");
    expect(entry?.description).toContain("2 item(s) replaced by 2");
  });
});
