import { useEffect, useState } from 'react'

export function useJobWindow(reservation, partner) {
  const start = Math.max(new Date(reservation.starts_at ?? 0).getTime(),
    new Date(partner?.starts_at ?? 0).getTime())
  const end = Math.min(reservation.ends_at ? new Date(reservation.ends_at).getTime() : Infinity,
    partner?.ends_at ? new Date(partner.ends_at).getTime() : Infinity)
  const [now, setNow] = useState(Date.now)
  const next = now < start ? start : end

  useEffect(() => {
    if (now >= end || !Number.isFinite(next)) return
    const refresh = () => setNow(Date.now())
    const timer = setTimeout(refresh, Math.min(next - now, 2_147_483_647))
    document.addEventListener('visibilitychange', refresh)
    return () => {
      clearTimeout(timer)
      document.removeEventListener('visibilitychange', refresh)
    }
  }, [now, next, end])

  const opening = new Date(start).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  const upcoming = now < start
  const ended = now >= end
  const message = ended ? 'This booking window has ended.'
    : upcoming ? `You can submit your job from ${opening}.` : null

  function submissionError(error) {
    if (['reservation_not_started', 'verification_reservation_not_started'].includes(error.message)) {
      return start ? `Your booking starts at ${opening}. Try again then.` : 'Your booking has not started yet.'
    }
    if (['reservation_window_ended', 'verification_reservation_window_ended'].includes(error.message)) {
      return 'This booking window has ended.'
    }
    return null
  }
  return { upcoming, ended, message, submissionError }
}
