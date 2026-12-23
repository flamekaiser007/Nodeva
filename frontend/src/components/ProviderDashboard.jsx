import MachineReadiness from './MachineReadiness'
import { useEffect, useRef, useState } from 'react'
import { formatMemory } from '../lib/resources'
import { api, workerWsUrl } from '../api'
import { nextLocalDayStart, toDatetimeLocalValue } from '../lib/datetime'

const rupees = new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR' })

// Keep manual installs on the worker revision tested with the deployed backend.
const workerPackage = 'nodeva-worker @ git+https://github.com/flamekaiser007/Nodeva.git@43a3f45fedf09bee4d3748e251244375ae0c76b8#subdirectory=worker'

const terminalSetups = [
  {
    platform: 'Windows',
    shell: 'PowerShell',
    dockerName: 'Docker Desktop',
    dockerHelp: 'If WSL 2 is missing, enable it first. Install Docker Desktop with WinGet, then open it and finish setup with the WSL 2 backend and Linux containers.',
    dockerCommands: 'winget install --exact --id Docker.DockerDesktop --source winget',
    tools: 'winget install --exact --id Python.Python.3.13 --source winget\nwinget install --exact --id Git.Git --source winget',
    toolsHelp: 'Skip the Python command if you already have Python 3.13, and the Git command if Git is installed. Reopen PowerShell after installation so it can find both tools.',
    environment: 'py -3.13 -m venv "$HOME\\.nodeva-venv"',
    install: '& "$HOME\\.nodeva-venv\\Scripts\\python.exe" -m pip install',
    identity: '& "$HOME\\.nodeva-venv\\Scripts\\nodeva-identity.exe"',
  },
  {
    platform: 'Linux',
    shell: 'Bash',
    dockerName: 'Docker Engine',
    dockerHelp: 'On Ubuntu 24.04 or Debian 12 and newer, run these commands if Docker Engine is missing. Other distributions use their own package manager.',
    dockerCommands: 'sudo apt update && sudo apt install docker.io && sudo systemctl enable --now docker',
    tools: 'sudo apt update && sudo apt install python3 python3-venv git',
    toolsHelp: 'These commands use apt. Make sure python3 --version reports Python 3.11 or newer.',
    environment: 'python3 -m venv "$HOME/.nodeva-venv" &&\nsource "$HOME/.nodeva-venv/bin/activate"',
    install: 'python -m pip install',
    identity: 'nodeva-identity',
  },
]

function paise(p) { return rupees.format(p / 100) }

// Mirrors GET /providers/me/dashboard exactly -- one fetch, one render.
// Node enrollment here only accepts a PUBLIC key: the private key is
// generated and stays on the provider's own machine by the Compute Worker
// (worker/nodeva_worker/identity.py), never typed into a browser. This
// dashboard is the provider's view of what their worker(s) report, not a
// way to create or hold key material.
export default function ProviderDashboard() {
  const [dashboard, setDashboard] = useState(null)
  const [needsProvider, setNeedsProvider] = useState(false)
  const [error, setError] = useState(null)
  const [becoming, setBecoming] = useState(false)
  const [showEnroll, setShowEnroll] = useState(false)
  const [existingNodeId, setExistingNodeId] = useState(null)
  const [calendarNodeId, setCalendarNodeId] = useState(null)
  const [calendarOpen, setCalendarOpen] = useState(false)
  const calendarRef = useRef(null)
  const enrollmentRef = useRef(null)

  useEffect(() => {
    if (calendarOpen && calendarNodeId) calendarRef.current?.focus()
  }, [calendarOpen, calendarNodeId])

  useEffect(() => {
    if (showEnroll) enrollmentRef.current?.focus()
  }, [showEnroll])

  async function load() {
    try {
      setDashboard(await api.providerDashboard())
      setNeedsProvider(false)
      setError(null)
    } catch (e) {
      if (e.status === 404) setNeedsProvider(true)
      else setError(e.message)
    }
  }

  useEffect(() => {
    // This IS the standard fetch-on-mount-and-poll shape (React's own docs
    // use this exact pattern for an effect synchronizing with a remote data
    // source) -- load()'s eventual setState is not a cascading-render bug,
    // it's the effect doing its job. The disable comment must sit directly
    // above the call itself; placed above trailing explanatory comments
    // instead, it silences the wrong line and does nothing (caught by
    // re-running the linter after adding it the first time).
    // eslint-disable-next-line react/set-state-in-effect
    load()
    // Heartbeats land every 15s; refresh often enough that "live" GPU
    // utilization actually looks live, not so often it hammers the API.
    const id = setInterval(load, 5000)
    return () => clearInterval(id)
  }, [])

  async function handleBecomeProvider() {
    setBecoming(true); setError(null)
    try {
      await api.becomeProvider()
      await load()
    } catch (e) {
      setError(e.message)
    } finally {
      setBecoming(false)
    }
  }

  if (error && !dashboard && !needsProvider) {
    return <div role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
  }

  if (needsProvider) {
    return (
      <div className="space-y-4">
        {error && <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{error}</p>}
        <div className="rounded-lg border border-neutral-200 bg-white p-6 text-center">
          <p className="mb-3 text-neutral-600">
            Share a CPU or GPU machine by enrolling it and setting when renters can book it.
          </p>
          <div className="flex items-center justify-center gap-3">
            <button onClick={handleBecomeProvider} disabled={becoming}
              className="rounded bg-emerald-700 px-4 py-2 font-medium text-white hover:bg-emerald-800 disabled:opacity-50">
              {becoming ? 'Setting up…' : 'Share your GPU'}
            </button>
            <CalendarToggle open={calendarOpen} onClick={() => setCalendarOpen((value) => !value)} />
          </div>
        </div>
        {calendarOpen && <CalendarEmptyState />}
      </div>
    )
  }

  if (!dashboard) return <div className="text-neutral-500">Loading…</div>

  const { reputation, earnings, nodes, disputes } = dashboard
  const connectedCount = nodes.filter((node) => node.online).length

  const selectedNode = nodes.find((node) => node.node_id === calendarNodeId) ?? nodes[0]

  function openCalendar(nodeId) {
    setCalendarNodeId(nodeId)
    setCalendarOpen(true)
  }

  return (
    <div className="grid items-start gap-5 lg:grid-cols-[minmax(0,2fr)_minmax(18rem,1fr)]">
      {error && <p role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 lg:col-span-2">{error}</p>}
      <div className="min-w-0 space-y-5">
        <section aria-labelledby="provider-machines" className="rounded-2xl border border-[#d2e1d7] bg-white p-4 shadow-sm sm:p-6">
          <div className="mb-5 flex flex-wrap items-center justify-between gap-4">
            <div>
              <h2 id="provider-machines" className="text-2xl font-semibold tracking-tight text-[#142b24]">My Machines</h2>
              {nodes.length > 0 && <p className="mt-1 text-sm text-[#466056]">{nodes.length} enrolled · {connectedCount} connected</p>}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <CalendarToggle open={calendarOpen} onClick={() => setCalendarOpen((value) => !value)} />
              <button onClick={() => setShowEnroll((s) => !s)}
                aria-expanded={showEnroll} aria-controls={showEnroll ? 'provider-enrollment-form' : undefined}
                className="min-h-11 rounded-lg bg-[#123b32] px-4 py-2 text-sm font-semibold text-white hover:bg-emerald-800">
                {showEnroll ? 'Close enrollment' : 'Enroll a node'}
              </button>
            </div>
          </div>

          {nodes.length === 0 && !showEnroll && (
            <div className="grid justify-items-center gap-2 rounded-xl border border-dashed border-[#bfd4c5] bg-[#f4f9f5] px-4 py-9 text-center sm:py-12">
              <span className="grid size-12 place-items-center rounded-xl bg-[#e0efe5] text-[#215545]"><MachineIcon /></span>
              <p className="mt-1 font-semibold text-[#153c32]">No machines enrolled yet.</p>
              <p className="max-w-xs text-sm leading-relaxed text-[#466056]">Enroll a machine to set its hourly rate and choose when renters can book it.</p>
            </div>
          )}

          {(existingNodeId || nodes.length > 0) && <div className="grid gap-3">
            {existingNodeId && <p role="status" className="text-sm text-neutral-600">This identity is already enrolled. Reconnect the worker for machine <code>{existingNodeId}</code> below.</p>}
            {nodes.map((n) => <NodeCard key={n.node_id} node={n} onRetired={load}
              onSchedule={() => openCalendar(n.node_id)} />)}
          </div>}
        </section>
        {showEnroll && <EnrollNodeForm formRef={enrollmentRef} onEnrolled={(existingId) => { setExistingNodeId(existingId ?? null); setShowEnroll(false); load() }} />}
        {calendarOpen && <section ref={calendarRef} tabIndex={-1} id="provider-availability-calendar" aria-labelledby="provider-schedule"
          className="rounded-xl border border-[#dbe5df] bg-white p-4 shadow-sm">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <h2 id="provider-schedule" className="text-lg font-semibold text-neutral-900">Availability schedule</h2>
            <button type="button" onClick={() => setCalendarOpen(false)}
              className="rounded-md px-2 py-1 text-sm font-medium text-neutral-700 hover:bg-neutral-100">Close schedule</button>
          </div>
          {nodes.length > 0 ? (
            <>
              {nodes.length > 1 && (
                <label className="mb-3 flex items-center gap-2 text-sm text-neutral-600">
                  Machine
                  <select value={selectedNode.node_id}
                    onChange={(e) => setCalendarNodeId(e.target.value)}
                    className="rounded border border-neutral-300 bg-white px-2 py-1.5">
                    {nodes.map((node) => <option key={node.node_id} value={node.node_id}>{node.gpu_model || 'CPU-only node'} · {node.node_id.slice(0, 8)}</option>)}
                  </select>
                </label>
              )}
              <AvailabilityCalendar
                key={selectedNode.node_id}
                node={selectedNode}
                onUpdated={load}
              />
            </>
          ) : <CalendarEmptyState />}
        </section>}
      </div>
      <details className="provider-disclosure min-w-0 rounded-2xl border border-[#d2e1d7] bg-white shadow-sm" open>
        <summary className="px-4 py-4 text-lg font-semibold tracking-tight text-[#142b24] sm:px-6">Earnings &amp; reputation</summary>
        <div className="space-y-4 border-t border-[#e3ebe5] p-4 sm:p-6">
          <div>
            <p className="text-sm text-[#466056]">All-time earnings</p>
            <p className="mt-1 break-words text-3xl font-semibold tracking-tight text-[#153c32] tabular-nums">{paise(earnings.available_paise)}</p>
          </div>
          <div className="grid grid-cols-2 overflow-hidden rounded-xl border border-[#dbe5df] bg-[#dbe5df] gap-px">
            <Stat label="Last 24 hours" value={paise(earnings.today_paise)} />
            <Stat label="Last 7 days" value={paise(earnings.week_paise)} />
            <Stat label="Last 30 days" value={paise(earnings.month_paise)} />
            <Stat label="Jobs" value={reputation.jobs_total} />
          </div>

          <div className="border-t border-[#e3ebe5] pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="font-medium text-neutral-700">Reputation</span>
              <span className="text-neutral-500">
                {reputation.reliability === null ? 'No rating yet' : `${(reputation.reliability * 100).toFixed(0)}% reliable`}
              </span>
            </div>
          </div>

          {disputes.length > 0 && <DisputeHistory disputes={disputes} />}
        </div>
      </details>
    </div>
  )
}

function CalendarIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" className="h-5 w-5" stroke="currentColor" strokeWidth="1.6">
      <rect x="2.5" y="4" width="15" height="13" rx="2" />
      <path d="M6.5 2.5v3M13.5 2.5v3M2.5 8h15M6 11h2m3 0h2m-7 3h2m3 0h2" strokeLinecap="round" />
    </svg>
  )
}

