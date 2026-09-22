-- 0014_deviation_qa_detail_and_attachments.sql
-- The QA side of a component deviation, and the deviation paperwork.
--
-- WHAT THIS ADDS
--   1. qa_detail        — QA's full write-up of the deviation (its nature, and what changed).
--                         Separate from qa_remarks, which is the short note carried with the
--                         approve/reject decision; this is the record, not the verdict.
--   2. include_in_report — whether the deviation is printed in the changeover report. FALSE
--                         keeps the record on the server and out of the PDF/XLSX. Defaults TRUE
--                         so nothing that already exists silently disappears from a report.
--   3. deviation_attachments — the uploaded copy (scan or photo of the signed deviation).
--
-- WHY THE ATTACHMENT LIVES IN THE DATABASE
--   The client's application tree is locked to root:smt-app and the service may only write to a
--   small set of carved-out directories, so a photo directory would need a permission carve-out
--   in lock-app-dir.sh or the service could not write to it. More decisively, files on disk are
--   left behind by a database restore: restoring the pg_dump would bring back the deviation row
--   with a file_path pointing at an image that no longer matches. Stored here, the image travels
--   with its record and with the backup.
--
--   Images are re-encoded to WebP on upload (routes/deviations.ts) so a phone photo costs a
--   fraction of its original bytes. original_mime_type / original_size_bytes keep it visible
--   what was uploaded and how much the conversion saved.
--
-- Additive only — two nullable/defaulted columns and one new table. No existing value is read or
-- rewritten. Idempotent: safe to re-run.

ALTER TABLE component_deviations
  ADD COLUMN IF NOT EXISTS qa_detail text;

ALTER TABLE component_deviations
  ADD COLUMN IF NOT EXISTS include_in_report boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS deviation_attachments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  deviation_id        uuid NOT NULL REFERENCES component_deviations(id) ON DELETE CASCADE,
  filename            text NOT NULL,
  mime_type           text NOT NULL,
  size_bytes          integer NOT NULL,
  data                bytea NOT NULL,
  original_mime_type  text,
  original_size_bytes integer,
  uploaded_by         uuid REFERENCES users(id),
  uploaded_by_name    text,
  uploaded_at         timestamp NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS deviation_attachments_deviation_idx
  ON deviation_attachments (deviation_id);
