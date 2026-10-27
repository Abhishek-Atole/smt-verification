import { sql } from "drizzle-orm";
import { db } from "@workspace/db";

// Phase 1.4 — refuse to boot against a database that predates the code.
//
// WHY THIS EXISTS. The Drizzle schema declares `sessions.auto_submitted_at` and
// `auto_submitted_missing_count`, and Drizzle generates EXPLICIT column lists from it. So the
// moment this build runs against a database without those columns, `completeLoadingStage` — the
// shared END / submit-qa / stale-auto-submit transition — fails, and so does any other read of
// `sessions`. In production that is the whole changeover flow, at 2 a.m., on a client PC.
//
// The deploy path does NOT guarantee the columns exist. `install-local.sh` and `deploy-client.sh`
// both apply schema with `drizzle-kit push < /dev/null`, which is a DIFF — and against a database
// with the drift this repo's own migration scripts were written to avoid, a non-interactive push is
// exactly where a column silently does not get added. A missing column must therefore be a loud
// refusal at startup, not a runtime error on the first scan.
//
// Throws rather than exiting, so it is testable in-process; index.ts catches and exits(1).

/**
 * Columns the running code needs but that an older database will not have.
 *
 * Adding an entry is the whole cost of guarding a new column — this is data, not a framework.
 */
export const REQUIRED_COLUMNS: ReadonlyArray<{ table: string; column: string; addedBy: string }> = [
  {
    table: "sessions",
    column: "auto_submitted_at",
    addedBy: "lib/db/src/add-auto-submit-columns.ts",
  },
  {
    table: "sessions",
    column: "auto_submitted_missing_count",
    addedBy: "lib/db/src/add-auto-submit-columns.ts",
  },
  // The BOM re-import columns. OMITTED FROM THIS LIST FOR A DAY AND IT COST A BROKEN DEV DATABASE:
  // the guard only looked at `sessions`, so a database missing these booted CLEAN and then answered
  // 500 to every `db.select().from(bomsTable)` — the whole BOM surface — because Drizzle emits
  // explicit column lists. Found by an arena reviewer, not by any test: the integration scratch
  // database is built fresh by `drizzle-kit push`, so it always has the columns and never exercises
  // the gap. Dev did not have them (verified: `SELECT revision_number FROM boms` -> column does not
  // exist), which means the re-import feature had never actually run there.
  {
    table: "boms",
    column: "revision_number",
    addedBy: "lib/db/src/add-bom-revision-columns.ts",
  },
  {
    table: "boms",
    column: "updated_at",
    addedBy: "lib/db/src/add-bom-revision-columns.ts",
  },
  // The server-side activation table. Checked by its primary-key column, so a MISSING TABLE and a
  // missing column fail the same way — the gate allows on 42P01 rather than 403-ing every request,
  // which is right at runtime and wrong at boot: a deployment that never ran the migration should be
  // refused at startup, not discovered when the trial quietly recharges.
  {
    table: "activation_enrollments",
    column: "install_id",
    addedBy: "lib/db/src/add-activation-enrollments.ts",
  },
];

export class SchemaNotReadyError extends Error {
  readonly missing: ReadonlyArray<{ table: string; column: string; addedBy: string }>;

  constructor(missing: ReadonlyArray<{ table: string; column: string; addedBy: string }>) {
    super(
      `Refusing to start: the database is missing ${missing.length} column(s) this build requires — ` +
        missing.map((m) => `${m.table}.${m.column}`).join(", ") +
        `. Applying the release's migration step is required BEFORE this build starts. Run: ` +
        [...new Set(missing.map((m) => m.addedBy))].join(" and "),
    );
    this.name = "SchemaNotReadyError";
    this.missing = missing;
  }
}

/**
 * Which required columns are absent, given a table's actual column names.
 *
 * Pure, so the decision is unit-testable without a database — the query below is the only part
 * that needs one.
 */
export function findMissingSchemaColumns(
  presentColumnNames: Iterable<string>,
  required: ReadonlyArray<{ table: string; column: string; addedBy: string }> = REQUIRED_COLUMNS,
): Array<{ table: string; column: string; addedBy: string }> {
  const present = new Set(presentColumnNames);
  return required.filter((entry) => !present.has(entry.column));
}

/**
 * Verify the database this process is pointed at can actually serve this build.
 *
 * A connection failure is deliberately NOT swallowed into a "missing column" verdict: unreachable
 * and unmigrated are different problems with different fixes, and reporting one as the other sends
 * whoever is on call down the wrong path.
 */
type SchemaQueryable = Pick<typeof db, "execute">;

export async function assertRequiredSchema(queryable: SchemaQueryable = db): Promise<void> {
  const tables = [...new Set(REQUIRED_COLUMNS.map((entry) => entry.table))];

  const presentColumns: string[] = [];
  for (const table of tables) {
    const result = await queryable.execute<{ column_name: string }>(sql`
      SELECT column_name FROM information_schema.columns WHERE table_name = ${table}
    `);
    // The pg driver wraps rows in `.rows`; drizzle's own tests sometimes hand back the array.
    const rows = (result as unknown as { rows?: Array<{ column_name: string }> }).rows ?? (result as unknown as Array<{ column_name: string }>);
    for (const row of rows) presentColumns.push(String(row.column_name));
  }

  const missing = findMissingSchemaColumns(presentColumns);
  if (missing.length > 0) throw new SchemaNotReadyError(missing);
}
