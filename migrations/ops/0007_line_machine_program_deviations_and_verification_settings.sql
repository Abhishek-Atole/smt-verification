-- 0007_line_machine_program_deviations_and_verification_settings.sql
-- Line → Machine → Program, the component-deviation workflow, and the admin 200% QA
-- verification setting.
--
-- WHY THIS FILE DOES THE WHOLE SCHEMA CHANGE
-- ------------------------------------------
-- The usual pattern is "fresh installs get it from `drizzle push`; ops SQL only patches
-- EXISTING databases". That still holds — but for an existing database `push` is NOT safe
-- here, and not only because of the text → integer retype below.
--
-- `drizzle-kit push` makes the database match the schema, which means it DROPS whatever the
-- schema does not declare. The live database carries twelve such tables that the Drizzle
-- schema has never described, four of them audit-chain backups:
--
--     _prisma_migrations, audit_log, bom_alternatives, bom_headers, bom_line_items,
--     changeovers, splice_records_prisma, verification_scans,
--     audit_logs_rebase_bak_20260822084612 / …085900 / …090638 / …092830
--
-- Running push --force against such a database would delete them. (A first attempt at push
-- without --force stopped at an interactive prompt instead of applying, which is the only
-- reason nothing was lost.) Push remains correct for a FRESH database — CI uses it — and
-- this script is the upgrade path for every existing one.
--
-- It is purely additive: nothing is dropped, no existing column is retyped except
-- programs.machine_id, and no existing row is read or rewritten.
--
-- Idempotent: safe to re-run.

