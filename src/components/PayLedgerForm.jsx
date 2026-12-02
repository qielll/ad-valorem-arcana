// Form bayar ledger (Pay Ledger): tampil di posisi baris ledger yang dibayar
// pada daftar Ledger, mengikuti pola EditCells. Draft berbentuk UI:
// { fund: nama fund pembayar, amount: teks nominal, date: teks tanggal }.
const INPUT =
  'h-44 w-full min-w-0 r-4 bg-white/20 px-12 fs-34 font-semibold ls-2 text-white outline-none placeholder:text-white/50 focus:bg-white/30 disabled:opacity-60 [&>option]:text-black'
const INVALID = 'ring-2 ring-[#ff8a8a]'

export default function PayLedgerForm({ ledger, draft, funds, invalid, disabled, onChange }) {
  return (
    <>
      <span className="whitespace-nowrap pl-29 fs-40 font-semibold">💳 Pay: {ledger.name}</span>
      <div className="px-8">
        <select
          value={draft.fund ?? ''}
          disabled={disabled}
          onChange={(e) => onChange({ fund: e.target.value })}
          className={`${INPUT} ${invalid && !draft.fund ? INVALID : ''}`}
          aria-label="Paying fund"
        >
          <option value="">Paying fund</option>
          {funds.map((n) => (
            <option key={n} value={n}>
              {n}
            </option>
          ))}
        </select>
      </div>
      <div className="px-8">
        <input
          autoFocus
          value={draft.amount ?? ''}
          disabled={disabled}
          placeholder="Amount"
          aria-label="Payment amount"
          aria-invalid={invalid && !String(draft.amount ?? '').trim()}
          onChange={(e) => onChange({ amount: e.target.value })}
          className={`${INPUT} ${invalid && !String(draft.amount ?? '').trim() ? INVALID : ''}`}
        />
      </div>
      <span className="justify-self-center whitespace-nowrap fs-36 font-semibold opacity-80">
        of {ledger.unpaid} unpaid
      </span>
      <div className="px-8">
        <input
          value={draft.date ?? ''}
          disabled={disabled}
          placeholder="Date"
          aria-label="Payment date"
          onChange={(e) => onChange({ date: e.target.value })}
          className={INPUT}
        />
      </div>
      <span />
    </>
  )
}
