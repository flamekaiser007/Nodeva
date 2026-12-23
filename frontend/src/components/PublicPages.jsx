import PageLink from './PageLink'
import { useState } from 'react'
import AskQuestion from './AskQuestion'
import Brand from './Brand'
import PublicFooter from './PublicFooter'

const rentalSteps = [
  { title: 'Find a machine', description: 'Start with a workload preset or set your own CPU, RAM, GPU memory, and hourly budget.' },
  { title: 'Reserve a window', description: 'Choose a time and review the quoted total. If your time is taken, check the next matching slot.' },
  { title: 'Submit and monitor', description: 'Run a container job and check its output, GPU attachment, and sampled peak memory where available.' },
]

const questions = [
  { title: 'Do I need an account to browse?', description: 'You can browse machines and search availability without an account. Sign in when you are ready to reserve or share compute.' },
  { title: 'How do I know whether my job has GPU access?', description: 'Open your reservation’s job details to see whether the worker confirmed GPU attachment. Supported NVIDIA workers on Linux also report sampled peak GPU memory for the job.' },
  { title: 'What do I need to share a machine?', description: 'Install Python 3.11 or newer with pip and Git, and make sure Docker is running. In Share Compute → Enroll a node, select your operating system to find the Docker Desktop installer and worker setup steps.' },
  { title: 'What kinds of jobs can I run?', description: 'NODEVA runs container jobs such as Python scripts, FFmpeg encoding, Blender rendering, and AI inference. Choose a template or use an allowed container image and command.' },
  { title: 'What if my preferred time is already booked?', description: 'When your search has no exact matches, Discover can suggest the next available slot that fits your hardware, budget, and booking duration.' },
  { title: 'How do I see the cost before booking?', description: 'Search results show the hourly rate and quoted total for the selected window. Review the quote before confirming payment.' },
  { title: 'Can I cancel a booking or running job?', description: 'Open My Compute to cancel an eligible booking or request that a running job stop. Cancellation can stay pending while the worker reconnects. Used compute time may still be charged.' },
  { title: 'Where do I find job output and errors?', description: 'In My Compute, open the reservation’s job and GPU details. Job logs show output and errors when the worker has reported them.' },
  { title: 'Which computers can share CPU or GPU compute?', description: 'The NODEVA worker supports CPU jobs on Windows, Linux, and macOS. Use container images that match the worker runtime’s CPU architecture. GPU sharing requires a Linux worker with a supported GPU runtime.' },
  { title: 'Why is my machine missing from Discover?', description: 'Check Share Compute for worker connectivity, Docker readiness, rentable capacity, and an open booking window. Search results also depend on the renter’s hardware and budget filters.' },
]

const providerSteps = [
  { title: 'Enroll your machine', description: 'In Share Compute, follow the setup instructions for your machine to get its public identity. Paste it into the enrollment form, set an hourly rate, and enroll.' },
  { title: 'Open booking windows', description: 'Set the hours you want to share from your machine’s availability calendar.' },
  { title: 'Check readiness', description: 'Start the worker using your machine’s setup option. In My Machines, check the connection and rentable capacity, then run the container test.' },
]

export function PublicPage({ title, children, narrow = false, hero, onOpenHelp }) {
  return (
    <div className="flex min-h-screen flex-col bg-[#f5f7f3] text-[#122a23]">
      <header className="border-b border-[#dce6de] bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-3 px-4 py-4 sm:px-8">
          <Brand />
          <nav aria-label="Main navigation" className="mobile-public-nav flex w-full flex-wrap items-center gap-x-4 gap-y-2 text-sm font-medium sm:w-auto">
            <PageLink href="/about" aria-current={title === 'About NODEVA' ? 'page' : undefined}>About</PageLink>
            {onOpenHelp
              ? <button type="button" aria-haspopup="dialog" onClick={() => onOpenHelp('how-it-works')}>How it works</button>
              : <PageLink href="/how-it-works" aria-current={title === 'How it works' ? 'page' : undefined}>How it works</PageLink>}
            {onOpenHelp
              ? <button type="button" aria-haspopup="dialog" onClick={() => onOpenHelp('faq')}>FAQ</button>
              : <PageLink href="/faq" aria-current={title === 'Frequently asked questions' ? 'page' : undefined}>FAQ</PageLink>}
            <PageLink href="/discover" className="rounded-lg bg-[#153c32] px-3 py-2 text-white">Discover</PageLink>
          </nav>
        </div>
      </header>
      <main className={`mx-auto w-full min-w-0 flex-1 px-4 py-6 sm:py-14 ${narrow ? 'max-w-lg' : 'max-w-5xl'}`}>
        {hero ?? <h1 className="mb-6 text-4xl font-semibold tracking-tight">{title}</h1>}
        {children}
      </main>
      <PublicFooter onOpenHelp={onOpenHelp} />
    </div>
  )
}

export function FaqPage() {
  return (
    <PublicPage title="Frequently asked questions" hero={
      <section className="workflow-hero discover-hero rounded-3xl px-6 py-10 text-white sm:px-10 sm:py-14">
        <h1 className="max-w-2xl text-4xl font-semibold tracking-tight sm:text-5xl">Frequently asked questions</h1>
        <p className="mt-3 max-w-lg text-[#d1e9de]">Answers about booking compute, running jobs, and sharing your machine.</p>
        <a href="#ask-question" className="mt-5 inline-flex items-center gap-2 rounded-lg bg-[#c7f9db] px-4 py-2 text-sm font-semibold text-[#123b32] hover:bg-white">
          Ask a question <span aria-hidden="true">↓</span>
        </a>
      </section>
    }>
      <div className="mt-7"><FaqContent /></div>
    </PublicPage>
  )
}

