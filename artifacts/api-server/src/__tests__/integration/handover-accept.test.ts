import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Item 3 (Module 4) — handover round-trip on the LIVE session model.
// Before this change the sender wrote `changeover_operators` while the
// recipient's banner read `session_handovers` (a disjoint, 0-row model), so a
// handover never surfaced and the recipient silently gained access with no
// Accept step. The invariant chain asserted here:
//   A hands #N to B  →  B sees it pending  →  B still has NO access
//   B accepts        →  B has access, pending list empties
//   (reject path)    →  B never gains access
// Needs real rows (ownership + join reads), so it is gated on DATABASE_URL_TEST
// exactly like ownership-l3.test.ts and skipped otherwise.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "api-server-handover-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "api-server-handover-ADMIN-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "api-server-handover-audit-hmac-secret";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";
process.env.ADMIN_IP_ALLOWLIST = "";

const csrf = "XMLHttpRequest";
const OP_A_NAME = "HO Operator A";
const OP_B_NAME = "HO Operator B";
const SUP_NAME = "HO Supervisor S";
// Named by the INCOMING operator when they accept, per spec 4.5 — the continuation record,
// separate from the creation-time supervisor/QA on the session row.
const CONTINUATION_SUP = "HO Continuation Supervisor";
const CONTINUATION_QA = "HO Continuation QA";
const INACTIVE_OP_NAME = "HO Operator Inactive";
const supId = randomUUID();
const inactiveOpId = randomUUID();

