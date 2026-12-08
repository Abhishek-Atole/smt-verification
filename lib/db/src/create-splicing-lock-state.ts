import { sql } from "drizzle-orm";
import { db } from "./index";

// Changeover splice-workflow lock. Idempotent bootstrap mirroring
// schema/sessions.ts (splicingLockStateTable). `drizzle-kit push` reconciles the
// whole schema and this DB has known drift, so it must not be used here.
//   - one row per session; cascade-deleted with the session
//   - `retry_counts` mirrors the client's per-step strikes as jsonb
//   - the lock survives logout/login and page reload (it used to be pure client
//     state, so re-logging in cleared it and bypassed the override gate)
async function createSplicingLockStateTable() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "splicing_lock_state" (
      "session_id" integer PRIMARY KEY NOT NULL REFERENCES "sessions"("id") ON DELETE CASCADE,
      "locked" boolean DEFAULT false NOT NULL,
      "step" text,
      "code" text,
      "message" text,
      "feeder_number" text,
      "retry_counts" jsonb DEFAULT '{}'::jsonb NOT NULL,
      "locked_at" timestamp,
      "updated_at" timestamp DEFAULT now() NOT NULL
    );
  `);
}

createSplicingLockStateTable()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
