-- Pay Ledger (Opsi A): transaksi pembayaran terhubung ke baris ledger.
--
-- 1) Kolom penghubung transaction.ledger_id. Transaksi pembayaran yang dibuat
--    fitur Pay Ledger (web "Pay" / bot /pay) menunjuk ke ledger yang dibayar;
--    ledger.transaction_id (transaksi pembuat ledger) TIDAK berubah.
--    on delete set null: bila baris ledger dihapus, transaksi pembayaran
--    menjadi transaksi biasa (riwayat pengeluarannya tetap ada).
-- 2) Perbaikan view bank_balance (koreksi scope 2026-12-02): pengurangan
--    sum(repaid_amount) di bucket spending dirancang untuk alur manual
--    (Paid dinaikkan tanpa transaksi; uang diasumsikan keluar dari bank
--    spending di luar sistem). Begitu pembayaran tercatat sebagai transaksi,
--    porsi itu terhitung dua kali. Sekarang hanya porsi repaid yang TIDAK
--    didukung transaksi pembayaran yang dikurangkan dari bucket spending;
--    porsi bertransaksi sudah mendebit bucket fund pembayarnya sendiri.
--    View fund_balance tidak berubah.

alter table transaction
  add column ledger_id uuid references ledger(id) on delete set null;

create index transaction_ledger_idx on transaction (ledger_id);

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
         and t.transaction_status = 'completed')                    -- belanja dana bank spending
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
