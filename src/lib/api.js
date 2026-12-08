import { supabase } from './supabase.js'
import { MONTHS, fmtDate, fmtNum, parseDate, parseNum, parsePeriod, periodRange } from './format.js'

// Lapisan data: UI bekerja dengan baris datar (flat rows), berkas ini menerjemahkan
// ke dan dari bentuk database. Sejak pemisahan skema, tabel sumber uang ada tiga:
//   account  = saluran pemasukan/pengeluaran (gaji, bunga, biaya admin)
//   fund     = dana anggaran yang punya saldo (dulu baris account dengan is_fund)
//   category = kategori transaksi (dulu teks bebas transaction_category)
// Transaksi menunjuk ke TEPAT SATU sumber: account_id ATAU fund_id.

function check(error) {
  if (error) throw new Error(error.message)
}

const need = (cond, message) => {
  if (!cond) throw new Error(message)
}

/* ---------- periode ---------- */

const monthOrder = (name) => MONTHS.findIndex((m) => m.toLowerCase() === name.toLowerCase())

const toPeriodRow = (p) => ({
  id: p.id,
  name: `${p.periode_month} ${p.periode_year}`,
  ...periodRange(p.periode_month, p.periode_year),
})

async function fetchPeriods() {
  const { data, error } = await supabase.from('periode').select('id, periode_month, periode_year')
  check(error)
  return (data ?? [])
    .sort((a, b) => b.periode_year - a.periode_year || monthOrder(b.periode_month) - monthOrder(a.periode_month))
    .map(toPeriodRow)
}

async function ensurePeriod(month, year) {
  const name = MONTHS[month]
  const found = await supabase
    .from('periode')
    .select('id')
    .eq('periode_month', name)
    .eq('periode_year', year)
    .limit(1)
    .maybeSingle()
  check(found.error)
  if (found.data) return found.data.id

  const created = await supabase
    .from('periode')
    .insert({ periode_month: name, periode_year: year })
    .select('id')
    .single()
  check(created.error)
  return created.data.id
}

const periodIdFor = (iso) => {
  const [y, m] = iso.split('-').map(Number)
  return ensurePeriod(m - 1, y)
}

/* ---------- account (saluran) ---------- */

const cap = (s) => (s ? s[0].toUpperCase() + s.slice(1) : '')

async function fetchAccounts() {
  const [acc, funds] = await Promise.all([
    supabase
      .from('account')
      .select('id, account_name, account_type, bank, feeds_fund_id, is_system')
      .order('created_at', { ascending: true }),
    supabase.from('fund').select('id, fund_name'),
  ])
  check(acc.error)
  check(funds.error)
  const fundName = new Map((funds.data ?? []).map((f) => [f.id, f.fund_name]))
  return (acc.data ?? []).map((a) => ({
    id: a.id,
    name: a.account_name,
    type: a.account_type === 'income' ? 'in' : 'out',
    label: a.account_type === 'income' ? 'Income' : 'Outcome',
    bank: cap(a.bank),
    feeds: a.feeds_fund_id ? (fundName.get(a.feeds_fund_id) ?? '') : '',
    system: a.is_system,
    // Akun sistem (bunga & biaya admin) diisi job bulanan, tidak ditawarkan untuk entri baru.
    auto: a.is_system,
  }))
}

/* ---------- fund (dana anggaran) ---------- */

async function fetchFunds() {
  const [funds, bal] = await Promise.all([
    supabase
      .from('fund')
      .select('id, fund_name, bank, opening_balance, is_ledger_source')
      .order('created_at', { ascending: true }),
    supabase.from('fund_balance').select('*'),
  ])
  check(funds.error)
  check(bal.error)
  const byId = new Map((bal.data ?? []).map((b) => [b.fund_id, b]))
  return (funds.data ?? []).map((f) => {
    const b = byId.get(f.id)
    const balance = b
      ? Number(b.opening_balance) + Number(b.allocated) - Number(b.spent) + Number(b.repaid) + Number(b.extra_in) - Number(b.extra_out)
      : null
    return {
      id: f.id,
      name: f.fund_name,
      bank: cap(f.bank),
      role: f.is_ledger_source ? 'Ledger fund' : 'Fund',
      isLedgerSource: f.is_ledger_source,
      opening: fmtNum(f.opening_balance),
      balance: balance === null ? '' : fmtNum(balance),
      free: balance === null ? '' : fmtNum(balance - Number(b.planned)),
    }
  })
}

/* ---------- category (kategori transaksi) ---------- */

async function fetchCategories() {
  const [cats, txs] = await Promise.all([
    supabase.from('category').select('id, name, is_system').order('created_at', { ascending: true }),
    supabase.from('transaction').select('category_id'),
  ])
  check(cats.error)
  check(txs.error)
  const used = new Map()
  for (const t of txs.data ?? []) {
    if (t.category_id) used.set(t.category_id, (used.get(t.category_id) ?? 0) + 1)
  }
  return (cats.data ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    system: c.is_system,
    kind: c.is_system ? 'System' : 'Normal',
    used: fmtNum(used.get(c.id) ?? 0),
  }))
}