export function FaqContent() {
  return (
    <div className="mx-auto max-w-3xl space-y-7">
      <div className="workflow-guide divide-y divide-[#dce6de] overflow-hidden rounded-2xl border border-[#dce6de] bg-white shadow-sm">
        {questions.map(({ title, description }) => (
          <details key={title} className="group">
            <summary className="flex cursor-pointer list-none items-center justify-between gap-4 px-5 py-4 font-semibold transition-colors hover:bg-[#f5f7f3] focus-visible:outline-2 focus-visible:outline-offset-[-3px] focus-visible:outline-emerald-700 group-open:bg-[#edf6ef] motion-reduce:transition-none sm:px-6 [&::-webkit-details-marker]:hidden">
              {title}
              <span aria-hidden="true" className="grid size-7 shrink-0 place-items-center rounded-full bg-[#e5f0e8] text-[#285d4c] transition-transform group-open:rotate-45 motion-reduce:transition-none">+</span>
            </summary>
            <p className="workflow-detail max-w-prose px-5 py-4 text-sm leading-relaxed text-[#466056] sm:px-6">{description}</p>
          </details>
        ))}
      </div>
      <AskQuestion />
    </div>
  )
}

export function HowItWorksPage() {
  return (
    <PublicPage title="How it works" hero={
      <section className="workflow-hero discover-hero relative isolate overflow-hidden rounded-3xl px-6 py-11 text-white sm:px-10 sm:py-16">
        <img src="/nodeva-compute.webp" alt="" width="1120" height="840"
          className="workflow-hero-image absolute inset-y-0 right-0 -z-10 hidden h-full w-3/5 object-cover md:block" />
        <h1 className="text-4xl font-semibold tracking-tight sm:text-6xl">How it works</h1>
        <p className="mt-4 max-w-sm text-base leading-relaxed text-[#d1e9de]">
          Rent CPU or GPU time for a container job, or make your own machine available to renters.
        </p>
        <div className="mt-6 flex flex-wrap gap-3 text-sm font-semibold">
          <a href="#rent-compute" className="rounded-lg bg-[#c7f9db] px-4 py-2.5 text-[#123b32] hover:bg-white">Rent compute <span aria-hidden="true">↓</span></a>
          <a href="#share-compute" className="rounded-lg border border-white/40 bg-[#123b32] px-4 py-2.5 hover:border-white">Share compute <span aria-hidden="true">↓</span></a>
        </div>
      </section>
    }>
      <div className="mt-6"><HowItWorksContent /></div>
      <div className="mt-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#dce6de] bg-white p-5">
        <p className="text-sm text-[#466056]">Questions about accounts, GPU access, or worker setup?</p>
        <PageLink href="/faq" className="text-sm font-semibold text-[#153c32] underline underline-offset-4">Read the FAQ</PageLink>
      </div>
    </PublicPage>
  )
}

export function HowItWorksContent() {
  return (
    <div className="grid gap-5 md:grid-cols-2">
      <Guide id="rent-compute" title="Rent compute" steps={rentalSteps} href="/discover" action="Browse machines" />
      <Guide id="share-compute" title="Share compute" steps={providerSteps} href="/discover?view=share" action="Start sharing" />
    </div>
  )
}

function Guide({ id, title, steps, href, action }) {
  const [selected, setSelected] = useState(0)
  return (
    <section id={id} aria-labelledby={`${id}-title`}
      className="workflow-guide flex scroll-mt-5 flex-col items-start rounded-2xl border border-[#dce6de] bg-white p-5 shadow-sm sm:p-6">
      <h2 id={`${id}-title`} className="text-2xl font-semibold tracking-tight">{title}</h2>
      <ol className="relative my-5 w-full flex-1 space-y-1 before:absolute before:inset-y-5 before:left-6 before:w-px before:bg-[#c6dbcf]">
        {steps.map(({ title: stepTitle, description }, index) => {
          const expanded = index === selected
          const detailId = `${id}-step-${index + 1}`
          return (
            <li key={stepTitle} className="relative">
              <button type="button" aria-expanded={expanded} aria-controls={detailId}
                onClick={() => setSelected(expanded ? null : index)}
                className={`flex w-full items-center gap-3 rounded-xl px-2.5 py-2 text-left font-semibold transition-colors motion-reduce:transition-none ${expanded ? 'bg-[#e9f4ed]' : 'hover:bg-[#f5f7f3]'}`}>
                <span aria-hidden="true" className={`grid size-7 shrink-0 place-items-center rounded-full text-xs ${expanded ? 'bg-[#153c32] text-white' : 'bg-[#eff5f0] text-[#2b6c56]'}`}>{index + 1}</span>
                <span className="flex-1">{stepTitle}</span>
                <span aria-hidden="true" className="text-[#2b6c56]">{expanded ? '−' : '+'}</span>
              </button>
              <div id={detailId} hidden={!expanded}>
                {expanded && <p className="workflow-detail py-2 pl-13 pr-2 text-sm leading-relaxed text-[#466056]">{description}</p>}
              </div>
            </li>
          )
        })}
      </ol>
      <PageLink href={href} className="rounded-lg bg-[#153c32] px-4 py-2.5 text-sm font-semibold text-white hover:bg-[#225849]">
        {action} <span aria-hidden="true">→</span>
      </PageLink>
    </section>
  )
}
