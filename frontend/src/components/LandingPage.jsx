import PageLink from './PageLink'
import { useRef, useState } from 'react'
import Brand from './Brand'
import PublicFooter from './PublicFooter'
import HelpDialog from './HelpDialog'
import SignInDialog, { openSignIn } from './SignInDialog'
import SignOutDialog from './SignOutDialog'

const workloads = [
  { title: 'Video encoding', type: 'FFmpeg', icon: '▸', description: 'Encode or transcode video with an FFmpeg container job.' },
  { title: '3D rendering', type: 'Blender', icon: '◇', description: 'Run a Blender render on a machine that meets your scene’s requirements.' },
  { title: 'AI inference', type: 'Model workloads', icon: '✧', description: 'Choose a compatible runtime and enough GPU memory for your model.' },
  { title: 'CPU workloads', type: 'Python and more', icon: '›_', description: 'Run scripts, batch processing, and builds on CPU capacity.' },
]

export default function LandingPage({ signedIn, sessionLoading, onAuth, onSignOut }) {
  const [help, setHelp] = useState(null)
  const [menuOpen, setMenuOpen] = useState(false)
  const dialog = useRef(null)
  const accountDialog = useRef(null)
  const menuButton = useRef(null)

  function closeMenu() {
    setMenuOpen(false)
    if (menuButton.current?.getClientRects().length) menuButton.current.focus()
  }

  function openHelp(topic) {
    setHelp(topic)
    dialog.current.showModal()
  }

  function openAccount() {
    if (signedIn) accountDialog.current.showModal()
    else openSignIn(accountDialog.current)
  }

  const accountLabel = sessionLoading ? 'Connecting…' : signedIn ? 'Sign out' : 'Sign in'

  return (
    <div className="landing-page min-h-screen bg-[#f5f7f3] text-[#122a23]">
      <a href="#main-content" className="sr-only focus:not-sr-only focus:absolute focus:m-2 focus:rounded focus:bg-white focus:p-2">Skip to content</a>
      <header className="border-b border-[#dce6de] bg-[#f5f7f3]" onKeyDown={(event) => {
        if (event.key === 'Escape' && menuOpen) closeMenu()
      }}>
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-2 px-3 py-3 sm:gap-3 sm:px-8 sm:py-4">
          <Brand />
          <div className="ml-auto flex items-center gap-1 sm:gap-3 xl:order-last xl:ml-0">
            <button type="button" aria-haspopup="dialog" disabled={sessionLoading} onClick={openAccount}
              className="min-h-11 rounded-lg px-2 py-2 text-sm font-semibold text-[#123b32] hover:bg-emerald-50 sm:min-h-0 sm:px-3">{accountLabel}</button>
            <PageLink href="/discover" className="hidden min-h-11 items-center rounded-lg bg-[#153c32] px-2.5 py-2 text-sm font-semibold text-white hover:bg-[#225849] min-[360px]:inline-flex sm:min-h-0 sm:px-4"><span className="hidden sm:inline">Open marketplace</span><span className="sm:hidden">Marketplace</span></PageLink>
            <button ref={menuButton} type="button" aria-label="Navigation menu" aria-expanded={menuOpen} aria-controls="homepage-navigation"
              onClick={() => setMenuOpen((open) => !open)} className="flex size-11 shrink-0 flex-col items-center justify-center gap-1 rounded-lg border border-[#cedfd4] text-[#153c32] hover:bg-emerald-50 sm:hidden">
              <span aria-hidden="true" className="h-0.5 w-5 rounded-full bg-current" />
              <span aria-hidden="true" className="h-0.5 w-5 rounded-full bg-current" />
              <span aria-hidden="true" className="h-0.5 w-5 rounded-full bg-current" />
            </button>
          </div>
          <nav id="homepage-navigation" aria-label="Homepage" onClickCapture={(event) => {
            if (menuOpen && event.target.closest('a, button')) closeMenu()
          }} className={`landing-navigation w-full text-sm font-medium text-[#466056] sm:flex sm:flex-wrap sm:gap-x-5 sm:gap-y-2 xl:w-auto ${menuOpen ? 'grid' : 'hidden'}`}>
            <PageLink href="/about">About</PageLink>
            <a href="#workloads">Workloads</a>
            <button type="button" aria-haspopup="dialog" onClick={() => openHelp('how-it-works')}>How it works</button>
            <PageLink href="/discover?view=share">For providers</PageLink>
            <button type="button" aria-haspopup="dialog" onClick={() => openHelp('faq')}>FAQ</button>
          </nav>
        </div>
      </header>

      <main id="main-content">
        <section aria-labelledby="landing-title" className="mx-auto max-w-7xl px-4 py-6 sm:px-8 sm:py-9">
          <div className="landing-hero relative isolate grid overflow-hidden rounded-[1.75rem] border border-[#265145] bg-[#0b2620] text-white shadow-xl shadow-[#14382a]/15 lg:grid-cols-[1.05fr_1fr]">
            <div className="relative z-10 min-w-0 px-4 pt-7 pb-4 sm:px-10 sm:py-15 lg:py-16">
              <h1 id="landing-title" className="landing-enter max-w-xl text-[clamp(2rem,8.5vw,2.65rem)] font-semibold leading-[1.02] tracking-[-0.06em] sm:text-[clamp(2.65rem,5.3vw,5rem)]">
                Rent compute.<br /><span className="text-[#a8ebc5]">Share spare capacity.</span>
              </h1>
              <p className="landing-enter mt-5 max-w-md text-base leading-relaxed text-[#d3e8dc] [--landing-delay:80ms] sm:text-lg">
                Book CPU and GPU time from independent providers for rendering, video encoding, AI inference, and other container jobs.
              </p>
              <div className="landing-enter mt-7 flex flex-wrap items-center gap-3 [--landing-delay:160ms]">
                <PageLink href="/discover" className="landing-action group inline-flex items-center gap-2 rounded-xl bg-[#bcf0ce] px-3 py-3 text-sm font-semibold text-[#123b32] hover:bg-white sm:gap-4 sm:px-5 sm:text-base">
                  Start now <span aria-hidden="true" className="landing-arrow">→</span>
                </PageLink>
                <button type="button" aria-haspopup="dialog" onClick={() => openHelp('how-it-works')} className="rounded-xl border border-[#9bbbac]/50 px-3 py-3 text-sm font-semibold text-white hover:bg-white/10 sm:px-5 sm:text-base">How it works</button>
              </div>
            </div>
            <div className="landing-image relative isolate aspect-[16/8] overflow-hidden sm:aspect-[16/10] lg:aspect-auto">
              <img src="/nodeva-compute-modules.webp" alt="Two interlocking green compute modules with a glowing arrow between them" width="1586" height="992"
                fetchPriority="high" className="absolute inset-0 h-full w-full object-cover" />
              <div aria-hidden="true" className="landing-image-shade pointer-events-none absolute inset-0" />
            </div>
          </div>
        </section>

        <section id="workloads" aria-labelledby="workloads-title" className="mx-auto max-w-7xl px-4 pb-12 sm:px-8 sm:pb-16">
          <h2 id="workloads-title" className="mb-5 text-3xl font-semibold tracking-tight sm:text-4xl">What you can run</h2>
          <ul className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {workloads.map(({ title, type, icon, description }, index) => (
              <li key={title} className="landing-card landing-enter rounded-2xl border border-[#dce6de] bg-white p-5 shadow-sm"
                style={{ '--landing-delay': `${index * 70}ms` }}>
                <div className="mb-4 flex items-center gap-3">
                  <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-lg bg-[#e3f2e8] font-mono text-lg text-[#245943]">{icon}</span>
                  <p className="text-sm font-medium text-[#2b6c56]">{type}</p>
                </div>
                <h3 className="text-lg font-semibold">{title}</h3>
                <p className="mt-2 text-sm leading-relaxed text-[#466056]">{description}</p>
              </li>
            ))}
          </ul>
        </section>

        <div className="mx-auto max-w-7xl px-4 pb-10 sm:px-8 sm:pb-14">
          <section id="providers" aria-labelledby="providers-title" className="grid items-center gap-6 rounded-2xl border border-[#cedfd4] bg-[#e8f2e9] px-6 py-7 sm:p-8 md:grid-cols-[minmax(0,1fr)_auto]">
            <div>
              <h2 id="providers-title" className="text-3xl font-semibold tracking-tight">Have a machine to share?</h2>
              <p className="mt-2 max-w-xl text-sm leading-relaxed text-[#466056]">
                Enroll it, set your hourly rate, and choose your booking windows. Use Share Compute to check connectivity, run a Docker test, and see the capacity renters can book.
              </p>
            </div>
            <PageLink href="/discover?view=share" className="landing-action group inline-flex w-fit items-center gap-4 rounded-xl bg-[#153c32] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#225849]">
              Share compute <span aria-hidden="true" className="landing-arrow">→</span>
            </PageLink>
          </section>
        </div>
      </main>

      <PublicFooter onOpenHelp={openHelp} accountAction={
        <button type="button" aria-haspopup="dialog" disabled={sessionLoading} onClick={openAccount} className="text-left hover:underline">{accountLabel}</button>
      } />

      {signedIn ? <SignOutDialog dialogRef={accountDialog} onSignOut={onSignOut} /> : (
        <SignInDialog dialogRef={accountDialog} onAuth={onAuth} />
      )}

      <HelpDialog dialogRef={dialog} help={help} />
    </div>
  )
}