// Dipakai entri ledger dan job lain di frontend: kategori sistem dibuat bila belum ada.
async function ensureCategoryId(name) {
  const found = await supabase.from('category').select('id').eq('name', name).limit(1).maybeSingle()
  check(found.error)
  if (found.data) return found.data.id
  const created = await supabase
    .from('category')
    .insert({ name, is_system: true })
    .select('id')
    .single()
  check(created.error)
  return created.data.id
}

/* ---------- transaksi ---------- */

async function fetchTransactions() {
  const { data, error } = await supabase
    .from('transaction')
    .select(
      'id, transaction_name, amount, transaction_date, transaction_status, is_planned, ledger_id, account:account_id(account_name, account_type), fund:fund_id(fund_name), category:category_id(name)',
    )
    .order('transaction_date', { ascending: false })
    .order('created_at', { ascending: false })
    .limit(1000)
  check(error)
  return (data ?? []).map((t) => ({
    id: t.id,
    name: t.transaction_name,
    category: t.category?.name ?? '',
    status: t.transaction_status,
    planned: t.is_planned,
    // Nama sumber uang: nama account untuk saluran, nama fund untuk dana.
    account: t.account?.account_name ?? t.fund?.fund_name ?? '',
    // Dana selalu pengeluaran; saluran mengikuti account_type miliknya.
    type: t.fund ? 'out' : t.account?.account_type === 'income' ? 'in' : 'out',
    amount: fmtNum(t.amount),
    date: fmtDate(t.transaction_date),
    // Terisi hanya pada transaksi pembayaran ledger (fitur Pay Ledger).
    ledgerId: t.ledger_id ?? null,
  }))
}

/* ---------- ledger ---------- */

async function fetchLedger() {
  const { data, error } = await supabase
    .from('ledger')
    .select(
      'id, repaid_amount, repayment_status, transaction:transaction_id(id, transaction_name, amount, transaction_date)',
    )
    .order('created_at', { ascending: false })
  check(error)
  return (data ?? [])
    .filter((l) => l.transaction)
    .map((l) => {
      const amount = Number(l.transaction.amount)
      const paid = Number(l.repaid_amount)
      return {
        id: l.id,
        txId: l.transaction.id,
        name: l.transaction.transaction_name,
        amount: fmtNum(amount),
        paid: fmtNum(paid),
        unpaid: fmtNum(Math.max(0, amount - paid)),
        status: { paid: 'Paid off', partial: 'Partial', pending: 'Unpaid' }[l.repayment_status] ?? 'Unpaid',
        date: fmtDate(l.transaction.transaction_date),
      }
    })
}

/* ---------- operational settlement ---------- */

// Reconciliation layer for planned Operational transactions. One
// settlement per planned row (transaction_id unique in the DB).
// The settlement never inserts a second transaction row, except the
// ledger borrow transaction when the overspend was borrowed from
// Saving Funds (exactly as saveLedger does today).
async function fetchOperationalSettlements() {
  const [sets, funds] = await Promise.all([
    supabase
      .from('operational_settlement')
      .select(
        'id, transaction_id, planned_amount, actual_amount, fund_amount, cash_amount, saved_amount, cash_source, borrowed_fund_id, borrowed_amount, repaid_amount, repayment_status, ledger_id, status, settled_at, transaction:transaction_id(id, transaction_name, amount, transaction_date, transaction_status)',
      )
      .order('created_at', { ascending: false }),
    supabase.from('fund').select('id, fund_name'),
  ])
  check(sets.error)
  check(funds.error)
  const fundName = new Map((funds.data ?? []).map((f) => [f.id, f.fund_name]))
  return (sets.data ?? [])
    .filter((s) => s.transaction)
    .map((s) => {
      const planned = Number(s.planned_amount)
      const actual = Number(s.actual_amount)
      const borrowed = Number(s.borrowed_amount)
      const paid = Number(s.repaid_amount)
      return {
        id: s.id,
        txId: s.transaction_id,
        name: s.transaction.transaction_name,
        date: fmtDate(s.transaction.transaction_date),
        planned: fmtNum(planned),
        actual: fmtNum(actual),
        fund: fmtNum(s.fund_amount),
        cash: fmtNum(s.cash_amount),
        saved: fmtNum(s.saved_amount),
        borrowed: fmtNum(borrowed),
        borrowedFund: s.borrowed_fund_id ? (fundName.get(s.borrowed_fund_id) ?? '') : '',
        cashSource: s.cash_source,
        paid: fmtNum(paid),
        unpaid: fmtNum(Math.max(0, borrowed - paid)),
        repaymentStatus: s.repayment_status,
        ledgerId: s.ledger_id ?? null,
        status:
          { pending: 'Pending', partial: 'Partial', reconciled: 'Reconciled' }[s.status] ?? s.status,
        statusValue: s.status,
      }
    })
}

/* ---------- alokasi ---------- */

