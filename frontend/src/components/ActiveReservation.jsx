import JobGpuDetails from './JobGpuDetails'
import { jobCapacityError } from '../lib/resources'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { confirmAndPay, RAZORPAY_HANDLED } from '../lib/confirmPayment'
import JobTemplatePicker from './JobTemplatePicker'
import { buildJobCommand, canRunTemplate } from './jobTemplates'
import { useJobWindow } from './useJobWindow'

const STEP_LABEL = {
  held: 'Held — awaiting payment',
  confirmed: 'Confirmed — ready to run a job',
  running: 'Job running',
  completed: 'Completed',
  cancelled: 'Cancelled',
  failed_user: 'Failed (your workload)',
  failed_provider: 'Provider failure — see My Reservations for refund details',
}

// Mirrors reservations/machine.js's lifecycle on the client, one reservation
// at a time. This is deliberately not a generic "orders list" -- the point
// is to make the lock-then-capture sequence from
// docs/reservation-protocol.md visible as something that actually happens
// in order, not an implementation detail hidden behind a spinner.
export default function ActiveReservation({ reservation, onSettled }) {
  const [status, setStatus] = useState(reservation.status)
  const { upcoming, ended, message, submissionError } = useJobWindow(reservation)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [job, setJob] = useState(reservation.job ?? null)
  const [preparingNextJob, setPreparingNextJob] = useState(false)
  const [cancelMessage, setCancelMessage] = useState(null)
  const [templateId, setTemplateId] = useState('custom')
  const [image, setImage] = useState('alpine:3.20')
  const [command, setCommand] = useState(reservation.gpu_available === false
    ? 'echo hello from your reserved CPU node' : 'echo hello from your reserved GPU node')
  const [useGpu, setUseGpu] = useState(reservation.gpu_available === true)
  const canSubmitTemplate = canRunTemplate(templateId, image, command, reservation.gpu_available === true)
  const showJobResult = job?.status === 'succeeded' && !preparingNextJob
  const pollRef = useRef(null)

  useEffect(() => () => {
    clearInterval(pollRef.current)
    pollRef.current = null
  }, [])

  useEffect(() => {
    if (!ended || status !== 'confirmed' || !onSettled) return
    let stopped = false
    async function checkSettlement() {
      try {
        const current = await api.getReservation(reservation.reservation_id)
        if (!stopped && current.status !== 'confirmed') onSettled(reservation.reservation_id)
      } catch { /* Retry on the next refresh. */ }
    }
    checkSettlement()
    const timer = setInterval(checkSettlement, 3000)
    return () => { stopped = true; clearInterval(timer) }
  }, [ended, status, onSettled, reservation.reservation_id])

  async function confirm() {
    setBusy(true); setError(null)
    try {
      const status = await confirmAndPay(reservation.reservation_id, {
        description: `Reservation ${reservation.reservation_id.slice(0, 8)}`,
        onError: setError,
      })
      setStatus(status)
    } catch (e) {
      // confirmAndPay already called onError (=setError) for the cases a
      // user can actually do something about (payment failed, dismissed
      // the modal) -- reporting the sentinel itself here would double up
      // the message, so only report what it didn't already show.
      if (e.message !== RAZORPAY_HANDLED) setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function cancel() {
    const warning = status === 'running'
      ? 'End this session and stop the running job? NODEVA will deduct compute used and its fee before refunding the remaining balance.'
      : status === 'held'
      ? 'Cancel this unpaid reservation hold? If a payment was captured during checkout, it will be refunded.'
      : 'End this session? NODEVA will deduct compute used and its fee before refunding the remaining balance.'
    if (!window.confirm(warning)) return
    setBusy(true); setError(null); setCancelMessage(null)
    try {
      const result = await api.cancelReservation(reservation.reservation_id)
      if (result.status === 'cancellation_requested') {
        setJob((current) => ({ ...current, cancel_requested_at: new Date().toISOString() }))
        setCancelMessage('Cancellation requested. NODEVA will retry delivery if the worker is offline.')
        return
      }
      if (result.status === 'completed') {
        onSettled?.(reservation.reservation_id)
        return
      }
      setStatus('cancelled')
      const amount = `₹${(result.refunded_paise / 100).toFixed(2)}`
      setCancelMessage(result.refund_status === 'refunded'
        ? `Reservation cancelled. ${amount} has been refunded.`
        : result.refund_status === 'queued_for_retry'
          ? `Reservation cancelled. The ${amount} refund is queued for retry.`
          : result.refund_status === 'processing'
            ? `Reservation cancelled. The ${amount} refund is processing.`
            : 'Reservation cancelled. No external payment was captured.')
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function submitJob(e) {
    e.preventDefault()
    setBusy(true); setError(null)
    try {
      const { job_id } = await api.submitJob(reservation.reservation_id, {
        image, command: buildJobCommand(templateId, command), timeout_seconds: 60, use_gpu: useGpu,
      })
      setPreparingNextJob(false)
      setStatus('running')
      setJob({ job_id, status: 'running', gpu_requested: useGpu, gpu_attached: false })
      const timer = setInterval(async () => {
        try {
          const j = await api.getJob(job_id)
          if (pollRef.current !== timer) return
          setJob(j)
          if (j.status !== 'running' && j.status !== 'queued' && j.status !== 'starting') {
            if (j.reservation_status === 'running') return
            clearInterval(pollRef.current)
            pollRef.current = null
            if (j.reservation_status === 'confirmed') {
              setStatus('confirmed')
              setCancelMessage(null)
            } else {
              onSettled?.(reservation.reservation_id)
            }
          }
        } catch { /* transient poll failure, try again next tick */ }
      }, 1000)
      pollRef.current = timer
    } catch (e) {
      if (e.message === 'reservation_released_for_inactivity') {
        setStatus('cancelled')
        setCancelMessage('This booking was released because no job was submitted in time. Find it in My Reservations under History.')
      } else {
        setError(submissionError(e) ?? jobCapacityError(e))
      }
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="rounded-lg border border-neutral-200 bg-white p-5 shadow-sm">
      <div className="mb-3 flex items-center justify-between">
        <h3 className="font-semibold text-neutral-800">Reservation</h3>
        <span className="rounded-full bg-neutral-100 px-2.5 py-1 text-xs font-medium text-neutral-700">
          {status === 'confirmed' && message ? (upcoming ? 'Confirmed — upcoming' : 'Booking window ended')
            : status === 'confirmed' && showJobResult ? 'Job completed — session active'
              : STEP_LABEL[status] ?? status}
        </span>
      </div>

      <dl className="mb-4 grid grid-cols-2 gap-y-1 text-sm text-neutral-600">
        <dt>Reservation ID</dt><dd className="font-mono text-xs">{reservation.reservation_id}</dd>
        <dt>Quoted price</dt><dd>₹{(reservation.quoted_paise / 100).toFixed(2)}</dd>
      </dl>

      <div className="mb-4 rounded border border-sky-200 bg-sky-50 p-3 text-sm text-sky-950">
        <div className="flex items-center justify-between gap-2">
          <strong>Remote provider machine</strong>
          {status === 'running' && (
            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-semibold text-emerald-800">
              RUNNING REMOTELY
            </span>
          )}
        </div>
        <div className="mt-1">Machine: {reservation.node_model ?? 'Compute node'}</div>
        {reservation.node_id && (
          <div className="text-xs text-sky-800">Node {reservation.node_id}</div>
        )}
        {reservation.starts_at && reservation.ends_at && (
          <div className="mt-1 text-xs text-sky-800">
            Slot: {new Date(reservation.starts_at).toLocaleString()} – {new Date(reservation.ends_at).toLocaleString()}
          </div>
        )}
        {!job && <JobGpuDetails reservedGpu={reservation.reserved_gpu_model ?? (reservation.gpu_available ? reservation.node_model : null)} />}
      </div>

      {error && <div className="mb-3 rounded bg-red-50 px-3 py-2 text-sm text-red-700">{error}</div>}
      {cancelMessage && <div className="mb-3 rounded bg-emerald-50 px-3 py-2 text-sm text-emerald-800">{cancelMessage}</div>}

      {status === 'held' && (
        <>
          <p className="mb-3 text-sm text-neutral-600">Run multiple jobs during your booking. NODEVA refunds unused time when you end the session or the slot expires. If you never run a job, release the booking before it expires to avoid the full charge.</p>
          <button onClick={confirm} disabled={busy}
            className="rounded bg-emerald-700 px-4 py-2 font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
            {busy ? 'Confirming…' : `Confirm & Pay ₹${(reservation.quoted_paise / 100).toFixed(2)}`}
          </button>
        </>
      )}

      {status === 'confirmed' && showJobResult && (
        <div className="space-y-2">
          <p role="status" className="text-sm text-neutral-700">
            {message ?? 'Job completed. Your reservation is still active.'}
          </p>
          {!message && (
            <button type="button" onClick={() => { setError(null); setPreparingNextJob(true) }} disabled={busy}
              className="rounded border border-neutral-300 px-4 py-2 text-sm font-medium text-neutral-800 hover:bg-neutral-100 disabled:opacity-50">
              Run another job
            </button>
          )}
        </div>
      )}

      {status === 'confirmed' && !showJobResult && (
        <form onSubmit={submitJob} className="grid gap-2">
          <JobTemplatePicker
            templateId={templateId} setTemplateId={setTemplateId}
            image={image} setImage={setImage} command={command} setCommand={setCommand}
            useGpu={useGpu} setUseGpu={setUseGpu} gpuAvailable={reservation.gpu_available === true}
          />
          {message && <p role="status" className="text-sm text-neutral-700">{message}</p>}
          {job && !message && <p role="status" className="text-sm text-emerald-800">Your session is still active. Run another job or end the session to settle your bill.</p>}
          <button disabled={busy || Boolean(message) || !canSubmitTemplate}
            className="mt-1 rounded bg-neutral-800 px-4 py-2 font-medium text-white hover:bg-neutral-900 disabled:opacity-50">
            {busy ? 'Submitting…' : 'Submit Job'}
          </button>
        </form>
      )}

      {((!ended && ['held', 'confirmed'].includes(status)) || (status === 'running' && ['starting', 'running'].includes(job?.status))) && (
        <button type="button" onClick={cancel} disabled={busy || Boolean(job?.cancel_requested_at)}
          className="mt-3 rounded border border-rose-300 px-4 py-2 text-sm font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50">
          {job?.cancel_requested_at ? 'Ending session…' : busy ? 'Please wait…' : status === 'held' ? 'Cancel reservation' : 'End session'}
        </button>
      )}

      {job && (
        <div className="mt-4 rounded border border-neutral-200 bg-neutral-50 p-3 text-sm">
          <div className="mb-1 font-medium text-neutral-700">
            Job {job.job_id?.slice(0, 8)} — {job.listing_retired_at ? 'Listing retired. Check My Reservations for your refund.' : job.provider_stopped ? 'Interrupted. Check My Reservations for updates.' : job.status}
          </div>
          <JobGpuDetails job={job} reservedGpu={job.reserved_gpu_model ?? reservation.reserved_gpu_model ?? (reservation.gpu_available ? reservation.node_model : null)} />
          {job.stderr && !['queued', 'starting', 'running'].includes(job.status) && (
            <pre aria-label="Job errors" className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded bg-red-50 p-2 text-xs text-red-800">{job.stderr}</pre>
          )}
          {job.stdout !== undefined && job.status !== 'running' && (
            <pre className="mt-2 max-h-40 overflow-auto rounded bg-neutral-900 p-2 text-xs text-neutral-100">
{job.stdout || '(no output)'}
            </pre>
          )}
        </div>
      )}
    </div>
  )
}
