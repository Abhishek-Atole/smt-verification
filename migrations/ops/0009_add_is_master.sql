-- 0009_add_is_master.sql
-- Marks the master (break-glass) account so admin listings can exclude it.
--
-- WHY A FLAG AND NOT A HARDCODED ID: the master's employee_id is deliberately absent from
-- this repo. If the filter matched on the literal id, anyone reading the source would learn
-- the most privileged login in the system — which defeats the point of it. The column is set
-- by scripts/reset-admin.mjs --master at provisioning time, so the id lives only in the
-- database.
--
-- Additive, defaulted, and inert until a row is marked: until something sets it true, the
-- filtering this enables changes nothing.
--
-- Idempotent: safe to re-run.

ALTER TABLE users ADD COLUMN IF NOT EXISTS is_master boolean NOT NULL DEFAULT false;
