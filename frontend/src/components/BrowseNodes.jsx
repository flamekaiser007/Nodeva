import { formatMemory } from '../lib/resources'
import { toDatetimeLocalValue } from '../lib/datetime'
import { useEffect, useState } from 'react'
import { api } from '../api'
import BookableCalendar from './BookableCalendar'

const BROWSE_TASKS = [
  {
    id: 'all', label: 'No filter — all machines', minVramMb: null,
    suggestion: 'Showing every available machine, including CPU-only nodes.',
  },
  {
    id: 'gaming', label: 'Gaming / game development', minVramMb: 8 * 1024,
    suggestion: 'For game builds and asset rendering, look for a discrete NVIDIA GeForce RTX, AMD Radeon RX, or Intel Arc GPU with 8 GB+ VRAM. Examples: RTX 4060 Ti 16 GB, Radeon RX 7700 XT 12 GB, or Arc B580 12 GB. NODEVA does not currently stream an interactive gaming desktop.',
  },
  {
    id: 'video-hd', label: 'HD video encoding', minVramMb: 4 * 1024,
    suggestion: 'A discrete RTX, Radeon, or Arc GPU with 4 GB VRAM is a starting point; 8 GB gives more room. The container image must include a compatible hardware encoder.',
  },
  {
    id: 'video-4k', label: '4K video rendering', minVramMb: 8 * 1024,
    suggestion: 'Start with an 8 GB+ discrete GPU and 32 GB+ system RAM. RTX, Radeon, and Arc are examples; codec and container support matter.',
  },
  {
    id: '3d', label: '3D rendering', minVramMb: 8 * 1024,
    suggestion: 'For Blender-style rendering, consider an NVIDIA RTX GPU (CUDA/OptiX) or an AMD Radeon GPU (HIP) with 8 GB+ VRAM. The job image needs the matching GPU software.',
  },
  {
    id: 'ai-inference', label: 'AI inference', minVramMb: 8 * 1024,
    suggestion: 'For smaller models, start around 8 GB VRAM; larger models need more. NVIDIA RTX GPUs have broad CUDA image support. AMD/Intel need images built for ROCm/oneAPI.',
  },
  {
    id: 'ai-training', label: 'AI model training', minVramMb: 24 * 1024,
    suggestion: 'A single NVIDIA RTX or data-center GPU with 24 GB+ VRAM is a practical starting point. Check the model’s own memory needs and container runtime requirements.',
  },
  {
    id: 'cpu', label: 'CPU-only tasks', minVramMb: 0, cpuOnly: true,
    suggestion: 'Shows only CPU-only machines. Choose “No filter” to include both CPU and GPU machines.',
  },
]

// The browse catalogue: everything rentable right now, without having to
// state requirements first. /search answers "what fits THIS job in THIS
// window"; this answers "what is on offer at all" -- the question a new
// user actually has before they know what to ask for.
//
// Every node listed here is genuinely bookable (GET /nodes applies the same
// online/not-retired bar /search does, plus a live availability window), so
// this never advertises something that would then refuse to book.

function formatWindow(ms) {
  return new Date(ms).toLocaleString(undefined, {
    month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  })
}

const HOUR_MS = 60 * 60 * 1000
const BOOKING_DAY_MS = 24 * HOUR_MS

function bookableMinutes(windows) {
  return windows
    .map((window) => ({ ...window, start: Math.ceil(window.start / 60_000) * 60_000 }))
    .filter(({ start, end }) => start < end)
}

function dailySlots(windows) {
  const slots = []
  for (const window of windows) {
    const anchor = Math.ceil((window.dayAnchor ?? window.start) / 60_000) * 60_000
    let start = window.start
    let boundary = anchor + (Math.floor((start - anchor) / BOOKING_DAY_MS) + 1) * BOOKING_DAY_MS
    while (start < window.end) {
      const end = Math.min(boundary, window.end)
      slots.push({ start, end })
      start = end
      boundary += BOOKING_DAY_MS
    }
  }
  // Keep the longest option when a provider's windows overlap. Each slot
  // must still fit inside a single provider window for the API to accept it.
  slots.sort((a, b) => a.start - b.start || b.end - a.end)
  let coveredUntil = -Infinity
  return slots.filter((slot) => {
    if (slot.end <= coveredUntil) return false
    coveredUntil = slot.end
    return true
  })
}

function durationLabel(start, end) {
  const minutes = Math.ceil((end - start) / 60_000)
  const hours = Math.floor(minutes / 60)
  if (!hours) return `${minutes} min`
  return minutes % 60 ? `${hours}h ${minutes % 60} min` : `${hours}h`
}

