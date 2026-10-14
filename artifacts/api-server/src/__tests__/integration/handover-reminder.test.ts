import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, inArray, sql } from "drizzle-orm";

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

// A handover parks a changeover until one specific person acts, and that person is on a
// different screen from whoever sent it — so it gets a reminder. Exercised directly rather
// than waiting ten minutes for the interval to tick.
describe.runIf(runIntegration)("handover reminders", () => {
  let db: any;
  let bomsTable: any;
  let sessionsTable: any;
  let usersTable: any;
  let changeoverOperatorsTable: any;
  let notificationsTable: any;
  let remindPendingHandovers: () => Promise<void>;

  const giverId = randomUUID();
  const recipientId = randomUUID();
  const createdBomIds: number[] = [];
  const createdSessionIds: number[] = [];

  async function seedPendingHandover(sessionStatus: string, minutesAgo: number): Promise<number> {
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `hr-bom-${stamp}` })
      .returning({ id: bomsTable.id });
    createdBomIds.push(bom.id);

    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId: bom.id,
        companyName: "HR Co",
        panelName: `hr-panel-${stamp}`,
        supervisorName: "HR Supervisor",
        operatorName: "HR Giver",
        shiftName: "A",
        shiftDate: "2026-01-01",
        verificationMode: "AUTO",
        status: sessionStatus,
      })
      .returning({ id: sessionsTable.id });
    createdSessionIds.push(session.id);

    const [row] = await db
      .insert(changeoverOperatorsTable)
      .values({
        sessionId: session.id,
        operatorId: recipientId,
        fromOperatorId: giverId,
        role: "handover",
        status: "pending",
      })
      .returning({ id: changeoverOperatorsTable.id });

    // addedAt defaults to the column's defaultNow() — Postgres LOCAL wall-clock. Set it in
    // that same domain, because a JS Date parameter is sent as UTC: writing one here and
    // comparing against now() in the job are what skewed the real window by 5h30m and made
    // the reminder never fire. Test fixtures must age rows the way production does.
    await db
      .update(changeoverOperatorsTable)
      .set({ addedAt: sql`now() - make_interval(mins => ${minutesAgo}::int)` })
      .where(eq(changeoverOperatorsTable.id, row.id));

    return session.id;
  }

  async function remindersFor(sessionId: number): Promise<number> {
    const rows = await db
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(
        and(
          eq(notificationsTable.eventClass, "handover"),
          eq(notificationsTable.relatedEntityId, String(sessionId)),
          eq(notificationsTable.targetUserId, recipientId),
        ),
      );
    return rows.length;
  }

  beforeAll(async () => {
    db = (await import("@workspace/db")).db;

    const schema: any = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    sessionsTable = schema.sessionsTable;
    usersTable = schema.usersTable;
    changeoverOperatorsTable = schema.changeoverOperatorsTable;
    notificationsTable = schema.notificationsTable;

    ({ remindPendingHandovers } = await import("../../services/admin-background-jobs"));

    const stamp = Date.now();
    await db.insert(usersTable).values([
      { id: giverId, name: "HR Giver", role: "operator", employee_id: `HR-G-${stamp}` },
      { id: recipientId, name: "HR Recipient", role: "operator", employee_id: `HR-R-${stamp}` },
    ]);
  });

  afterAll(async () => {
    if (!db) return;
    if (createdSessionIds.length > 0) {
      await db
        .delete(notificationsTable)
        .where(inArray(notificationsTable.relatedEntityId, createdSessionIds.map(String)));
      await db.delete(changeoverOperatorsTable).where(inArray(changeoverOperatorsTable.sessionId, createdSessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, createdSessionIds));
    }
    if (createdBomIds.length > 0) {
      await db.delete(bomsTable).where(inArray(bomsTable.id, createdBomIds));
    }
    await db.delete(usersTable).where(inArray(usersTable.id, [giverId, recipientId]));
  });

  test("reminds the recipient on a mid-splicing changeover", async () => {
    // The regression this guards: the job first matched only sessions with status
    // 'active', but a handover can be initiated in any non-terminal status — so one
    // started during active_splicing, the longest-running phase, got no reminder at all.
    const sessionId = await seedPendingHandover("active_splicing", 15);
    expect(await remindersFor(sessionId)).toBe(0);

    await remindPendingHandovers();

    expect(await remindersFor(sessionId)).toBe(1);
  });

  test("does not remind a handover that was just initiated", async () => {
    const sessionId = await seedPendingHandover("active", 0);
    await remindPendingHandovers();
    expect(await remindersFor(sessionId)).toBe(0);
  });

  test("does not remind a closed changeover", async () => {
    const sessionId = await seedPendingHandover("completed", 15);
    await remindPendingHandovers();
    expect(await remindersFor(sessionId)).toBe(0);
  });

  test("stops reminding once the handover is no longer pending", async () => {
    const sessionId = await seedPendingHandover("active", 15);
    await db
      .update(changeoverOperatorsTable)
      .set({ status: "accepted" })
      .where(eq(changeoverOperatorsTable.sessionId, sessionId));

    await remindPendingHandovers();

    expect(await remindersFor(sessionId)).toBe(0);
  });
});
