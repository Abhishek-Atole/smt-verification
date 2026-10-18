import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Line → Machine. Before this, the line and machine pickers were advisory: the API took
// any string, so nothing stopped a machine being run against a line it does not belong to.
// The invariant asserted here:
//   * a machine is assigned to a line, and assigning it elsewhere MOVES it, never
//     duplicates (line_machines has UNIQUE(machine_id));
//   * creating a changeover with a machine that belongs to a different line is refused;
//   * free text (the picker's "Other", and every pre-existing session) is still accepted —
//     the enforcement must not break flows that predate it.
// Needs real rows, so it is gated on DATABASE_URL_TEST exactly like the other integration
// files.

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
let approversTable: typeof import("@workspace/db/schema")["approversTable"];
let masterListsTable: typeof import("@workspace/db/schema")["masterListsTable"];
let lineMachinesTable: typeof import("@workspace/db/schema")["lineMachinesTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const supervisorId = randomUUID();
const createdLineIds: number[] = [];
const createdMachineIds: number[] = [];
const createdBomIds: number[] = [];
const createdSessionIds: number[] = [];
const createdUserIds: string[] = [];

function cookie(userId: string, name: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `lm-${role}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

let supervisorCookie = "";

async function makeLine(name: string): Promise<number> {
  const [row] = await db
    .insert(approversTable)
    .values({ category: "line", name })
    .returning({ id: approversTable.id });
  createdLineIds.push(row.id);
  return row.id;
}

async function makeMachine(value: string): Promise<number> {
  const [row] = await db
    .insert(masterListsTable)
    .values({ category: "machine", value })
    .returning({ id: masterListsTable.id });
  createdMachineIds.push(row.id);
  return row.id;
}

describe.runIf(runIntegration)("line → machine configuration and enforcement", () => {
  let lineA = 0;
  let lineB = 0;
  let machineA = 0;
  let machineB = 0;
  // Deliberately NEVER mapped to any line — the fixture for "belongs to no roster".
  let machineC = 0;
  let bomId = 0;
  const stamp = Date.now();

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    approversTable = schema.approversTable;
    masterListsTable = schema.masterListsTable;
    lineMachinesTable = schema.lineMachinesTable;
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    await db.insert(usersTable).values({
      id: supervisorId,
      name: "LM Supervisor",
      role: "supervisor",
      employee_id: `LM-S-${stamp}`,
    });
    supervisorCookie = cookie(supervisorId, "LM Supervisor", "supervisor");

    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `lm-bom-${stamp}` })
      .returning({ id: bomsTable.id });
    bomId = bom.id;
    createdBomIds.push(bom.id);

    lineA = await makeLine(`LM-Line-A-${stamp}`);
    lineB = await makeLine(`LM-Line-B-${stamp}`);
    machineA = await makeMachine(`LM-Mach-A-${stamp}`);
    machineB = await makeMachine(`LM-Mach-B-${stamp}`);
    machineC = await makeMachine(`LM-Mach-C-${stamp}`); // never assigned to a line
  });

  afterAll(async () => {
    if (!db) return;
    if (createdSessionIds.length > 0) {
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, createdSessionIds));
    }
    if (createdLineIds.length > 0) {
      await db.delete(approversTable).where(inArray(approversTable.id, createdLineIds)); // cascades line_machines
    }
    if (createdMachineIds.length > 0) {
      await db.delete(masterListsTable).where(inArray(masterListsTable.id, createdMachineIds));
    }
    if (createdBomIds.length > 0) {
      await db.delete(bomsTable).where(inArray(bomsTable.id, createdBomIds));
    }
    // Users last: a changeover_operators row references whoever created the session.
    await db.delete(usersTable).where(inArray(usersTable.id, [...createdUserIds, supervisorId]));
  });

  test("assigning a machine to a line, then moving it, never duplicates", async () => {
    const first = await request(app)
      .put(`/api/lines/${lineA}/machines`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ machineIds: [machineA, machineB] });
    expect(first.status).toBe(200);

    const list = await request(app).get("/api/lines").set("Cookie", supervisorCookie);
    expect(list.status).toBe(200);
    const a = list.body.lines.find((l: { id: number }) => l.id === lineA);
    expect(a.machines.map((m: { id: number }) => m.id).sort()).toEqual([machineA, machineB].sort());

    // Move machineB to line B: it must leave line A rather than ending up on both.
    const move = await request(app)
      .put(`/api/lines/${lineB}/machines`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ machineIds: [machineB] });
    expect(move.status).toBe(200);

    const rows = await db
      .select({ lineId: lineMachinesTable.lineId })
      .from(lineMachinesTable)
      .where(eq(lineMachinesTable.machineId, machineB));
    expect(rows).toHaveLength(1);
    expect(rows[0].lineId).toBe(lineB);
  });

  test("a changeover is refused when the machine belongs to another line", async () => {
    // machineA is on lineA; asking for it with lineB must be rejected.
    const res = await request(app)
      .post("/api/sessions")
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({
        bomId,
        companyName: "LM Co",
        panelName: "LM Panel",
        supervisorName: "LM Supervisor",
        operatorName: "LM Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        lineName: `LM-Line-B-${stamp}`,
        machineName: `LM-Mach-A-${stamp}`,
      });

    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/not configured on line/i);
  });

  test("a machine on NO line's roster is refused for a changeover", async () => {
    // machineC is never assigned to any line. This used to be ACCEPTED: the check only
    // rejected a machine mapped to a DIFFERENT line (`mapped && mapped.lineId !== lineId`),
    // so a machine belonging to nothing sailed through as if it belonged to the chosen line.
    //
    // A fresh supervisor: the single-active guard would otherwise answer 409 and the test
    // would pass for the wrong reason.
    const unmappedSupId = randomUUID();
    await db.insert(usersTable).values({
      id: unmappedSupId,
      name: "LM Supervisor Unmapped",
      role: "supervisor",
      employee_id: `LM-SU-${stamp}`,
    });

    const res = await request(app)
      .post("/api/sessions")
      .set("Cookie", cookie(unmappedSupId, "LM Supervisor Unmapped", "supervisor"))
      .set("X-Requested-With", csrf)
      .send({
        bomId,
        companyName: "LM Co",
        panelName: "LM Panel",
        supervisorName: "LM Supervisor",
        operatorName: "LM Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        lineName: `LM-Line-A-${stamp}`,
        machineName: `LM-Mach-C-${stamp}`,
      });

    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/not configured on line/i);
  });

  test("a BOM cannot be tagged with a machine on NO line's roster", async () => {
    // The same rule on the BOM side (validateLineMachine, routes/bom.ts). If these two ever
    // drift, a BOM could be tagged with a pairing that starting a changeover would refuse.
    const res = await request(app)
      .patch(`/api/bom/${bomId}/assignment`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ lineId: lineA, machineId: machineC });

    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/not configured on line/i);
  });

  test("a BOM can still be tagged with a machine that IS on the line", async () => {
    // The tightened check must not refuse valid pairings — machineA is on lineA.
    const res = await request(app)
      .patch(`/api/bom/${bomId}/assignment`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ lineId: lineA, machineId: machineA });

    expect(res.status).toBe(200);
    expect(res.body.lineId).toBe(lineA);
    expect(res.body.machineId).toBe(machineA);
  });

  test("the matching line + machine is accepted and the ids are recorded", async () => {
    const res = await request(app)
      .post("/api/sessions")
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({
        bomId,
        companyName: "LM Co",
        panelName: "LM Panel",
        supervisorName: "LM Supervisor",
        operatorName: "LM Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        lineName: `LM-Line-A-${stamp}`,
        machineName: `LM-Mach-A-${stamp}`,
      });

    expect(res.status).toBe(201);
    createdSessionIds.push(res.body.id);
    expect(res.body.lineId).toBe(lineA);
    expect(res.body.machineId).toBe(machineA);
  });

  test("free-text line/machine is still accepted (pre-existing flows keep working)", async () => {
    // The picker's "Other", and every session created before this feature, send names that
    // resolve to no roster row. Enforcement must not strand them.
    //
    // A SECOND supervisor: the single-active-changeover guard blocks one login from owning
    // two sessions, and the previous test already created one — a 409 here would be that
    // guard, not the line check, and would prove nothing.
    const otherSupId = randomUUID();
    await db.insert(usersTable).values({
      id: otherSupId,
      name: "LM Supervisor 2",
      role: "supervisor",
      employee_id: `LM-S2-${stamp}`,
    });

    try {
      const res = await request(app)
        .post("/api/sessions")
        .set("Cookie", cookie(otherSupId, "LM Supervisor 2", "supervisor"))
        .set("X-Requested-With", csrf)
        .send({
          bomId,
          companyName: "LM Co",
          panelName: "LM Panel",
          supervisorName: "LM Supervisor",
          operatorName: "LM Operator",
          shiftName: "A",
          shiftDate: "2026-01-01",
          lineName: "Ad-hoc Line Nobody Configured",
          machineName: "Ad-hoc Machine Nobody Configured",
        });

      expect(res.status).toBe(201);
      createdSessionIds.push(res.body.id);
      expect(res.body.lineId).toBeNull();
      expect(res.body.machineId).toBeNull();
    } finally {
      // NOT deleted here: this user now owns a session via changeover_operators, so the FK
      // blocks it. afterAll removes users last, after their sessions are gone.
      createdUserIds.push(otherSupId);
    }
  });

  test("an operator cannot reconfigure a line", async () => {
    const operatorId = randomUUID();
    await db.insert(usersTable).values({
      id: operatorId,
      name: "LM Operator",
      role: "operator",
      employee_id: `LM-O-${stamp}`,
    });
    try {
      const res = await request(app)
        .put(`/api/lines/${lineA}/machines`)
        .set("Cookie", cookie(operatorId, "LM Operator", "operator"))
        .set("X-Requested-With", csrf)
        .send({ machineIds: [] });
      expect(res.status).toBe(403);
    } finally {
      await db.delete(usersTable).where(eq(usersTable.id, operatorId));
    }
  });

  test("a malformed machineIds entry is refused rather than silently dropped", async () => {
    // These used to be filtered out, so a typo quietly shrank the line's roster — and a body of
    // nothing but garbage emptied it, which blocks every changeover on the line.
    const res = await request(app)
      .put(`/api/lines/${lineA}/machines`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ machineIds: [machineA, "not-an-id"] });

    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/positive integers/i);

    // ...and the roster is untouched by the rejection.
    const rows = await db
      .select({ machineId: lineMachinesTable.machineId })
      .from(lineMachinesTable)
      .where(eq(lineMachinesTable.lineId, lineA));
    expect(rows.map((r) => r.machineId)).toContain(machineA);
  });

  test("moving a machine to another line clears BOMs tagged with the broken pairing", async () => {
    // Tag a BOM with (lineA, machineC)...
    await request(app)
      .put(`/api/lines/${lineA}/machines`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ machineIds: [machineA, machineC] })
      .expect(200);

    await request(app)
      .patch(`/api/bom/${bomId}/assignment`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ lineId: lineA, machineId: machineC })
      .expect(200);

    // ...then move machineC off lineA. The BOM's tag now names a pairing validateLineMachine
    // would refuse to re-create, so the move must untag it rather than leave it invalid.
    await request(app)
      .put(`/api/lines/${lineB}/machines`)
      .set("Cookie", supervisorCookie)
      .set("X-Requested-With", csrf)
      .send({ machineIds: [machineB, machineC] })
      .expect(200);

    const [row] = await db
      .select({ lineId: bomsTable.lineId, machineId: bomsTable.machineId })
      .from(bomsTable)
      .where(eq(bomsTable.id, bomId));

    expect(row?.lineId).toBeNull();
    expect(row?.machineId).toBeNull();
  });
});
