import { sql } from "drizzle-orm";
import { db } from "./index";

// Module 15 — report_archive_record gained per-destination status so a missing
// network mirror is visible and retryable instead of silently absent, and a
// content hash so an identical re-submit is not filed twice. Idempotent; run
// once with tsx.
async function addReportArchiveDestinations() {
  await db.execute(sql`
    ALTER TABLE "report_archive_record"
      ADD COLUMN IF NOT EXISTS "file_name" text,
      ADD COLUMN IF NOT EXISTS "content_sha256" text,
      ADD COLUMN IF NOT EXISTS "primary_status" text DEFAULT 'pending' NOT NULL,
      ADD COLUMN IF NOT EXISTS "primary_at" timestamp with time zone,
      ADD COLUMN IF NOT EXISTS "mirror_path" text,
      ADD COLUMN IF NOT EXISTS "mirror_status" text,
      ADD COLUMN IF NOT EXISTS "mirror_at" timestamp with time zone,
      ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0 NOT NULL,
      ADD COLUMN IF NOT EXISTS "next_attempt_at" timestamp with time zone,
      ADD COLUMN IF NOT EXISTS "last_error" text,
      ADD COLUMN IF NOT EXISTS "updated_at" timestamp with time zone DEFAULT now() NOT NULL;
  `);
  await db.execute(sql`
    CREATE INDEX IF NOT EXISTS "report_archive_retry_idx"
      ON "report_archive_record" ("next_attempt_at");
  `);
}

addReportArchiveDestinations()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
