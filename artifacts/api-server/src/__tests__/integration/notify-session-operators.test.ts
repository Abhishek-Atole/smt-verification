import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// QA results must reach the operator who ran the changeover, and nobody else.
//
// The bug: those notifications were sent with `targetRole: "operator"` and no
// `targetUserId`, and `visibilityFilter` (routes/notifications.ts) ORs
// `eq(targetRole, role)` — so one operator's rejection was shown to every
// operator on the floor.
//
// The fallback matters as much as the narrowing: 5 of 46 sessions in dev have no
// accepted owner at all (they predate the ownership table). Targeting only owners
// would notify nobody for those, which is worse than the broadcast it replaced.
//
// Needs real rows, so it is gated on DATABASE_URL_TEST like the other integration files.

const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let changeoverOperatorsTable: typeof import("@workspace/db/schema")["changeoverOperatorsTable"];
let notificationsTable: typeof import("@workspace/db/schema")["notificationsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let notifySessionOperators: typeof import("../../lib/notify")["notifySessionOperators"];

const ownerId = randomUUID();
const secondOwnerId = randomUUID();
const sessionIds: number[] = [];
const marker = `nt-${Date.now()}`;

async function makeSession(panel: string): Promise<number> {
  const [row] = await db
    .insert(sessionsTable)
    .values({
      companyName: "NT Co",
      panelName: panel,
      supervisorName: "NT Supervisor",
      operatorName: "NT Operator",
      shiftName: "A",
      shiftDate: "2026-10-02",
      status: "qa_confirmed",
    })
    .returning({ id: sessionsTable.id });
  sessionIds.push(row.id);
  return row.id;
}

/** Rows this test created, identified by the marker in relatedEntityId. */
async function rowsFor(sessionId: number) {
  const rows = await db
    .select({
      targetRole: notificationsTable.targetRole,
      targetUserId: notificationsTable.targetUserId,
      relatedEntityId: notificationsTable.relatedEntityId,
    })
    .from(notificationsTable)
    .where(eq(notificationsTable.relatedEntityId, `${marker}:${sessionId}`));
  return rows;
}

describe.runIf(runIntegration)("QA results are addressed to the session's operators", () => {
  let ownedSessionId = 0;
  let handedOverSessionId = 0;
  let unownedSessionId = 0;

  beforeAll(async () => {
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ notifySessionOperators } = await import("../../lib/notify"));

    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    changeoverOperatorsTable = schema.changeoverOperatorsTable;
    notificationsTable = schema.notificationsTable;
    usersTable = schema.usersTable;

    await db.insert(usersTable).values([
      { id: ownerId, name: "NT Owner", role: "operator", employee_id: `NT-1-${marker}` },
      { id: secondOwnerId, name: "NT Second", role: "operator", employee_id: `NT-2-${marker}` },
    ]);

    ownedSessionId = await makeSession(`${marker}-OWNED`);
    handedOverSessionId = await makeSession(`${marker}-HANDED`);
    unownedSessionId = await makeSession(`${marker}-UNOWNED`);

    await db.insert(changeoverOperatorsTable).values([
      { sessionId: ownedSessionId, operatorId: ownerId, status: "accepted" },
      // A handover: two people ran this one, so both should hear about it.
      { sessionId: handedOverSessionId, operatorId: ownerId, status: "accepted" },
      { sessionId: handedOverSessionId, operatorId: secondOwnerId, status: "accepted" },
      // A pending row must not grant notification.
      { sessionId: unownedSessionId, operatorId: secondOwnerId, status: "pending" },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    await db
      .delete(notificationsTable)
      .where(inArray(notificationsTable.relatedEntityId, sessionIds.map((id) => `${marker}:${id}`)));
    if (sessionIds.length > 0) {
      await db.delete(changeoverOperatorsTable).where(inArray(changeoverOperatorsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    await db.delete(usersTable).where(inArray(usersTable.id, [ownerId, secondOwnerId]));
  });

  test("a single-owner session notifies that operator by id, not by role", async () => {
    await notifySessionOperators(ownedSessionId, {
      type: "success",
      message: "QA verified",
      eventClass: "qa_result",
      relatedEntityId: `${marker}:${ownedSessionId}`,
    });

    const rows = await rowsFor(ownedSessionId);
    expect(rows).toHaveLength(1);
    expect(rows[0].targetUserId).toBe(ownerId);
    // No role broadcast — that is the whole point.
    expect(rows[0].targetRole).toBeNull();
  });

  test("a handed-over session notifies BOTH operators", async () => {
    await notifySessionOperators(handedOverSessionId, {
      type: "success",
      message: "QA verified",
      eventClass: "qa_result",
      relatedEntityId: `${marker}:${handedOverSessionId}`,
    });

    const rows = await rowsFor(handedOverSessionId);
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.targetUserId))).toEqual(new Set([ownerId, secondOwnerId]));
    expect(rows.every((r) => r.targetRole === null)).toBe(true);
  });

  test("a session with NO accepted owner still notifies someone (fallback)", async () => {
    await notifySessionOperators(unownedSessionId, {
      type: "success",
      message: "QA verified",
      eventClass: "qa_result",
      relatedEntityId: `${marker}:${unownedSessionId}`,
    });

    const rows = await rowsFor(unownedSessionId);
    // The pending row must not count as ownership, so this takes the fallback
    // rather than notifying the pending operator.
    expect(rows).toHaveLength(1);
    expect(rows[0].targetUserId).toBeNull();
    expect(rows[0].targetRole).toBe("operator");
  });
});

test.skipIf(runIntegration)("notification targeting tests require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
