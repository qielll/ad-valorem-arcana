-- Operational settlement (8th tab: Operational / OPS).
--
-- A settlement reconciles one planned Operational transaction against
-- what actually happened: planned Rp 10,000, actual Rp 30,000
-- (fund Rp 10,000 + Rp 20,000 from another source), or planned
-- Rp 10,000, spent Rp 6,000, saved Rp 4,000. The Transaction tab
-- cannot represent this: one amount column, transaction_status only
-- planned / completed, no partial status.
--
-- Design (see workspace spec ad-valorem-operational-settlement-spec.md):
-- one settlement per planned row (transaction_id unique). Settling
-- flips that one transaction to completed at the fund amount and
-- inserts one settlement row. It never inserts a second transaction
-- row, except the ledger borrow transaction when the overspend was
-- borrowed from Saving Funds (exactly as saveLedger does today).
-- The borrowed fund can be Saving Funds (via the existing ledger
-- flow, ledger_id set) or Pocket Funds (tracked on the settlement
-- itself, ledger_id null, because saveLedger hardcodes the
-- ledger-source fund and cannot lend from Pocket Funds).
-- Cash repayment landing in between is what makes Pocket Funds
-- viable as a lender: Pocket free after planned is only Rp 108,650
-- in December 2026, about 5 days at Rp 20,000/day.
--
-- Limitation, recorded deliberately: fund_balance / allocation_usage
-- sum transaction rows only, so a Pocket Funds borrow is not
-- reflected in fund_balance until its borrow transaction exists,
-- and a settlement-tracked repayment does not add back to
-- fund_balance.repaid (that column sums ledger.repaid_amount only).
-- The settlement's repaid_amount / repayment_status is the source
-- of truth for a borrowed_fund repayment. A future migration may
-- teach fund_balance to join operational_settlement; do not do it
-- silently here.

create table if not exists public.operational_settlement (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid not null unique references public.transaction (id) on delete cascade,
  planned_amount numeric(12, 2) not null check (planned_amount >= 0),
  actual_amount numeric(12, 2) not null check (actual_amount >= 0),
  fund_amount numeric(12, 2) not null check (fund_amount >= 0),
  cash_amount numeric(12, 2) not null default 0 check (cash_amount >= 0),
  saved_amount numeric(12, 2) not null default 0 check (saved_amount >= 0),
  cash_source text not null check (cash_source in ('cash_income', 'borrowed_saving', 'borrowed_fund')),
  borrowed_fund_id uuid references public.fund (id) on delete set null,
  borrowed_amount numeric(12, 2) not null default 0 check (borrowed_amount >= 0),
  repaid_amount numeric(12, 2) not null default 0 check (repaid_amount >= 0),
  repayment_status text not null default 'pending'
    check (repayment_status in ('pending', 'partial', 'paid')),
  ledger_id uuid references public.ledger (id) on delete set null,
  status text not null default 'pending'
    check (status in ('pending', 'partial', 'reconciled')),
  note text,
  settled_at timestamptz,
  created_at timestamptz not null default now(),
  check (repaid_amount <= borrowed_amount),
  check (actual_amount = fund_amount + cash_amount + borrowed_amount)
);

create index if not exists operational_settlement_transaction_idx
  on public.operational_settlement (transaction_id);
create index if not exists operational_settlement_borrowed_fund_idx
  on public.operational_settlement (borrowed_fund_id);

-- Row level security: mirror transaction — only signed-in users.
-- No anon policy, matching every other table in this app.
alter table public.operational_settlement enable row level security;

create policy "signed-in users manage operational_settlement"
  on public.operational_settlement
  for all to authenticated using (true) with check (true);
