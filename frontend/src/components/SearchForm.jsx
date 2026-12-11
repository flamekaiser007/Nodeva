import { useRef, useState } from 'react'
import { toDatetimeLocalValue } from '../lib/datetime'

const MODES = [
  { value: 'cheapest', label: 'Cheapest' },
  { value: 'best_value', label: 'Best Value' },
  { value: 'fastest', label: 'Fastest' },
]

// Suggested minimums for common container workloads, not performance
// guarantees. Users can still adjust every requirement after choosing one.
const TASK_PRESETS = [
  { id: 'cpu', label: 'CPU-only tasks', vram: 0, cpu: 4, ram: 8 },
  { id: 'hd-video', label: 'HD video encoding', vram: 6, cpu: 4, ram: 16 },
  { id: '4k-video', label: '4K video rendering', vram: 12, cpu: 8, ram: 32 },
  { id: '3d', label: '3D rendering', vram: 12, cpu: 8, ram: 32 },
  { id: 'ai-inference', label: 'AI inference', vram: 8, cpu: 8, ram: 16 },
  { id: 'ai-training', label: 'AI model training', vram: 24, cpu: 16, ram: 64 },
  { id: 'game-build', label: 'Game builds / asset rendering', vram: 8, cpu: 8, ram: 16 },
]

