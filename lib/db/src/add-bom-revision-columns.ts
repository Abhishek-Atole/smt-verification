import { sql } from "drizzle-orm";
import { db } from "./index";

// Surgical migration for Feature 1 (BOM re-import). `drizzle-kit push` needs an interactive TTY to
// resolve unrelated dev-DB drift; this adds ONLY these two columns, idempotently.
//
// updated_at is nullable ON PURPOSE. Every BOM that exists predates it, and defaulting it to
// created_at would assert something untrue — that someone last touched the BOM when it was made.
// NULL is read as "never re-imported since this existed", which is exactly right.
//
// revision_number starts at 1 and is bumped in place by a re-import. It is deliberately separate
// from revision_label, which belongs to the new-row revision lineage (parent_bom_id / is_latest).
// Structure mirrors schema/bom.ts exactly, so a later push sees no diff.
async function addBomRevisionColumns() {
  await db.execute(sql`
    ALTER TABLE "boms"
      ADD COLUMN IF NOT EXISTS "updated_at" timestamp,
      ADD COLUMN IF NOT EXISTS "revision_number" integer NOT NULL DEFAULT 1;
  `);
}

addBomRevisionColumns()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
