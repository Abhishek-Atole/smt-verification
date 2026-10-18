-- 0008_widen_employee_id.sql
-- users.employee_id is varchar(20) in every existing database, but the Drizzle schema
-- declares it as `text` — the two have disagreed, and any id longer than 20 characters is
-- rejected with "value too long for type character varying(20)".
--
-- Widening to text makes the database match the schema that was always meant to describe
-- it. Additive and lossless: every existing value stays exactly as it is, and the only
-- thing that changes is that long ids now fit.
--
-- Idempotent: safe to re-run.

ALTER TABLE users
  ALTER COLUMN employee_id TYPE text;
