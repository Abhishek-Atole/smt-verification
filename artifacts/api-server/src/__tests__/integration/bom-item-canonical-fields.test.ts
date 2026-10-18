import request from "supertest";
import { randomUUID } from "crypto";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The manual BOM create/edit endpoints must write the CANONICAL columns.
//
// `bom_items` carries two representations of the same three fields:
//   internal_part_number  vs  ucal_int_pn
//   reference_location    vs  reference
//   package_description   vs  package
//
// The canonical set is what the BOM importer writes and what the report, the PDF and verification
// all read. The vestigial set is written only by bom-comprehensive.ts and read by nothing.
//
// The bug: the create/edit endpoints wrote the VESTIGIAL columns. A manual edit looked saved —
// the BOM table falls back across aliases, so it displayed — while the report kept the old value.
// And the edit dialog bound to those same vestigial columns, so it showed empty inputs for data
// that existed. Both halves are pinned here.
//
// The add-item form still POSTs the legacy key names, so the POST must keep ACCEPTING them while
// STORING to the canonical columns — that asymmetry is deliberate and is what these assertions fix
// in place.
//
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
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let usersTable: typeof import("@workspace/db/schema")["usersTable"];
let signAccessToken: typeof import("../../lib/authTokens")["signAccessToken"];

const qaId = randomUUID();
const createdBomIds: number[] = [];

describe.runIf(runIntegration)("BOM item create/edit writes the canonical columns", () => {
  const stamp = Date.now();
  let qaCookie = "";
  let bomId = 0;
  let itemId = 0;

  beforeAll(async () => {
    app = (await import("../../app")).default;
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    ({ signAccessToken } = await import("../../lib/authTokens"));

    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    usersTable = schema.usersTable;

    await db.insert(usersTable).values({
      id: qaId,
      name: "CANON QA",
      role: "qa",
      employee_id: `CANON-Q-${stamp}`,
    });
    qaCookie = `smt_token=${signAccessToken({
      userId: qaId,
      username: `canon-qa-${stamp}`,
      name: "CANON QA",
      role: "qa" as never,
      mustChangePassword: false,
      jti: randomUUID(),
    })}`;

    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `canon-bom-${stamp}` }) // no status -> defaults to editable
      .returning({ id: bomsTable.id });
    bomId = bom.id;
    createdBomIds.push(bom.id);
  });

  afterAll(async () => {
    if (!db) return;
    if (createdBomIds.length > 0) {
      await db.delete(bomItemsTable).where(inArray(bomItemsTable.bomId, createdBomIds));
      await db.delete(bomsTable).where(inArray(bomsTable.id, createdBomIds));
    }
    await db.delete(usersTable).where(eq(usersTable.id, qaId));
  });

  test("POST accepts the add-form's legacy names but stores the canonical columns", async () => {
    const res = await request(app)
      .post("/api/bom-items")
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({
        bomId,
        srNo: "1",
        feederNumber: "F-1",
        quantity: "2",
        // exactly what the add-item form posts
        ucalIntPn: "IPN-NEW",
        reference: "REF-NEW",
        package: "PKG-NEW",
        description: "DESC-NEW",
      });

    expect(res.status).toBe(201);
    itemId = res.body.id;

    const [row] = await db.select().from(bomItemsTable).where(eq(bomItemsTable.id, itemId));

    // Stored canonically...
    expect(row.internalPartNumber).toBe("IPN-NEW");
    expect(row.referenceLocation).toBe("REF-NEW");
    expect(row.packageDescription).toBe("PKG-NEW");
    // ...and NOT in the vestigial columns, which nothing reads.
    expect(row.ucalIntPn ?? null).toBeNull();
    expect(row.reference ?? null).toBeNull();
    expect(row.package ?? null).toBeNull();
  });

  test("GET returns them under the names the edit dialog binds to", async () => {
    const res = await request(app)
      .get(`/api/bom-items?bom_id=${bomId}`)
      .set("Cookie", qaCookie);

    expect(res.status).toBe(200);
    const row = res.body.find((r: { id: number }) => r.id === itemId);
    expect(row.internalPartNumber).toBe("IPN-NEW");
    expect(row.referenceLocation).toBe("REF-NEW");
    expect(row.packageDescription).toBe("PKG-NEW");
  });

  test("PATCH writes the canonical columns the dialog now sends", async () => {
    const res = await request(app)
      .patch(`/api/bom-items/${itemId}`)
      .set("Cookie", qaCookie)
      .set("X-Requested-With", csrf)
      .send({
        internalPartNumber: "IPN-EDIT",
        referenceLocation: "REF-EDIT",
        packageDescription: "PKG-EDIT",
      });

    expect(res.status).toBe(200);

    const [row] = await db.select().from(bomItemsTable).where(eq(bomItemsTable.id, itemId));
    expect(row.internalPartNumber).toBe("IPN-EDIT");
    expect(row.referenceLocation).toBe("REF-EDIT");
    expect(row.packageDescription).toBe("PKG-EDIT");
    // The vestigial columns stay empty — an edit must not resurrect them.
    expect(row.ucalIntPn ?? null).toBeNull();
    expect(row.reference ?? null).toBeNull();
    expect(row.package ?? null).toBeNull();
  });
});

test.skipIf(runIntegration)("BOM canonical-field writes require DATABASE_URL_TEST", () => {
  expect(process.env.DATABASE_URL_TEST).toBeUndefined();
});
