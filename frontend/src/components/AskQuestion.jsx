import { useState } from 'react'
import { api } from '../api'

const messages = {
  invalid_question: 'Enter a valid email and a question between 10 and 2,000 characters.',
  support_email_unavailable: 'Email delivery is unavailable right now.',
  question_delivery_failed: 'Your question could not be sent. Please try again.',
}

export default function AskQuestion() {
  const [email, setEmail] = useState('')
  const [question, setQuestion] = useState('')
  const [busy, setBusy] = useState(false)
  const [sent, setSent] = useState(false)
  const [error, setError] = useState('')

  async function submit(event) {
    event.preventDefault()
    setBusy(true)
    setSent(false)
    setError('')
    try {
      await api.sendQuestion(email.trim(), question.trim())
      setQuestion('')
      setSent(true)
    } catch (failure) {
      setError(failure.status === 429 ? 'Too many submissions. Please try again later.'
        : messages[failure.message] ?? 'Your question could not be sent. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby="ask-question" className="scroll-mt-6 rounded-2xl border border-[#dce6de] bg-white p-5 shadow-sm sm:p-7">
      <h2 id="ask-question" className="text-2xl font-semibold tracking-tight">Ask a question</h2>
      <p className="mt-1 text-sm leading-relaxed text-[#466056]">Send a question to NODEVA. Include your email so we can reply.</p>
      <form onSubmit={submit} className="mt-5 grid gap-4 text-sm">
        <label className="grid gap-1 font-medium">Your question
          <textarea required rows={4} placeholder="What would you like to know?" minLength={10} maxLength={2000} value={question} disabled={busy}
            onChange={(event) => { setQuestion(event.target.value); setSent(false) }}
            className="rounded-lg border border-[#bfcec3] px-3 py-2 font-normal" />
        </label>
        <label className="grid gap-1 font-medium">Your email
          <input required type="email" autoComplete="email" maxLength={254} placeholder="you@example.com" value={email} disabled={busy}
            onChange={(event) => { setEmail(event.target.value); setSent(false) }}
            className="w-full max-w-sm rounded-lg border border-[#bfcec3] px-3 py-2 font-normal" />
        </label>
        <button type="submit" disabled={busy}
          className="w-fit rounded-lg bg-[#153c32] px-4 py-2.5 font-semibold text-white hover:bg-[#225849] disabled:opacity-60">
          {busy ? 'Sending…' : 'Send question'}
        </button>
        {sent && <p role="status" className="text-emerald-800">Your question was sent.</p>}
        {error && <p role="alert" className="text-rose-800">{error}</p>}
      </form>
    </section>
  )
}
