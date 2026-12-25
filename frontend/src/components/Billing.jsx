import { useEffect, useState } from 'react'
import { api } from '../api'

const money = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })
const date = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const refundStatus = {
  ledger_credit: 'Ledger credit',
  refunded: 'Refund issued',
  pending: 'Refund pending',
  needs_review: 'Refund needs review',
}

export default function Billing() {
  return <div className="grid items-start gap-5 lg:grid-cols-2">
    <BillingHistory kind="earnings" title="Provider payments" empty="No provider earnings have been credited yet." />
    <BillingHistory kind="refunds" title="Renter refunds" empty="No refunds or ledger credits have been recorded yet." />
  </div>
}

function BillingHistory({ kind, title, empty }) {
  const [expanded, setExpanded] = useState(true)
  const [page, setPage] = useState(1)
  const [revision, setRevision] = useState(0)
  const [view, setView] = useState({ loading: true })

  useEffect(() => {
    const controller = new AbortController()
    api.billing(kind, page, { signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setView(result) },
      () => { if (!controller.signal.aborted) setView({ error: true }) },
    )
    return () => controller.abort()
  }, [kind, page, revision])

  function refresh() {
    setView({ loading: true })
    setRevision(current => current + 1)
  }

  function goToPage(nextPage) {
    setView({ loading: true })
    setPage(nextPage)
  }

  return <section aria-labelledby={`billing-${kind}`} className="min-w-0 rounded-2xl border border-[#dbe5df] bg-white p-4 shadow-sm sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-3">
      <h2 id={`billing-${kind}`} className="text-lg font-semibold tracking-tight">{title}</h2>
      <button type="button" aria-expanded={expanded} aria-controls={`billing-${kind}-history`}
        aria-label={`${expanded ? 'Minimize' : 'Expand'} ${title.toLowerCase()}`}
        onClick={() => setExpanded(current => !current)}
        className="rounded-lg border border-[#dbe5df] px-3 py-2 text-sm font-semibold text-[#235847] hover:bg-[#eef4ee]">
        {expanded ? 'Minimize' : 'Expand'}
      </button>
    </div>
    <div id={`billing-${kind}-history`} hidden={!expanded}>
      <div className="mt-3 flex justify-end">
        <button type="button" onClick={refresh} disabled={view.loading} className="rounded-lg border border-[#dbe5df] px-3 py-2 text-sm font-semibold text-[#235847] hover:bg-[#eef4ee] disabled:opacity-50">Refresh</button>
      </div>
      {view.loading && <p role="status" className="mt-4 text-sm">Loading {title.toLowerCase()}…</p>}
      {view.error && <p role="alert" className="mt-4 text-sm text-red-700">Couldn’t load {title.toLowerCase()}. Try refreshing.</p>}
      {view.rows?.length === 0 && <p className="mt-4 text-sm text-[#466056]">{empty}</p>}
      {view.rows?.length > 0 && <ul className="mt-3 divide-y divide-[#dbe5df]">
        {view.rows.map(row => <li key={row.id} className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1 py-3">
          <div className="min-w-0">
            <time dateTime={row.recorded_at} className="text-sm font-medium">{date.format(new Date(row.recorded_at))}</time>
            {row.reservation_id && <p className="mt-1 text-xs break-all text-[#466056]">Booking {row.reservation_id}</p>}
          </div>
          <div>
            <p className="font-semibold tabular-nums">{money.format(row.amount_paise / 100)}</p>
            <p className="text-xs text-[#466056]">{kind === 'refunds' ? refundStatus[row.status] : 'Credited to earnings'}</p>
            {row.payment_source === 'none' && <p className="text-xs text-[#466056]">NODEVA test ledger</p>}
          </div>
        </li>)}
      </ul>}
      {(page > 1 || view.has_more) && <div className="mt-3 flex flex-wrap items-center gap-3 text-sm">
        <button type="button" onClick={() => goToPage(page - 1)} disabled={page === 1 || view.loading} className="font-medium text-[#235847] disabled:opacity-50">Previous</button>
        <span>Page {page}</span>
        <button type="button" onClick={() => goToPage(page + 1)} disabled={!view.has_more} className="font-medium text-[#235847] disabled:opacity-50">Next</button>
      </div>}
    </div>
  </section>
}
