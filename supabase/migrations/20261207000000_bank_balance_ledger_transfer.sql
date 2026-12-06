-- Fix bank_balance double-count on repayment of a spending-bank borrow.
--
-- Background: PR #6 (merged 2026-12-05, af6eb877) makes a Pocket Funds
-- borrow create a completed `Borrow:` transaction + a ledger row at settle
-- time, so repayment goes through payLedger like a Saving Funds borrow.
-- A ledger payment is a transfer, not new spending — but bank_balance
-- treats every completed transaction from a spending-bank fund as
-- spending. Trace for a Day 1-style settlement (planned 10,000,
-- actual 38,000, borrowed 28,000 from Pocket Funds):
--
--   At settle: Borrow tx (Pocket, spending bank) subtracts 28,000 once,
--     spending 510,271 -> 482,271. Correct.
--   On repay via payLedger: the `Pay:` tx from Operational Funds
--     (spending bank) subtracts 28,000 again, while the restoration
--     (ledger.repaid_amount -> Pocket fund_balance.repaid) only exists
--     inside fund_balance, which the spending bucket of bank_balance
--     never reads. Spending would fall to 454,271 (with the
--     20261202 guard) or 426,271 (without it), understated by 28,000
--     against the intended 482,271.
--
-- Why a Saving Funds borrow does NOT double-count: its borrow tx debits
-- the savings bucket via fund_balance.spent, and on repay the savings
-- bucket is restored via fund_balance.repaid (+28,000), which exactly
-- offsets the Pay tx (-28,000) in the spending bucket. Net total 0,
-- which is right for an internal transfer.
--
-- Fix (one term): exclude from the spending bucket's fund-spending
-- subquery any completed transaction that is a ledger payment
-- (ledger_id set) for a ledger whose borrow transaction came from a
-- spending-bank fund. Saving-funded ledgers are untouched, so their
-- Pay txs still count and still balance the savings restoration.
--
-- Legacy settlements are untouched and already correct: the Day 1
-- settlement 833a8d2d has ledger_id null, so its `Repay:` tx
-- (ledger_id null) still counts — correctly, because its 28,000 borrow
-- was never subtracted at settle, so the repayment subtraction is the
-- first and only one. Do NOT add the settlement's repaid_amount back
-- here; that would push spending back up to 510,271.
--
-- This migration restates the whole bank_balance view, including the
-- 20261202 guard (only the repaid portion NOT backed by a payment
-- transaction is subtracted), so it is correct whether or not
-- 20261202 was applied to the live database. fund_balance and
-- allocation_usage are unchanged. No app code changes: payLedger
-- already sets ledger_id on payment transactions.
--
-- Expected effect (new Pocket-borrow settlement, Day 1 numbers):
-- settle -> spending 482,271; repay 28,000 -> spending stays 482,271.
-- Verify after push with: select * from bank_balance; and by
-- re-running the December figures before relying on the reading.

create or replace view bank_balance with (security_invoker = true) as
select 'savings'::text as bank,
  (select coalesce(sum(fb.opening_balance + fb.allocated - fb.spent + fb.repaid + fb.extra_in - fb.extra_out), 0)
     from fund_balance fb
     join fund f on f.id = fb.fund_id
     where f.bank = 'savings') as balance
union all
select 'spending'::text,
  (select coalesce(sum(opening_balance), 0) from fund where bank = 'spending')
  + (select coalesce(sum(t.amount), 0) from transaction t
       join account a on a.id = t.account_id
       where a.bank = 'spending' and a.account_type = 'income'
         and t.transaction_status = 'completed')                    -- gaji masuk
  - (select coalesce(sum(t.amount), 0) from transaction t
       join fund f on f.id = t.fund_id
       where f.bank = 'spending'
         and t.transaction_status = 'completed'                     -- belanja dana bank spending
         and not exists (                                           -- kecuali pembayaran ledger
           select 1 from ledger l                                   -- untuk pinjaman dari dana
           join transaction bt on bt.id = l.transaction_id          -- bank spending (mis. Pocket):
           join fund bf on bf.id = bt.fund_id                      -- itu transfer internal,
           where l.id = t.ledger_id and bf.bank = 'spending'))      -- bukan belanja baru
  - (select coalesce(sum(t.amount), 0) from transaction t
       join account a on a.id = t.account_id
       where a.bank = 'spending' and a.account_type = 'outcome'
         and t.transaction_status = 'completed')                    -- biaya admin bank
  - (select coalesce(sum(x.amount), 0) from allocation x
       join fund f on f.id = x.fund_id
       where f.bank = 'savings')                                    -- dipindah ke savings
  - (select coalesce(sum(greatest(l.repaid_amount
       - coalesce((select sum(p.amount) from transaction p
                    where p.ledger_id = l.id), 0), 0)), 0)
       from ledger l);                                              -- pembayaran ledger ke savings (hanya porsi manual)
