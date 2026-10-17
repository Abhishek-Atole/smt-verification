import { sql } from "drizzle-orm";
import { db } from "./index";

// Idempotent migration for the ActivationGuard server-side enrollment table. Mirrors
// add-auto-submit-columns.ts: raw CREATE TABLE IF NOT EXISTS, no interactive drizzle-kit push.
//
// This table must be WRIRED INTO setup.sh's bootstrap loop and package-release.sh's keep-list
// together — the release guard aborts if a shipped lib/db script isn't run by setup.sh, and the boot
// guard requires activation_enrollments.install_id, so a database without this table refuses to
// start rather than 403-ing every request at runtime.
async function addActivationEnrollments() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "activation_enrollments" (
      "install_id" text PRIMARY KEY,
      "key_id" text,
      "valid_to" text,
      "trial_started_at" timestamp NOT NULL DEFAULT now(),
      "first_seen_at" timestamp NOT NULL DEFAULT now(),
      "last_seen_at" timestamp NOT NULL DEFAULT now()
    );
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "activation_enrollments_key_id_idx"
      ON "activation_enrollments" ("key_id");
  `);
}

addActivationEnrollments()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
