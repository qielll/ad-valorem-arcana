-- Split monthly bank entries: fee on the 1st, interest on the 28th, pro-rated.
--
-- Background: run_monthly_bank_entries() (defined in
-- 20261109000000_split_fund_and_category.sql) posted both entries on the
-- 1st of the month, with interest as a flat full month:
--   round(balance * interest_rate_yearly / 12, 2)
-- On 2026-12-06 it posted Bank interest Rp6,796.39 (balance 1,359,277).
-- The real bank pays interest on the 28th of each month, for the period
-- 28th -> 28th, pro-rated on the daily balance ("according to the closest
-- saving interest disbursement date and Deposits maturity date"). The
-- bank's 28 Nov disbursement was Rp6,568, Rp228.39 less than the app.
-- There are no separate deposits: Saving Funds is one savings account.
--
-- Decisions (user, 2026-12-06):
-- - Admin fee stays on the 1st (Rp10,000, unchanged).
-- - Day count: 365 (ACT/365, the standard for Indonesian savings
--   interest; 360 is normally used for loans, not savings).
-- - No November backfill: the Rp6,568 paid on 28 Nov stays out of the
--   app by choice, so the app total will remain Rp6,568 below the bank
--   for that month.
-- - The wrong December interest row (Rp6,796.39, 2026-12-06) is to be
--   DELETED, not corrected to 6,568, and the correct December interest
--   is to be posted on 28 Dec. This migration does NOT delete or
--   correct that row: the user deletes it by hand in the SQL Editor
--   (the connector is read-only). Until it is deleted, the unique
--   index transaction_auto_once (account_id, periode_id, where is_auto)
--   will make the 28 Dec interest insert a no-op for December, because
--   the December interest account + periode already has a row.
--
-- New design:
-- - run_monthly_bank_fee(p_date): admin fee only, periode from p_date.
--   Cron: 1st of the month, 00:00 UTC (07:00 WIB).
-- - run_monthly_bank_interest(p_date): interest only, periode from
--   p_date. Period is (p_date - 1 month, p_date], i.e. 28 Nov -> 28 Dec
--   when run on 28 Dec. Interest is the sum over each day in the
--   period of (Saving Funds balance that day * rate / 365), rounded
--   to 2 decimals at the end, not per day.
--   Cron: 28th of the month, 00:00 UTC (07:00 WIB).
-- - Daily Saving Funds balance on day d:
--     opening_balance
--   + allocations to Saving Funds with created_at (WIB date) <= d
--     (allocation has no date column; created_at is the date the
--     allocation was entered, e.g. Dec 2026 allocations were entered
--     2026-12-03. If an allocation is entered late, its interest
--     starts from the entry date, not the 1st of the periode.)
--   - completed fund transactions from Saving Funds dated <= d
--   + repaid_amount for ledgers whose source transaction is from
--     Saving Funds, created <= d
--   + completed account-income transactions feeding Saving Funds
--     (e.g. prior Bank interest rows) dated <= d
--   - completed account-outcome transactions feeding Saving Funds
--     dated <= d
--   Limitation: ledger repaid_amount has no repayment date, so the
--   current repaid_amount is used for every day from the ledger's
--   creation date. Today Saving Funds repaid is 0 (ZenLEAP ledger
--   pending, repaid 0), so this does not affect December.
-- - run_monthly_bank_entries(p_date) is kept as a deprecated wrapper
--   that posts the fee ONLY. It no longer posts interest, so calling
--   it on the 1st cannot post interest early again. Do not schedule
--   it; schedule the two split functions instead.
--
-- Expected December interest under this formula (hand calculation,
-- to check against the bank on 28 Dec -- do NOT expect 6,568, that
-- was the November disbursement):
--   Period 28 Nov -> 28 Dec, 30 days.
--   Nov 29-Dec 2 (4d) balance 1,019,277; Dec 3 (1d) 1,519,277
--   (500,000 allocation entered 3 Dec); Dec 4-28 (25d) 1,359,277
--   (ZenLEAP 160,000 on 4 Dec).
--   Balance-days 39,578,310; interest = 39,578,310 * 0.06 / 365
--   = Rp6,506.02. Verify against the bank's 28 Dec payment; if it
--   differs, the allocation effective date or the day-count basis is
--   the first thing to check, not the formula shape.
--
-- Cron: the old 'monthly-bank-entries' job (1st, calling the old
-- combined function) is unscheduled and replaced by
-- 'monthly-bank-fee' (1st) and 'monthly-bank-interest' (28th).
-- pg_cron must be enabled first (Dashboard -> Database -> Extensions),
-- as in 20261206000000_monthly_bank_cron.sql.

create or replace function run_monthly_bank_fee(
  p_date date default (now() at time zone 'Asia/Jakarta')::date
) returns void language plpgsql as $$
declare
  pol bank_policy%rowtype;
  v_periode uuid;
  v_fee_acc uuid;
  v_fee_cat uuid;
  v_month text := (array['January', 'February', 'March', 'April', 'May', 'June', 'July',
                         'August', 'September', 'October', 'November', 'December'])[extract(month from p_date)];
begin
  select * into pol from bank_policy;
  select id into v_fee_acc from account where account_name = 'Bank Admin Fee';

  insert into category (name, is_system) values ('Auto: Admin fee', true)
    on conflict (name) do nothing;
  select id into v_fee_cat from category where name = 'Auto: Admin fee';

  select id into v_periode from periode
   where periode_month = v_month and periode_year = extract(year from p_date);
  if v_periode is null then
    insert into periode (periode_month, periode_year)
    values (v_month, extract(year from p_date))
    returning id into v_periode;
  end if;

  if pol.admin_fee > 0 and v_fee_acc is not null then
    insert into transaction (transaction_name, amount, transaction_date,
                             transaction_status, account_id, periode_id, category_id, is_auto)
    values ('Bank admin fee', pol.admin_fee, p_date, 'completed', v_fee_acc, v_periode, v_fee_cat, true)
    on conflict do nothing;
  end if;
end $$;

create or replace function run_monthly_bank_interest(
  p_date date default (now() at time zone 'Asia/Jakarta')::date
) returns void language plpgsql as $$
declare
  pol bank_policy%rowtype;
  v_periode uuid;
  v_savings uuid;
  v_int_acc uuid;
  v_int_cat uuid;
  v_start date := (p_date - interval '1 month')::date;
  v_sum numeric;
  v_interest numeric;
  v_month text := (array['January', 'February', 'March', 'April', 'May', 'June', 'July',
                         'August', 'September', 'October', 'November', 'December'])[extract(month from p_date)];
begin
  select * into pol from bank_policy;
  select id into v_savings from fund where fund_name = 'Saving Funds';
  select id into v_int_acc from account where account_name = 'Bank Interest';

  insert into category (name, is_system) values ('Auto: Interest', true)
    on conflict (name) do nothing;
  select id into v_int_cat from category where name = 'Auto: Interest';

  select id into v_periode from periode
   where periode_month = v_month and periode_year = extract(year from p_date);
  if v_periode is null then
    insert into periode (periode_month, periode_year)
    values (v_month, extract(year from p_date))
    returning id into v_periode;
  end if;

  -- Sum of the Saving Funds balance on each day in (v_start, p_date].
  select coalesce(sum(daily_bal), 0) into v_sum
  from generate_series(v_start + 1, p_date, interval '1 day') d(day)
  cross join lateral (
    select
      (select f.opening_balance from fund f where f.id = v_savings)
      + coalesce((select sum(x.amount) from allocation x
                   where x.fund_id = v_savings
                     and (x.created_at at time zone 'Asia/Jakarta')::date <= d.day), 0)
      - coalesce((select sum(t.amount) from transaction t
                   where t.fund_id = v_savings
                     and t.transaction_status = 'completed'
                     and t.transaction_date <= d.day), 0)
      + coalesce((select sum(l.repaid_amount) from ledger l
                   join transaction t on t.id = l.transaction_id
                   where t.fund_id = v_savings
                     and (l.created_at at time zone 'Asia/Jakarta')::date <= d.day), 0)
      + coalesce((select sum(t.amount) from transaction t
                   join account s on s.id = t.account_id
                   where s.feeds_fund_id = v_savings and s.account_type = 'income'
                     and t.transaction_status = 'completed'
                     and t.transaction_date <= d.day), 0)
      - coalesce((select sum(t.amount) from transaction t
                   join account s on s.id = t.account_id
                   where s.feeds_fund_id = v_savings and s.account_type = 'outcome'
                     and t.transaction_status = 'completed'
                     and t.transaction_date <= d.day), 0)
    as daily_bal
  ) b;

  v_interest := round(v_sum * pol.interest_rate_yearly / 365, 2);

  if v_interest > 0 and v_int_acc is not null then
    insert into transaction (transaction_name, amount, transaction_date,
                             transaction_status, account_id, periode_id, category_id, is_auto)
    values ('Bank interest', v_interest, p_date, 'completed', v_int_acc, v_periode, v_int_cat, true)
    on conflict do nothing;
  end if;
end $$;

-- Deprecated wrapper: fee only. Interest is now separate, on the 28th.
create or replace function run_monthly_bank_entries(
  p_date date default (now() at time zone 'Asia/Jakarta')::date
) returns void language plpgsql as $$
begin
  perform run_monthly_bank_fee(p_date);
end $$;

-- Replace the old combined cron job with the two split jobs.
create extension if not exists pg_cron;

do $$
begin
  perform cron.unschedule('monthly-bank-entries');
exception when others then
  null;
end $$;

select cron.schedule(
  'monthly-bank-fee',
  '0 0 1 * *',
  $$select public.run_monthly_bank_fee()$$
);

select cron.schedule(
  'monthly-bank-interest',
  '0 0 28 * *',
  $$select public.run_monthly_bank_interest()$$
);
