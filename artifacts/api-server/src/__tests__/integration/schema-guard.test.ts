import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";

// Phase 1.4 release hazard — this build must refuse to start against a database that predates it.
//
// The Drizzle schema declares `sessions.auto_submitted_at` and `auto_submitted_missing_count`, and
// Drizzle generates EXPLICIT column lists from it. So a build running against a database without
// those columns breaks `completeLoadingStage` — the shared END / submit-qa / auto-submit transition
// — and every other read of `sessions`. In production that is the whole changeover flow.
//
// "Fails loudly, not silently" is the assertion: a missing column must throw with the migration
// command named, and must NOT be confused with an unreachable database.
const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

let db: typeof import("@workspace/db")["db"];
let assertRequiredSchema: typeof import("../../lib/schemaGuard")["assertRequiredSchema"];
let SchemaNotReadyError: typeof import("../../lib/schemaGuard")["SchemaNotReadyError"];
let findMissingSchemaColumns: typeof import("../../lib/schemaGuard")["findMissingSchemaColumns"];

// The pure decision needs only the module, not a database — so it is loaded for every run, while
// the database-backed suite below stays gated. The dynamic import is required either way: a static
// one would be hoisted above the env assignments at the top of this file.
beforeAll(async () => {
  ({ findMissingSchemaColumns } = await import("../../lib/schemaGuard"));
});

describe("the pure decision", () => {
  test("reports exactly the columns that are absent", () => {
    const required = [{ table: "sessions", column: "auto_submitted_at", addedBy: "script.ts" }];

    expect(findMissingSchemaColumns(["id", "status"], required)).toEqual(required);
    expect(findMissingSchemaColumns(["id", "status", "auto_submitted_at"], required)).toEqual([]);
  });

  test("an empty schema is reported, not treated as fine", () => {
    expect(findMissingSchemaColumns([]).length).toBeGreaterThan(0);
  });
});

describe.runIf(runIntegration)("booting against a database that predates this build", () => {
  beforeAll(async () => {
    ({ db } = await import("@workspace/db"));
    ({ assertRequiredSchema, SchemaNotReadyError, findMissingSchemaColumns } = await import(
      "../../lib/schemaGuard"
    ));
  });

  afterAll(async () => {
    if (!db) return;
    // Restore the columns this suite drops, so a leftover scratch DB is still usable.
    await db.execute(sql`
      ALTER TABLE "sessions"
        ADD COLUMN IF NOT EXISTS "auto_submitted_at" timestamp,
        ADD COLUMN IF NOT EXISTS "auto_submitted_missing_count" integer
    `);
  });

  test("the migrated schema passes", async () => {
    await expect(assertRequiredSchema()).resolves.toBeUndefined();
  });

  test("dropping the columns makes startup refuse, naming them and the migration", async () => {
    // The old shape, produced deterministically rather than by restoring a dump.
    await db.execute(sql`
      ALTER TABLE "sessions"
        DROP COLUMN IF EXISTS "auto_submitted_at",
        DROP COLUMN IF EXISTS "auto_submitted_missing_count"
    `);

    let caught: unknown;
    try {
      await assertRequiredSchema();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SchemaNotReadyError);
    const message = (caught as Error).message;

    // Loud, and specific: what is missing, that it must be applied BEFORE the build, and how.
    expect(message).toContain("Refusing to start");
    expect(message).toContain("sessions.auto_submitted_at");
    expect(message).toContain("sessions.auto_submitted_missing_count");
    expect(message).toContain("BEFORE this build starts");
    expect(message).toContain("add-auto-submit-columns.ts");

    // And in a form a caller can act on rather than re-parse.
    expect((caught as InstanceType<typeof SchemaNotReadyError>).missing).toHaveLength(2);
  });

  test("restoring the columns lets it start again", async () => {
    await db.execute(sql`
      ALTER TABLE "sessions"
        ADD COLUMN IF NOT EXISTS "auto_submitted_at" timestamp,
        ADD COLUMN IF NOT EXISTS "auto_submitted_missing_count" integer
    `);
    await expect(assertRequiredSchema()).resolves.toBeUndefined();
  });
});
