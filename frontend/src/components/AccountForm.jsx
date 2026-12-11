import { useState } from 'react'
import { api } from '../api'

const modeDetails = {
  login: { action: 'Log in', description: 'Access your reservations, jobs, and shared machines.' },
  signup: { action: 'Create account', description: 'Create an account to rent compute or list a machine.' },
  forgot: { action: 'Send reset link', description: 'Enter your account email to request a password reset link.' },
}

const inputClass = 'w-full rounded-xl border border-[#bdcec3] bg-[#f7faf7] px-3.5 py-3 text-neutral-900 focus-visible:border-[#2b6c56] focus-visible:outline-2 focus-visible:outline-[#2b6c56] disabled:opacity-60'

export default function AccountForm({ onAuth }) {
  const [mode, setMode] = useState('login')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const [notice, setNotice] = useState(null)
  const { action, description } = modeDetails[mode]

  function changeMode(next) {
    if (next === mode) return
    setMode(next)
    setPassword('')
    setShowPassword(false)
    setError(null)
    setNotice(null)
  }

  async function submit(event) {
    event.preventDefault()
    if (busy) return
    setBusy(true)
    setError(null)
    setNotice(null)
    try {
      if (mode === 'forgot') {
        const { message } = await api.forgotPassword(email.trim())
        setNotice(message)
      } else {
        const result = mode === 'signup'
          ? await api.signup(email.trim(), password, name.trim())
          : await api.login(email.trim(), password)
        onAuth(result.user)
      }
    } catch (failure) {
      setError(failure.message === 'password_reset_unavailable'
        ? 'Password reset is temporarily unavailable.'
        : failure.message)
    } finally {
      setBusy(false)
    }
  }

  return (
    <form aria-label="Account access" aria-busy={busy} onSubmit={submit} className="grid gap-4 text-sm">
      {mode !== 'forgot' ? (
        <div role="group" aria-label="Account options" className="grid grid-cols-2 gap-1 rounded-xl bg-[#eaf2ea] p-1">
          {[['login', 'Log in'], ['signup', 'Sign up']].map(([value, label]) => (
            <button key={value} type="button" aria-pressed={mode === value} disabled={busy} onClick={() => changeMode(value)}
              className={`rounded-lg px-3 py-2 font-semibold ${mode === value ? 'bg-white text-[#153c32] shadow-sm' : 'text-[#466056] hover:bg-white/70'}`}>
              {label}
            </button>
          ))}
        </div>
      ) : <h2 className="text-lg font-semibold">Reset your password</h2>}
      <p className="text-[#466056]">{description}</p>
      {mode === 'signup' && (
        <label className="grid gap-1.5 font-medium">Display name
          <input required autoComplete="nickname" placeholder="Your name" value={name} disabled={busy}
            onChange={(event) => setName(event.target.value)} className={inputClass} />
        </label>
      )}
      <label className="grid gap-1.5 font-medium">Email
        <input required type="email" autoComplete="email" autoFocus placeholder="you@example.com" value={email} disabled={busy}
          onChange={(event) => setEmail(event.target.value)} className={inputClass} />
      </label>
      {mode !== 'forgot' && (
        <div>
          <div className="mb-1.5 flex items-center justify-between gap-3">
            <label htmlFor="account-password" className="font-medium">Password</label>
            {mode === 'login' && <button type="button" disabled={busy} onClick={() => changeMode('forgot')}
              className="font-medium text-[#285d4c] underline underline-offset-2">Forgot password?</button>}
          </div>
          <div className="relative">
            <input id="account-password" required type={showPassword ? 'text' : 'password'}
              autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} minLength={mode === 'signup' ? 8 : undefined}
              aria-describedby={mode === 'signup' ? 'password-hint' : undefined}
              value={password} disabled={busy} onChange={(event) => setPassword(event.target.value)}
              className={`${inputClass} pr-20`} />
            <button type="button" onClick={() => setShowPassword((visible) => !visible)} disabled={busy}
              className="absolute inset-y-1 right-1 rounded-lg px-2.5 font-semibold text-[#285d4c] hover:bg-[#eaf2ea]"
              aria-label={showPassword ? 'Hide password' : 'Show password'}>
              {showPassword ? 'Hide' : 'Show'}
            </button>
          </div>
          {mode === 'signup' && <p id="password-hint" className="mt-1.5 text-xs text-[#466056]">Use at least 8 characters.</p>}
        </div>
      )}
      {error && <p role="alert" className="rounded-lg bg-red-50 px-3 py-2 text-red-800">{error}</p>}
      {notice && <p role="status" className="rounded-lg bg-emerald-50 px-3 py-2 text-emerald-900">{notice}</p>}
      <button type="submit" disabled={busy}
        className="rounded-xl bg-[#153c32] px-4 py-3 font-semibold text-white hover:bg-[#225849] disabled:opacity-60">
        {busy ? 'Please wait…' : action}
      </button>
      {mode === 'forgot' && <button type="button" onClick={() => changeMode('login')} disabled={busy}
        className="justify-self-center font-medium text-[#285d4c] underline underline-offset-2">Back to log in</button>}
    </form>
  )
}
