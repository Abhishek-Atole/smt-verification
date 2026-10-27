import { sql } from "drizzle-orm";
import { db } from "./index";

// Module 15b: report_output_settings. Idempotent bootstrap mirroring
// schema/report_output.ts (drizzle-kit push reconciles the WHOLE schema and this
// DB has known drift elsewhere, so it must not be used here). Run once with tsx.
//
// Seeds the single row so GET never returns null on a fresh install. The seed
// picks up REPORT_ARCHIVE_ROOT if it happens to be set in the environment, so an
// existing env-configured archive keeps working after the DB takes over.
async function createReportOutputSettingsTable() {
  await db.execute(sql`
    CREATE TABLE IF NOT EXISTS "report_output_settings" (
      "id" boolean PRIMARY KEY DEFAULT true NOT NULL,
      "archive_enabled" boolean DEFAULT true NOT NULL,
      "archive_root" text,
      "mirror_enabled" boolean DEFAULT false NOT NULL,
      "network_root" text,
      "fail_policy" text DEFAULT 'allow' NOT NULL,
      "backup_enabled" boolean DEFAULT true NOT NULL,
      "backup_folder" text,
      "backup_schedule" text DEFAULT '02:00' NOT NULL,
      "backup_retention_days" integer DEFAULT 30 NOT NULL,
      "backup_include_archive_index" boolean DEFAULT false NOT NULL,
      "updated_by" text,
      "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
      CONSTRAINT "report_output_settings_single_row" CHECK ("id" = true)
    );
  `);

  // Client-folder policy was removed: a browser cannot be handed a path, so the
  // per-PC folder picker never was a server concern. Drop the columns on
  // installs that were created before the removal (idempotent).
  await db.execute(sql`
    ALTER TABLE "report_output_settings"
      DROP COLUMN IF EXISTS "client_folder_enabled",
      DROP COLUMN IF EXISTS "folder_label",
      DROP COLUMN IF EXISTS "organize_subfolders";
  `);

  // Mirror + fail policy arrived with the server-side archive. Add them for
  // installs whose table predates the feature.
  await db.execute(sql`
    ALTER TABLE "report_output_settings"
      ADD COLUMN IF NOT EXISTS "mirror_enabled" boolean DEFAULT false NOT NULL,
      ADD COLUMN IF NOT EXISTS "network_root" text,
      ADD COLUMN IF NOT EXISTS "fail_policy" text DEFAULT 'allow' NOT NULL,
      ADD COLUMN IF NOT EXISTS "backup_enabled" boolean DEFAULT true NOT NULL,
      ADD COLUMN IF NOT EXISTS "backup_folder" text,
      ADD COLUMN IF NOT EXISTS "backup_schedule" text DEFAULT '02:00' NOT NULL,
      ADD COLUMN IF NOT EXISTS "backup_retention_days" integer DEFAULT 30 NOT NULL,
      ADD COLUMN IF NOT EXISTS "backup_include_archive_index" boolean DEFAULT false NOT NULL;
  `);

  const envRoot = process.env.REPORT_ARCHIVE_ROOT?.trim() || null;
  await db.execute(sql`
    INSERT INTO "report_output_settings" ("id", "archive_root", "archive_enabled")
    VALUES (true, ${envRoot}, true)
    ON CONFLICT ("id") DO NOTHING;
  `);
}

createReportOutputSettingsTable()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
