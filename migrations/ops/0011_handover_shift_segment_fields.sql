-- 0011_handover_shift_segment_fields.sql
-- One changeover_operators handover row = one shift SEGMENT. The outgoing operator records
-- what their shift produced and any remark; the incoming operator records which supervisor
-- and QA they are continuing under. Together that is what lets the report be shift-wise
-- (Module 6.3) instead of naming one supervisor for the whole changeover.
--
-- production_qty is that shift's OWN output, NOT a running total: the morning operator enters
-- 1200, the second-shift operator later enters 900, and the session total is the sum — no
-- operator has to know what came before them. It lives here rather than on sessions because
-- sessions.total_production_quantity is already spoken for: that is the figure entered at
-- CLOSURE (Module 3.1), a different number captured at a different moment by a different
-- operator. Overwriting it at each handover would destroy the closure record.
--
-- supervisor_name / qa_name here are the CONTINUATION record (spec 4.5, named at accept) and
-- deliberately coexist with the session-level pair, which remains the creation-time record
-- that every existing report already reads. The report shows both, labelled — nothing that
-- exists today changes meaning.
--
-- All three nullable, deliberately:
--   * every row that predates this change has none of them;
--   * a REJECTED handover never reaches the accept step, so it keeps null supervisor/QA;
--   * "production_qty is required" is enforced at the API, where it can be refused with a
--     readable message. A NOT NULL column here would instead reject the STATEMENT, which the
--     handover route could not tell apart from any other database failure.
--
-- No foreign keys: these are free-text names, matching the rest of the handover record
-- (changeover_operators.role/status are plain text too, not enums).
--
-- Idempotent: safe to re-run.

ALTER TABLE changeover_operators ADD COLUMN IF NOT EXISTS production_qty  integer;
ALTER TABLE changeover_operators ADD COLUMN IF NOT EXISTS supervisor_name text;
ALTER TABLE changeover_operators ADD COLUMN IF NOT EXISTS qa_name         text;