async function fetchAllocations() {
  const [al, use] = await Promise.all([
    supabase
      .from('allocation')
      .select('id, amount, periode:periode_id(periode_month, periode_year), fund:fund_id(fund_name)'),
    supabase.from('allocation_usage').select('allocation_id, used'),
  ])
  check(al.error)
  check(use.error)
  const used = new Map((use.data ?? []).map((u) => [u.allocation_id, Number(u.used)]))
  return (al.data ?? [])
    .filter((a) => a.periode && a.fund)
    .sort(
      (a, b) =>
        b.periode.periode_year - a.periode.periode_year ||
        monthOrder(b.periode.periode_month) - monthOrder(a.periode.periode_month) ||
        a.fund.fund_name.localeCompare(b.fund.fund_name),
    )
    .map((a) => {
      const amount = Number(a.amount)
      const u = used.get(a.id) ?? 0
      return {
        id: a.id,
        period: `${a.periode.periode_month} ${a.periode.periode_year}`,
        account: a.fund.fund_name,
        amount: fmtNum(amount),
        used: fmtNum(u),
        pct: amount > 0 ? `${Math.round((u / amount) * 100)}%` : '-',
      }
    })
}

/** Saldo riil tiap bank ({ savings, spending }), dari view bank_balance. */
export async function fetchBanks() {
  const { data, error } = await supabase.from('bank_balance').select('bank, balance')
  check(error)
  return Object.fromEntries((data ?? []).map((b) => [b.bank, Number(b.balance)]))
}

/** Kedelapan daftar, urutannya sama dengan LISTS di lists.jsx. */
export async function fetchAll() {
  return Promise.all([
    fetchTransactions(),
    fetchAccounts(),
    fetchLedger(),
    fetchPeriods(),
    fetchAllocations(),
    fetchFunds(),
    fetchCategories(),
    fetchOperationalSettlements(),
  ])
}

/* ---------- penyimpanan ---------- */

const text = (v) => String(v ?? '').trim()

async function saveTransaction(d, ctx, id) {
  // Transaksi pembayaran ledger diatur dari tab Ledger, bukan diedit di sini —
  // mengubah nominalnya di sini akan membuat Paid di ledger tidak sinkron.
  need(
    !(id && d.ledgerId),
    "This transaction is a ledger payment and can't be edited. To change it, adjust the Paid amount on the Ledger tab.",
  )
  need(text(d.name), 'Name is required.')
  // Sumber uang dicari berdasarkan nama di kedua tabel; nama tidak boleh bentrok
  // antar account dan fund (diperiksa saat menyimpan account/fund).
  const fund = (ctx.funds ?? []).find((f) => f.name === d.account)
  const account = fund ? null : (ctx.accounts ?? []).find((a) => a.name === d.account)
  need(fund || account, 'Pick an account or fund first (add one on the Accounts or Funds list if there are none).')
  const amount = parseNum(d.amount)
  need(amount !== null && amount > 0, 'Amount must be a number greater than 0.')
  const date = parseDate(d.date)
  need(date, 'Date must look like 28 Oct 2026 or 2026-10-28.')
  const category = text(d.category)
    ? (ctx.categories ?? []).find((c) => c.name === text(d.category))
    : null
  need(!text(d.category) || category, 'Pick a category from the Category list (or leave it empty).')

  const row = {
    transaction_name: text(d.name),
    category_id: category?.id ?? null,
    amount,
    transaction_date: date,
    account_id: account?.id ?? null,
    fund_id: fund?.id ?? null,
    periode_id: await periodIdFor(date),
    transaction_status: d.status === 'planned' ? 'planned' : 'completed',
  }
  // is_planned berarti "dianggarkan lebih dulu": diset saat planned, dipertahankan saat ditandai selesai.
  if (d.status === 'planned') row.is_planned = true
  const { error } = id
    ? await supabase.from('transaction').update(row).eq('id', id)
    : await supabase.from('transaction').insert({ is_planned: false, ...row })
  check(error)
}

async function saveAccount(d, ctx, id) {
  need(text(d.name), 'Name is required.')
  need(
    !(ctx.funds ?? []).some((f) => f.name === text(d.name) && f.id !== id),
    'A fund already uses this name. Names must be unique across accounts and funds.',
  )
  const feeds = text(d.feeds) ? (ctx.funds ?? []).find((f) => f.name === text(d.feeds)) : null
  need(!text(d.feeds) || feeds, 'Pick a fund for Feeds (or leave it empty).')
  const row = {
    account_name: text(d.name),
    account_type: d.type === 'in' ? 'income' : 'outcome',
    bank: text(d.bank).toLowerCase() || null,
    feeds_fund_id: feeds?.id ?? null,
    // is_system tidak diubah dari UI: akun sistem dibuat lewat migrasi/job.
  }
  const { error } = id
    ? await supabase.from('account').update(row).eq('id', id)
    : await supabase.from('account').insert(row)
  check(error)
}

async function saveFund(d, ctx, id) {
  need(text(d.name), 'Name is required.')
  need(
    !(ctx.accounts ?? []).some((a) => a.name === text(d.name) && a.id !== id),
    'An account already uses this name. Names must be unique across accounts and funds.',
  )
  const bank = text(d.bank).toLowerCase()
  need(bank, 'A fund needs a bank (Savings or Spending).')
  const opening = text(d.opening) === '' ? 0 : parseNum(d.opening)
  need(opening !== null, 'Opening must be a number.')
  const row = {
    fund_name: text(d.name),
    bank,
    is_ledger_source: d.role === 'Ledger fund',
    opening_balance: opening,
  }
  const { error } = id
    ? await supabase.from('fund').update(row).eq('id', id)
    : await supabase.from('fund').insert(row)
  check(error)
}

