import { nextLocalDayStart } from '../lib/datetime'

function dayFloor(value) {
  const day = new Date(value)
  day.setHours(0, 0, 0, 0)
  return day
}

function windowLabel(start, end) {
  const time = (ms) => new Date(ms).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' })
  return `${time(start)}–${time(end)}`
}

export default function BookableCalendar({ availability }) {
  const firstDay = dayFloor(Date.now())
  const days = Array.from({ length: 7 }, (_, index) => {
    const day = new Date(firstDay)
    day.setDate(day.getDate() + index)
    return day
  })

  return (
    <div className="mt-3 rounded border border-neutral-100 bg-neutral-50 p-2" aria-label="Seven-day bookable availability calendar">
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="text-xs font-medium uppercase tracking-wide text-neutral-500">Next 7 days · bookable time</span>
        <span className="flex items-center gap-1 text-[10px] text-emerald-700"><i className="inline-block h-2.5 w-2.5 rounded-sm bg-emerald-500" />Available</span>
      </div>
      <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2 lg:grid-cols-7">
        {days.map((day) => {
          const dayStart = day.getTime()
          const dayEnd = nextLocalDayStart(day)
          const dayLength = dayEnd - dayStart
          const windows = availability.filter((w) => w.start < dayEnd && w.end > dayStart)
          return (
            <div key={dayStart} className="min-w-0 rounded border border-neutral-200 bg-white p-1.5">
              <div className="text-[11px] font-medium text-neutral-600">
                {day.toLocaleDateString(undefined, { weekday: 'short', month: 'numeric', day: 'numeric' })}
              </div>
              <div className="relative mt-1 h-5 overflow-hidden rounded bg-neutral-100" aria-label={`Available times on ${day.toLocaleDateString()}`}>
                {windows.map((window) => {
                  const start = Math.max(window.start, dayStart)
                  const end = Math.min(window.end, dayEnd)
                  const left = ((start - dayStart) / dayLength) * 100
                  const width = Math.max(((end - start) / dayLength) * 100, 1.2)
                  return <div key={`${window.start}-${window.end}`} title={`Available ${windowLabel(start, end)}`}
                    className="absolute top-0 h-full rounded bg-emerald-500" style={{ left: `${left}%`, width: `${width}%` }} />
                })}
              </div>
              <div className="mt-1 min-h-4 truncate text-[10px] text-neutral-500">
                {windows.length ? windows.map((w) => windowLabel(Math.max(w.start, dayStart), Math.min(w.end, dayEnd))).join(', ') : 'No open time'}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}
