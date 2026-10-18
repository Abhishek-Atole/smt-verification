import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// BOM import — the CSV wizard posts the whole parsed sheet as ONE JSON array.
// Two separate defects broke this well before 300 rows, and neither is visible
// from a test that mocks the database:
//
//   * app.ts mounted every body parser at limit "10kb", so body-parser rejected
//     the request with 413 BEFORE the route ran, and the error handler reported
//     it as 500 "Internal Server Error". That is the message the UI showed.
//   * the per-row try/catch sat inside one transaction. The first bad row
//     aborted it, so the NEXT row's duplicate SELECT threw 25P02 straight out of
//     the callback — drizzle rolled back and the route returned 500 with
//     imported: 0, discarding the rows that had already inserted.
//
// Needs real rows and a real transaction, so it is gated on DATABASE_URL_TEST
// like the other integration files.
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
let sql: typeof import("drizzle-orm")["sql"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];
let signReauthToken: typeof import("../../lib/authTokens")["signReauthToken"];

let supervisorId = "";
let supervisorCookie = "";
const bomIds: number[] = [];

function cookie(userId: string, role: string): string {
  return `smt_token=${signAccessToken({
    userId,
    username: `bi-${role}-${userId.slice(0, 8)}`,
    name: "BI Supervisor",
    role: role as never,
    mustChangePassword: false,
    jti: randomUUID(),
  })}`;
}

describe.runIf(runIntegration)("BOM import — 300 rows in one request", () => {
  const stamp = Date.now();

  // One item exactly as the wizard maps a CSV row: 25 fields, of which the
  // make/mpn pairs and the description carry the bulk of the bytes.
  function rows(count: number, overrides: Record<number, Record<string, unknown>> = {}) {
    return Array.from({ length: count }, (_, i) => ({
      feederNumber: `BI-F${i + 1}`,
      srNo: String(i + 1),
      internalPartNumber: `BI-IPN-${i + 1}`,
      requiredQty: "1",
      referenceLocation: `R${i + 1}`,
      description: `BI capacitor 0402 ${stamp}-${i + 1}`,
      values: "100nF",
      packageDescription: "0402",
      make1: "Murata",
      mpn1: `BI-${stamp}-${i + 1}`,
      ...(overrides[i] ?? {}),
    }));
  }

  async function newBom(label: string): Promise<number> {
    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `bi-bom-${label}-${stamp}` })
      .returning({ id: bomsTable.id });
    bomIds.push(bom.id);
    return bom.id;
  }

  async function itemCount(bomId: number): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(bomItemsTable)
      .where(eq(bomItemsTable.bomId, bomId));
    return row.n;
  }

  function importInto(bomId: number, body: object) {
    return request(app)
      .post(`/api/bom/${bomId}/import`)
      .set("Cookie", [supervisorCookie, `smt_reauth=${signReauthToken(supervisorId)}`])
      .set("X-Requested-With", csrf)
      .send(body);
  }

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray, sql } = await import("drizzle-orm"));
    ({ signAccessToken, signReauthToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    usersTable = schema.usersTable;

    app.set("trust proxy", 1);

    supervisorId = randomUUID();
    await db
      .insert(usersTable)
      .values({ id: supervisorId, name: "BI Supervisor", role: "supervisor", employee_id: `bi-sup-${stamp}` });
    supervisorCookie = cookie(supervisorId, "supervisor");
  });

  afterAll(async () => {
    if (!db) return;
    // bom_items cascades from boms. audit_logs is intentionally NOT touched —
    // its HMAC chain is append-only.
    if (bomIds.length > 0) await db.delete(bomsTable).where(inArray(bomsTable.id, bomIds));
    if (supervisorId) await db.delete(usersTable).where(eq(usersTable.id, supervisorId));
  });

  test("a 300-row program imports in one request", async () => {
    const bomId = await newBom("300");
    const body = rows(300);

    // The guard that makes this a regression test for the body limit: if the
    // payload ever drops under the old 10 KB cap the assertion stops proving
    // anything, so fail loudly instead of silently going green.
    expect(JSON.stringify(body).length).toBeGreaterThan(10_000);

    const res = await importInto(bomId, body);

    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(300);
    expect(res.body.errors).toEqual([]);
    expect(await itemCount(bomId)).toBe(300);
  });

  test("one bad row skips itself instead of losing the batch", async () => {
    const bomId = await newBom("bad");
    // Row 2's quantity overflows numeric(12,2) — before the per-row savepoint
    // this row alone took the whole import to 500 with imported: 0.
    const body = rows(300, { 1: { requiredQty: "99999999999999999999" } });

    const res = await importInto(bomId, body);

    expect(res.status).toBe(200);
    expect(res.body.imported).toBe(299);
    expect(res.body.errors).toHaveLength(1);
    expect(res.body.errors[0]).toContain("BI-F2");
    expect(res.body.errors[0]).toContain("invalid quantity");
    expect(await itemCount(bomId)).toBe(299);
  });

  test("an oversized body is reported as 413, not as a 500", async () => {
    const bomId = await newBom("overflow");
    // Comfortably past the 5 MB scoped cap, so body-parser rejects it before the
    // route. The point is the STATUS: this used to come back 500 "Internal
    // Server Error", which read as a server crash rather than an oversized file.
    const res = await importInto(bomId, rows(1, { 0: { description: "x".repeat(6_000_000) } }));

    expect(res.status).toBe(413);
    expect(res.body.error).toBe("Request body is too large");
    expect(await itemCount(bomId)).toBe(0);
  });
});
