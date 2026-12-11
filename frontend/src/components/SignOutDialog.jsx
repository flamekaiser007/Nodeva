import { useState } from 'react'
import { BrandLogo } from './Brand'

export default function SignOutDialog({ dialogRef, onSignOut }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function confirm() {
    setBusy(true)
    setError('')
    try {
      await onSignOut()
    } catch (failure) {
      setError(failure.message)
      setBusy(false)
    }
  }

  return (
    <dialog ref={dialogRef} aria-labelledby="sign-out-title" aria-describedby="sign-out-description"
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close() }}
      className="public-dialog fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-auto rounded-2xl border border-[#dce6de] bg-white text-[#122a23] shadow-2xl backdrop:bg-[#0b2620]/55">
      <div className="p-5 sm:p-6">
        <BrandLogo />
        <h2 id="sign-out-title" className="mt-3 text-xl font-semibold tracking-tight">Sign out of NODEVA?</h2>
        <p id="sign-out-description" className="mt-2 text-sm leading-relaxed text-[#466056]">You’ll return to the landing page.</p>
        {error && <p role="alert" className="mt-3 text-sm text-red-700">{error}</p>}
        <form method="dialog" className="mt-6 flex flex-wrap justify-end gap-2">
          <button type="submit" autoFocus className="rounded-lg border border-[#dce6de] px-4 py-2 text-sm font-semibold hover:bg-[#eef4ee]">Cancel</button>
          <button type="button" disabled={busy} onClick={confirm} className="rounded-lg bg-[#153c32] px-4 py-2 text-sm font-semibold text-white hover:bg-[#225849]">{busy ? 'Signing out…' : 'Sign out'}</button>
        </form>
      </div>
    </dialog>
  )
}
