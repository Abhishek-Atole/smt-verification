import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Phase 1.4 — an auto-submitted changeover must be identifiable as one, and as incomplete, on the
// QA board and in the report.
//
// WHY THIS EXISTS. The stale-session job promotes an abandoned changeover to QA using the SAME
// transition the operator's END button uses — deliberately, so the two are behaviourally identical
// downstream. That identity was also the problem: nothing on the session said a human had not done
// it, and nothing said how much was missing when it went. QA saw a normal pending changeover.
//
// The mark rides the same conditional UPDATE as the status change, so a session cannot be promoted
// without it, and a promotion that loses the race writes neither.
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
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let autoSubmitStaleSessions: typeof import("../../services/admin-background-jobs")["autoSubmitStaleSessions"];
let completeLoadingStage: typeof import("../../routes/sessions")["completeLoadingStage"];

let qaCookie = "";
let qaId = "";
const bomIds: number[] = [];
const sessionIds: number[] = [];

describe.runIf(runIntegration)("auto-submitted changeovers are marked, and visible", () => {
  const stamp = Date.now();

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray, sql } = await import("drizzle-orm"));
    const schema = await import("@workspace/db/schema");
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    usersTable = schema.usersTable;
    ({ signAccessToken } = await import("../../lib/authTokens"));
    ({ autoSubmitStaleSessions } = await import("../../services/admin-background-jobs"));
    ({ completeLoadingStage } = await import("../../routes/sessions"));

    app.set("trust proxy", 1);

    qaId = randomUUID();
    await db.insert(usersTable).values({ id: qaId, name: "AS QA", role: "qa", employee_id: `as-qa-${stamp}` });
    qaCookie = `smt_token=${signAccessToken({
      userId: qaId,
      username: `as-qa-${stamp}`,
      name: "AS QA",
      role: "qa",
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) {
      await db.delete(bomItemsTable).where(inArray(bomItemsTable.bomId, bomIds));
      await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    }
    if (qaId) await db.delete(usersTable).where(eq(usersTable.id, qaId));
  });

  /** A BOM with `count` feeders, all of them awaiting a scan. */
  async function newBom(count: number): Promise<number> {
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `as-bom-${stamp}-${count}-${bomIds.length}` })
      .returning({ id: bomsTable.id });
    bomIds.push(bom.id);
    await db.insert(bomItemsTable).values(
      Array.from({ length: count }, (_, i) => ({
        bomId: bom.id,
        feederNumber: `AS-${i + 1}`,
        srNo: String(i + 1),
        internalPartNumber: `AS-IPN-${i + 1}`,
        mpn1: `AS-MPN-${i + 1}`,
        requiredQty: "1",
        quantity: 1,
      })) as never
    );
    return bom.id;
  }

  /**
   * An `active` session, backdated past the 5h idle window so the job will select it.
   * `scannedCount` of its feeders have a scan — the rest are the "missing" ones.
   */
  async function staleSession(bomId: number, scannedCount: number): Promise<number> {
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status: "active",
        companyName: "AutoSubmit Co",
        panelName: "AS-Panel",
        supervisorName: "AS Sup",
        operatorName: "AS Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
        // Well past AUTO_SUBMIT_IDLE_MS (5h), in the clock domain the API writes (UTC wall
        // clock) — the job's cutoff is `(now() AT TIME ZONE 'UTC')`.
        startTime: sql`(now() AT TIME ZONE 'UTC') - interval '8 hours'` as never,
      })
      .returning({ id: sessionsTable.id });

    sessionIds.push(session.id);

    for (let i = 1; i <= scannedCount; i += 1) {
      await db.insert(scanRecordsTable).values({
        sessionId: session.id,
        feederNumber: `AS-${i}`,
        status: "ok",
        // Backdated alongside start_time: the job takes GREATEST(start_time, max(scanned_at)), so a
        // scan stamped "now" would make the session look busy and it would never be selected.
        scannedAt: sql`(now() AT TIME ZONE 'UTC') - interval '8 hours'` as never,
      } as never);
    }

    return session.id;
  }

  async function sessionRow(id: number) {
    const [row] = await db.select().from(sessionsTable).where(eq(sessionsTable.id, id));
    return row;
  }

  test("a stale session is promoted, marked, and carries the frozen missing count", async () => {
    const bomId = await newBom(4);
    const sessionId = await staleSession(bomId, 2); // 4 feeders, 2 scanned -> 2 missing

    await autoSubmitStaleSessions();

    const row = await sessionRow(sessionId);
    expect(row.status).toBe("pending_qa");
    expect(row.autoSubmittedAt).not.toBeNull();
    expect(row.autoSubmittedMissingCount).toBe(2);
  });

  test("31 minutes of inactivity is not four hours — the UTC/local cutoff regression", async () => {
    const bomId = await newBom(1);
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status: "active",
        companyName: "AutoSubmit Co",
        panelName: "AS-31MIN",
        supervisorName: "AS Sup",
        operatorName: "AS Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
        // Stored the way the API stores it: UTC wall clock. Under the old local-domain cutoff
        // (with the window then 6h) this landed just past the window after ~31 real minutes.
        startTime: sql`(now() AT TIME ZONE 'UTC') - interval '31 minutes'` as never,
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(session.id);

    await autoSubmitStaleSessions();

    expect((await sessionRow(session.id)).status).toBe("active");
  });

  test("zero verified feeders is closed as incomplete, not sent to QA", async () => {
    const bomId = await newBom(2);
    const sessionId = await staleSession(bomId, 0); // 0 of 2 verified

    await autoSubmitStaleSessions();

    const row = await sessionRow(sessionId);
    expect(row.status).toBe("incomplete");
    expect(row.endTime).not.toBeNull();
    expect(row.autoSubmittedAt).not.toBeNull();
    expect(row.autoSubmittedMissingCount).toBe(2);
    // The BOM is frozen at close, so the report keeps naming the feeders that were missing.
    expect(row.bomSnapshot).toHaveLength(2);

    const board = await request(app)
      .get("/api/verification/qa-queue")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(board.status).toBe(200);
    expect(board.body.data.some((r: any) => Number(r.id) === sessionId)).toBe(false);
  });

  test("a legacy pending_qa session can be marked incomplete, and the end time is the submit time", async () => {
    const bomId = await newBom(2);
    const sessionId = await staleSession(bomId, 1); // 1 of 2 -> forced pending_qa
    await autoSubmitStaleSessions();

    const pending = await sessionRow(sessionId);
    expect(pending.status).toBe("pending_qa");
    expect(pending.autoSubmittedAt).not.toBeNull();

    const res = await request(app)
      .post(`/api/verification/sessions/${sessionId}/mark-incomplete`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(res.status).toBe(200);

    const closed = await sessionRow(sessionId);
    expect(closed.status).toBe("incomplete");
    // The row is a historical record: QA closing it today must not pretend the load ran today.
    expect(new Date(closed.endTime as Date).getTime()).toBe(
      new Date(pending.autoSubmittedAt as Date).getTime(),
    );
    expect(closed.bomSnapshot).toHaveLength(2);

    // A second call is refused: incomplete is terminal, not a status QA can toggle.
    const again = await request(app)
      .post(`/api/verification/sessions/${sessionId}/mark-incomplete`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(again.status).toBe(409);
  });

  test("with the loading gate OFF, partial goes to QA and fully verified auto-confirms", async () => {
    const { getQaRequired, setQaRequired } = await import("../../routes/verification-settings");
    const before = await getQaRequired("loadingQaRequired");
    await setQaRequired("loadingQaRequired", false, "auto-submit-marking test");

    try {
      const partialBomId = await newBom(2);
      const partialId = await staleSession(partialBomId, 1); // 1 of 2 -> partial
      const fullBomId = await newBom(2);
      const fullId = await staleSession(fullBomId, 2); // 2 of 2 -> complete

      await autoSubmitStaleSessions();

      const partial = await sessionRow(partialId);
      expect(partial.status).toBe("pending_qa");
      expect(partial.loadingQaRequired).toBe(true);
      expect(partial.autoSubmittedMissingCount).toBe(1);

      const full = await sessionRow(fullId);
      expect(full.status).toBe("qa_confirmed");
      expect(full.loadingQaMode).toBe("auto");
      expect(full.autoSubmittedMissingCount).toBe(0);
    } finally {
      // The gate is global config and other suites read it; put it back exactly as found.
      await setQaRequired("loadingQaRequired", before, "auto-submit-marking test");
    }
  });

  test("a rejected feeder does not count as verified", async () => {
    const bomId = await newBom(1);
    const sessionId = await staleSession(bomId, 0);
    // A scan exists, but it failed validation. The old countMissingFeeders counted ANY scan, so
    // this session looked complete and skipped the incomplete branch.
    await db.insert(scanRecordsTable).values({
      sessionId,
      feederNumber: "AS-1",
      status: "reject",
      scannedAt: sql`(now() AT TIME ZONE 'UTC') - interval '8 hours'` as never,
    } as never);

    await autoSubmitStaleSessions();

    const row = await sessionRow(sessionId);
    expect(row.status).toBe("incomplete");
    expect(row.autoSubmittedMissingCount).toBe(1);
  });

  test("it appears flagged on the QA board, and the board can filter to it", async () => {
    const bomId = await newBom(3);
    const sessionId = await staleSession(bomId, 1); // 2 missing

    await autoSubmitStaleSessions();

    const board = await request(app)
      .get("/api/verification/qa-queue")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(board.status).toBe(200);

    const row = board.body.data.find((r: any) => Number(r.id) === sessionId);
    expect(row?.autoSubmitted?.missingCount).toBe(2);
    expect(row?.autoSubmitted?.at).toBeTruthy();
    // The badge text is the SERVER's wording, so the client never holds a second copy of it.
    expect(row?.autoSubmitted?.label).toBe(
      "Auto-submitted, incomplete: 2 feeders missing at submit time"
    );

    const filtered = await request(app)
      .get("/api/verification/qa-queue?autoSubmitted=true")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(filtered.status).toBe(200);
    // Every row on the filtered board is an auto-submission, and ours is among them.
    expect(filtered.body.data.every((r: any) => r.autoSubmitted !== null)).toBe(true);
    expect(filtered.body.data.some((r: any) => Number(r.id) === sessionId)).toBe(true);
  });

  test("a normally-submitted session carries no mark and no badge", async () => {
    const bomId = await newBom(2);
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status: "active",
        companyName: "AutoSubmit Co",
        panelName: "AS-Panel",
        supervisorName: "AS Sup",
        operatorName: "AS Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(session.id);

    // The operator's own transition — no autoSubmit argument.
    const result = await completeLoadingStage(session.id, { panelName: "AS-Panel" }, undefined, undefined);
    expect(result).not.toBeNull();

    const row = await sessionRow(session.id);
    expect(row.autoSubmittedAt).toBeNull();
    expect(row.autoSubmittedMissingCount).toBeNull();

    const board = await request(app)
      .get("/api/verification/qa-queue")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    const boardRow = board.body.data.find((r: any) => Number(r.id) === session.id);
    expect(boardRow).toBeDefined();
    expect(boardRow.autoSubmitted).toBeNull();
  });

  test("a session that moved on first is not marked — the null-return path writes nothing", async () => {
    // The race the conditional UPDATE closes: by the time the promotion runs, the session is no
    // longer `active`. Nothing is written, so the mark must not appear either — a promotion that
    // did not happen must not be recorded as one.
    const bomId = await newBom(2);
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status: "active",
        companyName: "AutoSubmit Co",
        panelName: "AS-Panel",
        supervisorName: "AS Sup",
        operatorName: "AS Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(session.id);

    await db.update(sessionsTable).set({ status: "completed" }).where(eq(sessionsTable.id, session.id));

    const result = await completeLoadingStage(
      session.id,
      { panelName: "AS-Panel" },
      undefined,
      undefined,
      { missingCount: 2 }
    );

    expect(result).toBeNull();

    const row = await sessionRow(session.id);
    expect(row.status).toBe("completed");
    expect(row.autoSubmittedAt).toBeNull();
    expect(row.autoSubmittedMissingCount).toBeNull();
  });

  test("the report carries both fields and the one shared sentence for a flagged session", async () => {
    const bomId = await newBom(4);
    const sessionId = await staleSession(bomId, 2); // 2 missing

    await autoSubmitStaleSessions();

    const res = await request(app)
      .get(`/api/sessions/${sessionId}/report`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");

    expect(res.status).toBe(200);
    // Fields on the payload...
    expect(res.body.session.autoSubmittedAt).toBeTruthy();
    expect(res.body.session.autoSubmittedMissingCount).toBe(2);
    // ...and the rendered line, worded ONCE by the server so PDF, xlsx and the badge cannot drift.
    expect(res.body.summary.autoSubmitNote).toBe(
      "Auto-submitted, incomplete: 2 feeders missing at submit time"
    );
  });

  test("the report carries nothing for a session a human submitted", async () => {
    const bomId = await newBom(2);
    const [session] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        status: "active",
        companyName: "AutoSubmit Co",
        panelName: "AS-Panel",
        supervisorName: "AS Sup",
        operatorName: "AS Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(session.id);

    await completeLoadingStage(session.id, { panelName: "AS-Panel" }, undefined, undefined);

    const res = await request(app)
      .get(`/api/sessions/${session.id}/report`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");

    expect(res.status).toBe(200);
    expect(res.body.session.autoSubmittedAt).toBeNull();
    expect(res.body.session.autoSubmittedMissingCount).toBeNull();
    // Null, not a zero-count sentence — "incomplete: 0 missing" would be a lie.
    expect(res.body.summary.autoSubmitNote).toBeNull();
  });

  test("the session detail payload flags it, and is null for a session with no mark", async () => {
    const bomId = await newBom(3);
    const sessionId = await staleSession(bomId, 1); // 2 missing

    await autoSubmitStaleSessions();

    const flagged = await request(app)
      .get(`/api/verification/qa-queue/${sessionId}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(flagged.status).toBe(200);
    expect(flagged.body.autoSubmitted?.missingCount).toBe(2);
    expect(flagged.body.autoSubmitted?.label).toBe(
      "Auto-submitted, incomplete: 2 feeders missing at submit time"
    );

    // An unflagged session: null, so the UI renders nothing at all for it.
    const plainBomId = await newBom(1);
    const [plain] = await db
      .insert(sessionsTable)
      .values({
        bomId: plainBomId,
        status: "active",
        companyName: "AutoSubmit Co",
        panelName: "AS-Panel",
        supervisorName: "AS Sup",
        operatorName: "AS Op",
        shiftName: "A",
        shiftDate: "2026-10-12",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(plain.id);
    await completeLoadingStage(plain.id, { panelName: "AS-Panel" }, undefined, undefined);

    const unflagged = await request(app)
      .get(`/api/verification/qa-queue/${plain.id}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(unflagged.status).toBe(200);
    expect(unflagged.body.autoSubmitted).toBeNull();
  });

  test("the PDF and xlsx render for a flagged session, and its note reaches the renderer", async () => {
    // A smoke test on purpose: PDFKit compresses its text streams, so asserting on the bytes would
    // be asserting on an implementation detail. What is worth pinning is that the flagged session
    // still renders both exports — the note is drawn from `summary.autoSubmitNote`, which the report
    // test above already pins to the exact sentence.
    const bomId = await newBom(2);
    const sessionId = await staleSession(bomId, 0); // both missing

    await autoSubmitStaleSessions();

    const pdf = await request(app)
      .get(`/api/sessions/${sessionId}/report/pdf`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(pdf.status).toBe(200);
    expect(pdf.body.length).toBeGreaterThan(500);

    const xlsx = await request(app)
      .get(`/api/sessions/${sessionId}/report/xlsx`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(xlsx.status).toBe(200);

    // And the note the renderer depends on is present on the payload it reads.
    const payload = await request(app)
      .get(`/api/sessions/${sessionId}/report`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(payload.body.summary.autoSubmitNote).toBe(
      "Auto-submitted, incomplete: 2 feeders missing at submit time"
    );
  });

  test("finding A — the autoSubmitted filter paginates over the WHOLE filtered set", async () => {
    // The queue total is global. Five earlier tests in this file leave their own
    // flagged `pending_qa` rows behind (afterAll cleans them), so without this the
    // expected total is 3 + 5. Drop only THIS file's rows — never another file's.
    await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
    await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    sessionIds.length = 0;

    // Three flagged and three unflagged QA-visible sessions. With a limit of 2 the flagged set needs
    // two pages; filtering after the SQL slice used to make page 2 unreachable and report the total
    // as the size of one page.
    const bomId = await newBom(1);
    const flagged: number[] = [];
    for (let i = 0; i < 3; i += 1) {
      const [row] = await db
        .insert(sessionsTable)
        .values({
          bomId,
          status: "pending_qa",
          companyName: "AutoSubmit Co",
          panelName: `PAGED-A${i}`,
          supervisorName: "AS Sup",
          operatorName: "AS Op",
          shiftName: "A",
          shiftDate: "2026-10-12",
          autoSubmittedAt: new Date(),
          autoSubmittedMissingCount: 2,
        } as never)
        .returning({ id: sessionsTable.id });
      sessionIds.push(row.id);
      flagged.push(row.id);
    }
    for (let i = 0; i < 3; i += 1) {
      const [row] = await db
        .insert(sessionsTable)
        .values({
          bomId,
          status: "pending_qa",
          companyName: "AutoSubmit Co",
          panelName: `PAGED-N${i}`,
          supervisorName: "AS Sup",
          operatorName: "AS Op",
          shiftName: "A",
          shiftDate: "2026-10-12",
        } as never)
        .returning({ id: sessionsTable.id });
      sessionIds.push(row.id);
    }

    const page1 = await request(app)
      .get("/api/verification/qa-queue?autoSubmitted=true&limit=2&page=1")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(page1.status).toBe(200);
    expect(page1.body.data).toHaveLength(2);
    // The TOTAL is the whole filtered set, not the page.
    expect(page1.body.total).toBe(3);
    expect(page1.body.pages).toBe(2);

    const page2 = await request(app)
      .get("/api/verification/qa-queue?autoSubmitted=true&limit=2&page=2")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", "XMLHttpRequest");
    expect(page2.status).toBe(200);
    expect(page2.body.data).toHaveLength(1);

    // Both pages together are exactly the flagged rows, with no unflagged row leaking in.
    const ids = [...page1.body.data, ...page2.body.data].map((r: { id: number | string }) => Number(r.id));
    expect(ids.sort()).toEqual([...flagged].sort());
  });

  test("the missing count is a frozen historical fact, not a live figure", async () => {
    const bomId = await newBom(3);
    const sessionId = await staleSession(bomId, 0); // all 3 missing

    await autoSubmitStaleSessions();
    expect((await sessionRow(sessionId)).autoSubmittedMissingCount).toBe(3);

    // QA then scans the remaining feeders, working the queue. A live count would now read 0 and the
    // badge would claim a clean submission — which is exactly why it is frozen.
    for (const feeder of ["AS-1", "AS-2", "AS-3"]) {
      await db.insert(scanRecordsTable).values({
        sessionId: sessionId,
        feederNumber: feeder,
        status: "ok",
      } as never);
    }

    expect((await sessionRow(sessionId)).autoSubmittedMissingCount).toBe(3);
  });
});