async function saveCategory(d, original, id) {
  need(text(d.name), 'Name is required.')
  need(!original?.system, 'System categories cannot be changed.')
  const row = { name: text(d.name) }
  const { error } = id
    ? await supabase.from('category').update(row).eq('id', id)
    : await supabase.from('category').insert(row)
  check(error)
}

async function saveLedger(d, original) {
  need(text(d.name), 'Expense name is required.')
  const amount = parseNum(d.amount)
  need(amount !== null && amount > 0, 'Amount must be a number greater than 0.')
  const paid = parseNum(d.paid ?? '0') ?? 0
  need(paid >= 0 && paid <= amount, 'Paid must be between 0 and the amount.')
  const date = parseDate(d.date)
  need(date, 'Date must look like 28 Oct 2026 or 2026-10-28.')
  const status = paid >= amount ? 'paid' : paid > 0 ? 'partial' : 'pending'
  const periode_id = await periodIdFor(date)

  if (original) {
    const t = await supabase
      .from('transaction')
      .update({ transaction_name: text(d.name), amount, transaction_date: date, periode_id })
      .eq('id', original.txId)
    check(t.error)
    const l = await supabase
      .from('ledger')
      .update({ repaid_amount: paid, repayment_status: status })
      .eq('id', original.id)
    check(l.error)
    return
  }

  // Entri ledger selalu milik sebuah transaksi, jadi entri baru membuat keduanya.
  // Transaksinya dibelanjakan dari dana sumber ledger (Saving Funds).
  const src = await supabase.from('fund').select('id').eq('is_ledger_source', true).limit(1).maybeSingle()
  check(src.error)
  need(src.data, 'No ledger source fund found (set is_ledger_source on Saving Funds).')
  const t = await supabase
    .from('transaction')
    .insert({
      transaction_name: text(d.name),
      category_id: await ensureCategoryId('Ledger'),
      amount,
      transaction_date: date,
      transaction_status: 'completed',
      account_id: null,
      fund_id: src.data.id,
      periode_id,
    })
    .select('id')
    .single()
  check(t.error)
  const l = await supabase
    .from('ledger')
    .insert({ transaction_id: t.data.id, repaid_amount: paid, repayment_status: status })
  if (l.error) {
    await supabase.from('transaction').delete().eq('id', t.data.id)
    check(l.error)
  }
}

/**
 * Membayar satu baris ledger dari sebuah fund (Pay Ledger, Opsi A).
 * Dua tulis berurutan: (1) insert transaksi pembayaran (ledger_id terisi,
 * kategori sistem "Ledger", selalu completed dan fund-only), lalu
 * (2) naikkan repaid_amount + hitung ulang status ledger. Bila tulis kedua
 * gagal, transaksi pembayaran dihapus lagi (rollback — pola saveLedger).
 * `ledgerRow` adalah baris UI dari fetchLedger; `draft` = { fund, amount, date }
 * dalam bentuk UI (nama fund, teks nominal, teks tanggal).
 */
export async function payLedger(ledgerRow, draft, ctx) {
  const fund = (ctx.funds ?? []).find((f) => f.name === draft.fund)
  need(fund, 'Pick the paying fund first.')
  const amount = parseNum(draft.amount)
  need(amount !== null && amount > 0, 'Payment amount must be a number greater than 0.')
  const date = parseDate(draft.date)
  need(date, 'Date must look like 28 Oct 2026 or 2026-10-28.')

  // Baca ulang angka ledger dari database (bukan dari baris UI) supaya guard akurat.
  const fresh = await supabase
    .from('ledger')
    .select('id, repaid_amount, transaction:transaction_id(transaction_name, amount)')
    .eq('id', ledgerRow.id)
    .single()
  check(fresh.error)
  const total = Number(fresh.data.transaction?.amount ?? 0)
  const paid = Number(fresh.data.repaid_amount ?? 0)
  need(total > 0, 'Ledger entry not found.')
  need(
    paid + amount <= total,
    `Payment exceeds the unpaid remainder (${fmtNum(total - paid)} left).`,
  )

  const t = await supabase
    .from('transaction')
    .insert({
      transaction_name: `Pay: ${fresh.data.transaction.transaction_name}`,
      category_id: await ensureCategoryId('Ledger'),
      amount,
      transaction_date: date,
      transaction_status: 'completed',
      is_planned: false,
      account_id: null,
      fund_id: fund.id,
      periode_id: await periodIdFor(date),
      ledger_id: ledgerRow.id,
    })
    .select('id')
    .single()
  check(t.error)

  const newPaid = paid + amount
  const l = await supabase
    .from('ledger')
    .update({
      repaid_amount: newPaid,
      repayment_status: newPaid >= total ? 'paid' : 'partial',
    })
    .eq('id', ledgerRow.id)
  if (l.error) {
    // Rollback: hapus transaksi pembayaran yang baru dibuat.
    await supabase.from('transaction').delete().eq('id', t.data.id)
    check(l.error)
  }
  return t.data.id
}