function MachineIcon() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" className="size-6">
      <rect x="3" y="4" width="18" height="13" rx="2" />
      <path d="M12 17v3m-4 0h8" />
    </svg>
  )
}

function CalendarToggle({ open, onClick }) {
  return (
    <button type="button" onClick={onClick}
      className="grid size-11 place-items-center rounded-lg border border-[#bfd4c5] bg-white text-[#215545] hover:bg-[#edf6ef]"
      aria-label={open ? 'Close availability calendar' : 'Open availability calendar'}
      aria-expanded={open} title={open ? 'Close calendar' : 'Open calendar'}>
      <CalendarIcon />
    </button>
  )
}

function CalendarEmptyState() {
  const [monthOffset, setMonthOffset] = useState(0)
  const monthStart = new Date()
  monthStart.setHours(0, 0, 0, 0)
  monthStart.setDate(1)
  monthStart.setMonth(monthStart.getMonth() + monthOffset)
  const gridStart = new Date(monthStart)
  gridStart.setDate(1 - gridStart.getDay())
  const daysInMonth = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate()
  const count = Math.ceil((monthStart.getDay() + daysInMonth) / 7) * 7
  const days = Array.from({ length: count }, (_, index) => {
    const day = new Date(gridStart)
    day.setDate(day.getDate() + index)
    return day
  })

  return (
    <section className="rounded-lg border border-neutral-200 bg-white p-4 shadow-sm" aria-label="Availability calendar">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="font-semibold text-neutral-800">Availability calendar</h3>
          <p className="text-sm text-neutral-500">No machine selected</p>
        </div>
        <div className="flex items-center gap-2 text-sm">
          <button type="button" onClick={() => setMonthOffset((value) => value - 1)} className="rounded px-2 py-1 hover:bg-neutral-100" aria-label="Previous month">←</button>
          <span className="min-w-36 text-center font-medium text-neutral-700">
            {monthStart.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}
          </span>
          <button type="button" onClick={() => setMonthOffset((value) => value + 1)} className="rounded px-2 py-1 hover:bg-neutral-100" aria-label="Next month">→</button>
        </div>
      </div>
      <div className="grid grid-cols-7 overflow-hidden rounded-lg border border-neutral-200 text-xs sm:text-sm" role="grid" aria-label="Empty monthly availability calendar">
        {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((name) => (
          <div key={name} role="columnheader" className="border-b border-r border-neutral-200 bg-neutral-50 px-1 py-2 text-center font-semibold text-neutral-500 sm:px-2">{name}</div>
        ))}
        {days.map((day) => {
          const inMonth = day.getMonth() === monthStart.getMonth()
          return (
            <div key={day.getTime()} role="gridcell" aria-label={day.toLocaleDateString()}
              className={`min-h-12 border-b border-r border-neutral-200 p-0.5 sm:min-h-24 sm:p-2 ${inMonth ? 'bg-white' : 'bg-neutral-50 text-neutral-300'}`}>
              <div className={`flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${isSameCalendarDate(day, new Date()) ? 'bg-emerald-700 text-white' : inMonth ? 'text-neutral-700' : 'text-neutral-300'}`}>
                {day.getDate()}
              </div>
            </div>
          )
        })}
      </div>
      <p className="mt-3 text-sm text-neutral-500">The calendar is available now. Machine availability and bookings will appear here when a machine is enrolled.</p>
      <div className="mt-2 flex gap-3 text-xs text-neutral-500">
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" />Provider window</span>
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-rose-500" />Booked / running</span>
      </div>
    </section>
  )
}

const DISPUTE_OUTCOME = {
  at_fault: { label: 'Fault attributed to this node', className: 'bg-red-50 text-red-700' },
  vindicated: { label: 'Vindicated', className: 'bg-emerald-50 text-emerald-700' },
}

