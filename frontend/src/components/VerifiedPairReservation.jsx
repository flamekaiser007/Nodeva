import JobGpuDetails from './JobGpuDetails'
import { jobCapacityError } from '../lib/resources'
import { useEffect, useRef, useState } from 'react'
import { api } from '../api'
import { confirmAndPay, RAZORPAY_HANDLED } from '../lib/confirmPayment'
import DisputeResolution from './DisputeResolution'
import JobTemplatePicker from './JobTemplatePicker'
import { buildJobCommand, canRunTemplate } from './jobTemplates'
import { useJobWindow } from './useJobWindow'

const STEP_LABEL = {
  held: 'Held — awaiting payment',
  confirmed: 'Confirmed',
  running: 'Job running',
  completed: 'Completed',
  failed_user: 'Failed (workload)',
  failed_provider: 'Failed (provider) — refunded',
  disputed: 'Disputed — refunded in full',
  cancelled: 'Cancelled',
}

// The UI half of duplicate-execution verification (docs/security-model.md's
// Direction 2): TWO reservations booked together against different nodes
// (see ResultsList's "Verify with another node" flow), confirmed
// independently, then a single job submitted with
// verify_against_reservation_id so the backend runs it on both and compares
// results. Deliberately two separate "Confirm & Pay" steps rather than one
// combined button -- a user is genuinely paying twice for the extra
// assurance, and collapsing that into one click would misrepresent the
// cost they're accepting.
export default function VerifiedPairReservation({ pair, onSettled }) {
  const [a, setA] = useState(pair.a)
  const [b, setB] = useState(pair.b)
  const { message, submissionError } = useJobWindow(a, b)
  const [busyA, setBusyA] = useState(false)
  const [busyB, setBusyB] = useState(false)
  const [errorA, setErrorA] = useState(null)
  const [errorB, setErrorB] = useState(null)
  const [cancelBusyA, setCancelBusyA] = useState(false)
  const [cancelBusyB, setCancelBusyB] = useState(false)
  const [cancelNoticeA, setCancelNoticeA] = useState(null)
  const [cancelNoticeB, setCancelNoticeB] = useState(null)

  const [image, setImage] = useState('alpine:3.20')
  const [command, setCommand] = useState('echo hello from your verified GPU nodes')
  const [templateId, setTemplateId] = useState('custom')
  const [useGpu, setUseGpu] = useState(false)
  const [primaryJob, setPrimaryJob] = useState(null)
  const [peerJob, setPeerJob] = useState(null)
  const [groupCancelPending, setGroupCancelPending] = useState(false)
  const [submitBusy, setSubmitBusy] = useState(false)
  const [submitError, setSubmitError] = useState(null)
  const [job, setJob] = useState(null)
  const [finalA, setFinalA] = useState(null) // authoritative reservation status once settled
  const [finalB, setFinalB] = useState(null)
  const [hydrating, setHydrating] = useState(true)
  const pollRef = useRef(null)

  useEffect(() => () => clearInterval(pollRef.current), [])

  // Polls one job to completion, then both reservations for the
  // authoritative settlement outcome -- shared by a fresh submission and by
  // hydration recovering an in-flight job from a previous mount, so the two
  // paths can't drift into different polling logic.
  function pollJob(jobId, resAId, resBId) {
    clearInterval(pollRef.current)
    const timer = setInterval(async () => {
      try {
        const j = await api.getJob(jobId)
        if (pollRef.current !== timer) return
        setJob(j)
        const jobDone = !['running', 'queued', 'starting'].includes(j.status)
        // A job's own status is one node's individual outcome, not the
        // RESERVATION's -- a mismatch settles both reservations as
        // 'disputed' even though each job may separately report
        // 'succeeded'. The authoritative answer is the reservation itself;
        // settleVerificationGroup runs asynchronously and may not have
        // finished for both sides the instant this poll tick sees the job
        // as terminal, so keep polling both reservations until neither is
        // still 'running'.
        const [ra, rb] = await Promise.all([api.getReservation(resAId), api.getReservation(resBId)])
        if (pollRef.current !== timer) return
        setPrimaryJob(ra.job)
        setPeerJob(rb.job)
        if (!jobDone || ra.status === 'running' || rb.status === 'running') return
        clearInterval(pollRef.current)
        pollRef.current = null
        setFinalA(ra.status); setFinalB(rb.status)
        setA((r) => ({ ...r, status: ra.status }))
        setB((r) => ({ ...r, status: rb.status }))
        if (ra.status !== 'disputed' && ra.status !== 'confirmed' && rb.status !== 'confirmed') {
          setTimeout(() => onSettled?.(), 500)
        }
      } catch { /* transient poll failure, try again next tick */ }
    }, 1000)
    pollRef.current = timer
  }

  // `pair` is a snapshot from the moment both reservations were booked. If
  // this component unmounts and remounts -- switching to "Share GPU" and
  // back does exactly that, since App only renders one of the two --
  // useState(pair.a) would silently re-seed from that stale snapshot,
  // showing "held" again for a reservation the backend already moved past.
  // Caught live: confirming both reservations, then tabbing to Share GPU
  // and back, showed both as unconfirmed again even though the backend had
  // long since captured payment for both. Re-fetch the authoritative
  // status on every mount instead of trusting the prop -- and, since GET
  // /reservations/:id now includes the reservation's own job, recover an
  // in-flight or already-finished job the same way rather than leaving
  // this mount unable to show what a PREVIOUS mount's submission did.
  useEffect(() => {
    let cancelled = false
    Promise.all([
      api.getReservation(pair.a.reservation_id),
      api.getReservation(pair.b.reservation_id),
    ]).then(([ra, rb]) => {
      if (cancelled) return
      setA((r) => ({ ...r, status: ra.status }))
      setB((r) => ({ ...r, status: rb.status }))
      const recoveredJob = ra.job ?? rb.job
      if (!recoveredJob) return
      setJob(recoveredJob)
      setPrimaryJob(ra.job)
      setPeerJob(rb.job)
      if (ra.status === 'running' || rb.status === 'running') {
        pollJob(recoveredJob.job_id, pair.a.reservation_id, pair.b.reservation_id)
      } else {
        setFinalA(ra.status); setFinalB(rb.status)
      }
    }).catch(() => { /* transient -- keep the snapshot, real actions below will surface real errors */ })
      .finally(() => { if (!cancelled) setHydrating(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pair.a.reservation_id, pair.b.reservation_id])

  async function confirmOne(which) {
    const res = which === 'a' ? a : b
    const setBusy = which === 'a' ? setBusyA : setBusyB
    const setErr = which === 'a' ? setErrorA : setErrorB
    const setRes = which === 'a' ? setA : setB
    setBusy(true); setErr(null)
    try {
      const status = await confirmAndPay(res.reservation_id, {
        description: `Verification node ${which.toUpperCase()} (${res.node_model})`,
        onError: setErr,
      })
      setRes((r) => ({ ...r, status }))
    } catch (e) {
      if (e.message !== RAZORPAY_HANDLED) setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function cancelOne(which) {
    const res = which === 'a' ? a : b
    const setBusy = which === 'a' ? setCancelBusyA : setCancelBusyB
    const setErr = which === 'a' ? setErrorA : setErrorB
    const setRes = which === 'a' ? setA : setB
    const setNotice = which === 'a' ? setCancelNoticeA : setCancelNoticeB
    const warning = res.status === 'held'
      ? `Cancel the unpaid ${which === 'a' ? 'Node A' : 'Node B'} reservation hold? Any payment captured during checkout will be refunded.`
      : `End the ${which === 'a' ? 'Node A' : 'Node B'} session? NODEVA will charge for compute used and refund the rest.`
    if (!window.confirm(warning)) return
    setBusy(true); setErr(null); setNotice(null)
    try {
      const result = await api.cancelReservation(res.reservation_id)
      setRes((r) => ({ ...r, status: result.status }))
      if (result.status === 'completed' && (which === 'a' ? b : a).status !== 'confirmed') onSettled?.()
      setNotice(result.status === 'completed' ? 'Session ended. See History for the final charge and refund.'
        : result.refund_status === 'refunded' ? 'Refund issued.'
        : result.refund_status === 'queued_for_retry' ? 'Refund queued for retry.'
          : result.refund_status === 'processing' ? 'Refund processing.'
            : 'No external payment was captured.')
    } catch (e) {
      setErr(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function cancelGroup() {
    if (!window.confirm('Request cancellation of both jobs? Used compute time may still be charged.')) return
    setSubmitBusy(true)
    setSubmitError(null)
    try {
      await api.cancelReservation(a.reservation_id)
      setGroupCancelPending(true)
    } catch (error) {
      setSubmitError(error.message === 'verification_still_starting'
        ? 'The second job is still starting. Retry cancellation in a moment.'
        : error.message)
    } finally {
      setSubmitBusy(false)
    }
  }

  async function submitJob(e) {
    e.preventDefault()
    setSubmitBusy(true); setSubmitError(null)
    try {
      const { job_id } = await api.submitJob(a.reservation_id, {
        image, command: buildJobCommand(templateId, command), timeout_seconds: 60, use_gpu: useGpu,
        verify_against_reservation_id: b.reservation_id,
      })
      setA((r) => ({ ...r, status: 'running' }))
      setB((r) => ({ ...r, status: 'running' }))
      setFinalA(null); setFinalB(null)
      setJob({ job_id, status: 'running' })
      setPrimaryJob({ job_id, status: 'running', gpu_requested: useGpu })
      pollJob(job_id, a.reservation_id, b.reservation_id)
    } catch (e) {
      setSubmitError(submissionError(e) ?? jobCapacityError(e))
    } finally {
      setSubmitBusy(false)
    }
  }

  const bothConfirmed = a.status === 'confirmed' && b.status === 'confirmed'
  const disputed = finalA === 'disputed' && finalB === 'disputed'
  const bothGpuAvailable = a.gpu_available === true && b.gpu_available === true
  const canSubmitTemplate = canRunTemplate(templateId, image, command, bothGpuAvailable)

  return (
    <div className="rounded-lg border border-neutral-200 bg-white p-5 shadow-sm">
      <h3 className="mb-3 font-semibold text-neutral-800">Verified Reservation (2 nodes)</h3>

      <div className="mb-4 grid gap-3 sm:grid-cols-2">
        <NodeCard label="Node A" res={a} busy={busyA} cancelBusy={cancelBusyA} error={errorA}
          notice={cancelNoticeA} onConfirm={() => confirmOne('a')} onCancel={() => cancelOne('a')} canCancel={!job || Boolean(finalA)} />
        <NodeCard label="Node B" res={b} busy={busyB} cancelBusy={cancelBusyB} error={errorB}
          notice={cancelNoticeB} onConfirm={() => confirmOne('b')} onCancel={() => cancelOne('b')} canCancel={!job || Boolean(finalB)} />
      </div>

      {hydrating && (
        <p className="text-sm text-neutral-500">Checking the current status of both reservations…</p>
      )}

      {!hydrating && !bothConfirmed && !job && (
        <p className="text-sm text-neutral-500">
          Confirm &amp; pay for both reservations above, then submit one job to run on both.
        </p>
      )}

      {bothConfirmed && (!job || finalA) && (
        <form onSubmit={submitJob} className="grid gap-2">
          <JobTemplatePicker
            templateId={templateId} setTemplateId={setTemplateId}
            image={image} setImage={setImage} command={command} setCommand={setCommand}
            useGpu={useGpu} setUseGpu={setUseGpu}
            gpuAvailable={bothGpuAvailable} verifiedPair
          />
          {submitError && <div className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">{submitError}</div>}
          {message && <p role="status" className="text-sm text-neutral-700">{message}</p>}
          <button disabled={submitBusy || Boolean(message) || !canSubmitTemplate}
            className="mt-1 rounded bg-neutral-800 px-4 py-2 font-medium text-white hover:bg-neutral-900 disabled:opacity-50">
            {submitBusy ? 'Submitting…' : 'Submit Job to Both Nodes'}
          </button>
        </form>
      )}

      {job && (
        <div className="mt-4 rounded border border-neutral-200 bg-neutral-50 p-3 text-sm">
          <div className="mb-1 font-medium text-neutral-700">
            Job {job.job_id?.slice(0, 8)} — {job.provider_stopped ? 'Interrupted' : job.status}
          </div>
          <div className="my-2 grid gap-3 sm:grid-cols-2">
            <div><h4 className="font-medium">Node A</h4><JobGpuDetails job={primaryJob} reservedGpu={a.reserved_gpu_model ?? a.node_model} /></div>
            <div><h4 className="font-medium">Node B</h4><JobGpuDetails job={peerJob} reservedGpu={b.reserved_gpu_model ?? b.node_model} /></div>
          </div>
          {!finalA && (
            <div className="my-2">
              <button type="button" onClick={cancelGroup}
                disabled={submitBusy || groupCancelPending || Boolean(job.cancel_requested_at)}
                className="rounded border border-rose-300 px-3 py-1 text-rose-700 disabled:opacity-50">
                {groupCancelPending || job.cancel_requested_at ? 'Cancellation pending' : 'Cancel verified jobs'}
              </button>
              {submitError && <p role="alert" className="mt-1 text-rose-700">{submitError}</p>}
            </div>
          )}
          {!finalA && <div className="text-neutral-500">Waiting for both nodes to finish…</div>}
          {finalA && !disputed && (
            <div className="text-neutral-600">
              Node A: {STEP_LABEL[finalA] ?? finalA} · Node B: {STEP_LABEL[finalB] ?? finalB}
            </div>
          )}
          {job.stdout !== undefined && job.status !== 'running' && (
            <pre className="mt-2 max-h-40 overflow-auto rounded bg-neutral-900 p-2 text-xs text-neutral-100">
{job.stdout || '(no output)'}
            </pre>
          )}
        </div>
      )}

      {disputed && (
        <DisputeResolution groupId={job.verification_group_id} excludeNodeIds={[a.node_id, b.node_id]} />
      )}
    </div>
  )
}

function NodeCard({ label, res, busy, cancelBusy, error, notice, onConfirm, onCancel, canCancel }) {
  return (
    <div className="rounded border border-neutral-200 p-3">
      <div className="mb-1 flex items-center justify-between">
        <span className="text-sm font-medium text-neutral-700">{label}: {res.node_model}</span>
        <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs text-neutral-600">
          {STEP_LABEL[res.status] ?? res.status}
        </span>
      </div>
      <div className="mb-2 text-xs text-neutral-500">₹{(res.quoted_paise / 100).toFixed(2)}</div>
      {error && <div className="mb-2 rounded bg-red-50 px-2 py-1 text-xs text-red-700">{error}</div>}
      {notice && <div className="mb-2 rounded bg-emerald-50 px-2 py-1 text-xs text-emerald-800">{notice}</div>}
      {res.status === 'held' && (
        <button onClick={onConfirm} disabled={busy}
          className="w-full rounded bg-emerald-700 px-2 py-1.5 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
          {busy ? 'Confirming…' : 'Confirm & Pay'}
        </button>
      )}
      {['held', 'confirmed'].includes(res.status) && canCancel && (
        <button type="button" onClick={onCancel} disabled={cancelBusy}
          className="w-full rounded border border-rose-300 px-2 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-50 disabled:opacity-50">
          {cancelBusy ? 'Please wait…' : res.status === 'held' ? 'Cancel reservation' : 'End session'}
        </button>
      )}
    </div>
  )
}