/* ---------- operational settlement ---------- */

// Settle one planned Operational transaction. Draft (from the generic
// editor, list 7): { date, name, actual, borrowedFund, cashSource, paid }.
// `name` is the planned row's name; names are unique across the
// Operational planned rows (Week/Day), matching how saveTransaction
// resolves an account/fund by name. The planned row is looked up
// from the database here, not trusted from the UI.
export async function settleOperational(draft, ctx) {
  const plannedName = text(draft.name)
  need(plannedName, 'Pick a planned Operational row first.')
  const actual = parseNum(draft.actual)
  need(actual !== null && actual > 0, 'Actual amount must be a number greater than 0.')
  const cashSource = text(draft.cashSource) || 'cash_income'
  need(
    ['cash_income', 'borrowed_saving', 'borrowed_fund'].includes(cashSource),
    'Cash source must be cash_income, borrowed_saving or borrowed_fund.',
  )
  const date = parseDate(draft.date) ?? null

  const found = await supabase
    .from('transaction')
    .select('id, transaction_name, amount, transaction_date, transaction_status, fund:fund_id(id, fund_name)')
    .eq('transaction_name', plannedName)
    .eq('transaction_status', 'planned')
    .limit(10)
  check(found.error)
  const tx = (found.data ?? []).find((t) => t.fund?.fund_name === 'Operational Funds')
  need(tx, 'Planned Operational row not found (it may already be settled).')
  const planned = Number(tx.amount)
  const fundAmount = Math.min(actual, planned)
  const saved = Math.max(0, planned - actual)
  const overspend = Math.max(0, actual - planned)
  const cashAmount = cashSource === 'cash_income' ? overspend : 0
  const borrowedAmount = cashSource === 'cash_income' ? 0 : overspend

  let borrowedFund = null
  if (borrowedAmount > 0) {
    const fundName = text(draft.borrowedFund)
    borrowedFund = fundName
      ? (ctx.funds ?? []).find((f) => f.name === fundName)
      : (ctx.funds ?? []).find((f) =>
          cashSource === 'borrowed_saving' ? f.isLedgerSource : f.name === 'Pocket Funds',
        )
    need(borrowedFund, 'Pick the fund the overspend was borrowed from.')
    if (cashSource === 'borrowed_saving') {
      need(borrowedFund.isLedgerSource, 'Borrowed (Saving) must be the ledger-source fund.')
    } else if (cashSource === 'borrowed_fund') {
      need(!borrowedFund.isLedgerSource, 'Borrowed (Fund) must not be the ledger-source fund; use Borrowed (Saving) for Saving Funds.')
    }
  }

  // Flip the planned row to completed at the fund amount only.
  // The overspend is recorded on the settlement, not by inflating
  // this transaction — otherwise fund_balance would double-count it.
  const flipped = await supabase
    .from('transaction')
    .update({ amount: fundAmount, transaction_status: 'completed' })
    .eq('id', tx.id)
    .eq('transaction_status', 'planned')
    .select('id')
    .single()
  check(flipped.error)

  let ledgerId = null
  let borrowTxId = null
  try {
    if (borrowedAmount > 0) {
      // Borrow at settle time, for BOTH lenders (2026-12-06): a
      // completed transaction from the borrowed fund + a ledger row,
      // exactly as saveLedger does. Before this change only
      // borrowed_saving did this; borrowed_fund created no transaction,
      // so the overspend (e.g. Rp 28,000 from Pocket Funds) was
      // invisible in fund_balance / bank_balance until repayment.
      // cash_income never reaches here: borrowedAmount is 0 for it.
      const borrowDate = date ?? tx.transaction_date
      const bt = await supabase
        .from('transaction')
        .insert({
          transaction_name: `Borrow: ${tx.transaction_name}`,
          category_id: await ensureCategoryId('Ledger'),
          amount: borrowedAmount,
          transaction_date: borrowDate,
          transaction_status: 'completed',
          account_id: null,
          fund_id: borrowedFund.id,
          periode_id: await periodIdFor(borrowDate),
        })
        .select('id')
        .single()
      check(bt.error)
      borrowTxId = bt.data.id
      const lg = await supabase
        .from('ledger')
        .insert({ transaction_id: borrowTxId, repaid_amount: 0, repayment_status: 'pending' })
        .select('id')
        .single()
      if (lg.error) {
        await supabase.from('transaction').delete().eq('id', borrowTxId)
        check(lg.error)
      }
      ledgerId = lg.data.id
    }

    const ins = await supabase
      .from('operational_settlement')
      .insert({
        transaction_id: tx.id,
        planned_amount: planned,
        actual_amount: actual,
        fund_amount: fundAmount,
        cash_amount: cashAmount,
        saved_amount: saved,
        cash_source: cashSource,
        borrowed_fund_id: borrowedFund?.id ?? null,
        borrowed_amount: borrowedAmount,
        repaid_amount: 0,
        repayment_status: borrowedAmount > 0 ? 'pending' : 'paid',
        ledger_id: ledgerId,
        status: borrowedAmount > 0 ? 'partial' : 'reconciled',
        settled_at: new Date().toISOString(),
      })
      .select('id')
      .single()
    check(ins.error)
    return ins.data.id
  } catch (e) {
    // Roll back the flip and any ledger borrow, like payLedger does.
    if (ledgerId) await supabase.from('ledger').delete().eq('id', ledgerId)
    if (borrowTxId) await supabase.from('transaction').delete().eq('id', borrowTxId)
    await supabase
      .from('transaction')
      .update({ amount: planned, transaction_status: 'planned' })
      .eq('id', tx.id)
    throw e
  }
}

