-- 0013_loading_qa_gate.sql
-- A second 200% QA gate, for LOADING, to sit beside the existing splicing one.
--
-- THE ASK. Only the splicing gate could be switched off; loading always went to pending_qa and
-- waited for a QA officer. The two stages now have independent toggles.
--
-- THE SHAPE. Mirrors verification_settings.splicing_qa_required exactly, because the two gates
-- must behave identically or the pair is confusing:
--   * `loading_qa_required` on the single-row config, NOT NULL DEFAULT TRUE;
--   * `loading_qa_required` / `loading_qa_mode` ('qa' | 'auto') snapshotted on the session when
--     the load completes, so flipping the setting never retroactively changes a changeover
--     already sitting in the QA queue.
--
-- THE DEFAULT IS LOAD-BEARING. TRUE means every existing install behaves exactly as before
-- until someone deliberately switches it off — a missing row or a NULL column must read as
-- REQUIRED, never as "gate off". Turning a quality gate off is a deliberate act.
--
-- BOTH COLUMNS NULLABLE on sessions: every changeover created before this has neither, and NULL
-- is read as TRUE (the behaviour it already went through).
--
-- Additive only — no existing value is read or rewritten. Idempotent: safe to re-run.

ALTER TABLE verification_settings
  ADD COLUMN IF NOT EXISTS loading_qa_required boolean NOT NULL DEFAULT true;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS loading_qa_required boolean;

ALTER TABLE sessions
  ADD COLUMN IF NOT EXISTS loading_qa_mode text;
