import { useRef, useState } from 'react'
import HelpDialog from './HelpDialog'
import PageLink from './PageLink'
import { PublicPage } from './PublicPages'

const jobSteps = [
  { title: 'Find a fit', description: 'Discover compares your CPU, RAM, GPU memory, budget, and booking window with the capacity that providers make available.' },
  { title: 'Reserve a window', description: 'Review the quoted total and reserve a machine for the time you need. If there’s no match, Discover can suggest the next time that fits.' },
  { title: 'Run on the provider’s machine', description: 'The NODEVA worker runs your container on the reserved machine. My Compute shows job status, logs, and GPU attachment when the worker reports it.' },
]

export default function AboutPage() {
  const [help, setHelp] = useState(null)
  const helpDialog = useRef(null)

  function openHelp(topic) {
    setHelp(topic)
    helpDialog.current.showModal()
  }

  return (
    <PublicPage title="About NODEVA" onOpenHelp={openHelp} hero={
      <section className="discover-banner workflow-hero isolate grid overflow-hidden rounded-[1.75rem] border border-[#315649] text-white shadow-lg shadow-[#123b32]/10 sm:grid-cols-[1.15fr_1fr]">
        <div className="px-6 py-9 sm:px-9 sm:py-12">
          <h1 className="landing-enter text-4xl font-semibold tracking-tight sm:text-5xl">About NODEVA</h1>
          <p className="landing-enter mt-4 max-w-lg text-base leading-relaxed text-[#d1e9de] [--landing-delay:90ms] sm:text-lg">
            NODEVA connects people who need CPU or GPU time with independent providers who have spare capacity.
          </p>
          <PageLink href="/discover" className="workspace-hero-action landing-action landing-enter mt-6 [--landing-delay:160ms]">Explore the marketplace <span className="landing-arrow" aria-hidden="true">→</span></PageLink>
        </div>
        <div className="about-banner-art discover-banner-art relative min-h-44 overflow-hidden" aria-hidden="true">
          <img src="/nodeva-compute-modules.webp" alt="" width="1586" height="992"
            className="absolute inset-0 h-full w-full object-cover" />
        </div>
      </section>
    }>
      <section aria-labelledby="about-purpose" className="landing-enter my-4 grid gap-3 rounded-3xl border border-[#dce6de] bg-white p-6 sm:grid-cols-2 sm:gap-8 sm:p-8">
        <h2 id="about-purpose" className="text-2xl font-semibold tracking-tight sm:text-3xl">Why we built NODEVA</h2>
        <p className="text-sm leading-relaxed text-[#466056] sm:text-base">
          Rendering, video encoding, and AI inference can need more compute than you have on hand. NODEVA lets you book time on someone else’s idle machine while the provider chooses when to make it available.
        </p>
      </section>

      <div className="grid gap-4 sm:grid-cols-2">
        <section aria-labelledby="about-renters" className="landing-card landing-enter flex flex-col items-start rounded-3xl border border-[#dce6de] bg-white p-6 shadow-sm sm:p-8">
          <h2 id="about-renters" className="text-2xl font-semibold tracking-tight">Rent compute</h2>
          <p className="mb-5 mt-3 text-sm leading-relaxed text-[#466056]">
            Find a machine that fits your workload and budget. Reserve a time, submit a container job, and follow its progress in My Compute.
          </p>
          <PageLink href="/discover" className="landing-action mt-auto inline-flex items-center gap-2 font-semibold text-[#245943] hover:underline">Browse machines <span className="landing-arrow" aria-hidden="true">→</span></PageLink>
        </section>
        <section aria-labelledby="about-providers" className="landing-card landing-enter flex flex-col items-start rounded-3xl border border-[#cbded1] bg-[#e7f2e9] p-6 shadow-sm [--landing-delay:90ms] sm:p-8">
          <h2 id="about-providers" className="text-2xl font-semibold tracking-tight">Share spare capacity</h2>
          <p className="mb-5 mt-3 text-sm leading-relaxed text-[#466056]">
            Enroll a machine, set an hourly rate, and open booking windows. Use Share Compute to check worker readiness and manage availability.
          </p>
          <PageLink href="/discover?view=share" className="landing-action mt-auto inline-flex items-center gap-2 font-semibold text-[#245943] hover:underline">For providers <span className="landing-arrow" aria-hidden="true">→</span></PageLink>
        </section>
      </div>

      <section aria-labelledby="about-job" className="about-section-enter mt-10 rounded-[1.75rem] border border-[#315649] bg-[#123b32] p-6 text-white sm:mt-14 sm:p-9">
        <h2 id="about-job" className="text-3xl font-semibold tracking-tight">What happens when you run a job</h2>
        <ol className="mt-6 grid gap-3 md:grid-cols-3">
          {jobSteps.map(({ title, description }, index) => (
            <li key={title} className="rounded-2xl border border-emerald-100/15 bg-white/5 p-5">
              <span className="mb-3 grid size-8 place-items-center rounded-full bg-[#c7f9db] text-sm font-semibold text-[#123b32]" aria-hidden="true">{index + 1}</span>
              <h3 className="font-semibold">{title}</h3>
              <p className="mt-2 text-sm leading-relaxed text-[#d1e9de]">{description}</p>
            </li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="about-controls" className="about-section-enter mt-10 grid gap-6 rounded-3xl border border-[#dce6de] bg-white p-6 sm:mt-8 sm:grid-cols-[1fr_1.4fr] sm:p-9">
        <div>
          <h2 id="about-controls" className="text-2xl font-semibold tracking-tight">What you can check</h2>
          <button type="button" aria-haspopup="dialog" onClick={() => openHelp('faq')} className="mt-3 inline-block text-sm font-semibold text-[#245943] underline underline-offset-4">Read the FAQ</button>
        </div>
        <dl className="space-y-4 text-sm leading-relaxed">
          <div>
            <dt className="font-semibold">On your reservation</dt>
            <dd className="mt-1 text-[#466056]">See the reserved GPU and whether the worker confirms it was attached to your job. Supported runtimes can also report sampled peak GPU memory.</dd>
          </div>
          <div>
            <dt className="font-semibold">On a machine you share</dt>
            <dd className="mt-1 text-[#466056]">Check the worker connection and rentable capacity, and run a small container job to verify that the runtime is ready.</dd>
          </div>
        </dl>
      </section>
      <HelpDialog dialogRef={helpDialog} help={help} />
    </PublicPage>
  )
}