// Operational repayments are paid in cash, not out of a fund's
// allocation. The paying source is always the account
// "Operational Reconcile Cash", automatically — no picker, no manual
// input. The account must be Outcome, with no bank (cash) and feeding
// no fund, so the Pay transaction:
//   - does not count in allocation_usage for any fund (that view only
//     sums fund_id transactions, so Operational stays at Rp10,000/day),
//   - does not move bank_balance at repay time (it is not a fund
//     transaction, not a spending-bank account transaction, and the
//     ledger guard stays 0: repaid − Pay sum = 0 before and after),
//   - restores Pocket Funds only via ledger.repaid_amount, which
//     fund_balance attributes to the Borrow transaction's fund.
// An income account feeding a fund would do the opposite: it would
// credit that fund via extra_in on top of the ledger repaid amount.
const OPERATIONAL_REPAY_ACCOUNT = 'Operational Reconcile Cash'

function resolveOperationalRepayAccount(ctx) {
  const account = (ctx.accounts ?? []).find((a) => a.name === OPERATIONAL_REPAY_ACCOUNT)
  need(account, 'Operational Reconcile Cash account not found (add it on the Accounts list).')
  need(
    account.type === 'out',
    'Operational Reconcile Cash must be Outcome, not Income — change it on the Accounts list.',
  )
  need(
    !account.bank,
    'Operational Reconcile Cash must have no bank (cash) — clear Bank on the Accounts list.',
  )
  need(
    !account.feeds,
    'Operational Reconcile Cash must not feed a fund — clear Feeds Fund on the Accounts list.',
  )
  return account
}

// Excess account for overpayments: when the user pays back MORE than the
// borrowed amount, only the part above the borrow goes here — as a
// separate income transaction to Pocket Funds, with ledger_id null so it
// never counts as a ledger Pay (the guard only sums transactions with a
// ledger_id). This is the one place an income account feeding a fund is
// correct: the excess is NEW cash the user is adding to Pocket, not the
// repayment itself. Crediting the whole Pay amount this way would
// double-count (repaid + extra_in for the same money); crediting only
// the excess does not. Bank is empty (cash, like the repay account): the
// excess is physical cash, not a bank deposit, so bank_balance does not
// move — only Pocket's fund_balance gains the excess via extra_in.
const OPERATIONAL_EXCESS_ACCOUNT = 'Operational Reconcile Excess'

function resolveOperationalExcessAccount(ctx) {
  const account = (ctx.accounts ?? []).find((a) => a.name === OPERATIONAL_EXCESS_ACCOUNT)
  need(account, 'Operational Reconcile Excess account not found (add it on the Accounts list: Income, no bank, feeds Pocket Funds).')
  need(
    account.type === 'in',
    'Operational Reconcile Excess must be Income, not Outcome — change it on the Accounts list.',
  )
  need(
    !account.bank,
    'Operational Reconcile Excess must have no bank (cash) — clear Bank on the Accounts list.',
  )
  need(
    account.feeds === 'Pocket Funds',
    'Operational Reconcile Excess must feed Pocket Funds — set Feeds Fund to Pocket Funds on the Accounts list.',
  )
  return account
}

// Record the part of a repayment above the unpaid borrow as excess cash
// to Pocket Funds. Returns the new transaction id, or null when there is
// no excess. The transaction has no ledger_id, so it never affects the
// ledger guard or the settlement's repaid amount.
async function recordOperationalExcess(settlementName, excess, date, account) {
  if (!(excess > 0)) return null
  const t = await supabase
    .from('transaction')
    .insert({
      transaction_name: `Excess: Borrow: ${settlementName}`,
      category_id: await ensureCategoryId('Ledger'),
      amount: excess,
      transaction_date: date,
      transaction_status: 'completed',
      is_planned: false,
      account_id: account.id,
      fund_id: null,
      periode_id: await periodIdFor(date),
      ledger_id: null,
    })
    .select('id')
    .single()
  check(t.error)
  return t.data.id
}