let app: import("express").Express;
let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let and: typeof import("drizzle-orm")["and"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let changeoverOperatorsTable: typeof import("@workspace/db/schema")["changeoverOperatorsTable"];
let notificationsTable: typeof import("@workspace/db/schema")["notificationsTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let findBlockingSession: typeof import("../../routes/session-guards")["findBlockingSession"];

const opAId = randomUUID();
const opBId = randomUUID();
let bomId: number;
let sessionId: number; // handed over and accepted
let rejectSessionId: number; // handed over and rejected
const createdSessionIds: number[] = []; // everything seedSession() made, for afterAll

function cookie(role: string, userId: string, name: string): string {
  const token = signAccessToken({
    userId, username: `ho-${role}-${userId.slice(0, 8)}`, name,
    role: role as never, mustChangePassword: false, jti: randomUUID(),
  });
  return `smt_token=${token}`;
}

let cookieA: string, cookieB: string;

async function seedSession(): Promise<number> {
  // operatorName is deliberately A's name so the legacy by-name owner path also
  // resolves to A — B must go through the join table, which is what we test.
  const [row] = await db.insert(sessionsTable).values({
    bomId, companyName: "HO Co", panelName: "P1", supervisorName: "SV1",
    operatorName: OP_A_NAME, shiftName: "A", shiftDate: "2026-01-01",
  }).returning({ id: sessionsTable.id });
  createdSessionIds.push(row.id);
  await db.insert(changeoverOperatorsTable).values({
    sessionId: row.id, operatorId: opAId, role: "creator", status: "accepted",
  });
  return row.id;
}

describe.runIf(runIntegration)("handover accept/reject round-trip (real DB)", () => {
  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, and } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));
    ({ findBlockingSession } = await import("../../routes/session-guards"));
    const schema = await import("@workspace/db/schema");
    usersTable = schema.usersTable;
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    changeoverOperatorsTable = schema.changeoverOperatorsTable;
    notificationsTable = schema.notificationsTable;

    app.set("trust proxy", 1);

    await db.insert(usersTable).values([
      { id: opAId, name: OP_A_NAME, role: "operator", employee_id: `HO-A-${Date.now()}` },
      { id: opBId, name: OP_B_NAME, role: "operator", employee_id: `HO-B-${Date.now()}` },
      { id: supId, name: SUP_NAME, role: "supervisor", employee_id: `HO-S-${Date.now()}` },
      // Deactivated account: must NOT be offered as a handover target — nobody would be
      // able to accept it.
      { id: inactiveOpId, name: INACTIVE_OP_NAME, role: "operator", employee_id: `HO-I-${Date.now()}`, is_active: false },
    ]);
    const [bom] = await db.insert(bomsTable)
      .values({ name: `ho-bom-${Date.now()}`, description: "handover fixture" })
      .returning({ id: bomsTable.id });
    bomId = bom.id;

    sessionId = await seedSession();
    rejectSessionId = await seedSession();

    cookieA = cookie("operator", opAId, OP_A_NAME);
    cookieB = cookie("operator", opBId, OP_B_NAME);
  });

  afterAll(async () => {
    if (!db) return;
    // Every session seedSession() created, so a test that adds one cannot leave a row
    // behind and break the BOM delete on its FK.
    for (const id of createdSessionIds) {
      await db.delete(sessionsTable).where(eq(sessionsTable.id, id)); // cascades co-owners
    }
    if (bomId) await db.delete(bomsTable).where(eq(bomsTable.id, bomId));
    await db.delete(usersTable).where(eq(usersTable.id, opAId));
    await db.delete(usersTable).where(eq(usersTable.id, opBId));
    await db.delete(usersTable).where(eq(usersTable.id, supId));
    await db.delete(usersTable).where(eq(usersTable.id, inactiveOpId));
  });

  test("the picker lists supervisors as well as active operators", async () => {
    const res = await request(app)
      .get("/api/verification/handover/operators")
      .set("Cookie", cookieA);
    expect(res.status).toBe(200);

    // The modal's "Supervisor (optional)" dropdown was permanently empty: this endpoint
    // returned operators only, so the client had no supervisors list to fill it from.
    expect(res.body.supervisors.map((s: { name: string }) => s.name)).toContain(SUP_NAME);

    const operatorNames = res.body.operators.map((o: { name: string }) => o.name);
    expect(operatorNames).toContain(OP_B_NAME);
    expect(operatorNames).not.toContain(INACTIVE_OP_NAME);
  });

  test("a handover to a deactivated operator is refused", async () => {
    // The picker excludes inactive accounts, but the route is the trust boundary. Accepting
    // requires the recipient to log in and there is no withdraw route, so a deactivated target
    // would leave the giver read-only forever.
    const guardSession = await seedSession();

    const res = await request(app)
      .post(`/api/sessions/${guardSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: inactiveOpId, productionQty: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("The incoming operator must be an active operator account.");

    // Refused before any row was written, so the giver keeps write access.
    const [row] = await db
      .select({ id: changeoverOperatorsTable.id })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, guardSession),
          eq(changeoverOperatorsTable.operatorId, inactiveOpId),
        ),
      );
    expect(row).toBeUndefined();
  });

  test("a handover to a non-operator user is refused", async () => {
    // toOperatorId is the incoming OPERATOR. A supervisor belongs in toSupervisorId, which is
    // a different field (inserted directly as an accepted co-owner).
    const guardSession = await seedSession();

    const res = await request(app)
      .post(`/api/sessions/${guardSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: supId, productionQty: 100 });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("The incoming operator must be an active operator account.");
  });

  test("B has no access to A's changeover before any handover", async () => {
    const res = await request(app).get(`/api/sessions/${sessionId}`).set("Cookie", cookieB);
    expect(res.status).toBe(403);
  });

  test("A initiates handover → B sees it pending but still has NO access", async () => {
    const init = await request(app)
      .post(`/api/sessions/${sessionId}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, notes: "night shift", productionQty: 1200 });
    expect(init.status).toBe(201);

    const pending = await request(app)
      .get("/api/verification/handover/pending")
      .set("Cookie", cookieB);
    expect(pending.status).toBe(200);
    const mine = pending.body.handovers.find((h: { sessionId: number }) => h.sessionId === sessionId);
    expect(mine).toEqual(expect.objectContaining({
      sessionId, status: "pending", notes: "night shift", fromOperatorName: OP_A_NAME,
      // What the outgoing shift produced, so the incoming operator can accept it knowingly.
      productionQty: 1200,
      // Spec 4.4's popup names the changeover — the panel (and line, when set) come back with it.
      panelName: "P1",
    }));

    // The whole point of the explicit-Accept model: pending ≠ access.
    const denied = await request(app).get(`/api/sessions/${sessionId}`).set("Cookie", cookieB);
    expect(denied.status).toBe(403);

    // ...and it must not leak into B's scoped changeover list either.
    const list = await request(app).get("/api/sessions").set("Cookie", cookieB);
    expect(list.body.map((s: { id: number }) => s.id)).not.toContain(sessionId);
  });

  test("B accepts → gains access, and the pending list empties", async () => {
    const accept = await request(app)
      .post(`/api/verification/handover/${sessionId}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({ supervisorName: CONTINUATION_SUP, qaName: CONTINUATION_QA });
    expect(accept.status).toBe(200);

    // Accepting makes B the operator of record. The report's Operator field (and the
    // session header) read sessions.operator_name, which is written once at creation and
    // never updated anywhere else — so without this the report kept naming A.
    const [record] = await db
      .select({
        operatorName: sessionsTable.operatorName,
        supervisorName: sessionsTable.supervisorName,
      })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, sessionId));
    expect(record?.operatorName).toBe(OP_B_NAME);
    // Spec 4.5's continuation pair is NOT written here. Accepting names the supervisor and QA
    // the changeover continues UNDER, which is a different fact from who started it — writing
    // it over the session row would lose the creation-time supervisor from the session record
    // and every report that reads it.
    expect(record?.supervisorName).toBe("SV1");

    const [handoverRow] = await db
      .select({
        supervisorName: changeoverOperatorsTable.supervisorName,
        qaName: changeoverOperatorsTable.qaName,
      })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, sessionId),
          eq(changeoverOperatorsTable.operatorId, opBId),
        ),
      );
    expect(handoverRow?.supervisorName).toBe(CONTINUATION_SUP);
    expect(handoverRow?.qaName).toBe(CONTINUATION_QA);

    const granted = await request(app).get(`/api/sessions/${sessionId}`).set("Cookie", cookieB);
    expect(granted.status).not.toBe(403);

    const list = await request(app).get("/api/sessions").set("Cookie", cookieB);
    expect(list.body.map((s: { id: number }) => s.id)).toContain(sessionId);

    const pending = await request(app)
      .get("/api/verification/handover/pending")
      .set("Cookie", cookieB);
    expect(pending.body.handovers.find((h: { sessionId: number }) => h.sessionId === sessionId)).toBeUndefined();
  });

  test("accepting releases the outgoing operator, and blocks the incoming one", async () => {
    // The single-active-changeover guard counts any 'accepted' changeover_operators row.
    // Accepting adds one for B (correct — B now owns it) but A's row survives, so A used
    // to stay blocked from starting their next changeover — defeating the shift-change
    // case handover exists for.
    //
    // A still owns the reject fixture, so A is not expected to be unblocked outright;
    // what matters is that the session just handed over no longer blocks A. (findBlocking
    // Session returns the lowest-id blocking session, and that fixture has a higher id.)
    const blockingForA = await findBlockingSession(opAId);
    expect(blockingForA?.id).not.toBe(sessionId);

    expect((await findBlockingSession(opBId))?.id).toBe(sessionId);

    // Released from the single-active rule, but still able to open the session.
    const readable = await request(app).get(`/api/sessions/${sessionId}`).set("Cookie", cookieA);
    expect(readable.status).not.toBe(403);
  });

  test("handing back to the creator preserves their owner row", async () => {
    // A → B, B accepts, then B hands it back to A. The recipient here ALREADY owns the
    // changeover, and the initiate path used to rewrite that row to handover/pending —
    // which stripped A's read access until they accepted, and destroyed the creator role.
    const handbackSessionId = await seedSession();

    await request(app)
      .post(`/api/sessions/${handbackSessionId}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: 1200 })
      .expect(201);
    await request(app)
      .post(`/api/verification/handover/${handbackSessionId}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({ supervisorName: CONTINUATION_SUP, qaName: CONTINUATION_QA })
      .expect(200);

    await request(app)
      .post(`/api/sessions/${handbackSessionId}/handover`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opAId, notes: "handing back", productionQty: 1200 })
      .expect(201);

    const [row] = await db
      .select({
        role: changeoverOperatorsTable.role,
        status: changeoverOperatorsTable.status,
        fromOperatorId: changeoverOperatorsTable.fromOperatorId,
      })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, handbackSessionId),
          eq(changeoverOperatorsTable.operatorId, opAId),
        ),
      );

    expect(row?.role).toBe("creator"); // not downgraded to "handover"
    expect(row?.status).toBe("accepted"); // never forced back to "pending"
    expect(row?.fromOperatorId).toBe(opBId); // but the transfer IS recorded

    // The operator of record comes back to A. Accepting sets operator_name to the accepting
    // operator, but a hand-back to someone who ALREADY owns the changeover never goes through
    // accept — so this branch has to move it too, or the report keeps naming B while A runs it.
    const [back] = await db
      .select({ operatorName: sessionsTable.operatorName })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, handbackSessionId));
    expect(back?.operatorName).toBe(OP_A_NAME);

    // A never lost access...
    const readable = await request(app)
      .get(`/api/sessions/${handbackSessionId}`)
      .set("Cookie", cookieA);
    expect(readable.status).not.toBe(403);

    // ...and B, the giver, is read-only.
    const write = await request(app)
      .post(`/api/sessions/${handbackSessionId}/submit-qa`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf);
    expect(write.body.error).toBe("handover_read_only");
  });

  test("rejecting notifies the giver that they can work again", async () => {
    // Accepting notifies the giver; rejecting used to notify nobody. The giver is read-only
    // from the moment they hand over, so a rejection silently restores their access — they
    // need telling, or they assume they still cannot act on the changeover.
    const rejectSession = await seedSession();

    await request(app)
      .post(`/api/sessions/${rejectSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: 1200 })
      .expect(201);
    await request(app)
      .post(`/api/verification/handover/${rejectSession}/reject`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .expect(200);

    const rows = await db
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.eventClass, "handover"),
          eq(notificationsTable.relatedEntityId, String(rejectSession)),
          eq(notificationsTable.targetUserId, opAId),
        ),
      );
    expect(rows.length).toBeGreaterThan(0);
  });

  test("a rejected handover can still be re-armed as pending", async () => {
    // Guards the branch split in the initiate path: handing to someone with NO row, or a
    // rejected one, must still create/re-arm a pending row. Only an existing ACCEPTED row
    // is left alone.
    const reArmSession = await seedSession();

    await request(app)
      .post(`/api/sessions/${reArmSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: 1200 })
      .expect(201);
    await request(app)
      .post(`/api/verification/handover/${reArmSession}/reject`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .expect(200);
    await request(app)
      .post(`/api/sessions/${reArmSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, notes: "retry", productionQty: 1200 })
      .expect(201);

    const [row] = await db
      .select({ status: changeoverOperatorsTable.status })
      .from(changeoverOperatorsTable)
      .where(
        and(
          eq(changeoverOperatorsTable.sessionId, reArmSession),
          eq(changeoverOperatorsTable.operatorId, opBId),
        ),
      );
    expect(row?.status).toBe("pending");
  });

  test("a still-pending handover does NOT release the sender", async () => {
    // Only an ACCEPTED handover transfers ownership; a pending one must leave the sender
    // blocked so two logins can't both consider a changeover theirs.
    const pendingSessionId = await seedSession();

    await request(app)
      .post(`/api/sessions/${pendingSessionId}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: 1200 })
      .expect(201);

    const blocking = await findBlockingSession(opAId);
    expect(blocking).not.toBeNull();

    // And the session is read-only for the giver from the moment they initiate — not only
    // once the recipient accepts. Asserted on the error CODE (not just the status) so an
    // unrelated 409 from the route's own status checks cannot pass this by accident.
    const write = await request(app)
      .post(`/api/sessions/${pendingSessionId}/submit-qa`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf);
    expect(write.status).toBe(409);
    expect(write.body.error).toBe("handover_read_only");

    // Read-only, not locked out: the giver can still open it, and is told why.
    const detail = await request(app)
      .get(`/api/sessions/${pendingSessionId}`)
      .set("Cookie", cookieA);
    expect(detail.status).not.toBe(403);
    expect(detail.body.handoverGivenAway?.status).toBe("pending");
    expect(detail.body.handoverGivenAway?.toName).toBe(OP_B_NAME);
  });

  test("read-only survives acceptance, and does not leak to sessions without a handover", async () => {
    // sessionId was handed over and accepted earlier in this file.
    const blocked = await request(app)
      .post(`/api/sessions/${sessionId}/submit-qa`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf);
    expect(blocked.status).toBe(409);
    expect(blocked.body.error).toBe("handover_read_only");

    const detail = await request(app).get(`/api/sessions/${sessionId}`).set("Cookie", cookieA);
    expect(detail.body.handoverGivenAway?.status).toBe("accepted");

    // rejectSessionId is A's own changeover with no handover on it — the guard must not fire.
    const control = await request(app)
      .post(`/api/sessions/${rejectSessionId}/submit-qa`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf);
    expect(control.body.error).not.toBe("handover_read_only");

    // The recipient writes freely.
    const recipient = await request(app)
      .post(`/api/sessions/${sessionId}/submit-qa`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf);
    expect(recipient.body.error).not.toBe("handover_read_only");
  });

  test("accepting twice → 404 (no pending row left)", async () => {
    const again = await request(app)
      .post(`/api/verification/handover/${sessionId}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      // A VALID body on purpose: this asserts there is no pending row left (404). Sending
      // nothing would now fail the supervisor/QA validation first and pass for the wrong reason.
      .send({ supervisorName: CONTINUATION_SUP, qaName: CONTINUATION_QA });
    expect(again.status).toBe(404);
  });

  test("B rejects a second handover → never gains access", async () => {
    await request(app)
      .post(`/api/sessions/${rejectSessionId}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, notes: "wrong person", productionQty: 1200 })
      .expect(201);

    const reject = await request(app)
      .post(`/api/verification/handover/${rejectSessionId}/reject`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf);
    expect(reject.status).toBe(200);

    // A rejected handover changes nothing: the session stays with A, so the operator of
    // record must still be A.
    const [record] = await db
      .select({ operatorName: sessionsTable.operatorName })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, rejectSessionId));
    expect(record?.operatorName).toBe(OP_A_NAME);

    const denied = await request(app).get(`/api/sessions/${rejectSessionId}`).set("Cookie", cookieB);
    expect(denied.status).toBe(403);

    const pending = await request(app)
      .get("/api/verification/handover/pending")
      .set("Cookie", cookieB);
    expect(pending.body.handovers.find((h: { sessionId: number }) => h.sessionId === rejectSessionId)).toBeUndefined();
  });

  test("a rejected handover can be re-armed: A hands over again → pending again", async () => {
    await request(app)
      .post(`/api/sessions/${rejectSessionId}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, notes: "retry", productionQty: 1200 })
      .expect(201);

    const pending = await request(app)
      .get("/api/verification/handover/pending")
      .set("Cookie", cookieB);
    expect(pending.body.handovers.find((h: { sessionId: number }) => h.sessionId === rejectSessionId))
      .toEqual(expect.objectContaining({ sessionId: rejectSessionId, notes: "retry", status: "pending" }));
  });

  test("a non-recipient cannot accept a handover addressed to someone else", async () => {
    const res = await request(app)
      .post(`/api/verification/handover/${rejectSessionId}/accept`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      // Valid body for the same reason as above — A is not a recipient, so the 404 must come
      // from there being no pending row for them, not from a missing field.
      .send({ supervisorName: CONTINUATION_SUP, qaName: CONTINUATION_QA });
    expect(res.status).toBe(404); // A has an 'accepted' creator row, not a pending one
  });

  test("a handover without a production quantity is refused", async () => {
    // The outgoing operator records what THEIR shift produced. Refused before the row is
    // written, so the changeover does not change hands with an unknown shift output.
    const guardSession = await seedSession();

    const missing = await request(app)
      .post(`/api/sessions/${guardSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId });
    expect(missing.status).toBe(400);
    expect(String(missing.body.error)).toMatch(/productionQty is required/i);

    // A blank string is "not answered", not zero — Number('') would otherwise let it through.
    const blank = await request(app)
      .post(`/api/sessions/${guardSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: "" });
    expect(blank.status).toBe(400);

    // Nothing was written by either refusal.
    const after = await request(app).get("/api/verification/handover/pending").set("Cookie", cookieB);
    expect(
      after.body.handovers.find((h: { sessionId: number }) => h.sessionId === guardSession),
    ).toBeUndefined();

    // An explicit 0 IS a valid answer — a shift that produced nothing is a real figure, and
    // it must be distinguishable from having skipped the question.
    const zero = await request(app)
      .post(`/api/sessions/${guardSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: 0 });
    expect(zero.status).toBe(201);
  });

  test("accepting without naming a supervisor and QA is refused", async () => {
    // Spec 4.5: a changeover cannot be continued without saying who it is being continued
    // under. Refused before the row is touched.
    const guardSession = await seedSession();
    await request(app)
      .post(`/api/sessions/${guardSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, productionQty: 500 })
      .expect(201);

    const missingBoth = await request(app)
      .post(`/api/verification/handover/${guardSession}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({});
    expect(missingBoth.status).toBe(400);

    const missingQa = await request(app)
      .post(`/api/verification/handover/${guardSession}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({ supervisorName: "Only A Supervisor" });
    expect(missingQa.status).toBe(400);
    expect(String(missingQa.body.error)).toMatch(/supervisorName and qaName/i);

    // Neither refusal consumed the pending row — it is still there to accept properly.
    const stillPending = await request(app)
      .get("/api/verification/handover/pending")
      .set("Cookie", cookieB);
    expect(
      stillPending.body.handovers.find((h: { sessionId: number }) => h.sessionId === guardSession),
    ).toBeDefined();

    const ok = await request(app)
      .post(`/api/verification/handover/${guardSession}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({ supervisorName: CONTINUATION_SUP, qaName: CONTINUATION_QA });
    expect(ok.status).toBe(200);
  });

  test("the report carries the shift segment once a changeover changes hands", async () => {
    // Spec 4.7: the report must name BOTH operators, what the outgoing shift produced, and the
    // supervisor/QA the incoming operator continued under.
    const reportSession = await seedSession();
    await request(app)
      .post(`/api/sessions/${reportSession}/handover`)
      .set("Cookie", cookieA)
      .set("X-Requested-With", csrf)
      .send({ toOperatorId: opBId, notes: "shift remark", productionQty: 1750 })
      .expect(201);
    await request(app)
      .post(`/api/verification/handover/${reportSession}/accept`)
      .set("Cookie", cookieB)
      .set("X-Requested-With", csrf)
      .send({ supervisorName: CONTINUATION_SUP, qaName: CONTINUATION_QA })
      .expect(200);

    const report = await request(app)
      .get(`/api/sessions/${reportSession}/report`)
      .set("Cookie", cookieB);
    expect(report.status).toBe(200);

    expect(Array.isArray(report.body.handovers)).toBe(true);
    expect(report.body.handovers).toHaveLength(1);
    expect(report.body.handovers[0]).toEqual(
      expect.objectContaining({
        fromOperatorName: OP_A_NAME,
        toOperatorName: OP_B_NAME,
        // The outgoing shift's OWN output, and its remark.
        productionQty: 1750,
        remarks: "shift remark",
        // The continuation pair, named by the INCOMING operator at accept.
        supervisorName: CONTINUATION_SUP,
        qaName: CONTINUATION_QA,
        status: "accepted",
      }),
    );
    // ...and the session-level pair is still the CREATION-time record, not overwritten.
    expect(report.body.session.supervisorName).toBe("SV1");
  });

  test("the report has no shift segments for a changeover that never changed hands", async () => {
    const loneSession = await seedSession();
    // seedSession inserts the creator's own changeover_operators row with role 'creator'. It must
    // NOT be reported as a handover — otherwise every changeover shows a phantom first segment.
    const report = await request(app)
      .get(`/api/sessions/${loneSession}/report`)
      .set("Cookie", cookieA);
    expect(report.status).toBe(200);
    expect(report.body.handovers).toEqual([]);
  });
});

test.skipIf(runIntegration)("handover round-trip requires DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
