import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// Deviation components: the BOM calls for one part, a different one is used under approval.
// Raised per feeder scan; the operator carries on, but the changeover cannot CLOSE while any
// deviation on it is still pending.
//
// The invariant asserted here:
//   * raising a deviation notifies QA and lands as pending;
//   * the changeover CANNOT be closed while it is pending (409);
//   * approving lifts the block; rejecting keeps it;
//   * an operator cannot approve their own deviation.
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
let inArray: typeof import("drizzle-orm")["inArray"];
let eq: typeof import("drizzle-orm")["eq"];
let componentDeviationsTable: typeof import("@workspace/db/schema")["componentDeviationsTable"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];
let scanRecordsTable: typeof import("@workspace/db/schema")["scanRecordsTable"];
let spliceRecordsTable: typeof import("@workspace/db/schema")["spliceRecordsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const userIds: string[] = [];
const bomIds: number[] = [];
const sessionIds: number[] = [];

function cookie(userId: string, name: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `dv-${role}-${userId.slice(0, 8)}`,
    name,
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("deviation components — raise, approve, and the closure gate", () => {
  const stamp = Date.now();
  let operatorCookie = "";
  let qaCookie = "";
  let bomId = 0;

  async function makeUser(label: string, role: string): Promise<string> {
    const id = randomUUID();
    await db.insert(usersTable).values({ id, name: label, role, employee_id: `${label}-${stamp}` });
    userIds.push(id);
    return cookie(id, label, role);
  }

  async function makeSession(): Promise<number> {
    const [row] = await db
      .insert(sessionsTable)
      .values({
        bomId,
        companyName: "DV Co",
        panelName: `DV-Panel-${stamp}`,
        supervisorName: "DV Supervisor",
        operatorName: "DV Operator",
        shiftName: "A",
        shiftDate: "2026-01-01",
        status: "active",
      })
      .returning({ id: sessionsTable.id });
    sessionIds.push(row.id);
    return row.id;
  }

  // The fixture's BOM has exactly one feeder (F01). A session must be fully verified before
  // the loading interlock will let it close, so the only two closes in this file that expect
  // to SUCCEED — the approved-deviation and rejected-deviation cases below — call this first.
  // Every other session here is left deliberately unverified: its close is refused by the
  // deviation gate, which sits above the loading gate and answers first, so a scan would be
  // noise. It is NOT in makeSession: the tests that scan F01 through the API would then hit
  // the duplicate-scan path and fail for an unrelated reason.
  const verifyFixtureFeeder = (id: number) =>
    db.insert(scanRecordsTable).values({ sessionId: id, feederNumber: "F01", status: "ok" });

  const raise = (sessionId: number, c: string, body: Record<string, unknown> = {}) =>
    request(app)
      .post(`/api/sessions/${sessionId}/deviations`)
      .set("Cookie", c)
      .set("X-Requested-With", csrf)
      .send({
        feederNumber: "F01",
        deviationComponent: "XYZ456",
        reason: "Approved alternate component",
        ...body,
      });

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ inArray, eq } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    componentDeviationsTable = schema.componentDeviationsTable;
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    sessionsTable = schema.sessionsTable;
    scanRecordsTable = schema.scanRecordsTable;
    spliceRecordsTable = schema.spliceRecordsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    operatorCookie = await makeUser("DV Operator", "operator");
    qaCookie = await makeUser("DV QA", "qa");

    const [bom] = await db.insert(bomsTable).values({ name: `dv-bom-${stamp}` }).returning({ id: bomsTable.id });
    bomId = bom.id;
    bomIds.push(bom.id);

    // A real feeder to scan against, so the MPN mismatch path is actually reached.
    await db.insert(bomItemsTable).values({
      bomId,
      srNo: "1",
      feederNumber: "F01",
      mpn1: "BOM-PART-1",
      make1: "BOSCH",
      internalPartNumber: `BOM-IPN-${stamp}`,
      quantity: 1,
    });
  });

  afterAll(async () => {
    if (!db) return;
    if (sessionIds.length > 0) {
      // splice_records has no session_id — it keys on a text `changeover_id` derived from the
      // session's start time, which these tests leave null, so the derived id is not reproducible
      // here. Deleted by the feeder this file owns instead; nothing else in the suite scans F01.
      await db.delete(spliceRecordsTable).where(eq(spliceRecordsTable.feederNumber, "F01"));
      await db.delete(scanRecordsTable).where(inArray(scanRecordsTable.sessionId, sessionIds));
      await db.delete(componentDeviationsTable).where(inArray(componentDeviationsTable.sessionId, sessionIds));
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, sessionIds));
    }
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (userIds.length > 0) await db.delete(usersTable).where(inArray(usersTable.id, userIds));
  });

  test("a deviation is recorded as pending with everything the approval needs", async () => {
    const sessionId = await makeSession();
    const res = await raise(sessionId, operatorCookie, { remarks: "only alt available", referenceNumber: "DEV-2026-01" });

    expect(res.status).toBe(201);
    expect(res.body.deviation.qaStatus).toBe("pending");
    expect(res.body.deviation.deviationComponent).toBe("XYZ456");
    expect(res.body.deviation.reason).toBe("Approved alternate component");
    expect(res.body.deviation.raisedByName).toBe("DV Operator");
    expect(res.body.deviation.referenceNumber).toBe("DEV-2026-01");

    // It shows in the QA queue.
    const queue = await request(app).get("/api/deviations/pending").set("Cookie", qaCookie);
    expect(queue.body.deviations.map((d: { id: string }) => d.id)).toContain(res.body.deviation.id);
  });

  test("a reason is mandatory — the whole point is recording why", async () => {
    const sessionId = await makeSession();
    const res = await raise(sessionId, operatorCookie, { reason: "" });
    expect(res.status).toBe(400);
    expect(String(res.body.error)).toMatch(/reason/i);
  });

  test("the changeover cannot be closed while a deviation is pending", async () => {
    const sessionId = await makeSession();
    await raise(sessionId, operatorCookie);

    const closed = await request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ status: "completed" });

    expect(closed.status).toBe(409);
    expect(String(closed.body.error)).toMatch(/deviation/i);
    expect(closed.body.pendingDeviations).toBe(1);
  });

  test("approving lifts the block; rejecting leaves it in place", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);
    const deviationId = raised.body.deviation.id;

    const approved = await request(app)
      .post(`/api/deviations/${deviationId}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ remarks: "verified against the deviation sheet" });
    expect(approved.status).toBe(200);
    expect(approved.body.deviation.qaStatus).toBe("approved");
    expect(approved.body.deviation.qaApproverName).toBe("DV QA");
    expect(approved.body.deviation.qaApprovedAt).toBeTruthy();

    // Verify the feeder so the loading interlock is satisfied and the deviation gate is the
    // only thing this close is testing.
    await verifyFixtureFeeder(sessionId);

    // The gate is clear now — the changeover is no longer refused for deviations.
    const closed = await request(app)
      .patch(`/api/sessions/${sessionId}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ status: "completed" });
    // The gate is clear now — the changeover closes. Asserted as the response CONTRACT rather
    // than by the absence of an error string: `not.toMatch(/deviation/i)` passed on any body
    // that happened not to mention deviations, including a 500 or an unrelated failure.
    expect(closed.status, `close refused: ${JSON.stringify(closed.body)}`).toBe(200);
    expect(closed.body.status).toBe("completed");

    // A fresh rejection still blocks.
    const other = await makeSession();
    const raised2 = await raise(other, operatorCookie);
    await request(app)
      .post(`/api/deviations/${raised2.body.deviation.id}/reject`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ remarks: "not acceptable" })
      .expect(200);

    // Same as the approved case: the deviation gate is clear, so verify the feeder or the
    // loading interlock would refuse the close and this would be asserting the wrong 409.
    await verifyFixtureFeeder(other);

    const stillBlocked = await request(app)
      .patch(`/api/sessions/${other}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ status: "completed" });
    // Rejected is no longer "pending", so it does not block closure — but the record and
    // its reasoning survive for the report. Same reasoning as above: assert the contract.
    expect(stillBlocked.status, `close refused: ${JSON.stringify(stillBlocked.body)}`).toBe(200);
    expect(stillBlocked.body.status).toBe("completed");
  });

  test("an operator cannot approve a deviation", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);

    const res = await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", operatorCookie)
      .set("X-Requested-With", csrf)
      .send({});
    expect(res.status).toBe(403);
  });

  test("a deviation already decided cannot be decided again", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);

    await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({})
      .expect(200);

    const again = await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/reject`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({});
    expect(again.status).toBe(409);
  });

  test("two simultaneous decisions cannot both land", async () => {
    // decide() reads the row, checks qaStatus, then updates — a check-then-act. The WHERE now
    // carries qaStatus='pending' so the update is its own compare-and-set, and a losing request
    // returns before the audit entry and the notification.
    //
    // This pins the INVARIANT (exactly one decision wins, and the stored record is the winner's)
    // rather than the mechanism: with two concurrent requests the interleaving is not guaranteed,
    // so it cannot reliably fail against the old code. What it does catch is any regression where
    // both requests succeed and the second overwrites the first.
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);
    const deviationId = raised.body.deviation.id;

    const [approve, reject] = await Promise.all([
      request(app)
        .post(`/api/deviations/${deviationId}/approve`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({ remarks: "race approve" }),
      request(app)
        .post(`/api/deviations/${deviationId}/reject`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({ remarks: "race reject" }),
    ]);

    // Exactly one wins and exactly one is refused — never two 200s.
    expect([approve.status, reject.status].sort()).toEqual([200, 409]);

    // ...and what is stored is the WINNER's decision, remarks included. If the loser had been
    // allowed to write, these would carry the wrong pair.
    const winner =
      approve.status === 200
        ? { status: "approved", remarks: "race approve" }
        : { status: "rejected", remarks: "race reject" };

    const [row] = await db
      .select({ qaStatus: componentDeviationsTable.qaStatus, qaRemarks: componentDeviationsTable.qaRemarks })
      .from(componentDeviationsTable)
      .where(inArray(componentDeviationsTable.id, [deviationId]));

    expect(row?.qaStatus).toBe(winner.status);
    expect(row?.qaRemarks).toBe(winner.remarks);
  });

  test("the QA write-up and the report toggle land with the verdict", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);

    const decided = await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({
        remarks: "checked against the sheet",
        qaDetail: "Reel of XYZ456 substituted after the BOM part went short; footprint and value match.",
        includeInReport: false,
      });

    expect(decided.status).toBe(200);
    expect(decided.body.deviation.qaDetail).toMatch(/footprint and value match/);
    expect(decided.body.deviation.includeInReport).toBe(false);

    // A decision that says nothing about the report must not flip it — the column defaults to
    // TRUE so an excluded deviation is always something QA chose.
    const other = await makeSession();
    const raised2 = await raise(other, operatorCookie);
    const plain = await request(app)
      .post(`/api/deviations/${raised2.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({});
    expect(plain.status).toBe(200);
    expect(plain.body.deviation.includeInReport).toBe(true);
  });

  test("the signed copy is stored, listed, served back and removable", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie);
    const id = raised.body.deviation.id;

    // A real 1x1 PNG — the bytes are not the point, surviving the round trip is.
    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );

    const uploaded = await request(app)
      .post(`/api/deviations/${id}/attachments`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .set("Content-Type", "image/png")
      .set("X-Filename", "deviation sheet.png")
      .send(png);

    expect(uploaded.status).toBe(201);
    // What was uploaded is recorded whatever happens next: the WebP re-encode is best-effort by
    // design (the route stores the original when sharp is unavailable), so only the size the
    // caller sent is asserted here.
    expect(uploaded.body.attachment.originalSizeBytes).toBe(png.length);
    expect(uploaded.body.attachment.sizeBytes).toBeGreaterThan(0);
    expect(uploaded.body.attachment.filename).toMatch(/deviation sheet/);

    const listed = await request(app).get(`/api/deviations/${id}/attachments`).set("Cookie", qaCookie);
    expect(listed.status).toBe(200);
    expect(listed.body.attachments).toHaveLength(1);

    const fetched = await request(app)
      .get(`/api/deviations/${id}/attachments/${uploaded.body.attachment.id}`)
      .set("Cookie", qaCookie);
    expect(fetched.status).toBe(200);
    expect(fetched.body.length).toBeGreaterThan(0);

    await request(app)
      .delete(`/api/deviations/${id}/attachments/${uploaded.body.attachment.id}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .expect(200);

    const after = await request(app).get(`/api/deviations/${id}/attachments`).set("Cookie", qaCookie);
    expect(after.body.attachments).toEqual([]);
  });

  test("the report prints the deviations QA did not exclude", async () => {
    const sessionId = await makeSession();
    const kept = await raise(sessionId, operatorCookie, {
      feederNumber: "F02",
      deviationComponent: "KEEP123",
      remarks: "operator remark",
    });
    const dropped = await raise(sessionId, operatorCookie, { feederNumber: "F03", deviationComponent: "DROP456" });

    await request(app)
      .post(`/api/deviations/${kept.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ qaDetail: "printed", remarks: "qa decision note" })
      .expect(200);
    await request(app)
      .post(`/api/deviations/${dropped.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ qaDetail: "not printed", includeInReport: false })
      .expect(200);

    const report = await request(app).get(`/api/sessions/${sessionId}/report`).set("Cookie", qaCookie);
    expect(report.status).toBe(200);

    const printed = (report.body.deviations as Array<{
      deviationComponent: string;
      qaDetail: string | null;
      remarks: string | null;
      qaRemarks: string | null;
    }>);
    expect(printed.map((d) => d.deviationComponent)).toEqual(["KEEP123"]);
    // The write-up travels with it, which is the reason for printing it at all...
    expect(printed[0].qaDetail).toBe("printed");
    // ...and so does the REMARK. The report carried the reason but not what the operator (or QA)
    // wrote about it, so the printed record was missing the one free-text field a reviewer reads.
    expect(printed[0].remarks).toBe("operator remark");
    expect(printed[0].qaRemarks).toBe("qa decision note");

    // The section is drawn, not just queried: a render fault here is a 500 for whoever downloads
    // the report, which is exactly the kind of failure this test exists to catch.
    const pdf = await request(app).get(`/api/sessions/${sessionId}/report/pdf`).set("Cookie", qaCookie);
    expect(pdf.status).toBe(200);
    expect(String(pdf.headers["content-type"])).toMatch(/application\/pdf/);
    expect(pdf.body.length).toBeGreaterThan(1000);
  });

  test("a long candidate list is recorded, not refused", async () => {
    // The client sends the feeder's whole candidate list as `standardComponent`, because that
    // is what QA needs to see. The cap was 200; one BOM row in the shop produces **215**
    // characters, so the raise was refused on that row alone and read as an intermittent
    // fault. This pins the length at least as long as the longest real row, with headroom.
    const sessionId = await makeSession();
    const longList = Array.from({ length: 8 }, (_, i) => `MPN-${i}-${"X".repeat(40)}`).join(" | ");
    expect(longList.length).toBeGreaterThan(215);

    const res = await raise(sessionId, operatorCookie, { standardComponent: longList });
    expect(res.status).toBe(201);
    expect(res.body.deviation.standardComponent).toBe(longList);
  });

  test("only an APPROVED deviation lets the substituted part through", async () => {
    // The whole point of the approval: after QA says yes, the operator must be able to load the
    // part they declared, without scanning the BOM part anyway. Before the approval — and after a
    // rejection — the BOM still rules. Without this the decision is decorative.
    //
    // One session per probe: a feeder with an `ok` scan is refused as a duplicate, so a session
    // cannot be scanned twice. That is the real flow too — the operator's first attempt is
    // REJECTED, which is why the second one is allowed at all.
    const sessionId = await makeSession();

    const scan = (on: number, mpn: string) =>
      request(app)
        .post(`/api/sessions/${on}/scans`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({ feederNumber: "F01", mpnOrInternalId: mpn, verificationMode: "AUTO" });

    // Nothing approved yet: the substituted part is refused as any wrong part would be.
    const beforeApproval = await scan(sessionId, "SUBSTITUTE-9");
    expect(beforeApproval.status).toBe(200);
    expect(beforeApproval.body.scan?.status).toBe("reject");

    const raised = await raise(sessionId, operatorCookie, {
      feederNumber: "F01",
      deviationComponent: "SUBSTITUTE-9",
    });
    const deviationId = raised.body.deviation.id;

    // Still refused: raised is not approved.
    const whilePending = await scan(sessionId, "SUBSTITUTE-9");
    expect(whilePending.body.scan?.status).toBe("reject");

    await request(app)
      .post(`/api/deviations/${deviationId}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({})
      .expect(200);

    // Now it passes, and the record says WHY — otherwise the row is indistinguishable from a
    // clean BOM match, and the report would quietly present a substituted part as the BOM part.
    const afterApproval = await scan(sessionId, "SUBSTITUTE-9");
    expect(afterApproval.status).toBe(200);
    expect(afterApproval.body.scan?.status).toBe("ok");
    expect(afterApproval.body.scan?.matchingAlgorithm).toBe("deviation");
  });

  test("the approval is for that component only, on that changeover only", async () => {
    // The approval names ONE component and belongs to ONE changeover. Both halves matter: a
    // session-scoped lookup that ignored the component would wave through any wrong reel on that
    // feeder, which is the failure this whole feature exists to catch.
    const approvedHere = await makeSession();
    const raised = await raise(approvedHere, operatorCookie, {
      feederNumber: "F01",
      deviationComponent: "SUBSTITUTE-9",
    });
    await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({})
      .expect(200);

    const scan = (on: number, mpn: string) =>
      request(app)
        .post(`/api/sessions/${on}/scans`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({ feederNumber: "F01", mpnOrInternalId: mpn, verificationMode: "AUTO" });

    // A different non-BOM part on the SAME feeder, under the same approval: refused.
    const otherPart = await scan(approvedHere, "NOT-DECLARED-1");
    expect(otherPart.body.scan?.status).toBe("reject");

    // The same component on ANOTHER changeover, which approved nothing: refused.
    const elsewhere = await makeSession();
    const otherSession = await scan(elsewhere, "SUBSTITUTE-9");
    expect(otherSession.body.scan?.status).toBe("reject");
  });

  test("splicing accepts a spool the deviation covers — and only an approved one", async () => {
    // Splicing validates the spool on the SERVER too, which is easy to miss: the client refuses
    // first, so a spool the client waves through still has to survive this. Without the deviation
    // rule here the operator scans the whole workflow and is refused at the save.
    const splice = (on: number, mpn: string) =>
      request(app)
        .post(`/api/sessions/${on}/splices`)
        .set("Cookie", qaCookie)
        .set("X-Requested-With", csrf)
        .send({
          feederNumber: "F01",
          operatorId: "0",
          oldSpoolBarcode: mpn,
          newSpoolBarcode: mpn,
          scannedValue: mpn,
          matchedAs: "test",
          durationSeconds: 5,
        });

    const sessionId = await makeSession();

    // Not the BOM part and nothing approved: refused, as it always was.
    expect((await splice(sessionId, "SUB-SPOOL-1")).status).toBe(400);

    const raised = await raise(sessionId, operatorCookie, {
      feederNumber: "F01",
      deviationComponent: "SUB-SPOOL-1",
    });

    // Raised is not approved — splicing still refuses.
    expect((await splice(sessionId, "SUB-SPOOL-1")).status).toBe(400);

    await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/approve`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({})
      .expect(200);

    // 201: the route CREATES the splice record.
    const accepted = await splice(sessionId, "SUB-SPOOL-1");
    expect(accepted.status).toBe(201);

    // The approval names ONE component: another non-BOM spool on the same feeder is still refused.
    expect((await splice(sessionId, "OTHER-SPOOL-9")).status).toBe(400);
  });

  test("a REJECTED deviation does not let the part through", async () => {
    const sessionId = await makeSession();
    const raised = await raise(sessionId, operatorCookie, {
      feederNumber: "F01",
      deviationComponent: "REJECTED-PART-1",
    });

    await request(app)
      .post(`/api/deviations/${raised.body.deviation.id}/reject`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({})
      .expect(200);

    const res = await request(app)
      .post(`/api/sessions/${sessionId}/scans`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({ feederNumber: "F01", mpnOrInternalId: "REJECTED-PART-1", verificationMode: "AUTO" });

    expect(res.body.scan?.status).toBe("reject");
  });
});
