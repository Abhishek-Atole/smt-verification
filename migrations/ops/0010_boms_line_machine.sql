-- 0010_boms_line_machine.sql
-- A BOM is tagged with the line and machine it runs on, so a changeover's line and
-- machine follow from the BOM being run rather than being chosen separately and able to
-- disagree with it.
--
-- Both nullable, deliberately. Every BOM that exists already has neither, and an untagged
-- BOM must keep working — it falls back to choosing the line and machine by hand, exactly
-- as today. Nothing is rejected retroactively and nothing is backfilled with a guess.
--
-- No foreign keys here: line rows live in approvers (category='line') and machines in
-- master_lists, and both are editable rosters — a deleted machine must not block a BOM
-- edit. Validity is enforced at the API layer instead, where the line→machine roster
-- (line_machines) is available to check against.
--
-- Idempotent: safe to re-run.

ALTER TABLE boms ADD COLUMN IF NOT EXISTS line_id    integer;
ALTER TABLE boms ADD COLUMN IF NOT EXISTS machine_id integer;
