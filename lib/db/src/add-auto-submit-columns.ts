import { sql } from "drizzle-orm";
import { db } from "./index";

// Surgical migration for Phase 1.4 (auto-submitted-but-incomplete marking). `drizzle-kit push` needs
// an interactive TTY to resolve unrelated dev-DB drift; this adds ONLY these two columns,
// idempotently.
//
// WHY TWO COLUMNS AND NOT A FLAG. An abandoned changeover is promoted to QA by a background job,
// bypassing the loading interlock that stops an operator closing an unfinished load. QA needs to
// know two things the promotion itself does not otherwise carry: that nobody submitted it, and how
// much was missing when it went.
//
// auto_submitted_at is NULL for every session a human submitted, and for every row that predates
// this. NULL is read as "not auto-submitted" — so the existing rows are untouched and need no
// backfill, because none of them WAS auto-submitted (the job only ever wrote an audit entry).
//
// auto_submitted_missing_count is a HISTORICAL FACT: the number of feeders missing at the moment of
// auto-submission. It is never recomputed and never cleared, because the scans taken afterwards —
// by QA working the queue — would drive a live count to zero and make the flag read as a clean
// submission. It is NULL exactly when auto_submitted_at is NULL.
async function addAutoSubmitColumns() {
  await db.execute(sql`
    ALTER TABLE "sessions"
      ADD COLUMN IF NOT EXISTS "auto_submitted_at" timestamp,
      ADD COLUMN IF NOT EXISTS "auto_submitted_missing_count" integer;
  `);
}

addAutoSubmitColumns()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