-- ── Line → Machine ──────────────────────────────────────────────────────────────
-- Lines live in approvers (category='line'), machines in master_lists (category='machine')
-- — two flat lists with nothing joining them. UNIQUE(machine_id) encodes the approved
-- model: a machine belongs to ONE line, and a program belongs to a machine, so "what may
-- this line run" is answered by walking line → machines → programs. Moving a machine
-- between lines is an UPDATE; drop that index if one ever needs two lines.
CREATE TABLE IF NOT EXISTS line_machines (
  id         serial PRIMARY KEY,
  line_id    integer NOT NULL REFERENCES approvers(id)    ON DELETE CASCADE,
  machine_id integer NOT NULL REFERENCES master_lists(id) ON DELETE CASCADE,
  created_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS line_machines_machine_uq      ON line_machines (machine_id);
CREATE UNIQUE INDEX IF NOT EXISTS line_machines_line_machine_uq ON line_machines (line_id, machine_id);
CREATE INDEX        IF NOT EXISTS line_machines_line_idx        ON line_machines (line_id);

-- ── Component deviations ────────────────────────────────────────────────────────
-- Raised per feeder scan, not per changeover. Deliberately separate from the BOM
-- verification bypass (an approval to skip BOM checking for a whole changeover) and from
-- qa_rejections. Rejection keeps the row — the history of what was asked and refused is
-- the point.
CREATE TABLE IF NOT EXISTS component_deviations (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id         integer NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  feeder_number      text NOT NULL,
  bom_item_id        integer,
  standard_component text,
  deviation_component text NOT NULL,
  reason             text NOT NULL,
  remarks            text,
  reference_number   text,
  raised_by          uuid REFERENCES users(id),
  raised_by_name     text,
  raised_at          timestamp NOT NULL DEFAULT now(),
  qa_status          text NOT NULL DEFAULT 'pending',
  qa_approver_id     uuid REFERENCES users(id),
  qa_approver_name   text,
  qa_approved_at     timestamp,
  qa_remarks         text
);
CREATE INDEX IF NOT EXISTS component_deviations_session_idx   ON component_deviations (session_id);
CREATE INDEX IF NOT EXISTS component_deviations_qa_status_idx ON component_deviations (qa_status);

-- ── 200% QA verification setting ────────────────────────────────────────────────
-- Single-row config, same shape as report_output_settings / security_settings. Seeded with
-- splicing_qa_required = TRUE: today's behaviour is the default, and turning the gate OFF
-- is a deliberate admin act. The value is snapshotted onto each session at submission, so
-- flipping it never changes a changeover already in the QA queue.
CREATE TABLE IF NOT EXISTS verification_settings (
  id                   boolean PRIMARY KEY DEFAULT TRUE,
  splicing_qa_required boolean NOT NULL DEFAULT TRUE,
  updated_by           text,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

INSERT INTO verification_settings (id, splicing_qa_required)
VALUES (TRUE, TRUE)
ON CONFLICT (id) DO NOTHING;

-- ── Session references + the QA-gate snapshot ───────────────────────────────────
-- line_name / machine_name stay as the free-text record they have always been, so every
-- historical session and report keeps rendering. These add the structured, filterable
-- reference for new sessions.
-- splicing_qa_required is NULL for every existing session and is READ as TRUE — so a
-- changeover created before this release keeps exactly the gate it was run under.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS line_id              integer REFERENCES approvers(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS machine_id           integer REFERENCES master_lists(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS program_id           uuid    REFERENCES programs(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS splicing_qa_required boolean;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS splicing_qa_mode     text;

-- ── Machine programs get a real machine reference ───────────────────────────────
-- machine_id was free text with no foreign key, so nothing could filter by it. Retyping
-- needs an explicit USING clause, which drizzle-kit does not emit — push aborts with
-- "column machine_id cannot be cast automatically to type integer". Verified before this
-- change: programs, program_versions and program_issues all hold 0 rows and nothing reads
-- them, so the cast is trivial; NULLIF keeps it correct if a blank string ever slipped in.
--
-- Guarded on the current type so the file stays re-runnable: the cast is NOT idempotent —
-- applying it twice tries to NULLIF an already-integer column against '' and errors.
-- Preflight: the cast below aborts the WHOLE migration on any value that is neither exactly '' nor
-- an integer. machine_id was free text, and a machine NAME (e.g. 'SMT-01') was a perfectly
-- reasonable thing to have typed in it. The note above records "programs holds 0 rows" as verified
-- — true of the database this was written against, but not something a later deployment can assume,
-- and what it produces there is a bare "invalid input syntax for type integer" naming no rows and
-- no remedy. Name the offending values instead, so whoever is deploying knows what to fix.
--
-- The WHERE mirrors NULLIF(machine_id, '')::integer exactly: only the empty string is rescued, so
-- a whitespace-only value IS an offender (NULLIF leaves it alone and the cast then rejects it).
DO $$
DECLARE
  offenders text;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'programs'
      AND column_name = 'machine_id'
      AND data_type <> 'integer'
  ) THEN
    SELECT string_agg(DISTINCT machine_id::text, ', ') INTO offenders
    FROM programs
    WHERE machine_id IS NOT NULL
      AND machine_id <> ''
      AND btrim(machine_id) !~ '^[+-]?[0-9]+$';

    IF offenders IS NOT NULL THEN
      RAISE EXCEPTION
        'programs.machine_id holds non-integer value(s): %. Map each to its master_lists.id before running this migration, e.g.  UPDATE programs SET machine_id = (SELECT id FROM master_lists WHERE value = <name> AND category = ''machine'') WHERE machine_id = <name>;',
        offenders;
    END IF;
  END IF;
END $$;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'programs'
      AND column_name = 'machine_id'
      AND data_type <> 'integer'
  ) THEN
    ALTER TABLE programs
      ALTER COLUMN machine_id TYPE integer
      USING NULLIF(machine_id, '')::integer;
  END IF;
END $$;

DO $$
BEGIN
  ALTER TABLE programs
    ADD CONSTRAINT programs_machine_id_master_lists_id_fk
    FOREIGN KEY (machine_id) REFERENCES master_lists(id);
EXCEPTION
  WHEN duplicate_object THEN NULL;  -- already present (fresh installs get it from push)
END $$;