// Pay one ledger from the Operational cash account. Same shape as
// payLedger, but account-sourced: the Pay transaction carries
// account_id (not fund_id), so it never counts as fund spending or
// allocation usage. Re-reads the ledger so the guard uses fresh
// numbers, and rolls the Pay transaction back if the ledger update fails.
async function payLedgerFromAccount(ledgerId, amount, date, account) {
  const fresh = await supabase
    .from('ledger')
    .select('id, repaid_amount, transaction:transaction_id(transaction_name, amount)')
    .eq('id', ledgerId)
    .single()
  check(fresh.error)
  const total = Number(fresh.data.transaction?.amount ?? 0)
  const paid = Number(fresh.data.repaid_amount ?? 0)
  need(total > 0, 'Ledger entry not found.')
  need(
    paid + amount <= total,
    `Payment exceeds the unpaid remainder (${fmtNum(total - paid)} left).`,
  )
  const t = await supabase
    .from('transaction')
    .insert({
      transaction_name: `Pay: ${fresh.data.transaction.transaction_name}`,
      category_id: await ensureCategoryId('Ledger'),
      amount,
      transaction_date: date,
      transaction_status: 'completed',
      is_planned: false,
      account_id: account.id,
      fund_id: null,
      periode_id: await periodIdFor(date),
      ledger_id: ledgerId,
    })
    .select('id')
    .single()
  check(t.error)
  const newPaid = paid + amount
  const l = await supabase
    .from('ledger')
    .update({
      repaid_amount: newPaid,
      repayment_status: newPaid >= total ? 'paid' : 'partial',
    })
    .eq('id', ledgerId)
  if (l.error) {
    await supabase.from('transaction').delete().eq('id', t.data.id)
    check(l.error)
  }
  return t.data.id
}

// Repay a settlement's borrow. `draft` is either the PayLedgerForm
// shape { fund, amount, date } or the generic-editor shape
// { paid, date } where paid is the new total repaid amount.
// The paying source is always the Operational Reconcile Cash account
// (see above) — draft.fund is ignored, so editing Paid on the
// Operational list no longer needs a paying-fund picker.
// Overpayment is allowed: only the unpaid part repays the borrow, and
// the rest is recorded as excess cash to Pocket Funds via the
// Operational Reconcile Excess account (see recordOperationalExcess).
// The settlement's repaid amount is capped at the borrowed amount.
export async function repayOperationalSettlement(settlementRow, draft, ctx) {
  const borrowed = parseNum(settlementRow.borrowed) ?? 0
  need(borrowed > 0, 'This settlement has nothing borrowed to repay.')
  const oldPaid = parseNum(settlementRow.paid) ?? 0
  const delta = draft.amount
    ? parseNum(draft.amount)
    : parseNum(draft.paid) !== null
      ? parseNum(draft.paid) - oldPaid
      : null
  need(delta !== null && delta > 0, 'Repayment amount must be a number greater than 0.')
  const date = parseDate(draft.date) ?? null
  need(date, 'Date must look like 28 Oct 2026 or 2026-10-28.')

  // Re-read from the database so the guard uses fresh numbers.
  const fresh = await supabase
    .from('operational_settlement')
    .select('id, borrowed_amount, repaid_amount, repayment_status, ledger_id, cash_source, transaction:transaction_id(transaction_name)')
    .eq('id', settlementRow.id)
    .single()
  check(fresh.error)
  const freshBorrowed = Number(fresh.data.borrowed_amount)
  const freshPaid = Number(fresh.data.repaid_amount)
  need(freshBorrowed > 0, 'This settlement has nothing borrowed to repay.')
  const unpaid = freshBorrowed - freshPaid
  need(unpaid > 0, 'This settlement is already fully repaid.')
  const payAmount = Math.min(delta, unpaid)
  const excess = delta - payAmount
  const payingAccount = resolveOperationalRepayAccount(ctx)
  // Resolve the excess account up front so a missing/misconfigured
  // account fails before any payment is written.
  const excessAccount = excess > 0 ? resolveOperationalExcessAccount(ctx) : null
  // Record the excess first so a later failure can roll it back.
  let excessTxId = null
  if (excessAccount) {
    excessTxId = await recordOperationalExcess(
      fresh.data.transaction?.transaction_name ?? settlementRow.name ?? 'Operational',
      excess,
      date,
      excessAccount,
    )
  }

  if (fresh.data.ledger_id) {
    // New settlements have a ledger row: pay it from the Operational
    // cash account, not from a fund. Pocket Funds is restored via
    // ledger.repaid_amount, Operational's allocation is untouched.
    try {
      await payLedgerFromAccount(fresh.data.ledger_id, payAmount, date, payingAccount)
    } catch (e) {
      if (excessTxId) await supabase.from('transaction').delete().eq('id', excessTxId)
      throw e
    }
  } else {
    // Legacy path only: settlements created before 2026-12-06 with
    // cash_source borrowed_fund have no ledger row (settle did not
    // create a borrow transaction then), so the repayment is a
    // completed transaction from the cash account, same shape as
    // payLedgerFromAccount's payment transaction minus ledger_id.
    // Limitation: fund_balance.repaid only sums ledger rows, so the
    // borrowed fund's displayed balance does not auto-restore here —
    // the settlement's repaid_amount is the source of truth for this
    // repayment. New borrowed_fund settlements have a ledger_id and
    // repay via payLedgerFromAccount above, like borrowed_saving.
    const t = await supabase
      .from('transaction')
      .insert({
        transaction_name: `Repay: ${fresh.data.transaction?.transaction_name ?? settlementRow.name ?? 'Operational'}`,
        category_id: await ensureCategoryId('Ledger'),
        amount: payAmount,
        transaction_date: date,
        transaction_status: 'completed',
        is_planned: false,
        account_id: payingAccount.id,
        fund_id: null,
        periode_id: await periodIdFor(date),
        ledger_id: null,
      })
      .select('id')
      .single()
    check(t.error)
    const upd = await supabase
      .from('operational_settlement')
      .update({
        repaid_amount: freshPaid + payAmount,
        repayment_status: freshPaid + payAmount >= freshBorrowed ? 'paid' : 'partial',
        status: freshPaid + payAmount >= freshBorrowed ? 'reconciled' : 'partial',
      })
      .eq('id', settlementRow.id)
    if (upd.error) {
      await supabase.from('transaction').delete().eq('id', t.data.id)
      if (excessTxId) await supabase.from('transaction').delete().eq('id', excessTxId)
      check(upd.error)
    }
    return t.data.id
  }

  const newPaid = freshPaid + payAmount
  const upd = await supabase
    .from('operational_settlement')
    .update({
      repaid_amount: newPaid,
      repayment_status: newPaid >= freshBorrowed ? 'paid' : 'partial',
      status: newPaid >= freshBorrowed ? 'reconciled' : 'partial',
    })
    .eq('id', settlementRow.id)
  if (upd.error) {
    if (excessTxId) await supabase.from('transaction').delete().eq('id', excessTxId)
  }
  check(upd.error)
  return settlementRow.id
}