function BookingWindow({ slot, node, reservingId, onReserve }) {
  const [hours, setHours] = useState(0)
  const [startInput, setStartInput] = useState(null)
  const firstMinute = Math.ceil(slot.start / 60_000) * 60_000
  const lastMinute = Math.floor((slot.end - 60_000) / 60_000) * 60_000
  const earliest = toDatetimeLocalValue(new Date(firstMinute))
  const start = startInput == null || startInput === earliest ? slot.start : new Date(startInput).getTime()
  const validStart = start === slot.start || (start >= firstMinute && start <= lastMinute)
  const selectedEnd = hours ? start + hours * HOUR_MS : slot.end
  const fits = validStart && selectedEnd <= slot.end
  const shorterOptions = Math.ceil((slot.end - slot.start) / HOUR_MS) - 1
  const minutes = Math.ceil(Math.round((selectedEnd - start) / 1000) / 60)
  const price = Math.ceil(node.price_paise_hr * minutes / 60)
  const disabled = Boolean(reservingId)

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg bg-neutral-50 px-3 py-2 text-sm">
      <div className="text-neutral-600" aria-live="polite">
        {formatWindow(slot.start)} → {formatWindow(slot.end)}
        <span className="ml-1 text-neutral-500">({durationLabel(slot.start, slot.end)})</span>
        {!fits && <p className="text-xs text-red-700">{validStart
          ? 'Choose fewer hours or an earlier start.'
          : 'Choose a start within the available window.'}</p>}
        {fits && (hours > 0 || start !== slot.start) && (
          <div className="mt-1 text-xs text-[#285d4c]">
            <p>Booking {formatWindow(start)} → {formatWindow(selectedEnd)}</p>
            <p>Estimated total ₹{(price / 100).toFixed(2)}</p>
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {firstMinute <= lastMinute && (
          <label className="flex flex-wrap items-center gap-2 text-[#153c32]">
            Start
            <input type="datetime-local" aria-label={`Start time for ${formatWindow(slot.start)}`}
              min={earliest} max={toDatetimeLocalValue(new Date(lastMinute))}
              value={startInput ?? earliest} disabled={disabled}
              onChange={(event) => setStartInput(event.target.value)}
              className="max-w-full rounded-lg border border-[#baccbf] bg-white px-2 py-1.5" />
          </label>
        )}
        {shorterOptions > 0 && (
          <select aria-label={`Duration for ${formatWindow(slot.start)}`} value={hours} disabled={disabled}
            onChange={(event) => setHours(Number(event.target.value))}
            className="rounded-lg border border-[#baccbf] bg-white px-2 py-1.5 text-[#153c32]">
            <option value={0}>{start === slot.start ? 'Full window' : 'Until window ends'}</option>
            {Array.from({ length: shorterOptions }, (_, index) => (
              <option key={index} value={index + 1} disabled={validStart && start + (index + 1) * HOUR_MS > slot.end}>
                {index + 1} {index === 0 ? 'hour' : 'hours'}
              </option>
            ))}
          </select>
        )}
        <button disabled={disabled || !fits} onClick={() => onReserve(node, { start, end: selectedEnd })}
          className="rounded-lg bg-[#153c32] px-3 py-1.5 text-sm font-semibold text-white hover:bg-[#225849] disabled:opacity-50">
          {reservingId === node.id ? 'Reserving…' : 'Rent this window'}
        </button>
      </div>
    </div>
  )
}

export default function BrowseNodes({ onReserve, reservingId }) {
  const [nodes, setNodes] = useState(null)
  const [error, setError] = useState(null)
  const [loading, setLoading] = useState(false)
  const [taskId, setTaskId] = useState('all')
  const [lastUpdated, setLastUpdated] = useState(null)

  async function load() {
    setLoading(true); setError(null)
    try {
      const { nodes } = await api.listNodes()
      setNodes(nodes.map((node) => ({ ...node, availability: bookableMinutes(node.availability) }))
        .filter((node) => node.availability.length > 0))
      setLastUpdated(new Date())
    } catch (e) {
      setError(e.message)
    } finally {
      setLoading(false)
    }
  }

  useEffect(() => {
    // Same fetch-on-mount shape (and the same linter exemption) as
    // ProviderDashboard -- see its own comment for why load()'s eventual
    // setState is the effect doing its job, not a cascading-render bug.
    // eslint-disable-next-line react/set-state-in-effect
    load()
    const refreshId = setInterval(load, 15_000)
    return () => clearInterval(refreshId)
  }, [])

  async function reserveWindow(node, window) {
    const accepted = await onReserve(node, window)
    if (accepted === false) await load()
  }

  if (error) {
    return (
      <div className="rounded bg-red-50 px-3 py-2 text-sm text-red-700">
        Could not load the catalogue: {error}
        <button onClick={load} className="ml-2 font-medium underline">Retry</button>
      </div>
    )
  }

  if (nodes === null) {
    return <p role="status" className="rounded-2xl border border-[#dbe5df] bg-white p-6 text-center text-[#466056]">Loading available machines…</p>
  }

  const task = BROWSE_TASKS.find((x) => x.id === taskId) ?? BROWSE_TASKS[0]
  const visibleNodes = nodes.filter((node) => {
    if (task.cpuOnly) return !node.gpu_model
    if (task.minVramMb == null) return true
    return (node.gpu_vram_mb ?? 0) >= task.minVramMb
  })

  return (
    <div className="space-y-4">
      <div className="rounded-3xl border border-[#dbe5df] bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-2xl font-semibold tracking-tight text-[#142b24]">
              Available machines ({visibleNodes.length}{taskId === 'all' ? '' : ` of ${nodes.length}`})
            </h2>
            <p className="mt-1 text-xs text-[#466056]">
              {lastUpdated ? `Availability updated at ${lastUpdated.toLocaleTimeString()}` : 'Availability refreshes every 15 seconds.'}
            </p>
          </div>
          <button onClick={load} disabled={loading}
            className="rounded-lg border border-[#dbe5df] px-3 py-1.5 text-sm font-semibold text-[#285d4c] hover:bg-[#f0f7f1] disabled:opacity-50">
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        <div className="mt-4 rounded-xl bg-[#f3f7f3] p-3">
          <label className="block">
            <span className="block text-sm font-medium text-neutral-700">Find GPUs for a task</span>
            <select value={taskId} onChange={(e) => setTaskId(e.target.value)}
              className="mt-1 w-full rounded-lg border border-[#c7d6cb] bg-[#f8faf7] px-3 py-2 text-sm">
              {BROWSE_TASKS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
            </select>
          </label>
          <p className="mt-2 text-xs leading-relaxed text-[#466056]">{task.suggestion}</p>
          {taskId === 'video-hd' || taskId === 'video-4k' ? (
            <a className="mt-1 inline-block text-xs text-blue-700 underline"
              href="https://helpx.adobe.com/premiere/desktop/get-started/technical-requirements/adobe-premiere-pro-technical-requirements.html"
              target="_blank" rel="noreferrer">
              Adobe Premiere GPU and memory requirements
            </a>
          ) : null}
        </div>
      </div>

      {visibleNodes.length === 0 ? (
        // Deliberately explains WHY rather than just saying "none" -- a node
        // being enrolled but unlisted is almost always one of these two
        // things, and not knowing which was a real source of confusion.
        <div className="rounded-3xl border border-dashed border-[#b6cbbd] bg-[#f9fbf8] px-5 py-10 text-center text-[#466056]">
          <img src="/nodeva-icon.png" width="48" height="48" alt="" className="mx-auto mb-3 rounded-xl bg-[#e7f3e9] p-1.5" />
          <p className="font-semibold text-[#142b24]">{nodes.length === 0 ? 'No machines are available to rent right now.' : 'No available machines match this task suggestion.'}</p>
          <div className="mx-auto mt-2 max-w-md text-sm leading-relaxed">
            {nodes.length === 0
              ? 'A machine is listed here once its provider is running the worker and has set an availability window for it.'
              : 'Choose another task or select “No filter — all machines” to see every available listing.'}
          </div>
        </div>
      ) : (
        <div className="grid gap-3">
          {visibleNodes.map((n) => (
            <div key={n.id} className="workspace-card rounded-2xl border border-[#dbe5df] bg-white p-4 shadow-sm sm:p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <div className="text-lg font-semibold text-neutral-900">{n.gpu_model || 'CPU-only node'}</div>
                  <div className="mt-1 text-sm text-neutral-500">
                    {n.gpu_model ? `${formatMemory(n.gpu_vram_mb)} VRAM · ` : ''}{n.cpu_cores} cores ·{' '}
                    {formatMemory(n.ram_mb)} RAM
                  </div>
                  <div className={`mt-2 w-fit rounded-full px-2.5 py-1 text-xs font-medium ${n.gpu_available ? 'bg-[#e8f6ec] text-emerald-800' : 'bg-[#edf2ee] text-[#466056]'}`}>
                    {n.gpu_available ? 'GPU detected on connected worker' : 'CPU compute'}
                  </div>
                  <div className="mt-1 text-xs text-neutral-400">
                    reliability {(n.reliability * 100).toFixed(0)}%
                    {n.rep_jobs_total === 0
                      ? ' (no track record yet)'
                      : ` over ${n.rep_jobs_total} job${n.rep_jobs_total === 1 ? '' : 's'}`}
                  </div>
                </div>
                <div className="rounded-xl bg-[#edf5ed] px-3 py-2 text-lg font-semibold tabular-nums text-[#153c32]">
                  ₹{(n.price_paise_hr / 100).toFixed(2)}/hr
                </div>
              </div>

              <details open className="provider-disclosure mt-3 border-t border-neutral-100">
                <summary className="py-3 text-sm font-semibold text-[#153c32]">Availability &amp; booking</summary>
                <BookableCalendar availability={n.availability} />
                <div className="text-xs font-medium uppercase tracking-wide text-neutral-400">
                  Book a free window
                </div>
                <div className="mt-1.5 grid gap-1.5">
                  {dailySlots(n.availability).map((w) => (
                    <BookingWindow key={`${w.start}-${w.end}`} slot={w} node={n}
                      reservingId={reservingId} onReserve={reserveWindow} />
                  ))}
                </div>
              </details>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}
