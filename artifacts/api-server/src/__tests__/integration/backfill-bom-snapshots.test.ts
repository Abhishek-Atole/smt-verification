import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

// The backfill's status filter, tested through the REAL script rather than a copy of its logic.
//
// WHY THIS EXISTS. The script originally selected on `bom_snapshot IS NULL` alone. Against the real
// database that meant it would have frozen session 1109 — a RUNNING changeover — which is the exact
// failure the snapshot was introduced to prevent: correcting a wrong feeder number mid-changeover is
// normal, the operator rescans, and a snapshot taken before close makes the report keep demanding
// the old feeder and call it missing. A filter that can silently freeze a live session needs a test
// that fails when someone loosens it, not a comment.
//
// Spawns the script so the SQL filter itself is exercised, not a reimplementation of it.
const execFileAsync = promisify(execFile);

const testDatabaseUrl = process.env.DATABASE_URL_TEST;
const runIntegration = Boolean(testDatabaseUrl);

process.env.DATABASE_URL = testDatabaseUrl ?? process.env.DATABASE_URL ?? "postgresql://test:test@localhost:5432/test";
process.env.JWT_SECRET = process.env.JWT_SECRET ?? "integration-test-secret-0123456789";
process.env.JWT_ADMIN_SECRET = process.env.JWT_ADMIN_SECRET ?? "integration-admin-secret-0123456789";
process.env.AUDIT_HMAC_SECRET = process.env.AUDIT_HMAC_SECRET ?? "integration-audit-hmac-secret-0123456789";
process.env.ALLOWED_ORIGINS = process.env.ALLOWED_ORIGINS ?? "http://localhost:5173";
process.env.NODE_ENV = "development";

const API_SERVER_ROOT = path.resolve(fileURLToPath(new URL("../../../", import.meta.url)));

let db: typeof import("@workspace/db")["db"];
let eq: typeof import("drizzle-orm")["eq"];
let inArray: typeof import("drizzle-orm")["inArray"];
let bomsTable: typeof import("@workspace/db/schema")["bomsTable"];
let bomItemsTable: typeof import("@workspace/db/schema")["bomItemsTable"];
let sessionsTable: typeof import("@workspace/db/schema")["sessionsTable"];

let bomId = 0;
const seededSessionIds: number[] = [];
let completedId = 0;
let cancelledId = 0;
let incompleteId = 0;
const runningIds: Record<string, number> = {};

describe.runIf(runIntegration)("backfill:bom-snapshots — terminal statuses only", () => {
  const stamp = Date.now();

  beforeAll(async () => {
    ({ db } = await import("@workspace/db"));
    ({ eq, inArray } = await import("drizzle-orm"));
    const schema = await import("@workspace/db/schema");
    bomsTable = schema.bomsTable;
    bomItemsTable = schema.bomItemsTable;
    sessionsTable = schema.sessionsTable;

    const [bom] = await db
      .insert(bomsTable)
      .values({ name: `bf-bom-${stamp}` })
      .returning({ id: bomsTable.id });
    bomId = bom.id;

    await db.insert(bomItemsTable).values(
      [1, 2, 3].map((n) => ({
        bomId,
        feederNumber: `BF-${n}`,
        srNo: String(n),
        internalPartNumber: `BF-IPN-${n}`,
        mpn1: `BF-MPN-${n}`,
        requiredQty: "1",
        quantity: 1,
      })) as never
    );

    const base = {
      bomId,
      companyName: "Backfill Co",
      panelName: "BF-Panel",
      supervisorName: "BF Sup",
      operatorName: "BF Op",
      shiftName: "A",
      shiftDate: "2026-10-12",
    };

    // Two ends of the filter, plus every non-terminal status the guard will treat as live.
    const rows = [
      { status: "completed" },
      { status: "cancelled" },
      { status: "active" },
      { status: "qa_confirmed" },
      { status: "incomplete" },
      { status: "pending_qa" },
    ];

    for (const row of rows) {
      const [inserted] = await db
        .insert(sessionsTable)
        .values({ ...base, status: row.status } as never)
        .returning({ id: sessionsTable.id });
      seededSessionIds.push(inserted.id);
      if (row.status === "completed") completedId = inserted.id;
      else if (row.status === "cancelled") cancelledId = inserted.id;
      else if (row.status === "incomplete") incompleteId = inserted.id;
      else runningIds[row.status] = inserted.id;
    }
  });

  afterAll(async () => {
    if (!db) return;
    if (seededSessionIds.length > 0) {
      await db.delete(sessionsTable).where(inArray(sessionsTable.id, seededSessionIds));
    }
    if (bomId) await db.delete(bomsTable).where(eq(bomsTable.id, bomId));
  });

  test("freezes the finished sessions and leaves every running one on the live BOM", async () => {
    const { stdout } = await execFileAsync(
      "npx",
      ["tsx", "scripts/backfill-bom-snapshots.ts", "--apply"],
      { cwd: API_SERVER_ROOT, env: { ...process.env, DATABASE_URL: testDatabaseUrl } }
    );

    expect(stdout).toContain("Wrote snapshots for");

    const rows = await db
      .select({ id: sessionsTable.id, status: sessionsTable.status, bomSnapshot: sessionsTable.bomSnapshot })
      .from(sessionsTable)
      .where(inArray(sessionsTable.id, seededSessionIds));

    const byId = new Map(rows.map((r) => [r.id, r]));

    // Finished, so frozen with the BOM as it stands now.
    expect(byId.get(completedId)?.bomSnapshot).toHaveLength(3);
    expect(byId.get(cancelledId)?.bomSnapshot).toHaveLength(3);
    // An abandoned load is an end state too — its report must keep the BOM it was abandoned against.
    expect(byId.get(incompleteId)?.bomSnapshot).toHaveLength(3);

    // Still running (or not yet an end state): must carry NO snapshot, so the session keeps reading
    // the live BOM and a mid-changeover correction still takes effect.
    for (const [status, id] of Object.entries(runningIds)) {
      expect(byId.get(id)?.bomSnapshot, `${status} must not be frozen`).toBeNull();
    }
  }, 180_000);

  test("a second run is a no-op, because it only touches rows that have no snapshot", async () => {
    const { stdout } = await execFileAsync(
      "npx",
      ["tsx", "scripts/backfill-bom-snapshots.ts", "--apply"],
      { cwd: API_SERVER_ROOT, env: { ...process.env, DATABASE_URL: testDatabaseUrl } }
    );

    // The three finished sessions are already snapshotted; the three running ones are excluded
    // by status. So this BOM contributes nothing on a second pass.
    expect(stdout).not.toContain(`bom ${bomId}:`);
  }, 180_000);
});
