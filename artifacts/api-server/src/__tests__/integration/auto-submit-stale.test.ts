import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The stale-session job: a changeover nobody has touched for six hours submits itself
// to QA, using the same transition the operator's END button uses.
//
// This is the counterpart to the loading interlock, not an unrelated tidy-up: the screen
// now refuses to close an unfinished changeover, so without this a session whose operator
// simply walked away would have no path forward at all.
//
// Imports the job function directly rather than the Express app — the pattern
// handover-reminder.test.ts uses — so no interval starts and no HTTP is involved. The job
// calls completeLoadingStage in-process, which is the point: it is the same code path.
//
// Every fixture timestamp is set with SQL (`now() - make_interval(...)`) rather than a JS
// Date. That is not tidiness — the whole reason the job computes its window DB-side is that
// a JS Date against a defaultNow() column is skewed by the local offset (5h30m here). A
// fixture that back-dated with a JS Date would misrepresent "5 hours ago" by that offset,
// and the 5-hour row would be submitted, failing the test for a reason that has nothing to
// do with the code under test.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";
// Belt and braces: this file never imports app.ts, so nothing schedules the job unless the
// test calls it. Stated here so a future edit that does import the app cannot make the
// assertions below race the startup run.
process.env.ADMIN_BACKGROUND_JOBS = "false";

let db: typeof import("@workspace/db")["db"];
let sql: typeof import("drizzle-orm")["sql"];
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let notificationsTable: typeof import("@workspace/db/schema")["notificationsTable"];
let auditLogsTable: typeof import("@workspace/db/schema")["auditLogsTable"];
let autoSubmitStaleSessions: () => Promise<void>;

const sessionIds: number[] = [];

describe.runIf(runIntegration)("a session idle for six hours submits itself to QA", () => {
  const stamp = Date.now();
  let staleId = 0;
  let freshId = 0;
  let recentlyScannedId = 0;
  let terminalId = 0;
  let justPastWindowId = 0;

  beforeAll(async () => {
    ({ db } = await import("@workspace/db"));
    ({ sql, eq, inArray } = await import("drizzle-orm"));
    ({ autoSubmitStaleSessions } = await import("../../services/admin-background-jobs"));

    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    notificationsTable = schema.notificationsTable;
    auditLogsTable = schema.auditLogsTable;

    // Free-scan (bomId null) throughout: the job keys purely on status and inactivity, and
    // leaving the BOM out keeps this file's fixtures to one table. BOM-related behaviour is
    // the loading-interlock test's subject, not this one's.
    const makeSession = async (panel: string, hoursOld: number, status = "active") => {
      const [row] = await db
        .insert(sessionsTable)
        .values({
          companyName: "AS Co",
          panelName: panel,
          supervisorName: "AS Supervisor",
          operatorName: "AS Operator",
          shiftName: "A",
          shiftDate: "2026-10-01",
          status,
          bomId: null,
        })
        .returning({ id: sessionsTable.id });
      sessionIds.push(row.id);
      await db.execute(
        sql`UPDATE sessions SET start_time = now() - make_interval(mins => ${Math.round(hoursOld * 60)}::int) WHERE id = ${row.id}`,
      );
      return row.id;
    };

    staleId = await makeSession(`AS-STALE-${stamp}`, 7);
    freshId = await makeSession(`AS-FRESH-${stamp}`, 5);
    recentlyScannedId = await makeSession(`AS-SCANNED-${stamp}`, 7);
    terminalId = await makeSession(`AS-TERMINAL-${stamp}`, 7, "completed");
    justPastWindowId = await makeSession(`AS-EDGE-${stamp}`, 6.5);

    // The case a naive `start_time < now() - 6h` gets wrong, and the reason the signal is
    // composed: started 7 hours ago but actively scanned an hour ago, so it is not abandoned.
    await db.insert(scanRecordsTable).values({
      sessionId: recentlyScannedId,
      feederNumber: "F1",
      status: "ok",
    });
    await db.execute(
      sql`UPDATE scan_records SET scanned_at = now() - make_interval(mins => 60::int) WHERE session_id = ${recentlyScannedId}`,
    );

    await autoSubmitStaleSessions();
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(notificationsTable).where(
        inArray(notificationsTable.relatedEntityId, sessionIds.map(String)),
      );
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    await db
      .delete(auditLogsTable)
      .where(inArray(auditLogsTable.entityId, sessionIds.map(String)));
  });

  const statusOf = async (id: number) => {
    const [row] = await db
      .select({ status: sessionsTable.status })
      .from(sessionsTable)
      .where(eq(sessionsTable.id, id));
    return row?.status;
  };

  // auditLog is deliberately fire-and-forget: it chains the insert onto a module-level
  // promise and returns WITHOUT awaiting it, so that "audit logging must not break the
  // request path". The row therefore lands shortly after autoSubmitStaleSessions()
  // resolves, and asserting immediately races it — which is precisely how this test
  // passed on its own and failed when run alongside another file under load. Poll
  // briefly rather than pretending the write is synchronous.
  const auditRowsFor = async (id: number, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const rows = await db
        .select({ action: auditLogsTable.action })
        .from(auditLogsTable)
        .where(eq(auditLogsTable.entityId, String(id)));
      if (rows.length > 0 || Date.now() > deadline) return rows;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  };

  test("an idle session leaves `active`, for one of the two QA states", async () => {
    const status = await statusOf(staleId);

    // pending_qa when the loading QA gate is on, qa_confirmed when it is off — this test
    // does not care which, because the job calls completeLoadingStage and inherits that
    // decision rather than making its own.
    expect(status).toBe("pending_qa");
  });

  test("five hours idle is not enough", async () => {
    expect(await statusOf(freshId)).toBe("active");
  });

  test("a session started 7h ago but scanned an hour ago is NOT abandoned", async () => {
    // The assertion that fails if the window is ever changed to compare against start_time
    // alone. Being promoted to QA mid-work would be a data-integrity fault, not a tidy-up.
    expect(await statusOf(recentlyScannedId)).toBe("active");
  });

  test("a terminal session is never touched", async () => {
    expect(await statusOf(terminalId)).toBe("completed");
  });

  test("just past the window counts as stale", async () => {
    expect(await statusOf(justPastWindowId)).not.toBe("active");
  });

  test("the submission is recorded as automatic", async () => {
    // auditLogger puts the event name in `action` and the bare session id in `entityId`
    // (entityType is the constant "security_event") — not `session:<id>`.
    const rows = await auditRowsFor(staleId);

    expect(rows.some((r) => r.action === "SESSION_AUTO_SUBMITTED_STALE")).toBe(true);
  });

  test("a real submission notification is queued to QA when the gate requires it", async () => {
    const rows = await db
      .select({ id: notificationsTable.id })
      .from(notificationsTable)
      .where(eq(notificationsTable.relatedEntityId, String(staleId)));

    // Deterministic in both directions: the QA request is queued exactly when the session
    // landed in pending_qa, and never when completeLoadingStage auto-confirmed the load
    // (nothing is queued then, so there is nobody to warn).
    const status = await statusOf(staleId);
    expect(rows.length).toBe(status === "pending_qa" ? 1 : 0);
  });

  test("the job is idempotent — a second run submits nothing already moved", async () => {
    await autoSubmitStaleSessions();

    const rows = await auditRowsFor(staleId);

    // Still exactly one: the session is no longer `active`, so the candidate query skips it.
    expect(rows.filter((r) => r.action === "SESSION_AUTO_SUBMITTED_STALE").length).toBe(1);
  });
});

test.skipIf(runIntegration)("auto-submit tests require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
