import { FaqContent, HowItWorksContent } from './PublicPages'

export default function HelpDialog({ dialogRef, help }) {
  return (
    <dialog ref={dialogRef} aria-labelledby="help-dialog-title"
      onClick={(event) => { if (event.target === event.currentTarget) event.currentTarget.close() }}
      className="public-dialog fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-4xl overflow-auto rounded-2xl bg-[#f5f7f3] text-[#122a23] shadow-2xl backdrop:bg-[#0b2620]/65">
      <div className="sticky top-0 z-10 flex items-start justify-between gap-4 border-b border-[#dce6de] bg-white px-4 py-3 sm:px-6">
        <h2 id="help-dialog-title" className="py-1 text-xl font-semibold tracking-tight sm:text-2xl">
          {help === 'faq' ? 'Frequently asked questions' : 'How it works'}
        </h2>
        <form method="dialog">
          <button type="submit" autoFocus className="rounded-lg border border-[#dce6de] px-3 py-1.5 text-sm font-semibold hover:bg-[#edf6ef]">Close</button>
        </form>
      </div>
      <div key={help} className="p-4 sm:p-6">
        {help === 'faq' && <FaqContent />}
        {help === 'how-it-works' && <HowItWorksContent />}
      </div>
    </dialog>
  )
}
