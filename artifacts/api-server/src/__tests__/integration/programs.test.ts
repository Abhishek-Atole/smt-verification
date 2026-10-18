import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Machine programs — the last link of line → machine → program. programs/program_versions/
// program_issues sat in the schema unused (no route imported them, no endpoint served them,
// no screen listed them), so this is the first thing that gives them meaning.
//
// The invariant asserted here:
//   * a program belongs to one machine, and is filterable by that machine and by the
//     machine's line;
//   * starting a changeover with a program that belongs to a DIFFERENT machine is refused;
//   * the matching program is accepted and recorded on the session.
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
let approversTable: typeof import("@workspace/db/schema")["approversTable"];
let masterListsTable: typeof import("@workspace/db/schema")["masterListsTable"];
let lineMachinesTable: typeof import("@workspace/db/schema")["lineMachinesTable"];
let programsTable: typeof import("@workspace/db/schema")["programsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

let supervisorCookie = "";
const supervisorIds: string[] = [];
const lineIds: number[] = [];
const machineIds: number[] = [];
const programIds: string[] = [];
const bomIds: number[] = [];
const sessionIds: number[] = [];

function cookie(userId: string, name: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `pg-${role}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("machine programs — filtering and enforcement", () => {
  const stamp = Date.now();
  let lineId = 0;
  let machineA = 0;
  let machineB = 0;
  let programA = "";
  let programB = "";
  let bomId = 0;

  async function newSupervisor(label: string): Promise<string> {
    const id = randomUUID();
    await db.insert(usersTable).values({ id, name: label, role: "supervisor", employee_id: `${label}-${stamp}` });
    supervisorIds.push(id);
    return cookie(id, label, "supervisor");
  }

  async function startChangeover(c: string, programId?: string) {
    return request(app)
      .post("/api/sessions")
      .set("Cookie", c)
      .set("X-Requested-With", csrf)
      .send({
        bomId,
        companyName: "PG Co",
        panelName: "PG Panel",
        supervisorName: "PG Supervisor",
        operatorName: "PG Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        lineName: `PG-Line-${stamp}`,
        machineName: `PG-Mach-A-${stamp}`,
        ...(programId ? { programId } : {}),
      });
  }

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    approversTable = schema.approversTable;
    masterListsTable = schema.masterListsTable;
    lineMachinesTable = schema.lineMachinesTable;
    programsTable = schema.programsTable;
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    supervisorCookie = await newSupervisor("PG Supervisor");

    const [bom] = await db.insert(bomsTable).values({ name: `pg-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    bomIds.push(bom.id);

    const [line] = await db
      .insert(approversTable)
      .values({ category: "line", name: `PG-Line-${stamp}` })
      .returning({ id: approversTable.id });
    lineId = line.id;
    lineIds.push(line.id);

    const [mA] = await db
      .insert(masterListsTable)
      .values({ category: "machine", value: `PG-Mach-A-${stamp}` })
      .returning({ id: masterListsTable.id });
    const [mB] = await db
      .insert(masterListsTable)
      .values({ category: "machine", value: `PG-Mach-B-${stamp}` })
      .returning({ id: masterListsTable.id });
    machineA = mA.id;
    machineB = mB.id;
    machineIds.push(mA.id, mB.id);

    // Both machines on the line, so the program filter is what discriminates them.
    for (const id of [machineA, machineB]) {
      await db.insert(lineMachinesTable).values({ lineId, machineId: id });
    }

    for (const [programName, machineId] of [
      [`PG-PROG-A-${stamp}`, machineA],
      [`PG-PROG-B-${stamp}`, machineB],
    ] as const) {
      const [p] = await db
        .insert(programsTable)
        .values({ programName, stage: "production", machineId })
        .returning({ id: programsTable.id });
      programIds.push(p.id);
      if (machineId === machineA) programA = p.id;
      else programB = p.id;
    }
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    if (programIds.length > 0) await db.delete(programsTable).where(inArray(programsTable.id, programIds));
    if (lineIds.length > 0) await db.delete(approversTable).where(inArray(approversTable.id, lineIds));
    if (machineIds.length > 0) await db.delete(masterListsTable).where(inArray(masterListsTable.id, machineIds));
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (supervisorIds.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, supervisorIds));
  });

  test("programs are filtered by machine and by the machine's line", async () => {
    const byMachine = await request(app)
      .get(`/api/programs?machineId=${machineA}`)
      .set("Cookie", supervisorCookie);
    expect(byMachine.status).toBe(200);
    expect(byMachine.body.programs.map((p: { id: string }) => p.id)).toEqual([programA]);

    const byLine = await request(app).get(`/api/programs?lineId=${lineId}`).set("Cookie", supervisorCookie);
    expect(byLine.status).toBe(200);
    const lineIds = byLine.body.programs.map((p: { id: string }) => p.id).sort();
    expect(lineIds).toEqual([programA, programB].sort());
  });

  test("a line with no machines offers no programs at all", async () => {
    // The cross-line leak this feature exists to prevent: an unconfigured line must show
    // nothing, not everything.
    const [emptyLine] = await db
      .insert(approversTable)
      .values({ category: "line", name: `PG-Empty-${stamp}` })
      .returning({ id: approversTable.id });
    lineIds.push(emptyLine.id);

    const res = await request(app).get(`/api/programs?lineId=${emptyLine.id}`).set("Cookie", supervisorCookie);
    expect(res.status).toBe(200);
    expect(res.body.programs).toEqual([]);
  });

  test("a malformed filter is refused instead of silently returning everything", async () => {
    // `?machineId=abc` used to coerce to NaN, fail the Number.isInteger guard, and drop BOTH
    // filters — returning every machine's programs, which is exactly the cross-line leak the
    // test above exists to prevent. A present-but-invalid filter has to fail loud.
    const badMachine = await request(app).get("/api/programs?machineId=abc").set("Cookie", supervisorCookie);
    expect(badMachine.status).toBe(400);
    expect(String(badMachine.body.error)).toMatch(/machineId must be a positive integer/i);

    const badLine = await request(app).get("/api/programs?lineId=0").set("Cookie", supervisorCookie);
    expect(badLine.status).toBe(400);
    expect(String(badLine.body.error)).toMatch(/lineId must be a positive integer/i);

    // An OMITTED filter is still no filter, not an error.
    const unfiltered = await request(app).get("/api/programs").set("Cookie", supervisorCookie);
    expect(unfiltered.status).toBe(200);
    expect(unfiltered.body.programs.map((p: { id: string }) => p.id)).toContain(programA);
  });

  test("a program from another machine is refused", async () => {
    const res = await startChangeover(await newSupervisor("PG Sup Blocked"), programB);
    expect(res.status).toBe(409);
    expect(String(res.body.error)).toMatch(/does not belong to machine/i);
  });

  test("the matching program is accepted and recorded on the session", async () => {
    const res = await startChangeover(await newSupervisor("PG Sup Ok"), programA);
    expect(res.status).toBe(201);
    sessionIds.push(res.body.id);
    expect(res.body.programId).toBe(programA);
  });

  test("an operator cannot create a program", async () => {
    const opId = randomUUID();
    await db
      .insert(usersTable)
      .values({ id: opId, name: "PG Operator", role: "operator", employee_id: `PG-O-${stamp}` });
    supervisorIds.push(opId);

    const res = await request(app)
      .post("/api/programs")
      .set("Cookie", cookie(opId, "PG Operator", "operator"))
      .set("X-Requested-With", csrf)
      .send({ programName: `PG-SNEAKY-${stamp}`, machineId: machineA });
    expect(res.status).toBe(403);
  });
});
