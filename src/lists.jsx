import TrendArrow from './components/TrendArrow.jsx'
import { MONTHS, fmtDate, todayISO } from './lib/format.js'

const T = 'whitespace-nowrap fs-46 font-semibold ls-3'
const C = 'justify-self-center'
const M = `${C} whitespace-nowrap fs-44 font-semibold ls-3` // medium centered cell

const thisPeriod = () => {
  const d = new Date()
  return `${MONTHS[d.getMonth()]} ${d.getFullYear()}`
}

// planned = still to spend; done = spent as planned; unplanned = spent without being budgeted.
const txStatus = (r) => (r.status === 'planned' ? 'Planned' : r.planned ? 'Done' : 'Unplanned')

// Shared by the "Save a Money!" list page and the "What to do with these data?" page.
// rowH = row height on the list page, in mockup pixels.
export const LISTS = [
  {
    title: 'Transaction',
    cols: 'grid-cols-[380fr_270fr_360fr_220fr_290fr_360fr]',
    headers: [['Name', 'pl-30'], ['Category', C], ['Account', C], ['Status', C], ['Date', C], ['Amount', C]],
    rowH: 125,
    radius: 'r-8',
    gap: 'gap-1',
    describe: (r) => [
      `${r.name} is ${r.type === 'in' ? 'income' : 'outcome'}`,
      `${r.amount} on ${r.date}, ${txStatus(r).toLowerCase()}`,
      // Transaksi pembayaran ledger tidak bisa dihapus/diubah dari daftar ini.
      ...(r.ledgerId ? ["Ledger payment — can't be deleted"] : []),
    ],
    // fields[i] edits grid column i: { key }, { key, select } (options from the backend), { choices } (fixed list),
    // { kind: true } (in/out select) or null (read-only).
    // defaults() fills a new row; api.js validates and saves it.
    fields: [
      { key: 'name' },
      { key: 'category', select: 'category', optional: true },
      { key: 'account', select: 'account' },
      { key: 'status', choices: [['completed', 'Done'], ['planned', 'Planned']] },
      { key: 'date' },
      { key: 'amount' },
    ],
    blank: { name: '', category: '', account: '', status: 'completed', date: '', amount: '' },
    defaults: () => ({ date: fmtDate(todayISO()) }),
    render: (r) => (
      <>
        <span className={`${T} pl-26`}>{r.name}</span>
        <span className={`${T} ${C}`}>{r.category}</span>
        <span className={`${C} w-300 text-center fs-42 font-semibold ls-3 lh-44`}>{r.account}</span>
        <span className={`${C} whitespace-nowrap fs-38 font-semibold ls-2`}>
          {r.status === 'planned' ? (
            <span className="r-4 px-12 py-3" style={{ border: 'calc(var(--u) * 3) solid currentColor' }}>
              Planned
            </span>
          ) : (
            txStatus(r)
          )}
        </span>
        <span className={`${T} ${C}`}>{r.date}</span>
        <span className={`${T} ${C} flex items-center gap-14`}>
          <TrendArrow type={r.type} className="h-44 w-44" />
          {r.amount}
        </span>
      </>
    ),
  },
  {
    // Sejak pemisahan skema, daftar Account hanya berisi saluran uang (gaji, bunga,
    // biaya admin). Dana anggaran pindah ke daftar Fund di bawah.
    title: 'Account',
    cols: 'grid-cols-[460fr_300fr_260fr_420fr_444fr]',
    headers: [['Name', 'pl-30'], ['Type', C], ['Bank', C], ['Feeds Fund', C], ['Role', C]],
    rowH: 64,
    radius: 'r-6',
    gap: 'gap-6',
    describe: (r) =>
      r.system ? [`${r.name} is a`, 'system account'] : [`${r.name} is an`, `${r.label} account`],
    fields: [
      { key: 'name' },
      { key: 'type', kind: true },
      { key: 'bank', select: 'bank', optional: true },
      { key: 'feeds', select: 'fund', optional: true },
      null,
    ],
    blank: { name: '', type: 'in', bank: '', feeds: '' },
    render: (r) => (
      <>
        <span className="whitespace-nowrap pl-26 fs-46 font-semibold">{r.name}</span>
        <span className={`${C} flex items-center gap-13 whitespace-nowrap fs-44 font-semibold ls-3`}>
          <TrendArrow type={r.type} className="h-40 w-40" />
          {r.label}
        </span>
        <span className={M}>{r.bank}</span>
        <span className={M}>{r.feeds}</span>
        <span className={M}>{r.system ? 'System' : 'Normal'}</span>
      </>
    ),
  },
  {
    title: 'Ledger',
    cols: 'grid-cols-[420fr_300fr_300fr_300fr_260fr_304fr]',
    headers: [['Expense Name', ''], ['Amount', C], ['Paid', C], ['Unpaid', C], ['Status', C], ['Date', C]],
    rowH: 64,
    radius: 'r-6',
    gap: 'gap-0',
    describe: (r) => [`${r.name} still has`, `${r.unpaid} unpaid`],
    fields: [{ key: 'name' }, { key: 'amount' }, { key: 'paid' }, null, null, { key: 'date' }],
    blank: { name: '', amount: '', paid: '0', date: '' },
    defaults: () => ({ date: fmtDate(todayISO()) }),
    render: (r) => (
      <>
        <span className="whitespace-nowrap pl-29 fs-46 font-semibold">{r.name}</span>
        <span className={`${C} whitespace-nowrap fs-46 font-semibold ls-4`}>{r.amount}</span>
        <span className={`${C} whitespace-nowrap fs-46 font-semibold ls-4`}>{r.paid}</span>
        <span className={`${C} whitespace-nowrap fs-46 font-semibold ls-4`}>{r.unpaid}</span>
        <span className={`${C} whitespace-nowrap fs-40 font-semibold ls-2`}>{r.status}</span>
        <span className={`${C} whitespace-nowrap fs-44 font-semibold`}>{r.date}</span>
      </>
    ),
  },
  {
    // Placeholder layout (no mockup) in the same style as the others.
    title: 'Period',
    cols: 'grid-cols-[640fr_620fr_624fr]',
    headers: [['Name', 'pl-30'], ['Start Date', C], ['End Date', C]],
    rowH: 64,
    radius: 'r-6',
    gap: 'gap-6',
    describe: (r) => [r.name, `${r.start} to ${r.end}`],
    fields: [{ key: 'name' }, null, null],
    blank: { name: '' },
    render: (r) => (
      <>
        <span className={`${T} pl-26`}>{r.name}</span>
        <span className={`${T} ${C}`}>{r.start}</span>
        <span className={`${T} ${C}`}>{r.end}</span>
      </>
    ),
  },
  {
    // How much of each month's salary goes to each fund (Master Sheet I:L) and how much of it is used.
    title: 'Allocation',
    cols: 'grid-cols-[480fr_520fr_300fr_300fr_284fr]',
    headers: [['Period', 'pl-30'], ['Fund', C], ['Allocated', C], ['Used', C], ['Used %', C]],
    rowH: 64,
    radius: 'r-6',
    gap: 'gap-6',
    describe: (r) => [`${r.account} gets ${r.amount}`, `${r.period}, ${r.pct} used`],
    fields: [{ key: 'period' }, { key: 'account', select: 'fund' }, { key: 'amount' }, null, null],
    blank: { period: '', account: '', amount: '' },
    defaults: () => ({ period: thisPeriod() }),
    render: (r) => (
      <>
        <span className={`${T} pl-26`}>{r.period}</span>
        <span className={`${C} whitespace-nowrap fs-44 font-semibold ls-3`}>{r.account}</span>
        <span className={`${T} ${C}`}>{r.amount}</span>
        <span className={`${T} ${C}`}>{r.used}</span>
        <span className={`${T} ${C}`}>{r.pct}</span>
      </>
    ),
  },
  {
    // Dana anggaran (tabel fund): pos-pos belanja dari spreadsheet yang punya saldo,
    // mendapat alokasi, dan tinggal di salah satu bank. Gaya sama seperti daftar Account lama.
    title: 'Fund',
    cols: 'grid-cols-[460fr_280fr_340fr_380fr_424fr]',
    headers: [['Name', 'pl-30'], ['Bank', C], ['Role', C], ['Opening', C], ['Balance', C]],
    rowH: 64,
    radius: 'r-6',
    gap: 'gap-6',
    describe: (r) => [`${r.name} holds ${r.balance}`, `${r.free} free after planned`],
    fields: [
      { key: 'name' },
      { key: 'bank', select: 'bank' },
      { key: 'role', choices: [['Fund', 'Fund'], ['Ledger fund', 'Ledger fund']] },
      { key: 'opening' },
      null,
    ],
    blank: { name: '', bank: '', role: 'Fund', opening: '' },
    render: (r) => (
      <>
        <span className="whitespace-nowrap pl-26 fs-46 font-semibold">{r.name}</span>
        <span className={M}>{r.bank}</span>
        <span className={M}>{r.role}</span>
        <span className={M}>{r.opening}</span>
        <span className={M}>{r.balance}</span>
      </>
    ),
  },
  {
    // Kategori transaksi (tabel category): dulu teks bebas di kolom transaction_category.
    // Kategori sistem (Auto:*, Ledger) hanya ditampilkan, tidak bisa diubah dari sini.
    title: 'Category',
    cols: 'grid-cols-[700fr_590fr_594fr]',
    headers: [['Name', 'pl-30'], ['Kind', C], ['Used', C]],
    rowH: 64,
    radius: 'r-6',
    gap: 'gap-6',
    describe: (r) => [`${r.name} is a`, `${r.kind.toLowerCase()} category`],
    fields: [{ key: 'name' }, null, null],
    blank: { name: '' },
    render: (r) => (
      <>
        <span className={`${T} pl-26`}>{r.name}</span>
        <span className={M}>{r.kind}</span>
        <span className={`${T} ${C}`}>{r.used}</span>
      </>
    ),
  },
  {
    // Operational settlement (tabel operational_settlement): rekonsiliasi
    // satu baris planned Operational terhadap yang benar-benar terjadi.
    // Bukan daftar transaksi kedua — settling hanya membalik baris
    // planned yang dipilih ke completed sebesar fund_amount dan menulis
    // satu baris settlement. Baris yang sudah reconciled tidak bisa
    // diedit; yang bisa berubah hanya Paid, lewat repayOperationalSettlement.
    // Kolom Planned ditampilkan bersama nama baris planned; Borrowed
    // menampilkan nominal + nama fund peminjam.
    title: 'Operational',
    // Word wrap, Operational only: the long planned-row / borrowed-fund
    // cells wrap to 2 lines instead of overflowing on one line (PR #2's
    // horizontal-scroll fix, 2300fr + minW 2400, is reverted by this
    // change). Original 1884fr columns fit the 1920 canvas again.
    // rowH 128 = room for 2 lines at fs-46 / lh-52; ListScreen uses
    // minHeight for wrap lists, so a row can grow past 128 if a name
    // itself wraps, and useCursor follows offsetHeight.
    cols: 'grid-cols-[220fr_420fr_220fr_300fr_240fr_200fr_284fr]',
    wrap: true,
    headers: [['Date', 'pl-30'], ['Planned Row', C], ['Actual', C], ['Borrowed', C], ['Source', C], ['Paid', C], ['Status', C]],
    rowH: 128,
    radius: 'r-6',
    gap: 'gap-6',
    describe: (r) => [
      `${r.name} planned ${r.planned}, actual ${r.actual}`,
      r.borrowed !== '0'
        ? `${r.borrowed} borrowed from ${r.borrowedFund || 'a fund'}, ${r.paid} repaid`
        : `saved ${r.saved}`,
    ],
    fields: [
      { key: 'date' },
      { key: 'name', select: 'plannedOperational' },
      { key: 'actual' },
      { key: 'borrowedFund', select: 'fund', optional: true },
      {
        key: 'cashSource',
        choices: [
          ['cash_income', 'Cash income'],
          ['borrowed_saving', 'Borrowed (Saving)'],
          ['borrowed_fund', 'Borrowed (Fund)'],
        ],
      },
      { key: 'paid' },
      null,
    ],
    blank: { name: '', date: '', actual: '', borrowedFund: '', cashSource: 'cash_income', paid: '0' },
    defaults: () => ({ date: fmtDate(todayISO()), cashSource: 'cash_income', paid: '0' }),
    render: (r) => (
      <>
        <span className={`${T} pl-26`}>{r.date}</span>
        {/* Wrapping cells: w-full + text-center so the text wraps at the
            track edge (justify-self-center would shrink-to-fit and never
            wrap). Name on line 1, planned amount on line 2. */}
        <span className="flex w-full flex-col items-center justify-center text-center fs-46 font-semibold ls-3 lh-52">
          <span className="block break-words">{r.name}</span>
          <span className="block whitespace-nowrap">— {r.planned}</span>
        </span>
        <span className={`${T} ${C}`}>{r.actual}</span>
        <span className="flex w-full flex-col items-center justify-center text-center fs-46 font-semibold ls-3 lh-52">
          {r.borrowed !== '0' ? (
            <>
              <span className="block whitespace-nowrap">{r.borrowed}</span>
              <span className="block whitespace-nowrap">· {r.borrowedFund}</span>
            </>
          ) : (
            '—'
          )}
        </span>
        <span className={`${M}`}>
          {{ cash_income: 'Cash', borrowed_saving: 'Saving', borrowed_fund: 'Fund' }[r.cashSource] ?? r.cashSource}
        </span>
        <span className={`${T} ${C}`}>{r.paid}</span>
        <span className={`${T} ${C}`}>{r.status}</span>
      </>
    ),
  },
]

