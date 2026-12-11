import AccountForm from './AccountForm'
import { BrandLogo } from './Brand'

export function openSignIn(dialog) {
  dialog.showModal()
  dialog.querySelector('input[type="email"]').focus()
}

export default function SignInDialog({ dialogRef, onAuth }) {
  return (
    <dialog ref={dialogRef} aria-labelledby="sign-in-title"
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close() }}
      className="public-dialog fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-md overflow-auto rounded-2xl border border-[#dce6de] bg-white text-[#122a23] shadow-2xl backdrop:bg-[#0b2620]/55">
      <div className="p-5 sm:p-6">
        <div className="mb-5 flex items-start justify-between gap-4">
          <div className="space-y-3">
            <BrandLogo />
            <h2 id="sign-in-title" className="text-2xl font-semibold tracking-tight">Sign in</h2>
          </div>
          <form method="dialog">
            <button type="submit" className="rounded-lg border border-[#dce6de] px-3 py-1.5 text-sm font-semibold hover:bg-[#edf6ef]">Close</button>
          </form>
        </div>
        <AccountForm onAuth={onAuth} />
      </div>
    </dialog>
  )
}