// Requirement-based search, not a GPU-model picker -- the marketplace's core
// UX decision (master brief §7). The user states what they need; the
// scheduler decides which node fits.
export default function SearchForm({ onSearch, busy, discovery = false }) {
  const now = new Date()
  const in1h = new Date(now.getTime() + 60 * 60 * 1000)
  const in2h = new Date(now.getTime() + 2 * 60 * 60 * 1000)

  const hardwareFilters = useRef(null)
  const [vram, setVram] = useState(0)
  const [cpu, setCpu] = useState(8)
  const [ram, setRam] = useState(16)
  const [start, setStart] = useState(toDatetimeLocalValue(in1h))
  const [end, setEnd] = useState(toDatetimeLocalValue(in2h))
  const [budget, setBudget] = useState(50)
  const [mode, setMode] = useState('best_value')
  const [selectedTask, setSelectedTask] = useState('')
  const [windowError, setWindowError] = useState(null)

  function chooseTask(task) {
    setSelectedTask(task.id)
    setVram(task.vram)
    setCpu(task.cpu)
    setRam(task.ram)
  }

  function submit(e) {
    e.preventDefault()
    const startsAt = new Date(start).getTime()
    const endsAt = new Date(end).getTime()
    if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt)) {
      setWindowError('Enter a valid start and end time.')
      return
    }
    if (startsAt < Date.now()) {
      setWindowError('The start time must be in the future. Choose a new time and search again.')
      return
    }
    if (endsAt <= startsAt) {
      setWindowError('The end time must be later than the start time.')
      return
    }
    setWindowError(null)
    onSearch({
      min_vram_mb: Math.ceil(vram * 1024),
      min_cpu_cores: cpu,
      min_ram_mb: Math.ceil(ram * 1024),
      max_price_paise_hr: budget * 100,
      starts_at: startsAt,
      ends_at: endsAt,
      mode,
      // kept for display purposes by the parent, not sent to the API
      _startsAtLocal: start,
      _endsAtLocal: end,
    })
  }

  return (
    <form onSubmit={submit} id={discovery ? 'compute-search' : undefined} tabIndex={discovery ? -1 : undefined}
      className={`grid min-w-0 gap-4 rounded-3xl border border-[#dbe5df] bg-white p-5 shadow-sm ${discovery ? 'scroll-mt-4' : 'md:grid-cols-2'}`}>
      <h2 className="col-span-full border-b border-[#e2ebe5] pb-3 text-2xl font-semibold tracking-tight text-[#142b24]">Find Compute</h2>

      <div className="col-span-full">
        <p className="mb-2 text-sm font-medium text-neutral-600">Workload presets</p>
        <div className="flex flex-wrap gap-2">
          {TASK_PRESETS.map((task) => (
            <button key={task.id} type="button" onClick={() => chooseTask(task)}
              aria-pressed={selectedTask === task.id}
              className={`rounded-full border px-3 py-1.5 text-xs font-medium ${selectedTask === task.id
                ? 'border-emerald-700 bg-emerald-50 text-emerald-800'
                : 'border-[#dce8df] bg-[#f3f7f3] text-[#365649] hover:border-[#acc6b6] hover:bg-[#eaf3eb]'}`}>
              {task.label}
            </button>
          ))}
          <button type="button" onClick={() => { setSelectedTask(''); hardwareFilters.current.open = true }} aria-pressed={!selectedTask}
            className={`rounded-full border px-3 py-1.5 text-xs font-medium ${!selectedTask
              ? 'border-emerald-700 bg-emerald-50 text-emerald-800'
              : 'border-[#dce8df] bg-[#f3f7f3] text-[#365649] hover:border-[#acc6b6] hover:bg-[#eaf3eb]'}`}>
            Custom
          </button>
        </div>
      </div>

      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium text-neutral-600">Start</span>
        <input type="datetime-local" value={start} onChange={(e) => { setStart(e.target.value); setWindowError(null) }}
          className="min-w-0 rounded-lg border border-neutral-300 px-2 py-2" />
      </label>

      <label className="flex flex-col gap-1 text-sm">
        <span className="font-medium text-neutral-600">End</span>
        <input type="datetime-local" value={end} onChange={(e) => { setEnd(e.target.value); setWindowError(null) }}
          className="min-w-0 rounded-lg border border-neutral-300 px-2 py-2" />
      </label>

      <details ref={hardwareFilters} open={discovery ? undefined : true} className="col-span-full rounded-lg border border-[#dce6df] bg-[#f6f9f7] px-3 py-2">
        <summary className="cursor-pointer text-sm font-semibold text-[#123b32]">
          Hardware &amp; budget
          <span className="mt-1 block text-xs font-normal text-neutral-600">
            {cpu}+ cores · {ram}+ GB RAM · {vram ? `${vram}+ GB VRAM` : 'No GPU minimum'} · ₹{budget}/hr max
          </span>
        </summary>
        <div className="mt-3 grid gap-3">
          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-neutral-600">Minimum GPU memory (GB)</span>
            <input type="number" min={0} value={vram} onChange={(e) => { setVram(+e.target.value); setSelectedTask('') }}
              className="rounded border border-neutral-300 px-2 py-1" />
          </label>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-neutral-600">CPU (cores+)</span>
            <input type="number" min={1} value={cpu} onChange={(e) => { setCpu(+e.target.value); setSelectedTask('') }}
              className="rounded border border-neutral-300 px-2 py-1" />
          </label>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-neutral-600">RAM (GB+)</span>
            <input type="number" min={1 / 1024} step="any" value={ram} onChange={(e) => { setRam(+e.target.value); setSelectedTask('') }}
              className="rounded border border-neutral-300 px-2 py-1" />
          </label>

          <label className="flex flex-col gap-1 text-sm">
            <span className="font-medium text-neutral-600">Maximum Budget (₹/hr)</span>
            <div className="flex items-center gap-2">
              <input type="range" min={5} max={300} value={budget}
                onChange={(e) => setBudget(+e.target.value)} className="min-w-0 flex-1 accent-[#2b6c56]" />
              <span className="w-16 text-right tabular-nums">₹{budget}/hr</span>
            </div>
          </label>

        </div>
      </details>

      <fieldset className="col-span-full flex flex-wrap gap-x-4 gap-y-2 text-sm">
        <legend className="mb-1 font-medium text-neutral-600">Rank by</legend>
        {MODES.map((m) => (
          <label key={m.value} className="flex items-center gap-1.5">
            <input type="radio" name="mode" value={m.value} checked={mode === m.value} className="accent-[#2b6c56]"
              onChange={() => setMode(m.value)} />
            {m.label}
          </label>
        ))}
      </fieldset>

      {windowError && <p role="alert" className="col-span-full rounded bg-red-50 px-3 py-2 text-sm text-red-700">{windowError}</p>}

      <button disabled={busy}
        className="col-span-full rounded-xl bg-[#153c32] px-4 py-3 font-semibold text-white hover:bg-[#225849] disabled:opacity-50">
        {busy ? 'Searching…' : 'Find Compute'}
      </button>
    </form>
  )
}
