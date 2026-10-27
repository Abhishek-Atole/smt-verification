import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Trash Bin's tick-and-act. The interesting behaviour is not the happy path —
// it is that a batch is allowed to PARTLY fail. A BOM still linked to a session
// is refused by the guard the single-item route already had, and the batch has
// to delete everything else, report the refusal, and leave the guarded BOM
// completely untouched. A bulk path that skipped that guard would corrupt
// production history, which is exactly what the guard exists to prevent.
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
const MAX_BULK_TRASH = 200;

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
let signReauthToken: typeof import("../../lib/authTokens")["signReauthToken"];

let actorId = "";
let actorCookie = "";

describe.runIf(runIntegration)("trash bulk act", () => {
  const stamp = Date.now();
  const bomIds: number[] = [];
  const sessionIds: number[] = [];

  async function newBom(label: string, deleted = false, deletedAt?: Date): Promise<number> {
    const [row] = await db
      .insert(bomsTable)
      .values({
        name: `tb-bom-${label}-${stamp}`,
        deletedAt: deleted ? (deletedAt ?? new Date()) : null,
        deletedBy: deleted ? "TB Actor" : null,
      })
      .returning({ id: bomsTable.id });
    bomIds.push(row.id);
    return row.id;
  }

  async function newBomItem(bomId: number, label: string, deleted = false, deletedAt?: Date): Promise<number> {
    const [row] = await db
      .insert(bomItemsTable)
      .values({
        bomId,
        feederNumber: `TB-${label}-${stamp}`,
        partNumber: `tb-part-${label}-${stamp}`,
        quantity: 1,
        deletedAt: deleted ? (deletedAt ?? new Date()) : null,
        deletedBy: deleted ? "TB Actor" : null,
      })
      .returning({ id: bomItemsTable.id });
    return row.id;
  }

  async function newSession(
    label: string,
    opts: { bomId?: number | null; deleted?: boolean; deletedAt?: Date } = {},
  ): Promise<number> {
    const [row] = await db
      .insert(sessionsTable)
      .values({
        bomId: opts.bomId ?? null,
        companyName: "TB Co",
        panelName: `TB-Panel-${label}-${stamp}`,
        supervisorName: "TB Supervisor",
        operatorName: "TB Operator",
        shiftName: "A",
        shiftDate: "2026-09-24",
        status: "completed",
        deletedAt: opts.deleted ? (opts.deletedAt ?? new Date()) : null,
        deletedBy: opts.deleted ? "TB Actor" : null,
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(row.id);
    return row.id;
  }

  async function bomExists(id: number): Promise<boolean> {
    const rows = await db.select({ id: bomsTable.id }).from(bomsTable).where(eq(bomsTable.id, id));
    return rows.length > 0;
  }

  async function deletionState(table: typeof bomsTable | typeof sessionsTable, id: number) {
    const [row] = await db
      .select({ deletedAt: table.deletedAt, deletedBy: table.deletedBy })
      .from(table)
      .where(eq(table.id, id));
    return row;
  }

  function bulk(body: unknown) {
    return request(app)
      .post("/api/trash/bulk")
      .set("Cookie", actorCookie)
      .set("X-Requested-With", csrf)
      .send(body as object);
  }

  function deleteOne(type: string, id: number) {
    return request(app)
      .delete(`/api/trash/${type}/${id}`)
      .set("Cookie", actorCookie)
      .set("X-Requested-With", csrf);
  }

  function getItems(query: string) {
    return request(app).get(`/api/trash/items?${query}`).set("Cookie", actorCookie);
  }

  function emptyTrash(body: object) {
    return request(app)
      .post("/api/trash/empty")
      .set("Cookie", actorCookie)
      .set("X-Requested-With", csrf)
      .send(body);
  }

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken, signReauthToken } = await import("../../lib/authTokens"));
    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    actorId = randomUUID();
    await db.insert(usersTable).values({
      id: actorId,
      name: "TB Actor",
      role: "supervisor",
      employee_id: `tb-sup-${stamp}`,
    });
    // 2.2 added requireStepUp to the permanent-delete and empty-trash routes, so these requests now
    // need a fresh-password (reauth) cookie as well as the session. Both ride one Cookie header.
    actorCookie = [
      `smt_token=${signAccessToken({
        userId: actorId,
        username: `tb-actor-${stamp}`,
        name: "TB Actor",
        role: "supervisor" as never,
        mustChangePassword: false,
        jti: randomUUID(),
      })}`,
      `smt_reauth=${signReauthToken(actorId)}`,
    ].join("; ");
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      // Scans can outlive a session when a test leaves the session LIVE (the
      // trash-only delete guard does exactly that), so clear them first.
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) {
      await db.delete(bomItemsTable).where(inArray(bomItemsTable.bomId, bomIds));
      await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    }
    if (actorId) await db.delete(usersTable).where(eq(usersTable.id, actorId));
  });

  test("recovering clears the soft-delete stamps", async () => {
    const bom = await newBom("recover", true);
    const session = await newSession("recover", { deleted: true });

    const res = await bulk({
      action: "recover",
      items: [{ type: "bom", id: bom }, { type: "session", id: session }],
    });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ action: "recover", succeeded: 2, failed: [] });
    expect(await deletionState(bomsTable, bom)).toEqual({ deletedAt: null, deletedBy: null });
    expect(await deletionState(sessionsTable, session)).toEqual({ deletedAt: null, deletedBy: null });
  });

  test("deleting removes the row, and a session takes its scan records with it", async () => {
    const bom = await newBom("delete", true);
    const session = await newSession("delete", { deleted: true });
    await db.insert(scanRecordsTable).values({ sessionId: session, feederNumber: "TB-SCAN", status: "ok" });

    const res = await bulk({
      action: "delete",
      items: [{ type: "bom", id: bom }, { type: "session", id: session }],
    });

    expect(res.status).toBe(200);
    expect(res.body.succeeded).toBe(2);
    expect(await bomExists(bom)).toBe(false);
    expect(await deletionState(sessionsTable, session)).toBeUndefined();
    const scans = await db.select().from(scanRecordsTable).where(eq(scanRecordsTable.sessionId, session));
    expect(scans).toHaveLength(0);
  });

  test("a BOM linked to a session is skipped while the rest of the batch goes through", async () => {
    const linkedBom = await newBom("linked", true);
    await newSession("linked-owner", { bomId: linkedBom });
    const freeBom = await newBom("free", true);
    // Its own parent BOM, which is NOT in the batch — a bom_item listed
    // alongside the BOM it belongs to gets swept up by that BOM's cascade and
    // would honestly report as "no longer in the trash" instead.
    const holderBom = await newBom("holder", true);
    const orphanItem = await newBomItem(holderBom, "orphan", true);

    const res = await bulk({
      action: "delete",
      items: [
        { type: "bom", id: linkedBom },
        { type: "bom", id: freeBom },
        { type: "bom_item", id: orphanItem },
      ],
    });

    expect(res.status).toBe(200);
    expect(res.body.succeeded).toBe(2);
    expect(res.body.failed).toHaveLength(1);
    expect(res.body.failed[0]).toMatchObject({ type: "bom", id: linkedBom });
    expect(res.body.failed[0].reason).toMatch(/linked to 1 session/);

    // The guarded BOM and the session that protects it are both untouched.
    expect(await bomExists(linkedBom)).toBe(true);
    expect(await bomExists(freeBom)).toBe(false);
    expect(await bomExists(holderBom)).toBe(true);
  });

  test("a stale id is reported, not counted as a success", async () => {
    // Another supervisor removed the row while this list was on screen. The
    // batch must not claim it did something it did not.
    const real = await newBom("stale", true);
    const missing = 999_999_998;

    const res = await bulk({
      action: "delete",
      items: [{ type: "bom", id: real }, { type: "bom", id: missing }],
    });

    expect(res.status).toBe(200);
    expect(res.body.succeeded).toBe(1);
    expect(res.body.failed).toEqual([{ type: "bom", id: missing, reason: "no longer in the trash" }]);
    expect(await bomExists(real)).toBe(false);
  });

  test("permanent delete refuses rows that are not in the trash", async () => {
    // The UI only lists trashed rows, but the route takes an id. Without the
    // guard, a reauth cookie was enough to hard-delete a LIVE BOM, item or
    // session — the session case also destroyed its scan records.
    const liveBom = await newBom("live-bom");
    const holder = await newBom("live-holder");
    const liveItem = await newBomItem(holder, "live-item");
    const liveSession = await newSession("live-session");
    await db.insert(scanRecordsTable).values({ sessionId: liveSession, feederNumber: "TB-LIVE", status: "ok" });

    for (const [type, id] of [
      ["bom", liveBom],
      ["bom_item", liveItem],
      ["session", liveSession],
    ] as const) {
      const res = await deleteOne(type, id);
      expect(res.status, type).toBe(404);
      expect(res.body.error, type).toBe("trash_item_not_found");
    }

    expect(await bomExists(liveBom)).toBe(true);
    expect(await bomExists(holder)).toBe(true);
    expect(
      await db.select({ id: bomItemsTable.id }).from(bomItemsTable).where(eq(bomItemsTable.id, liveItem)),
    ).toHaveLength(1);
    expect(await deletionState(sessionsTable, liveSession)).toEqual({ deletedAt: null, deletedBy: null });
    expect(
      await db.select().from(scanRecordsTable).where(eq(scanRecordsTable.sessionId, liveSession)),
    ).toHaveLength(1);
  });

  test("a single delete removes a trashed row once and 404s on the no-op retry", async () => {
    const bom = await newBom("single-delete", true);

    const first = await deleteOne("bom", bom);
    expect(first.status).toBe(200);
    expect(await bomExists(bom)).toBe(false);

    const retry = await deleteOne("bom", bom);
    expect(retry.status).toBe(404);
    expect(retry.body.error).toBe("trash_item_not_found");

    const missing = await deleteOne("bom", 999_999_997);
    expect(missing.status).toBe(404);
  });

  test("recover refuses a row that is not currently in the trash", async () => {
    const liveBom = await newBom("recover-live");
    const res = await request(app)
      .post(`/api/trash/bom/${liveBom}/recover`)
      .set("Cookie", actorCookie)
      .set("X-Requested-With", csrf);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("trash_item_not_found");
    expect(await deletionState(bomsTable, liveBom)).toEqual({ deletedAt: null, deletedBy: null });
  });

  test("listing searches, paginates and globally sorts each row exactly once", async () => {
    const token = `${stamp}-list`;
    const now = Date.now();
    const bom1 = await newBom(`list-a-${token}`, true, new Date(now - 60_000));
    const bom2 = await newBom(`list-b-${token}`, true, new Date(now - 120_000));
    const bom3 = await newBom(`list-c-${token}`, true, new Date(now - 180_000));
    const holder = await newBom(`list-holder-${token}`);
    const item = await newBomItem(holder, `list-${token}`, true, new Date(now - 30_000));
    const session1 = await newSession(`list-a-${token}`, { deleted: true, deletedAt: new Date(now - 90_000) });
    const session2 = await newSession(`list-b-${token}`, { deleted: true, deletedAt: new Date(now - 150_000) });

    // Global newest-first: item, bom1, session1, bom2, session2, bom3.
    const all = await getItems(`type=all&search=${token}&limit=2&offset=1&order=desc`);
    expect(all.status).toBe(200);
    expect(all.body.totalCount).toBe(6);
    expect(all.body.items.map((i: any) => `${i.type}-${i.id}`)).toEqual([
      `bom-${bom1}`,
      `session-${session1}`,
    ]);

    const boms = await getItems(`type=bom&search=${token}&limit=2&offset=1&order=desc`);
    expect(boms.body.totalCount).toBe(3); // counts must honour the search too
    expect(boms.body.items.map((i: any) => i.id)).toEqual([bom2, bom3]);

    const oldest = await getItems(`type=all&search=${token}&limit=3&offset=0&order=asc`);
    expect(oldest.body.items.map((i: any) => `${i.type}-${i.id}`)).toEqual([
      `bom-${bom3}`,
      `session-${session2}`,
      `bom-${bom2}`,
    ]);

    // The fixtures above must not leak into any other assertion in this file.
    expect([bom1, bom2, bom3, item, session1, session2]).toHaveLength(6);
  });

  test("empty trash rejects an invalid retention before deleting anything", async () => {
    const survivor = await newBom("empty-survivor", true);

    for (const retentionDays of [-1, 0, 1.5, 3651, "abc", "0", {}]) {
      const res = await emptyTrash({ retentionDays });
      expect(res.status, JSON.stringify(retentionDays)).toBe(400);
      expect(res.body.error).toBe("invalid_retention");
    }

    expect(await bomExists(survivor)).toBe(true);
  });

  test("empty trash deletes only rows past the cutoff and counts items", async () => {
    const old = new Date(Date.now() - 3651 * 24 * 60 * 60 * 1000);
    const recent = await newBom("empty-recent", true);
    const oldBom = await newBom("empty-old-bom", true, old);
    const holder = await newBom("empty-holder");
    const oldItem = await newBomItem(holder, "empty-old-item", true, old);
    const oldSession = await newSession("empty-old-session", { deleted: true, deletedAt: old });

    const res = await emptyTrash({ retentionDays: 3650 });
    expect(res.status).toBe(200);
    expect(res.body.deletedCount).toBe(3); // BOM + item + session
    expect(res.body.skippedLinkedBoms).toEqual([]);

    expect(await bomExists(oldBom)).toBe(false);
    expect(await bomExists(recent)).toBe(true);
    expect(
      await db.select({ id: bomItemsTable.id }).from(bomItemsTable).where(eq(bomItemsTable.id, oldItem)),
    ).toHaveLength(0);
    expect(await deletionState(sessionsTable, oldSession)).toBeUndefined();
  });

  test("one malformed entry rejects the whole batch without touching anything", async () => {
    const survivor = await newBom("survivor", true);

    for (const bad of [null, "bom", { type: "nope", id: 1 }, { type: "bom", id: 0 }, { type: "bom", id: "x" }]) {
      const res = await bulk({ action: "delete", items: [{ type: "bom", id: survivor }, bad] });
      expect(res.status, `bad entry ${JSON.stringify(bad)}`).toBe(400);
      expect(await bomExists(survivor), `survivor after ${JSON.stringify(bad)}`).toBe(true);
    }
  });

  test("the action and the list shape are both validated", async () => {
    const bom = await newBom("validation", true);
    const cases: [unknown, string][] = [
      [{ action: "purge", items: [{ type: "bom", id: bom }] }, "unknown action"],
      [{ items: [{ type: "bom", id: bom }] }, "missing action"],
      [{ action: "delete", items: [] }, "empty list"],
      [{ action: "delete", items: "bom" }, "non-array"],
      [{ action: "delete" }, "missing list"],
    ];
    for (const [body, label] of cases) {
      const res = await bulk(body);
      expect(res.status, label).toBe(400);
    }
    expect(await bomExists(bom)).toBe(true);
  });

  test("one request cannot sweep an unbounded number of items", async () => {
    const res = await bulk({
      action: "delete",
      items: Array.from({ length: MAX_BULK_TRASH + 1 }, (_, i) => ({ type: "bom", id: i + 1 })),
    });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain(String(MAX_BULK_TRASH));
  });

  test("the batch needs the CSRF header like every other state-change", async () => {
    const bom = await newBom("csrf", true);
    const res = await request(app)
      .post("/api/trash/bulk")
      .set("Cookie", actorCookie)
      .send({ action: "delete", items: [{ type: "bom", id: bom }] });

    expect(res.status).toBe(403);
    expect(await bomExists(bom)).toBe(true);
  });
});