async function saveOperationalSettlement(draft, original, ctx) {
  if (!original) return settleOperational(draft, ctx)
  // Settlements are audit records: only the Paid total may change,
  // and only via a repayment. Any other edit is rejected.
  const oldPaid = parseNum(original.paid) ?? 0
  const newPaid = parseNum(draft.paid)
  if (newPaid !== null && newPaid !== oldPaid) {
    return repayOperationalSettlement(original, draft, ctx)
  }
  throw new Error("Settlements cannot be edited after creation. Repay the borrowed amount by editing Paid, or delete and re-settle.")
}

async function savePeriod(d, id) {
  const p = parsePeriod(d.name)
  need(p, 'Name must look like October 2026.')
  if (!id) {
    await ensurePeriod(p.month, p.year)
    return
  }
  const { error } = await supabase
    .from('periode')
    .update({ periode_month: MONTHS[p.month], periode_year: p.year })
    .eq('id', id)
  check(error)
}

async function saveAllocation(d, ctx, id) {
  const p = parsePeriod(d.period)
  need(p, 'Period must look like October 2026.')
  const fund = (ctx.funds ?? []).find((f) => f.name === d.account)
  need(fund, 'Pick a fund first (add one on the Funds list if there are none).')
  const amount = parseNum(d.amount)
  need(amount !== null && amount >= 0, 'Amount must be a number, 0 or more.')
  const row = { periode_id: await ensurePeriod(p.month, p.year), fund_id: fund.id, amount }
  // Satu alokasi per dana per periode: menambah lagi berarti mengganti nominalnya.
  const { error } = id
    ? await supabase.from('allocation').update(row).eq('id', id)
    : await supabase.from('allocation').upsert(row, { onConflict: 'periode_id,fund_id' })
  check(error)
}

/**
 * Menyimpan satu baris UI. `original` adalah baris lama saat mengedit, null saat menambah.
 * `ctx` berisi { accounts, funds, categories } untuk mencocokkan nama ke id antar tabel.
 */
export async function saveRow(list, draft, original, ctx) {
  const id = original?.id
  if (list === 0) return saveTransaction(draft, ctx, id)
  if (list === 1) return saveAccount(draft, ctx, id)
  if (list === 2) return saveLedger(draft, original)
  if (list === 4) return saveAllocation(draft, ctx, id)
  if (list === 5) return saveFund(draft, ctx, id)
  if (list === 6) return saveCategory(draft, original, id)
  if (list === 7) return saveOperationalSettlement(draft, original, ctx)
  return savePeriod(draft, id)
}

/* ---------- penghapusan ---------- */

const TABLES = ['transaction', 'account', 'ledger', 'periode', 'allocation', 'fund', 'category', 'operational_settlement']

export async function removeRow(list, row) {
  // Keputusan user 2026-12-02: transaksi pembayaran ledger TIDAK boleh dihapus —
  // menghapusnya tanpa membalikkan repaid_amount akan merusak Paid tanpa jejak.
  need(
    !(list === 0 && row?.ledgerId),
    "This transaction is a ledger payment and can't be deleted. To change it, adjust the Paid amount on the Ledger tab.",
  )
  if (list === 7) {
    // Deleting a settlement rolls its planned row back to planned at
    // the planned amount. A settlement with repayments or a ledger
    // borrow cannot be deleted this way — repayments live in ledger /
    // transaction rows that must not be orphaned.
    const paid = parseNum(row?.paid) ?? 0
    need(
      paid <= 0 && !row?.ledgerId,
      "This settlement has repayments or a ledger borrow and can't be deleted. Repay it first, or correct it with a new settlement.",
    )
    const planned = parseNum(row?.planned)
    if (row?.txId && planned !== null) {
      const back = await supabase
        .from('transaction')
        .update({ amount: planned, transaction_status: 'planned' })
        .eq('id', row.txId)
        .eq('transaction_status', 'completed')
      check(back.error)
    }
  }
  const { error } = await supabase.from(TABLES[list]).delete().eq('id', row.id)
  check(error)
}
