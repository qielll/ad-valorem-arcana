-- Schedule the monthly bank entries (admin fee + interest) with pg_cron.
--
-- Background: run_monthly_bank_entries() is defined in
-- 20261109000000_split_fund_and_category.sql but nothing ever called it,
-- so no "Bank admin fee" / "Bank interest" rows were posted in November
-- or December 2026. This migration schedules it instead of relying on
-- a manual run.
--
-- Timing: '0 0 1 * *' is 00:00 UTC on the 1st of each month, which is
-- 07:00 WIB on the 1st. The function itself uses Asia/Jakarta for the
-- date, so it posts to the right periode.
--
-- Idempotency: running the function twice in a month does not duplicate
-- the entries — the auto entries are guarded by a unique index on
-- (account_id, periode_id) for is_auto transactions.
--
-- pg_cron on Supabase: the extension is normally enabled via
-- Dashboard -> Database -> Extensions. If the CREATE EXTENSION line
-- below fails on the hosted project, enable pg_cron there first and
-- re-run this migration. (It needs database superuser / extension
-- privileges that db push may not have on its own.)

create extension if not exists pg_cron;

-- cron.schedule() with an existing job name updates that job, so
-- re-running this migration replaces the schedule rather than
-- creating a duplicate.
select cron.schedule(
  'monthly-bank-entries',
  '0 0 1 * *',
  $$select public.run_monthly_bank_entries()$$
);
