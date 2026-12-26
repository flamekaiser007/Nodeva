import JobGpuDetails from './JobGpuDetails'
import { useCallback, useEffect, useState } from 'react'
import { api } from '../api'

const ARCHIVED_RESERVATIONS_KEY = 'nodeva_archived_reservations'
const isActive = (reservation) => ['held', 'confirmed', 'running'].includes(reservation.status)

function formatDate(value) {
  if (!value) return '—'
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
}

function formatComputeTime(seconds) {
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor(seconds / 60) % 60
  return [hours && `${hours}h`, minutes && `${minutes}m`, `${seconds % 60}s`].filter(Boolean).join(' ')
}

const formatPaise = (paise) => `₹${(paise / 100).toFixed(2)}`

export default function MyReservations({ defaultOpen = false, onBrowse, onOpenBooking, openBookingIds = [] }) {
  const [reservations, setReservations] = useState([])
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState(null)
  const [loadError, setLoadError] = useState(null)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const [expandedId, setExpandedId] = useState(null)
  const [details, setDetails] = useState({})
  const [detailsLoadingId, setDetailsLoadingId] = useState(null)
  const [view, setView] = useState('active')
  const [sectionOpen, setSectionOpen] = useState(defaultOpen)
  const [hiddenIds, setHiddenIds] = useState(() => {
    try { return new Set(JSON.parse(localStorage.getItem(ARCHIVED_RESERVATIONS_KEY) ?? '[]')) }
    catch { return new Set() }
  })
  const visibleReservations = reservations.filter((reservation) =>
    (reservation.status !== 'cancelled' || reservation.idle_released_at) &&
    (isActive(reservation) || !hiddenIds.has(reservation.reservation_id)))

  const active = visibleReservations.filter(isActive)
  const history = visibleReservations.filter((reservation) => !isActive(reservation))
  const shown = view === 'active' ? active : history

  function changeView(next) {
    setView(next)
    setExpandedId(null)
  }

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const result = await api.myReservations()
      setReservations(result.reservations ?? [])
      setLoadError(null)
    } catch (e) {
      setLoadError(e.status === 401
        ? 'Your saved sign-in expired after the backend restart. Sign out, sign in again, then refresh this panel.'
        : e.status === 404
          ? 'The backend is still on an older version. Restart it from the NODEVA/backend folder, then refresh this panel.'
          : e.message)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!sectionOpen) return
    load()
    const timer = setInterval(load, 3000)
    return () => clearInterval(timer)
  }, [sectionOpen, load])

  async function cancel(reservation) {
    const message = reservation.status === 'running'
      ? reservation.verification_group_id
        ? 'Request cancellation of all active jobs in this verification group? Used compute time may still be charged.'
        : 'End this session and stop the running job? NODEVA will deduct compute used and its fee before refunding the remaining balance.'
      : reservation.status === 'held'
      ? 'Cancel this unpaid reservation hold?'
      : 'End this session? NODEVA will deduct compute used and its fee before refunding the remaining balance.'
    if (!window.confirm(message)) return
    setBusyId(reservation.reservation_id)
    setError(null)
    setNotice(null)
    try {
      const result = await api.cancelReservation(reservation.reservation_id)
      if (result.status === 'cancellation_requested') {
        setNotice('Cancellation requested. NODEVA will retry delivery if a worker is offline.')
        setReservations((current) => current.map((item) =>
          item.reservation_id === reservation.reservation_id ||
          (reservation.verification_group_id && item.verification_group_id === reservation.verification_group_id)
            ? { ...item, cancel_requested_at: new Date().toISOString() }
            : item))
        await load()
        return
      }
      const amount = `₹${((result.refunded_paise ?? 0) / 100).toFixed(2)}`
      setNotice(result.status === 'completed' ? 'Session ended. See History for the final charge and refund.'
        : result.refund_status === 'refunded'
        ? `Reservation cancelled. ${amount} refunded.`
        : result.refund_status === 'queued_for_retry'
          ? `Reservation cancelled. The ${amount} refund is queued for retry.`
          : result.refund_status === 'processing'
            ? `Reservation cancelled. The ${amount} refund is processing.`
            : 'Reservation cancelled. No payment was captured.')
      setReservations((current) => current.filter((item) => item.reservation_id !== reservation.reservation_id))
      await load()
    } catch (e) {
      setError(e.message === 'verification_still_starting'
        ? 'The second job is still starting. Retry cancellation in a moment.'
        : e.message)
    } finally {
      setBusyId(null)
    }
  }

  function removeFromList(reservation) {
    if (isActive(reservation)) return
    setHiddenIds((current) => {
      const next = new Set(current)
      next.add(reservation.reservation_id)
      try { localStorage.setItem(ARCHIVED_RESERVATIONS_KEY, JSON.stringify([...next])) }
      catch { /* Keep the current screen usable if browser storage is unavailable. */ }
      return next
    })
  }

  async function changeIdleRelease(reservation) {
    const id = reservation.reservation_id
    setBusyId(id)
    setError(null)
    try {
      await api.setIdleRelease(id, !reservation.idle_release_at)
    } catch (failure) {
      setError(failure.message === 'idle_release_not_available'
        ? 'Automatic release is no longer available for this booking.'
        : failure.message)
    } finally {
      await load()
      setBusyId(null)
    }
  }

  useEffect(() => {
    if (!sectionOpen || !expandedId) return
    const refreshLive = view === 'active'
    let cancelled = false
    setDetailsLoadingId(expandedId)
    async function refreshDetails() {
      try {
        const snapshot = await api.getReservation(expandedId)
        if (!cancelled) setDetails((current) => ({ ...current, [expandedId]: snapshot }))
      } catch (failure) {
        if (!cancelled) setDetails((current) => ({
          ...current,
          [expandedId]: current[expandedId] ?? { error: failure.message },
        }))
      } finally {
        if (!cancelled) setDetailsLoadingId(null)
      }
    }
    refreshDetails()
    const timer = refreshLive ? setInterval(refreshDetails, 3000) : undefined
    return () => { cancelled = true; clearInterval(timer) }
  }, [expandedId, sectionOpen, view])

  function toggleDetails(id) {
    setExpandedId((current) => current === id ? null : id)
  }

  return (
    <section className="overflow-hidden rounded-2xl border border-[#dbe5df] bg-white shadow-sm" aria-labelledby="my-reservations-heading">
      <div className="flex items-center gap-2 px-4 sm:px-5">
        <h2 className="min-w-0 flex-1">
          <button type="button" id="my-reservations-heading" onClick={() => setSectionOpen((open) => !open)}
            aria-expanded={sectionOpen} aria-controls="my-reservations-content"
            className="flex w-full items-center gap-3 py-4 text-left text-lg font-semibold text-neutral-900">
            <Chevron open={sectionOpen} />
            My Reservations
          </button>
        </h2>
        {sectionOpen && <button type="button" onClick={load} disabled={loading}
          className="rounded-md px-2 py-1 text-sm font-medium text-emerald-800 hover:bg-emerald-50 disabled:opacity-50">
          {loading ? 'Refreshing…' : 'Refresh'}
        </button>}
      </div>

      <div id="my-reservations-content" hidden={!sectionOpen} className="border-t border-[#e2ebe5] bg-[#f5f8f4] p-3 sm:p-5">
        <div role="group" aria-label="Reservation view" className="mb-4 inline-flex gap-1 rounded-lg bg-[#eaf1ec] p-1">
          {[['active', 'Active', active.length], ['history', 'History', history.length]].map(([key, label, count]) => (
            <button key={key} type="button" aria-pressed={view === key} onClick={() => changeView(key)}
              className={`rounded-md px-3 py-1.5 text-sm font-medium ${view === key
                ? 'bg-[#123b32] text-white' : 'text-neutral-700 hover:bg-white/70'}`}>
              {label} <span className="ml-1 tabular-nums">{count}</span>
            </button>
          ))}
        </div>
        {(error || loadError) && <p role="alert" className="mb-3 rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700">{error || loadError}</p>}
        {notice && <p role="status" className="mb-3 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{notice}</p>}
        {shown.length > 0 ? (
          <ul className="space-y-3">
            {shown.map((reservation) => {
              const id = reservation.reservation_id
              return <ReservationCard key={id} reservation={reservation} busyId={busyId}
                expanded={expandedId === id} snapshot={details[id]} loading={detailsLoadingId === id}
                onToggle={() => toggleDetails(id)} onCancel={() => cancel(reservation)}
                onIdleRelease={() => changeIdleRelease(reservation)}
                onOpen={onOpenBooking && !openBookingIds.includes(id) ? () => onOpenBooking(reservation) : null}
                onHide={() => removeFromList(reservation)} />
            })}
          </ul>
        ) : (
          <div className="rounded-lg border border-dashed border-neutral-300 bg-white px-4 py-7 text-center text-sm text-neutral-600">
            <p>{loadError ? 'Reservations could not be loaded.' : loading ? 'Loading reservations…'
              : view === 'history' ? 'No finished reservations yet.' : 'No active reservations.'}</p>
            {!loading && !loadError && view === 'active' && onBrowse && (
              <button type="button" onClick={onBrowse} className="mt-3 rounded-md bg-[#123b32] px-3 py-2 font-medium text-white">
                Browse machines
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  )
}

const bookingLabels = {
  held: 'Awaiting payment', confirmed: 'Booked', running: 'In progress',
  completed: 'Completed', expired: 'Expired', disputed: 'Disputed',
  failed_user: 'Job failed', failed_provider: 'Provider error',
}
const jobLabels = {
  queued: 'Queued', starting: 'Starting', running: 'Running', succeeded: 'Succeeded',
  failed_user: 'Failed', failed_provider: 'Provider error', timed_out: 'Timed out', cancelled: 'Cancelled',
}

function Chevron({ open }) {
  return <span aria-hidden="true" className={`inline-block w-4 text-center text-neutral-500 transition-transform ${open ? 'rotate-180' : ''}`}>⌄</span>
}

function ReservationCard({ reservation, busyId, expanded, snapshot, loading, onToggle, onCancel, onIdleRelease, onHide, onOpen }) {
  const { status, job_status: jobStatus, reservation_id: id, verification_group_id: verification } = reservation
  const pending = status === 'running' && Boolean(reservation.cancel_requested_at)
  const finishedEarly = status === 'completed' && Date.parse(reservation.session_ended_at) < Date.parse(reservation.ends_at)
  const canCancelBooking = status === 'held' || (status === 'confirmed' && !(Date.parse(reservation.ends_at) <= Date.now()))
  const canCancelJob = status === 'running' && !reservation.provider_stopped && (verification || ['starting', 'running'].includes(jobStatus))
  const canCancel = canCancelBooking || canCancelJob
  const statusLabel = reservation.listing_retired_at ? 'Listing retired'
    : reservation.retirement_deadline && isActive(reservation) ? 'Waiting for provider'
    : reservation.idle_released_at ? 'Released for inactivity'
    : pending ? 'Cancellation pending' : status === 'confirmed' && reservation.has_job ? 'Active'
      : bookingLabels[status] ?? status.replaceAll('_', ' ')
  const idleDeadline = Date.parse(reservation.idle_release_deadline)
  const canScheduleRelease = status === 'confirmed' && !reservation.has_job && !reservation.provider_stopped &&
    (reservation.idle_release_at || (idleDeadline > Date.now() && idleDeadline < Date.parse(reservation.ends_at)))
  const statusColor = pending || ['held', 'disputed'].includes(status)
    ? 'bg-amber-50 text-amber-900'
    : ['confirmed', 'running', 'completed'].includes(status)
      ? 'bg-emerald-50 text-emerald-900'
      : status.startsWith('failed') ? 'bg-rose-50 text-rose-800' : 'bg-neutral-100 text-neutral-700'
  const jobLabel = reservation.provider_stopped ? 'Interrupted'
    : jobStatus ? jobLabels[jobStatus] ?? jobStatus.replaceAll('_', ' ')
    : isActive(reservation) ? 'Awaiting submission' : 'No job submitted'
  const quoted = reservation.quoted_paise == null ? '—' : `₹${(Number(reservation.quoted_paise) / 100).toFixed(2)}`
  const refundPaise = reservation.refunded_paise ?? reservation.quoted_paise
  const refund = `₹${(refundPaise / 100).toFixed(2)}`
  const fullRefund = refundPaise === reservation.quoted_paise
  const buttonLabel = pending ? 'Cancellation requested'
    : busyId === id ? 'Cancelling…'
      : canCancelJob && verification ? 'Cancel verified jobs' : status === 'held' ? 'Cancel reservation' : 'End session'

  return (
    <li className="workspace-card overflow-hidden rounded-xl border border-[#dbe5df] bg-white shadow-sm">
      <article className="p-4 sm:px-5" aria-labelledby={`reservation-${id}`}>
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
          <h3 id={`reservation-${id}`} className="min-w-0 break-words font-semibold text-neutral-900">
            {reservation.gpu_model || 'CPU-only node'}
          </h3>
          <span role="status" className={`rounded-full px-2.5 py-1 text-xs font-semibold ${statusColor}`}>{statusLabel}</span>
        </div>
        <dl className="mt-3 grid grid-cols-2 gap-x-4 gap-y-3 rounded-xl bg-[#f0f5ef] px-3 py-3 text-sm sm:grid-cols-4">
          <div><dt className="text-xs text-neutral-500">Starts</dt><dd className="mt-0.5 text-neutral-800">{formatDate(reservation.starts_at)}</dd></div>
          <div><dt className="text-xs text-neutral-500">{isActive(reservation) ? 'Ends' : 'Scheduled end'}</dt><dd className="mt-0.5 text-neutral-800">{formatDate(reservation.ends_at)}</dd></div>
          <div><dt className="text-xs text-neutral-500">Job status</dt><dd className="mt-0.5 font-medium text-neutral-800">{jobLabel}</dd></div>
          <div><dt className="text-xs text-neutral-500">Quoted total</dt><dd className="mt-0.5 font-medium tabular-nums text-neutral-800">{quoted}</dd></div>
        </dl>
        {isActive(reservation) && reservation.compute_seconds != null && (
          <div className="mt-3 rounded-xl border border-[#dbe5df] px-3 py-3 text-sm">
            <dl className="grid grid-cols-2 gap-3">
              <div>
                <dt className="text-xs text-neutral-600">Compute time used</dt>
                <dd className="mt-0.5 font-semibold tabular-nums">{formatComputeTime(reservation.compute_seconds)}</dd>
              </div>
              {reservation.estimated_refund_paise != null && <div>
                <dt className="text-xs text-neutral-600">Estimated refund if you end now</dt>
                <dd className="mt-0.5 font-semibold tabular-nums">{formatPaise(reservation.estimated_refund_paise)}</dd>
              </div>}
            </dl>
            {reservation.estimated_refund_paise != null && (
              <p className="mt-2 text-xs text-neutral-600">
                Includes a {formatPaise(reservation.estimated_nodeva_fee_paise)} NODEVA fee from your unused balance.
                {status === 'running' && ' The final refund depends on when the job stops.'}
              </p>
            )}
          </div>
        )}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={`reservation-details-${id}`}
            className="flex items-center gap-1 rounded-md border border-neutral-200 px-3 py-1.5 text-sm font-medium text-neutral-800 hover:bg-neutral-50">
            {expanded ? 'Hide details' : 'View job and GPU details'} <Chevron open={expanded} />
          </button>
          {onOpen && canCancelBooking && !pending && (
            <button type="button" onClick={onOpen} disabled={busyId !== null}
              className="rounded-md bg-[#123b32] px-3 py-1.5 text-sm font-medium text-white disabled:opacity-50">
              {status === 'held' ? 'Continue checkout' : reservation.has_job ? 'Run another job' : 'Open job setup'}
            </button>
          )}
          {canCancel && (
            <button type="button" onClick={onCancel} disabled={busyId !== null || pending}
              className="rounded-md border border-rose-200 px-3 py-1.5 text-sm font-medium text-rose-800 hover:bg-rose-50 disabled:opacity-60">
              {buttonLabel}
            </button>
          )}
          {!isActive(reservation) && (
            <button type="button" onClick={onHide} className="rounded-md px-2 py-1.5 text-sm text-neutral-600 hover:bg-neutral-100">
              Hide from this browser
            </button>
          )}
        </div>
        {reservation.retirement_deadline && isActive(reservation) && (
          <p className="mt-2 text-sm text-amber-900">The worker is offline. If it stays offline until {new Date(reservation.retirement_deadline).toLocaleString()}, NODEVA will retire the listing and refund unused time.</p>
        )}
        {reservation.provider_stopped && status === 'confirmed' && !reservation.retirement_deadline && (
          <p className="mt-2 text-sm text-neutral-700">The worker reconnected. You can submit a new job during your original booking.</p>
        )}
        {status === 'confirmed' && reservation.has_job && (
          <p className="mt-2 text-sm text-neutral-700">Your session is active. Unused time is refunded when you end the session or the slot expires.</p>
        )}
        {finishedEarly && (
          <p className="mt-2 text-sm text-neutral-700">
            Session ended early at {formatDate(reservation.session_ended_at)}.
          </p>
        )}
        {['completed', 'failed_user'].includes(status) && reservation.refunded_paise > 0 && (
          <p className="mt-2 text-sm text-neutral-700">
            Charged ₹{((reservation.quoted_paise - refundPaise) / 100).toFixed(2)} for compute time.{' '}
            {reservation.refund_payment_status === 'refunded' ? `Refund issued for ${refund}.`
              : reservation.refund_payment_status === 'captured' ? `Refund of ${refund} pending.`
                : `Unused time worth ${refund} was credited to the test ledger.`}
          </p>
        )}
        {reservation.listing_retired_at && status === 'failed_provider' && (
          <p className="mt-2 text-sm text-neutral-700">
            {refundPaise === 0 ? 'The full booking amount covered your compute usage.'
              : reservation.refund_payment_status === 'refunded' ? `${fullRefund ? 'Full refund' : 'Refund'} issued for ${refund}.`
                : reservation.refund_payment_status === 'captured' ? `${fullRefund ? 'Full refund' : 'Refund'} of ${refund} pending.`
                  : fullRefund ? 'The session ended. You owe nothing for this booking.'
                    : `Unused time worth ${refund} was credited to the test ledger.`}
          </p>
        )}
        {pending && <p className="mt-2 text-xs text-neutral-600">Waiting for the worker to stop and the booking to settle.</p>}
        {canScheduleRelease && (
          <div className="mt-3 rounded-lg border border-[#dbe5df] p-3 text-sm">
            <label className="flex items-center gap-2 font-medium text-neutral-800">
              <input type="checkbox" checked={Boolean(reservation.idle_release_at)}
                disabled={busyId !== null} onChange={onIdleRelease} />
              Release this booking if idle
            </label>
            <p className="mt-1 text-xs text-neutral-600">
              Submit a job by {formatDate(reservation.idle_release_deadline)} to keep this booking.
              If released, the remaining time can be booked again and any payment is refunded.
            </p>
          </div>
        )}
      </article>
      <div id={`reservation-details-${id}`} hidden={!expanded} className="border-t border-neutral-200 bg-neutral-50/60 px-4 py-4 sm:px-5">
        {expanded && (snapshot?.error ? (
          <p role="alert" className="text-sm text-red-700">Could not load details. {snapshot.error}</p>
        ) : snapshot ? (
          <ReservationDetails reservation={snapshot} />
        ) : loading && <p role="status" className="text-sm text-neutral-600">Loading details…</p>)}
      </div>
    </li>
  )
}

function ReservationDetails({ reservation }) {
  const [previous, setPrevious] = useState(null)
  const [error, setError] = useState(null)
  const job = previous ?? reservation.job
  async function selectJob(id) {
    setError(null)
    if (id === reservation.job?.job_id) {
      setPrevious(null)
      return
    }
    try {
      setPrevious(await api.getJob(id))
    } catch (failure) {
      setError(failure.message)
    }
  }
  const rows = [
    ['Reservation ID', reservation.reservation_id],
    ['Node ID', reservation.node_id],
    ['Hourly rate', reservation.price_paise_hr == null ? '—' : `₹${(Number(reservation.price_paise_hr) / 100).toFixed(2)}/hr`],
  ]
  return (
    <div className="space-y-3">
      {reservation.jobs?.length > 1 && (
        <label className="flex flex-wrap items-center gap-2 text-sm font-medium">
          Job
          <select className="max-w-full rounded border border-neutral-300 bg-white p-2"
            value={job?.job_id ?? ''} onChange={(event) => selectJob(event.target.value)}>
            {!reservation.job && <option value="" disabled>Choose a job</option>}
            {reservation.jobs.map((item, index) => (
              <option key={item.job_id} value={item.job_id}>
                {reservation.jobs.length - index} · {formatDate(item.created_at)} · {jobLabels[item.status]}
              </option>
            ))}
          </select>
        </label>
      )}
      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}
      <div>
        <h4 className="text-sm font-semibold text-neutral-900">GPU details</h4>
        <JobGpuDetails job={job} reservedGpu={reservation.reserved_gpu_model} />
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        {rows.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs text-neutral-500">{label}</dt>
            <dd className={label.endsWith('ID') ? 'break-all font-mono text-xs text-neutral-800' : 'text-neutral-800'}>{value ?? '—'}</dd>
          </div>
        ))}
      </dl>
      <div className="rounded-lg border border-neutral-200 bg-white p-3 text-sm">
        <h4 className="mb-2 font-semibold text-neutral-900">Job details</h4>
        {job ? (
          <dl className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
            <div><dt className="text-xs text-neutral-500">Job ID</dt><dd className="break-all font-mono text-xs">{job.job_id}</dd></div>
            <div><dt className="text-xs text-neutral-500">Job status</dt><dd className="capitalize">{job.status?.replaceAll('_', ' ') ?? '—'}</dd></div>
            <div><dt className="text-xs text-neutral-500">Container image</dt><dd className="break-all">{job.image ?? '—'}</dd></div>
            <div><dt className="text-xs text-neutral-500">Command</dt><dd className="break-all font-mono text-xs">{Array.isArray(job.command) ? job.command.join(' ') : job.command ?? '—'}</dd></div>
            {job.exit_code != null && <div><dt className="text-xs text-neutral-500">Exit code</dt><dd>{job.exit_code}</dd></div>}
            {job.result && <div className="sm:col-span-2"><dt className="text-xs text-neutral-500">Result</dt><dd className="break-words">{typeof job.result === 'string' ? job.result : JSON.stringify(job.result)}</dd></div>}
          </dl>
        ) : <p className="text-neutral-500">No job has been submitted for this reservation.</p>}
      </div>
      {(job?.stdout || job?.stderr) && (
        <details className="rounded-lg border border-neutral-200 bg-white p-3 text-sm">
          <summary className="cursor-pointer font-semibold text-neutral-900">Job logs</summary>
          {[['Output', job.stdout], ['Errors', job.stderr]].map(([label, value]) => value && (
            <div key={label} className="mt-2">
              <p className="text-xs font-medium text-neutral-600">{label}</p>
              <pre tabIndex={0} className="mt-1 max-h-56 overflow-auto whitespace-pre-wrap break-words rounded-md bg-[#12251f] p-3 text-xs text-white">{value}</pre>
            </div>
          ))}
        </details>
      )}
    </div>
  )
}