// Surfaces WHY rep_jobs_failed moved for a reason nothing else on this
// dashboard explains: a duplicate-execution mismatch on one of this
// provider's nodes (docs/security-model.md's Direction 2). Without this, a
// provider watching their reliability number drop has no way to find out
// it was a dispute, let alone whether a third-node tiebreaker later
// vindicated them or found them at fault -- see GET
// /providers/me/dashboard's `disputes` field and api/server.js's
// resolveDisputeTiebreaker.
function DisputeHistory({ disputes }) {
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50 p-4">
      <h3 className="mb-2 text-sm font-semibold text-amber-900">Disputes on your nodes</h3>
      <div className="grid gap-2">
        {disputes.map((d) => {
          const outcome = d.resolution ? DISPUTE_OUTCOME[d.resolution.outcome] : null
          return (
            <div key={d.reservation_id}
              className="flex items-center justify-between rounded border border-amber-200 bg-white px-3 py-2 text-sm">
              <span className="font-mono text-xs text-neutral-500">
                {d.reservation_id.slice(0, 8)} · {new Date(d.disputed_at).toLocaleDateString()}
              </span>
              {outcome ? (
                <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${outcome.className}`}>
                  {outcome.label}
                </span>
              ) : d.resolution ? (
                <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-600">
                  Inconclusive
                </span>
              ) : (
                <span className="rounded-full bg-neutral-100 px-2 py-0.5 text-xs font-medium text-neutral-600">
                  Awaiting tiebreaker
                </span>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}

function Stat({ label, value }) {
  return (
    <div className="min-w-0 bg-[#f8faf7] px-3 py-3">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="mt-1 break-words text-base font-semibold tabular-nums tracking-tight text-[#153c32]">{value}</div>
    </div>
  )
}

function NodeCard({ node, onRetired, onSchedule }) {
  const [isWindows, setIsWindows] = useState(defaultIsWindows)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)

  async function handleRemove() {
    // A node with a live reservation is refused server-side (409) rather
    // than silently orphaning a paying user's in-progress booking -- see
    // api/server.js's POST /nodes/:id/retire. window.confirm here is a
    // deliberately cheap guard against a stray click; the real safety
    // check is the backend's, not this one.
    if (!window.confirm(`Remove ${node.gpu_model || 'CPU-only node'}? This machine will stop appearing to renters.`)) return
    setBusy(true); setError(null)
    try {
      await api.retireNode(node.node_id)
      onRetired?.()
    } catch (e) {
      setError(e.message)
      setBusy(false)
    }
  }

  const { label, tone, action } = machineStatus(node)
  const available = node.online && node.rentable?.cpu_cores > 0 && node.rentable.ram_mb > 0
  const gpu = node.online ? node.heartbeat?.gpu : null

  return (
    <article className="workspace-card min-w-0 rounded-xl border border-[#ccdfd1] bg-[#edf6ef] p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="grid size-10 shrink-0 place-items-center rounded-lg bg-[#dceee1] text-[#215545]"><MachineIcon /></span>
          <div className="min-w-0">
            <h3 className="break-words text-lg font-semibold leading-tight text-[#142b24]">{node.gpu_model || 'CPU-only node'}</h3>
            <span className={`mt-1 inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${tone}`}>{label}</span>
          </div>
        </div>
        <p className="text-base font-semibold tabular-nums text-[#153c32]">{paise(node.price_paise_hr)}<span className="text-xs font-normal text-[#466056]">/hr</span></p>
      </div>
      {action && <p className="mt-2 text-sm text-neutral-600">{action}</p>}
      {available && (
        <dl className="mt-3 grid grid-cols-2 gap-3 rounded-lg border border-[#e2ebe5] bg-white p-3 text-sm sm:grid-cols-3">
          <div><dt className="text-xs text-neutral-500">CPU</dt><dd className="font-medium">{node.rentable.cpu_cores} cores</dd></div>
          <div><dt className="text-xs text-neutral-500">RAM</dt><dd className="font-medium">{formatMemory(node.rentable.ram_mb)}</dd></div>
          <div><dt className="text-xs text-neutral-500">GPU memory</dt><dd className="font-medium">{node.rentable.gpu_available ? formatMemory(node.rentable.gpu_vram_mb) : 'CPU only'}</dd></div>
        </dl>
      )}
      <div className="mt-4 flex flex-wrap items-center gap-2">
        <button type="button" onClick={onSchedule}
          className="rounded-lg border border-[#baccbf] bg-white px-3 py-1.5 text-sm font-semibold text-[#123b32] hover:bg-emerald-50">
          Manage availability
        </button>
        <button type="button" onClick={handleRemove} disabled={busy}
          className="ml-auto rounded-md px-2 py-1.5 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-40">
          {busy ? 'Retiring…' : 'Retire listing'}
        </button>
      </div>
      {error && <p role="alert" className="mt-2 text-sm text-red-700">{error}</p>}

      <details className="provider-disclosure mt-4 border-t border-[#ccdfd1] text-sm">
        <summary className="py-3 font-medium text-[#142b24]">Worker diagnostics</summary>
        <MachineReadiness node={node} />
        {gpu && (
          <p className="mt-2 text-xs text-neutral-600">
            Machine-wide readings · GPU load {gpu.utilization_pct ?? '—'}% · Temperature {gpu.temperature_c ?? '—'}°C
          </p>
        )}
        {node.hardware_mismatch && <HardwareMismatchNotice mismatches={node.hardware_mismatch} />}
      </details>
      <details className="provider-disclosure border-t border-[#ccdfd1] text-xs text-neutral-600">
        <summary className="py-3 text-sm font-medium text-[#142b24]">Worker identity and controls</summary>
        <div className="space-y-1 pb-3">
          <p className="break-all">Node ID <code>{node.node_id}</code></p>
          <p>Hourly price for the app <strong>{node.price_paise_hr} paise/hour</strong></p>
          <p className="break-all">Enrolled public key <code>{node.public_key_hex}</code></p>
          <p>After active jobs finish, choose <strong>Stop sharing</strong> in NODEVA Provider. Closing the app window leaves the worker running.</p>
          <p>For a manual worker, use the same <code>--identity-path</code> you used to enroll. Press Ctrl+C in its terminal to go offline.</p>
        </div>
      </details>
      {!node.online && (
        <div className="mt-3 rounded-lg border border-neutral-200 bg-white p-3 text-xs text-neutral-600">
          <p className="mb-2 font-medium text-neutral-800">Reconnect worker</p>
          <p className="mb-2">In NODEVA Provider, enter this machine’s Node ID and <strong>{node.price_paise_hr} paise/hour</strong>, then click <strong>Start sharing</strong>.</p>
          <p className="mb-1 font-medium">Manual worker command</p>
          <PlatformSnippet isWindows={isWindows} setIsWindows={setIsWindows}
            unix={`nodeva-worker \\
  --node-id ${node.node_id} \\
  --price-paise-hr ${node.price_paise_hr} \\
  --url ${workerWsUrl()}`}
            windows={`$worker = "$HOME\\.nodeva-venv\\Scripts\\nodeva-worker.exe"\nif (-not (Test-Path $worker)) { $worker = "nodeva-worker" }\n& $worker --node-id ${node.node_id} --price-paise-hr ${node.price_paise_hr} --url ${workerWsUrl()}`}
          />
        </div>
      )}
    </article>
  )
}

function machineStatus(node) {
  const neutral = 'bg-neutral-200 text-neutral-800'
  const warning = 'bg-amber-100 text-amber-900'
  if (!node.online) return { label: 'Worker offline', tone: neutral }
  if (node.heartbeat?.docker_reachable === false) {
    return { label: 'Docker unreachable', tone: warning, action: 'In NODEVA Provider, check the runtime setup. For a manual worker, check that Docker is running.' }
  }
  if (!node.heartbeat) return { label: 'Checking worker', tone: neutral, action: 'Waiting for the first heartbeat.' }
  if (!node.rentable?.cpu_cores || !node.rentable?.ram_mb) {
    return { label: 'Capacity unavailable', tone: warning, action: 'Check Docker and the worker version in diagnostics.' }
  }
  if (node.has_open_window === false) {
    return { label: 'No open windows', tone: warning, action: 'Add or extend a booking window to make this machine available.' }
  }
  if (node.has_open_window === true) return { label: 'Bookable', tone: 'bg-emerald-100 text-emerald-900' }
  return { label: 'Worker connected', tone: neutral }
}

// A real, significant gap this closes: api.addAvailability existed in
// api.js but was never called from anywhere in the UI -- there was no way
// for a provider to actually make a node bookable. A node with zero
// node_availability rows NEVER appears in search results (searchCandidates,
// backend/src/marketplace/nodeStore.js), regardless of being online,
// matching every other filter, or being priced attractively; every node
// that ever worked in this project before now had its availability set
// via a manual curl call, not through the app.
function AvailabilityCalendar({ node, onUpdated }) {
  const now = new Date()
  const in1h = new Date(now.getTime() + 60 * 60 * 1000)
  const in1w = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)
  const [start, setStart] = useState(toDatetimeLocalValue(in1h))
  const [end, setEnd] = useState(toDatetimeLocalValue(in1w))
  const [monthOffset, setMonthOffset] = useState(0)
  const [busy, setBusy] = useState(false)
  const [removing, setRemoving] = useState(null)
  const [error, setError] = useState(null)
  const [added, setAdded] = useState(null)
  const [notice, setNotice] = useState(null)

  const monthStart = new Date()
  monthStart.setHours(0, 0, 0, 0)
  monthStart.setDate(1)
  monthStart.setMonth(monthStart.getMonth() + monthOffset)
  const gridStart = new Date(monthStart)
  gridStart.setDate(1 - gridStart.getDay())
  const daysInMonth = new Date(monthStart.getFullYear(), monthStart.getMonth() + 1, 0).getDate()
  const gridDayCount = Math.ceil((monthStart.getDay() + daysInMonth) / 7) * 7
  const days = Array.from({ length: gridDayCount }, (_, i) => {
    const day = new Date(gridStart)
    day.setDate(day.getDate() + i)
    return day
  })

  async function submit(e) {
    e.preventDefault()
    setBusy(true); setError(null); setAdded(null)
    try {
      // new Date(datetimeLocalValue) parses as LOCAL time, matching
      // toDatetimeLocalValue's own local getters -- the same round trip
      // SearchForm.jsx uses, deliberately kept in sync via the shared
      // ../lib/datetime helper rather than reimplemented here.
      await api.addAvailability(node.node_id, new Date(start).toISOString(), new Date(end).toISOString())
      setAdded({ start, end })
      onUpdated?.()
    } catch (e) {
      setError(e.message)
    } finally {
      setBusy(false)
    }
  }

  async function removeWindow(window) {
    const key = `${window.start}-${window.end}`
    setRemoving(key); setError(null); setNotice(null)
    try {
      await api.removeAvailability(node.node_id, new Date(window.start).toISOString(), new Date(window.end).toISOString())
      setNotice('Availability window removed. Existing reservations stay in place.')
      onUpdated?.()
    } catch (e) {
      setError(e.message)
    } finally {
      setRemoving(null)
    }
  }

  const availability = node.availability ?? []
  const bookings = node.bookings ?? []

  return (
    <section className="mt-3 rounded border border-neutral-200 p-3 text-xs" aria-label={`${node.gpu_model || 'Machine'} availability calendar`}>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h4 className="font-semibold text-neutral-700">Availability calendar</h4>
          <p className="text-neutral-500">{node.gpu_model || 'CPU-only machine'}</p>
          <p className="text-neutral-400">Times shown in {Intl.DateTimeFormat().resolvedOptions().timeZone}.</p>
        </div>
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setMonthOffset((v) => v - 1)} className="rounded px-2 py-1 hover:bg-neutral-100" aria-label="Previous month">←</button>
          <span className="min-w-36 text-center font-medium text-neutral-700">{monthStart.toLocaleDateString(undefined, { month: 'long', year: 'numeric' })}</span>
          <button type="button" onClick={() => setMonthOffset((v) => v + 1)} className="rounded px-2 py-1 hover:bg-neutral-100" aria-label="Next month">→</button>
        </div>
      </div>

      <div className="mb-2 flex flex-wrap gap-3 text-neutral-500">
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" />Provider window</span>
        <span><i className="mr-1 inline-block h-2.5 w-2.5 rounded-sm bg-rose-500" />Booked / running</span>
      </div>

      <div className="max-w-full overflow-x-auto rounded-lg border border-neutral-200" tabIndex={0} role="region" aria-label="Scrollable calendar">
        <div className="grid min-w-[34rem] grid-cols-7 sm:min-w-0" role="grid" aria-label="Monthly availability calendar">
          {['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((name) => (
            <div key={name} role="columnheader" className="border-b border-r border-neutral-200 bg-neutral-50 px-1 py-2 text-center font-semibold text-neutral-500 sm:px-2">{name}</div>
          ))}
          {days.map((day) => {
            const dayStart = day.getTime()
            const dayEnd = nextLocalDayStart(day)
            const openToday = availability.filter((w) => w.start < dayEnd && w.end > dayStart)
            const bookedToday = bookings.filter((b) => b.start < dayEnd && b.end > dayStart)
            const inMonth = day.getMonth() === monthStart.getMonth()
            return (
              <div key={dayStart} role="gridcell" aria-label={`${day.toLocaleDateString()}${openToday.length ? ', available' : ''}${bookedToday.length ? ', booked' : ''}`}
                className={`min-h-20 border-b border-r border-neutral-200 p-1.5 sm:min-h-24 sm:p-2 ${inMonth ? 'bg-white' : 'bg-neutral-50 text-neutral-300'}`}>
                <div className={`mb-1.5 flex h-6 w-6 items-center justify-center rounded-full text-xs font-medium ${isSameCalendarDate(day, new Date()) ? 'bg-emerald-700 text-white' : inMonth ? 'text-neutral-700' : 'text-neutral-300'}`}>
                  {day.getDate()}
                </div>
                <div className="grid gap-1">
                  {openToday.map((w) => <CalendarDayEvent key={`open-${w.start}-${w.end}`} event={w} dayStart={dayStart} dayEnd={dayEnd} kind="open" label="Provider window" />)}
                  {bookedToday.map((b) => <CalendarDayEvent key={`booked-${b.reservation_id ?? `${b.start}-${b.end}`}`} event={b} dayStart={dayStart} dayEnd={dayEnd} kind={b.status === 'running' ? 'running' : 'booked'} label={b.status === 'running' ? 'Running' : 'Booked'} />)}
                </div>
              </div>
            )
          })}
        </div>

      </div>
      <div className="mt-3 grid gap-1.5">
        <strong className="text-neutral-600">Manage provider windows</strong>
        {availability.length === 0 ? <span className="text-neutral-500">No future windows set.</span> : availability.map((w) => {
          const key = `${w.start}-${w.end}`
          return (
            <div key={key} className="flex flex-wrap items-center justify-between gap-2 rounded bg-emerald-50 px-2 py-1.5 text-emerald-900">
              <span>{new Date(w.start).toLocaleString()} → {new Date(w.end).toLocaleString()}</span>
              <button type="button" onClick={() => removeWindow(w)} disabled={removing === key}
                className="font-medium text-rose-700 hover:underline disabled:opacity-50">
                {removing === key ? 'Removing…' : 'Remove window'}
              </button>
            </div>
          )
        })}
        {bookings.length > 0 && (
          <details className="mt-1">
            <summary className="cursor-pointer font-medium text-neutral-600">Booked reservations ({bookings.length})</summary>
            <div className="mt-1 grid gap-1">
              {bookings.map((b) => (
                <div key={`${b.start}-${b.end}`} className="rounded bg-rose-50 px-2 py-1.5 text-rose-800">
                  {b.status.replace('_', ' ')} · {new Date(b.start).toLocaleString()} → {new Date(b.end).toLocaleString()}
                  {b.reservation_id && <span className="ml-2 font-mono text-[10px]">ID {b.reservation_id}</span>}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>

      <form onSubmit={submit} className="mt-3 border-t border-neutral-200 pt-3">
        <p className="mb-1.5 font-medium text-neutral-600">Add a provider availability window:</p>
        <div className="grid gap-2 sm:flex sm:flex-wrap sm:items-end">
          <label className="flex flex-col gap-0.5"><span className="text-neutral-500">Start</span><input type="datetime-local" value={start} onChange={(e) => setStart(e.target.value)} className="rounded border border-neutral-300 px-1.5 py-1" /></label>
          <label className="flex flex-col gap-0.5"><span className="text-neutral-500">End</span><input type="datetime-local" value={end} onChange={(e) => setEnd(e.target.value)} className="rounded border border-neutral-300 px-1.5 py-1" /></label>
          <button disabled={busy} className="rounded bg-neutral-800 px-3 py-1.5 font-medium text-white hover:bg-neutral-900 disabled:opacity-50">{busy ? 'Adding…' : '+ Add window'}</button>
        </div>
        {error && <p className="mt-1 text-red-600">{error}</p>}
        {notice && <p className="mt-1 text-emerald-700">{notice}</p>}
        {added && <p className="mt-1 text-emerald-700">✓ Added -- bookable from {added.start} to {added.end} (local time).</p>}
      </form>
    </section>
  )
}

function isSameCalendarDate(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate()
}

function CalendarDayEvent({ event, dayStart, dayEnd, kind, label }) {
  const start = Math.max(event.start, dayStart)
  const end = Math.min(event.end, dayEnd)
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  const exactRange = `${new Date(event.start).toLocaleString()} → ${new Date(event.end).toLocaleString()} (${zone})`
  const title = `${label}: ${exactRange}${event.reservation_id ? ` · Reservation ${event.reservation_id}` : ''}`
  const shortTime = (date) => new Intl.DateTimeFormat('en', { hour: 'numeric', minute: '2-digit' }).format(date).replace(' AM', 'a').replace(' PM', 'p').replace(' ', '')
  const colors = { open: 'bg-emerald-100 text-emerald-800', booked: 'bg-rose-100 text-rose-800', running: 'bg-blue-100 text-blue-800' }
  return <div title={title} aria-label={`${label}, ${exactRange}`} className={`rounded px-1 py-0.5 text-[10px] font-medium ${colors[kind]}`}>{label} <span className="block lg:inline">{start === dayStart && end === dayEnd ? 'All day' : shortTime(new Date(start)) + '–' + (end === dayEnd ? 'midnight' : shortTime(new Date(end)))}</span></div>
}

const MISMATCH_FIELD = {
  cpu_cores: { label: 'CPU cores', format: (v) => `${v} cores` },
  ram_mb: { label: 'RAM', format: formatMemory },
  gpu_vram_mb: { label: 'GPU VRAM', format: formatMemory },
}

// Self-reported, both sides -- see api/server.js's checkHardwareMismatch
// for why this can never be a security check (a dishonest operator can
// make both numbers agree by lying consistently). This exists to catch an
// HONEST drift: upgraded hardware without updating the listing, a typo at
// enrollment, a swapped GPU -- so it's framed as a listing discrepancy for
// the provider to fix, not an accusation.
function HardwareMismatchNotice({ mismatches }) {
  return (
    <div className="mt-2 rounded border border-amber-200 bg-amber-50 p-2 text-xs text-amber-800">
      <div className="font-medium">Listing doesn't match what this node reports:</div>
      <ul className="mt-1 space-y-0.5">
        {mismatches.map((m) => {
          const field = MISMATCH_FIELD[m.field] ?? { label: m.field, format: (v) => v }
          return (
            <li key={m.field}>
              {field.label}: listed {field.format(m.declared)}, node reports {field.format(m.reported)}
            </li>
          )
        })}
      </ul>
    </div>
  )
}

function EnrollNodeForm({ formRef, onEnrolled }) {
  // One platform choice for BOTH snippets below -- see PlatformSnippet.
  const [isWindows, setIsWindows] = useState(defaultIsWindows)
  const [pubKey, setPubKey] = useState('')
  // Empty, not pre-filled with a plausible-looking example -- these used to
  // default to 'RTX 4090' / 24 / 16 / 32 / 43, real values a provider could
  // submit by clicking "Enroll" without touching a single field. That's
  // exactly the failure mode api/server.js's checkHardwareMismatch exists
  // to catch (a node's DECLARED specs not matching what its own worker
  // heartbeat later reports), except here the form itself was the thing
  // inviting a mismatch, not provider dishonesty. See LabeledInput's
  // `placeholder` for where the example values still live, correctly
  // grayed-out and never submitted unless typed.
  const [gpuModel, setGpuModel] = useState('')
  const [vram, setVram] = useState('')
  const [cores, setCores] = useState('')
  const [ram, setRam] = useState('')
  const [price, setPrice] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [detected, setDetected] = useState(null) // which fields the pasted JSON actually filled in, for the confirmation note below
  const [noGpuDetected, setNoGpuDetected] = useState(false) // real hardware.py output, gpu_model: null -- worth explaining, not a silent blank
  // Folded into enrollment itself (rather than left as a separate step on
  // the node card afterward) so a node is actually bookable the moment it
  // finishes enrolling -- a real gap this project had until now: a node
  // with zero availability windows never appears in search no matter what
  // else matches, and enrolling alone never created one. The node card's
  // own AvailabilityForm still exists too, for adding further windows later.
  const now = new Date()
  const [availStart, setAvailStart] = useState(toDatetimeLocalValue(new Date(now.getTime() + 60 * 60 * 1000)))
  const [availEnd, setAvailEnd] = useState(toDatetimeLocalValue(new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000)))

  // The CLI snippet below prints a JSON blob (public key + real detected
  // hardware, see worker/nodeva_worker/hardware.py's describe_this_machine)
  // instead of a bare hex string. Pasting the whole blob here auto-fills
  // the fields it could detect; pasting a bare hex string (or a GPU-less
  // node reporting nulls for those fields) still works exactly as before
  // -- this only ever ADDS values, never blocks manual entry or overrides
  // something the provider already typed for a field.
  function handlePaste(raw) {
    setPubKey(raw)
    setDetected(null)
    setNoGpuDetected(false)
    let parsed
    try {
      parsed = JSON.parse(raw)
    } catch {
      return // not JSON -- treat as a bare public key, nothing else to fill
    }
    if (!parsed?.public_key_hex) return
    setPubKey(parsed.public_key_hex)
    const filled = []
    if ('gpu_model' in parsed && !parsed.gpu_model) { setGpuModel(''); setVram('') }
    if (parsed.gpu_model) { setGpuModel(parsed.gpu_model); filled.push('GPU model') }
    if (parsed.gpu_model && parsed.gpu_vram_gb != null) { setVram(String(parsed.gpu_vram_gb)); filled.push('VRAM') }
    if (parsed.cpu_cores != null) { setCores(String(parsed.cpu_cores)); filled.push('CPU cores') }
    if (parsed.ram_gb != null) { setRam(String(parsed.ram_gb)); filled.push('RAM') }
    setDetected(filled)
    // hardware.py's own honest-unknown posture: gpu_model: null means the
    // worker genuinely found no supported Docker GPU runtime on this machine
    // (a CPU-only box or an unsupported device). Worth saying outright, since
    // leaving GPU model blank with no explanation just looks broken.
    setNoGpuDetected('gpu_model' in parsed && parsed.gpu_model == null)
  }

  async function submit(e) {
    e.preventDefault()
    setBusy(true); setError(null)
    let nodeId
    try {
      const result = await api.enrollNode({
        public_key_hex: pubKey.trim(),
        gpu_model: gpuModel.trim() || null,
        gpu_vram_mb: gpuModel.trim() ? Math.round(Number(vram) * 1024) : 0,
        cpu_cores: Number(cores),
        ram_mb: Math.round(Number(ram) * 1024),
        price_paise_hr: Math.round(Number(price) * 100),
      })
      nodeId = result.node_id
    } catch (e) {
      if (e.status === 409 && e.body?.node_id) { onEnrolled(e.body.node_id); return }
      setError(e.message)
      setBusy(false)
      return
    }
    try {
      // A separate try/catch: the node itself is already real at this
      // point (enrollNode succeeded) -- a failure here (e.g. end before
      // start) must not be reported as "enrollment failed" when it
      // actually succeeded. Deliberately does NOT call onEnrolled() here
      // (that would close this form via the parent's setShowEnroll(false),
      // destroying this exact error message before anyone could read it)
      // -- the dashboard's own 5s poll (ProviderDashboard's effect) picks
      // up the new node on its own shortly either way, and the node
      // card's own AvailabilityForm is the fallback for fixing this.
      await api.addAvailability(nodeId, new Date(availStart).toISOString(), new Date(availEnd).toISOString())
    } catch (e) {
      setError(`Node enrolled, but setting its availability failed: ${e.message}. ` +
        'You can add a window from its card once this form is closed.')
      setBusy(false)
      return
    }
    setBusy(false)
    onEnrolled()
  }

  return (
    <form ref={formRef} id="provider-enrollment-form" tabIndex={-1} onSubmit={submit} aria-labelledby="provider-enrollment" className="grid min-w-0 gap-5 rounded-2xl border border-[#dbe5df] bg-white p-4 shadow-sm sm:p-6">
      <div>
        <h2 id="provider-enrollment" className="text-xl font-semibold tracking-tight text-neutral-900">Enroll a machine</h2>
        <p className="mt-1 text-sm text-neutral-600">Set up the worker on the machine you’re sharing, then paste its public identity.</p>
      </div>
      <div className="grid min-w-0 gap-2">
        {terminalSetups.map((setup) => <TerminalSetup key={setup.platform} setup={setup} />)}
        <details name="provider-setup" className="provider-disclosure rounded-xl border border-[#dbe5df] p-3 text-sm text-[#284b3c]">
          <summary className="cursor-pointer font-semibold text-[#153c32]">Windows &amp; Linux packaged setup</summary>
          <p className="mt-2">Follow these steps on the computer you want to share. The launcher sets up Python and the container engine for CPU jobs.</p>
          <ol className="mt-3 list-decimal space-y-4 pl-5 marker:font-semibold">
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Download and extract NODEVA Provider</h3>
              <p>Choose the package for your operating system and extract it.</p>
              <div className="grid grid-cols-2 gap-2" aria-label="Provider preview downloads">
                {[
                  ['Windows x64', 'NODEVA-Provider-Windows-x64.zip'],
                  ['Linux x64', 'NODEVA-Provider-Linux-x86_64.tar.gz'],
                ].map(([platform, filename]) => (
                  <a key={filename} href={`https://github.com/flamekaiser007/Nodeva/releases/download/provider-preview-v0.1.1/${filename}`}
                    className="flex min-h-11 items-center justify-center gap-2 rounded-lg border border-[#baccbf] bg-white px-2 py-2 text-center text-xs font-semibold text-[#153c32] hover:bg-emerald-50 sm:text-sm"
                    aria-label={`Download NODEVA Provider for ${platform}`}>
                    <span aria-hidden="true">↓</span>{platform}
                  </a>
                ))}
              </div>
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Open the launcher</h3>
              <p><strong>Windows.</strong> Open <code>Start-NODEVA.cmd</code> in the extracted folder.</p>
              <p><strong>Linux.</strong> Open Terminal in the extracted <code>NODEVA-Provider</code> folder and run this command.</p>
              <CommandSnippet command="./NODEVA-Provider" copyLabel="Copy Linux launcher command" />
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Set up the worker and get its public identity</h3>
              <p>Choose option <strong>1</strong> and wait for setup to finish. Windows copies the public identity to your clipboard. On Linux, copy the JSON printed in Terminal.</p>
              <details className="mt-3 rounded-lg border border-[#dbe5df] bg-white p-3">
                <summary className="cursor-pointer font-semibold text-[#153c32]">Admin access or virtualization errors</summary>
                <div className="mt-3 grid gap-3">
                  <div className="grid gap-2">
                    <h3 className="font-semibold">Windows · Enable WSL 2</h3>
                    <p>If setup asks to enable WSL 2, enter <code>y</code> and approve the Windows administrator prompt. Restart if Windows asks, then reopen NODEVA Provider and choose option 1 again.</p>
                    <p>To enable WSL yourself, open PowerShell with <strong>Run as administrator</strong> and run this command.</p>
                    <CommandSnippet command="wsl --install --no-distribution" copyLabel="Copy WSL install command" />
                  </div>
                  <div className="grid gap-2 border-t border-[#dbe5df] pt-3">
                    <h3 className="font-semibold">Ubuntu and Debian · QEMU and KVM permissions</h3>
                    <p>If setup asks to install QEMU and OpenSSH, enter <code>y</code> and provide your Linux password when <code>sudo</code> prompts.</p>
                    <p>If you see <code>/dev/kvm</code> permission denied, use <code>ls -l /dev/kvm</code> to check the device’s group. If it belongs to <code>kvm</code>, run this as the user who will share compute.</p>
                    <CommandSnippet command={'sudo adduser "$USER" kvm'} copyLabel="Copy KVM permissions command" />
                    <p>Sign out of Linux and back in, then retry setup.</p>
                  </div>
                  <p className="text-xs">If you lack administrator or sudo access, ask your IT administrator to approve setup or grant KVM access.</p>
                </div>
              </details>
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Enroll the machine</h3>
              <p>Paste the identity into <strong>Public identity</strong> below. Set your hourly price and booking window, then select <strong>Enroll this machine</strong>.</p>
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Start sharing</h3>
              <p>In <strong>My Machines</strong>, open <strong>Worker identity and controls</strong> on the new machine’s card. Choose option <strong>2</strong> in the launcher and enter the Node ID and hourly price in paise shown on the card.</p>
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Check that jobs can run</h3>
              <p>Wait for the machine to connect. Then open <strong>Worker diagnostics</strong> and select <strong>Run container test</strong> to check that the worker can run a small CPU job.</p>
            </li>
          </ol>
          <a href="https://github.com/flamekaiser007/Nodeva/blob/codex/public-deployment/worker/provider/README.md"
            className="mt-2 inline-block font-semibold text-[#245943] underline underline-offset-2">Read the provider preview setup guide</a>
        </details>
        <details name="provider-setup" className="provider-disclosure rounded-xl border border-[#dbe5df] bg-[#f3f8f4] p-3 text-sm text-[#284b3c]">
          <summary className="cursor-pointer font-semibold text-[#153c32]">Mac setup requirements</summary>
          <p className="mt-2">Follow these steps on the Mac you want to share. Run the commands in the same Terminal window and wait for each step to finish.</p>
          <ol className="mt-3 list-decimal space-y-4 pl-5 marker:font-semibold">
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Install Docker Desktop</h3>
              <p>Docker runs renters’ CPU jobs. If Docker Desktop is already installed, go to step 2. With <a href="https://brew.sh/" className="font-medium underline">Homebrew</a>, install it with this command.</p>
              <CommandSnippet command="brew install --cask docker-desktop" copyLabel="Copy Homebrew Docker install command" />
              <details className="provider-disclosure rounded-lg border border-[#dbe5df] p-3">
                <summary className="font-semibold text-[#153c32]">Download a Docker Desktop installer without Homebrew</summary>
                <p className="mt-2">Check your chip in Apple menu → About This Mac. Open the matching <code>.dmg</code> and drag Docker to Applications.</p>
                <div className="mt-2 flex flex-wrap gap-2">
                  <a href="https://desktop.docker.com/mac/main/arm64/Docker.dmg" aria-label="Download Docker Desktop for Apple chip"
                    className="rounded-lg border border-[#baccbf] px-3 py-2 font-medium text-[#153c32] hover:bg-emerald-50">Apple silicon (.dmg)</a>
                  <a href="https://desktop.docker.com/mac/main/amd64/Docker.dmg" aria-label="Download Docker Desktop for Intel chip"
                    className="rounded-lg border border-[#baccbf] px-3 py-2 font-medium text-[#153c32] hover:bg-emerald-50">Intel (.dmg)</a>
                </div>
              </details>
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Open Docker and check it’s ready</h3>
              <p>Open Docker Desktop from Applications and finish its first-launch setup. Run this in Terminal. Continue when you see <strong>Server Version</strong> without an error.</p>
              <CommandSnippet command="docker info" copyLabel="Copy Docker check command" />
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Install Python and Git</h3>
              <p>Python runs the worker and Git downloads it. If you already have <strong>Python 3.11 or newer with pip</strong> and <strong>Git</strong>, skip this command.</p>
              <CommandSnippet command="brew install python@3.13 git" copyLabel="Copy Homebrew Python and Git install command" />
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Create and activate the worker’s Python environment</h3>
              <p>The first line creates a folder for NODEVA’s Python packages. The second tells this Terminal to use it. If you installed a different supported Python version, replace <code>python3.13</code> with the command for that version.</p>
              <CommandSnippet command={'python3.13 -m venv "$HOME/.nodeva-venv" &&\nsource "$HOME/.nodeva-venv/bin/activate"'} copyLabel="Copy Python environment commands" />
              <p className="text-xs">In a new Terminal window, run the <code>source</code> line again before starting the worker.</p>
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Install the worker and get your public identity</h3>
              <p>The first line installs the worker. After it succeeds, the second prints the public identity for this Mac.</p>
              <CommandSnippet command={`python -m pip install "${workerPackage}" &&\nnodeva-identity`} copyLabel="Copy Mac worker install and identity commands" />
            </li>
            <li className="space-y-2">
              <h3 className="font-semibold text-[#153c32]">Enroll the Mac and start sharing</h3>
              <p>Paste the output into <strong>Public identity</strong> below, set your price and availability, then select <strong>Enroll this machine</strong>. In <strong>My Machines</strong>, copy the <strong>Manual worker command</strong> from the new machine’s card and run it in the same Terminal. Keep Docker Desktop and the worker running while you share.</p>
            </li>
          </ol>
        </details>
        <details name="provider-setup" className="provider-disclosure rounded-xl border border-[#dbe5df] p-3 text-sm text-neutral-600">
          <summary className="cursor-pointer font-semibold text-[#153c32]">Manual worker setup for Windows, Linux, and macOS</summary>
          <div className="mt-3 space-y-3">
            <ul className="list-disc space-y-1 pl-5">
              <li><strong>Windows.</strong> Install Python 3.11+ and start Docker Desktop in Linux-container mode. Use the Windows commands below in PowerShell.</li>
              <li><strong>Linux.</strong> Install Python 3.11+ and start Docker Engine. Run the worker from an account that can access Docker.</li>
              <li><strong>macOS.</strong> Open Mac setup requirements above for the full walkthrough.</li>
            </ul>
            <p className="text-xs text-neutral-600">
              <strong>Manual worker commands.</strong> Install Git as well. Use a Python virtual environment if your OS manages system Python packages. Run the commands on the machine you’re sharing.
            </p>
            <PlatformSnippet isWindows={isWindows} setIsWindows={setIsWindows}
              unix={`python3 -m pip install "${workerPackage}"`}
              windows={`py -3 -m pip install "${workerPackage}"`}
            />
            <p className="text-xs text-neutral-500">
              Start Docker, then run this and paste its output below (the worker generates and
              keeps the private key -- it never leaves that machine). This also
              fills in your GPU details and the CPU and RAM available to containers:
            </p>
            <PlatformSnippet isWindows={isWindows} setIsWindows={setIsWindows}
              unix={`nodeva-identity`}
              windows={`nodeva-identity`}
            />
          </div>
        </details>
      </div>
      <fieldset className="grid min-w-0 gap-3 border-t border-[#e4ebe6] pt-4" aria-label="Machine details">
        <h3 className="font-semibold text-[#153c32]">Machine details</h3>
        <label className="grid gap-1 text-sm font-medium">Public identity
          <input required placeholder="Paste the public identity JSON" value={pubKey}
            onChange={(e) => handlePaste(e.target.value)}
            className="rounded border border-neutral-300 px-2 py-1 font-mono text-sm font-normal" />
        </label>
        {detected?.length > 0 && (
          <p className="text-xs text-emerald-700">
            ✓ Detected from your machine: {detected.join(', ')}. Double-check
            below before enrolling.
          </p>
        )}
        {detected && (ram === '0' || cores === '0') && <p role="alert" className="text-xs text-amber-700">Once the runtime is ready, get a fresh public identity and paste it again.</p>}
        {noGpuDetected && (
          <p className="text-xs text-amber-700">
            No supported GPU runtime was detected. You can still list this
            machine as CPU-only. GPU sharing requires a Linux host
            with a supported NVIDIA, AMD ROCm, or discrete Intel GPU runtime.
          </p>
        )}
        <div className="grid grid-cols-1 gap-3 min-[400px]:grid-cols-2 sm:grid-cols-4">
          <LabeledInput label="GPU model (optional)" disabled={noGpuDetected} value={gpuModel} onChange={setGpuModel} placeholder="leave blank for CPU-only" />
          <LabeledInput label="VRAM (GB, optional)" disabled={noGpuDetected} type="number" step="any" min={1 / 1024} value={vram} onChange={setVram} placeholder="e.g. 24" />
          <LabeledInput label="CPU cores" type="number" min="1" value={cores} onChange={setCores} placeholder="e.g. 16" required />
          <LabeledInput label="RAM (GB)" type="number" min={1 / 1024} step="any" value={ram} onChange={setRam} placeholder="e.g. 32" required />
        </div>
      </fieldset>
      <fieldset className="grid min-w-0 gap-3 border-t border-[#e4ebe6] pt-4" aria-label="Pricing and availability">
        <h3 className="font-semibold text-[#153c32]">Pricing and availability</h3>
        <LabeledInput label="Price (₹/hr)" type="number" min="1" step="0.01" value={price} onChange={setPrice} placeholder="e.g. 43" required />
        <div>
          <p className="mb-1 text-xs font-medium text-neutral-600">
            Renters can book your machine during this window.
          </p>
          <div className="grid gap-3 sm:grid-cols-2">
            <LabeledInput label="Start" type="datetime-local" value={availStart} onChange={setAvailStart} required />
            <LabeledInput label="End" type="datetime-local" value={availEnd} onChange={setAvailEnd} required />
          </div>
        </div>
      </fieldset>
      {error && <div role="alert" className="text-sm text-red-600">{error}</div>}
      <button disabled={busy}
        className="rounded bg-neutral-800 px-4 py-2 font-medium text-white hover:bg-neutral-900 disabled:opacity-50">
        {busy ? 'Enrolling…' : 'Enroll this machine'}
      </button>
    </form>
  )
}

// The setup instructions are NOT portable, and printing only the Unix form
// silently excluded every Windows provider: `python3` does not exist there,
// virtualenvs live in .venv\Scripts rather than .venv/bin, and the resulting
// errors ("Python was not found", "not recognized as the name of a cmdlet")
// name none of that. The worker itself runs fine on Windows -- only these
// printed commands ever stood in the way. Defaults to the platform the
// browser reports, since a provider is normally reading this ON the machine
// they are about to share, but stays switchable for when they aren't.
// Controlled, so that several snippets on one screen share a single choice.
// Two independently-toggled blocks would let a provider switch the first
// step to Windows, follow it, and then hit a Unix command in the second --
// the same stumble this whole component exists to remove.
function defaultIsWindows() {
  return typeof navigator !== 'undefined' && /win/i.test(navigator.platform ?? '');
}

function PlatformSnippet({ unix, windows, isWindows, setIsWindows }) {
  const command = isWindows ? windows : unix
  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex gap-1 text-xs">
        <button type="button" onClick={() => setIsWindows(false)}
          className={`rounded px-2 py-0.5 ${!isWindows ? 'bg-neutral-800 text-white' : 'bg-neutral-200 text-neutral-600'}`}>
          macOS / Linux
        </button>
        <button type="button" onClick={() => setIsWindows(true)}
          className={`rounded px-2 py-0.5 ${isWindows ? 'bg-neutral-800 text-white' : 'bg-neutral-200 text-neutral-600'}`}>
          Windows
        </button>
      </div>
      <CommandSnippet command={command} />
    </div>
  )
}

function TerminalSetup({ setup }) {
  const { platform, shell, dockerName, dockerHelp, dockerCommands, tools, toolsHelp, environment, install, identity } = setup
  const windows = platform === 'Windows'
  const dockerCheck = windows ? "docker info --format '{{.OSType}} {{.ServerVersion}}'" : 'docker info'
  const installWorker = `${install} "${workerPackage}"`
  const workerCommands = windows
    ? `${installWorker}\nif ($LASTEXITCODE -eq 0) { ${identity} }`
    : `${installWorker} &&\n${identity}`

  return (
    <details name="provider-setup" className="provider-disclosure rounded-xl border border-[#dbe5df] bg-[#f3f8f4] p-3 text-sm text-[#284b3c]">
      <summary className="font-semibold text-[#153c32]">{platform} terminal setup</summary>
      <p className="mt-2">Follow these steps on the computer you want to share. Run each block in {shell} and wait for it to finish.</p>
      <ol className="mt-3 list-decimal space-y-4 pl-5 marker:font-semibold">
        <li className="space-y-2">
          <h3 className="font-semibold">Install {dockerName}</h3>
          <p>{dockerHelp} If Docker is already running, go to step 2.</p>
          {windows && <details className="provider-disclosure rounded-lg border border-[#dbe5df] p-3">
            <summary className="font-semibold">Enable WSL 2 if needed</summary>
            <p className="mt-2">Run this in PowerShell as administrator. Restart if prompted before installing Docker.</p>
            <CommandSnippet command="wsl --install --no-distribution" copyLabel="Copy Windows WSL setup command" />
          </details>}
          <CommandSnippet command={dockerCommands} copyLabel={`Copy ${platform} Docker install command`} />
        </li>
        <li className="space-y-2">
          <h3 className="font-semibold">Check Docker is ready</h3>
          <p>{windows ? 'Reopen PowerShell after installation. Continue when the command prints linux and a server version.' : 'Continue when Docker shows a Server Version without an error.'}</p>
          <CommandSnippet command={dockerCheck} copyLabel={`Copy ${platform} Docker check command`} />
          {!windows && <details className="provider-disclosure rounded-lg border border-[#dbe5df] p-3">
            <summary className="font-semibold">Docker socket permission denied</summary>
            <p className="mt-2">On a machine you administer, this grants the current user access to the system Docker daemon. The Docker group grants root-level privileges. Sign out and back in before retrying the check.</p>
            <CommandSnippet command={'sudo usermod -aG docker "$USER"'} copyLabel="Copy Linux Docker permission command" />
          </details>}
        </li>
        <li className="space-y-2">
          <h3 className="font-semibold">Install Python and Git</h3>
          <p>{toolsHelp}</p>
          <CommandSnippet command={tools} copyLabel={`Copy ${platform} Python and Git commands`} />
        </li>
        <li className="space-y-2">
          <h3 className="font-semibold">Create the worker’s Python environment</h3>
          <p>{windows ? 'This creates a folder for NODEVA’s Python packages. The next step uses Python from that folder.' : 'The first line creates a folder for NODEVA’s Python packages. The second tells this Terminal to use it.'}</p>
          <CommandSnippet command={environment} copyLabel={`Copy ${platform} Python environment commands`} />
        </li>
        <li className="space-y-2">
          <h3 className="font-semibold">Install the worker and get your public identity</h3>
          <p>This installs the worker and prints the public identity you’ll paste into NODEVA.</p>
          <CommandSnippet command={workerCommands} copyLabel={`Copy ${platform} worker install and identity commands`} />
        </li>
        <li className="space-y-2">
          <h3 className="font-semibold">Enroll the machine and start sharing</h3>
          <p>Paste the output into <strong>Public identity</strong> below, set your price and availability, then select <strong>Enroll this machine</strong>. In <strong>My Machines</strong>, copy the <strong>Manual worker command</strong> from the new machine’s card using the {windows ? 'Windows' : 'macOS / Linux'} option. Run it in the same {shell} window.</p>
          {!windows && <p>In a new Terminal, run <code>source "$HOME/.nodeva-venv/bin/activate"</code> before starting the worker.</p>}
          <p>When the machine connects, open a second {shell} window and download the image used by the container test. Then select <strong>Worker diagnostics → Run container test</strong>.</p>
          <CommandSnippet command="docker pull alpine:3.20" copyLabel={`Copy ${platform} container test image command`} />
        </li>
      </ol>
    </details>
  )
}

function CommandSnippet({ command, copyLabel = 'Copy command' }) {
  const codeRef = useRef(null)
  const [copyStatus, setCopyStatus] = useState(null)

  async function copyCommand(event) {
    const button = event.currentTarget
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(command)
      } else {
        // The Clipboard API may be unavailable when using NODEVA over LAN HTTP.
        const field = document.createElement('textarea')
        field.value = command
        field.readOnly = true
        field.className = 'fixed top-0 left-0 opacity-0'
        button.parentElement.append(field)
        try {
          field.select()
          if (!document.execCommand('copy')) throw new Error('Clipboard unavailable')
        } finally {
          field.remove()
          button.focus({ preventScroll: true })
        }
      }
      setCopyStatus({ command, message: 'Copied' })
    } catch {
      const selection = window.getSelection()
      if (selection && codeRef.current) {
        const range = document.createRange()
        range.selectNodeContents(codeRef.current)
        selection.removeAllRanges()
        selection.addRange(range)
      }
      setCopyStatus({ command, message: 'Copy unavailable. Copy the selected command manually.' })
    }
  }

  return (
    <div className="grid min-w-0 gap-1">
      <div className="flex min-w-0 items-center gap-2 rounded bg-neutral-900 px-2 text-neutral-100">
        <pre className="min-w-0 flex-1 overflow-x-auto py-2 text-xs"><code ref={codeRef}>{command}</code></pre>
        <button type="button" aria-label={copyLabel} title={copyLabel} onClick={copyCommand}
          className="grid size-8 shrink-0 place-items-center rounded hover:bg-neutral-700 focus-visible:outline-emerald-300">
          <svg aria-hidden="true" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" className="size-4">
            <rect x="6.5" y="6.5" width="10.5" height="10.5" rx="2" />
            <path d="M4.5 13H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h8a1 1 0 0 1 1 1v.5" />
          </svg>
        </button>
      </div>
      <p role="status" className="text-xs text-[#285d4c]">{copyStatus?.command === command && copyStatus.message}</p>
    </div>
  )
}

function LabeledInput({ label, value, onChange, type = 'text', placeholder, required, min, step, disabled }) {
  return (
    <label className="text-sm">
      <span className="font-medium text-neutral-600">{label}</span>
      <input type={type} value={value} onChange={(e) => onChange(e.target.value)}
        disabled={disabled} placeholder={placeholder} required={required} min={min} step={step}
        className="mt-1 w-full rounded border border-neutral-300 px-2 py-1" />
    </label>
  )
}
