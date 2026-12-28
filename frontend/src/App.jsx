import { useEffect, useRef, useState } from 'react'
import { api, ApiError } from './api'
import AccountForm from './components/AccountForm'
import SearchForm from './components/SearchForm'
import ResultsList from './components/ResultsList'
import BrowseNodes from './components/BrowseNodes'
import ActiveReservation from './components/ActiveReservation'
import VerifiedPairReservation from './components/VerifiedPairReservation'
import Billing from './components/Billing'
import ProviderDashboard from './components/ProviderDashboard'
import ResetPassword from './components/ResetPassword'
import MyReservations from './components/MyReservations'
import LandingPage from './components/LandingPage'
import AboutPage from './components/AboutPage'
import HelpDialog from './components/HelpDialog'
import SignInDialog, { openSignIn } from './components/SignInDialog'
import SignOutDialog from './components/SignOutDialog'
import Brand, { BrandLogo } from './components/Brand'
import PageLink from './components/PageLink'
import { PageNavigation } from './pageNavigation'
import { FaqPage, HowItWorksPage, PublicPage } from './components/PublicPages'

function bookingConflictMessage(reason) {
  const messages = {
    invalid_window: 'This booking window has expired. Choose a new start and end time.',
    invalid_reservation_window: 'That time window is no longer valid. Choose a future start time and make sure the end is later.',
    window_not_available: 'That time is no longer inside the provider’s availability window.',
    readiness_test_running: 'This worker is finishing a short readiness test. Try again in a moment.',
    slot_taken: 'That time overlaps another booking.',
    slot_conflict: 'That time was booked moments ago.',
    worker_capacity_changed: 'This machine no longer meets your search requirements.',
    worker_capacity_unavailable: 'This worker no longer reports enough container capacity for the booking.',
    node_offline: 'The provider’s worker went offline.',
    node_unresponsive: 'The provider’s worker did not respond in time.',
  }
  return messages[reason] ?? 'That machine is no longer available for this time.'
}

function SignInPage({ session, onAuth }) {
  if (session) {
    return (
      <PublicPage title="Sign in" narrow>
        <p className="text-sm">You’re already signed in.</p>
        <PageLink href="/" className="mt-4 inline-flex rounded-lg bg-[#153c32] px-4 py-2 text-sm font-semibold text-white">Go to homepage</PageLink>
      </PublicPage>
    )
  }
  return (
    <PublicPage title="Sign in" hero={
      <section className="landing-enter grid overflow-hidden rounded-3xl border border-[#dce6de] bg-white shadow-lg shadow-[#14382a]/10 md:grid-cols-[1fr_1.1fr]">
        <aside className="discover-hero relative isolate hidden overflow-hidden bg-[#123b32] p-8 text-white md:flex md:min-h-[28rem] md:flex-col md:justify-end">
          <img src="/nodeva-compute.webp" alt="" width="1120" height="840" className="absolute inset-0 -z-20 h-full w-full object-cover" />
          <div aria-hidden="true" className="absolute inset-0 -z-10 bg-linear-to-t from-[#0b2620] via-[#0b2620]/55 to-transparent" />
          <p className="max-w-xs text-3xl font-semibold tracking-tight">Rent compute. Share spare capacity.</p>
        </aside>
        <div className="mx-auto w-full max-w-lg p-6 sm:p-10">
          <BrandLogo />
          <h1 className="mb-5 mt-3 text-4xl font-semibold tracking-tight">Sign in</h1>
          <AccountForm onAuth={onAuth} />
        </div>
      </section>
    } />
  )
}

function SignOutControl({ openOnLoad, onSignOut }) {
  const dialog = useRef(null)

  useEffect(() => {
    if (openOnLoad && !dialog.current.open) dialog.current.showModal()
  }, [openOnLoad])

  return (
    <>
      <button type="button" aria-haspopup="dialog" onClick={() => dialog.current.showModal()}
        className="shrink-0 rounded-lg border border-[#dbe5df] px-3 py-2 font-semibold text-[#123b32] hover:bg-[#eef4ee]">Sign out</button>
      <SignOutDialog dialogRef={dialog} onSignOut={onSignOut} />
    </>
  )
}

export default function App() {
  const [route, setRoute] = useState(() => window.location.pathname + window.location.search)
  const { pathname, search } = new URL(route, window.location.origin)
  const [session, setSession] = useState(undefined)
  useEffect(() => {
    function restoreRoute() {
      setRoute(window.location.pathname + window.location.search)
    }
    window.addEventListener('popstate', restoreRoute)
    return () => window.removeEventListener('popstate', restoreRoute)
  }, [])

  function navigate(path, { replace = false } = {}) {
    if (path === route && !window.location.hash) return
    if (replace) window.history.replaceState(null, '', path)
    else window.history.pushState(null, '', path)
    setRoute(path)
    window.scrollTo(0, 0)
  }

  function signIn(user) {
    if (pathname === '/sign-in' && new URLSearchParams(search).get('next') === 'admin') {
      window.location.replace('/admin/')
      return
    }
    setSession(user)
    navigate('/', { replace: true })
  }

  async function signOut() {
    try {
      await api.logout()
    } catch (error) {
      if (!(error instanceof ApiError && error.status === 401)) throw new Error('Could not sign out. Please try again.')
    }
    setSession(null)
    navigate('/', { replace: true })
  }

  useEffect(() => {
    try { localStorage.removeItem('nodeva_session') } catch { /* browser storage unavailable */ }
    const controller = new AbortController()
    api.session({ signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setSession(result?.user ?? null) },
      () => { if (!controller.signal.aborted) setSession(null) },
    )
    return () => controller.abort()
  }, [])

  if (session === undefined && !['/', '/about', '/faq', '/how-it-works', '/reset-password'].includes(pathname)) {
    return <PageNavigation.Provider value={navigate}>
      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-8">
        <Brand />
        <p role="status" className="mt-4 text-sm text-[#466056]">Connecting to NODEVA. The server may take a moment to start.</p>
      </main>
    </PageNavigation.Provider>
  }
  const requestedView = new URLSearchParams(search).get('view')
  const shareRequested = requestedView === 'share'
  let page
  if (pathname === '/') page = <LandingPage signedIn={Boolean(session)} sessionLoading={session === undefined} onAuth={signIn} onSignOut={signOut} />
  else if (pathname === '/about') page = <AboutPage />
  else if (pathname === '/faq') page = <FaqPage />
  else if (pathname === '/how-it-works') page = <HowItWorksPage />
  else if (pathname === '/sign-in' || (pathname === '/discover' && shareRequested && !session)) {
    page = <SignInPage session={session} onAuth={signIn} />
  } else if (pathname === '/reset-password') {
    page = (
      <div className="min-h-screen bg-neutral-100 p-4">
        <ResetPassword token={new URLSearchParams(search).get('token')}
          onDone={() => navigate('/discover', { replace: true })} />
      </div>
    )
  } else {
    page = <Marketplace key={route} session={session} setSession={setSession} onAuth={signIn} onSignOut={signOut}
      requestedView={requestedView} showSignOut={pathname === '/sign-out'} />
  }
  return <PageNavigation.Provider value={navigate}>{page}</PageNavigation.Provider>
}

function Marketplace({ showSignOut, requestedView, session, setSession, onAuth, onSignOut }) {
  const [page, setPage] = useState(() => session && ['share', 'bill'].includes(requestedView) ? requestedView : 'discover')
  const [discoverView, setDiscoverView] = useState('browse')
  const [lastQuery, setLastQuery] = useState(null)
  const [searchResponse, setSearchResponse] = useState(null)
  const results = searchResponse?.results ?? null
  const [searching, setSearching] = useState(false)
  const [reservingId, setReservingId] = useState(null)
  const [activeBookings, setActiveBookings] = useState([])
  // A candidate awaiting a verification partner pick (docs/security-model.md's
  // Direction 2) -- set while ResultsList is in "choose a second node"
  // mode, null the rest of the time. Once a partner is picked, this
  // resolves into `verifiedPair` below rather than `reservation`, since a
  // verified booking is genuinely two reservations, not one.
  const [verifyPrimary, setVerifyPrimary] = useState(null)
  const [error, setError] = useState(null)
  const signInDialog = useRef(null)
  const helpDialog = useRef(null)
  const [help, setHelp] = useState(null)

  function openHelp(topic) {
    setHelp(topic)
    helpDialog.current.showModal()
  }

  function clearSession() {
    setSession(null)
    setPage('discover')
    setActiveBookings([])
    setVerifyPrimary(null)
  }

  async function handleSearch(req) {
    setDiscoverView('matches')
    setSearching(true); setError(null); setSearchResponse(null)
    setLastQuery(req)
    setVerifyPrimary(null) // a fresh search invalidates whatever candidate was mid-pick
    try {
      setSearchResponse(await api.search(req))
    } catch (e) {
      setError(e instanceof ApiError && e.status === 400 && e.body?.error === 'invalid_search_window'
        ? 'Choose a start time in the future and an end time later than the start.'
        : e.message)
    } finally {
      setSearching(false)
    }
  }

  async function handleReserve(candidate) {
    return reserveWindow(candidate.node.id, lastQuery.starts_at, lastQuery.ends_at, candidate.node, lastQuery)
  }

  // Shared by the search results (which book the window the user searched
  // for) and the browse catalogue (which books one of the node's own
  // advertised availability windows) -- the session/401/409 handling below
  // is identical for both and worth having in exactly one place.
  async function reserveWindow(nodeId, startsAt, endsAt, node = {}, requirements) {
    if (!session) { setError('Sign in to reserve a machine.'); return false }
    if (startsAt <= Date.now() || endsAt <= startsAt) {
      setSearchResponse(null)
      setError(bookingConflictMessage('invalid_reservation_window'))
      return false
    }
    setReservingId(nodeId); setError(null)
    try {
      const r = await api.reserve(nodeId, startsAt, endsAt, requirements)
      setActiveBookings((current) => [{ id: r.reservation_id, reservation: {
        ...r, node_id: nodeId, node_model: node.gpu_model ?? 'CPU-only node',
        gpu_available: node.gpu_available === true,
        starts_at: startsAt, ends_at: endsAt,
      } }, ...current])
      setPage('compute')
      return true
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        // The token expired or was never valid for this request -- send the
        // user back to sign-in rather than showing a cryptic error over a
        // search form they can't act on anyway.
        clearSession()
        setError('Your session expired. Please sign in again.')
      } else if (e instanceof ApiError && [409, 504].includes(e.status)) {
        // Search results can go stale after display. Refresh in place and
        // preserve a clear explanation of why this reservation failed.
        if (discoverView === 'matches' && requirements && lastQuery?.starts_at > Date.now()) {
          try {
            setSearchResponse(await api.search(lastQuery))
          } catch { setSearchResponse(null) }
        } else if (discoverView === 'matches' && requirements) {
          setSearchResponse(null)
        }
        setError(`${bookingConflictMessage(e.body?.error)} Choose another open window or search again.`)
      } else if (e instanceof ApiError && e.status === 400 && e.body?.error === 'invalid_reservation_window') {
        setSearchResponse(null)
        setError(bookingConflictMessage(e.body.error))
      } else {
        setError(e instanceof ApiError && [400, 409].includes(e.status)
          ? bookingConflictMessage(e.body?.error)
          : e.message)
      }
      return false
    } finally {
      setReservingId(null)
    }
  }

  // Enters "pick a verification partner" mode -- ResultsList itself
  // decides how that's presented, this just records which candidate needs
  // one. Nothing is reserved yet: a hold ticking down while the user is
  // still choosing a partner would waste it for no reason.
  function handleStartVerification(candidate) {
    setError(null)
    setVerifyPrimary(candidate)
  }

  function handleCancelVerification() {
    setVerifyPrimary(null)
  }

  // Books BOTH nodes for the same window once a partner is chosen --
  // verify_against_reservation_id (used once the job is submitted, see
  // VerifiedPairReservation) requires two reservations that already exist,
  // not one reservation plus a promise to add a second later.
  async function handlePickPartner(partnerCandidate) {
    if (!session) { setError('Sign in to reserve machines.'); return }
    const primaryCandidate = verifyPrimary
    setError(null)
    try {
      setReservingId(primaryCandidate.node.id)
      const resA = await api.reserve(primaryCandidate.node.id, lastQuery.starts_at, lastQuery.ends_at, lastQuery)
      setReservingId(partnerCandidate.node.id)
      const resB = await api.reserve(partnerCandidate.node.id, lastQuery.starts_at, lastQuery.ends_at, lastQuery)
      setActiveBookings((current) => [{ id: resA.reservation_id, pair: {
        a: { ...resA, node_id: primaryCandidate.node.id, node_model: primaryCandidate.node.gpu_model,
          starts_at: lastQuery.starts_at, ends_at: lastQuery.ends_at,
          gpu_available: primaryCandidate.node.gpu_available === true },
        b: { ...resB, node_id: partnerCandidate.node.id, node_model: partnerCandidate.node.gpu_model,
          starts_at: lastQuery.starts_at, ends_at: lastQuery.ends_at,
          gpu_available: partnerCandidate.node.gpu_available === true },
      } }, ...current])
      setVerifyPrimary(null)
      setPage('compute')
    } catch (e) {
      // If the primary reservation succeeded but the partner failed, the
      // primary is left as an orphaned 'held' row -- there is no
      // client-facing release endpoint for an unconfirmed hold, so it
      // simply expires on its own via the node's hold TTL, the same as any
      // other abandoned held reservation in this app.
      if (e instanceof ApiError && e.status === 401) {
        clearSession()
        setError('Your session expired. Please sign in again.')
      } else if (e instanceof ApiError && [400, 409].includes(e.status)) {
        if (lastQuery?.starts_at > Date.now()) {
          try {
            const fresh = await api.search(lastQuery)
            setSearchResponse(fresh)
          } catch { setSearchResponse(null) }
        } else {
          setSearchResponse(null)
        }
        setVerifyPrimary(null)
        setError(`${bookingConflictMessage(e.body?.error)} Choose a new window. Any unconfirmed hold will expire automatically.`)
      } else {
        setError(e.message)
      }
    } finally {
      setReservingId(null)
    }
  }

  async function openBooking(booking) {
    setError(null)
    try {
      const details = await api.getReservation(booking.reservation_id)
      if (!['held', 'confirmed'].includes(details.status)) {
        setError('This booking has changed. Refresh My Reservations to see its current status.')
        return
      }
      setActiveBookings((current) => current.some(({ id }) => id === booking.reservation_id)
        ? current
        : [{
            id: booking.reservation_id,
            reservation: {
              ...booking, ...details,
              node_model: (details.reserved_gpu_model === undefined
                ? booking.gpu_model : details.reserved_gpu_model) ?? 'CPU-only node',
              gpu_available: details.reserved_gpu_model === undefined
                ? Boolean(booking.gpu_model) : Boolean(details.reserved_gpu_model),
            },
          }, ...current])
    } catch (failure) {
      setError(failure.message)
    }
  }

  function navigate(next) {
    setError(null)
    setPage(next)
  }

  return (
    <div className="marketplace min-h-screen bg-[#f3f6f2] text-[#142b24]">
      <header className="border-b border-[#dbe5df] bg-white">
        <div className="mx-auto grid max-w-7xl grid-cols-[auto_minmax(0,1fr)] items-center gap-x-4 gap-y-3 px-4 py-4 sm:px-8 lg:grid-cols-[1fr_auto_1fr]">
          <Brand />
          <nav aria-label="Main navigation" className="marketplace-tabs col-span-2 row-start-2 flex w-full max-w-full gap-1 rounded-xl bg-[#eef4ee] p-1 sm:w-fit lg:col-auto lg:row-auto">
            <NavButton active={page === 'discover'} onClick={() => navigate('discover')}>Discover</NavButton>
            {session && <>
              <NavButton active={page === 'compute'} onClick={() => navigate('compute')}>My Compute</NavButton>
              <NavButton active={page === 'share'} onClick={() => navigate('share')}>Share Compute</NavButton>
              <NavButton active={page === 'bill'} onClick={() => navigate('bill')}>Bill</NavButton>
            </>}
          </nav>
          <div className="marketplace-actions col-start-2 row-start-1 flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-1 text-sm lg:col-auto lg:row-auto">
            <button type="button" aria-haspopup="dialog" onClick={() => openHelp('how-it-works')}
              className="font-medium text-[#123b32] hover:underline">How it works</button>
            <button type="button" aria-haspopup="dialog" onClick={() => openHelp('faq')}
              className="font-medium text-[#123b32] hover:underline">FAQ</button>
            {session
              ? <><span className="hidden truncate text-[#466056] xl:block">{session.display_name ?? session.email}</span>
                  <SignOutControl openOnLoad={showSignOut} onSignOut={onSignOut} /></>
              : <button type="button" aria-haspopup="dialog" onClick={() => openSignIn(signInDialog.current)}
                  className="shrink-0 rounded-lg bg-[#153c32] px-3 py-2 font-semibold text-white hover:bg-[#225849] sm:px-4">Sign in</button>}
          </div>
        </div>
      </header>

      <main className={`mx-auto space-y-6 px-4 py-6 sm:px-8 sm:py-9 ${page === 'discover' ? 'max-w-7xl' : 'max-w-6xl'}`}>
        {error && <div role="alert" className="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>}

        {session && page === 'compute' && (
          <WorkspaceHero title="My Compute" description="Manage bookings, track jobs, and review GPU usage.">
            <button type="button" onClick={() => navigate('discover')} className="workspace-hero-action">
              Find a machine <span aria-hidden="true">→</span>
            </button>
          </WorkspaceHero>
        )}

        {session && activeBookings.length > 0 && (
          <div hidden={page !== 'compute'} className="space-y-5">
            {activeBookings.map(({ id, pair, reservation }) => {
              const close = () => setActiveBookings((current) => current.filter((booking) => booking.id !== id))
              return pair
                ? <VerifiedPairReservation key={id} pair={pair} onSettled={close} />
                : <ActiveReservation key={id} reservation={reservation} onSettled={close} />
            })}
          </div>
        )}

        {page === 'bill' && session && (
          <>
            <WorkspaceHero title="Bill" description="Track what you earned by sharing compute and what you got back as a renter." animate={false} />
            <Billing />
          </>
        )}
        {page === 'share' && session ? (
          <>
            <WorkspaceHero title="Share Compute" description="Manage your machines, booking windows, and earnings." animate={false} />
            <ProviderDashboard />
          </>
        ) : page === 'compute' && session ? (
          <>
            <MyReservations key={activeBookings[0]?.id ?? 'history'} defaultOpen
              onBrowse={() => navigate('discover')} onOpenBooking={openBooking}
              openBookingIds={activeBookings.flatMap(({ id, pair }) => pair ? [id, pair.b.reservation_id] : [id])} />
          </>
        ) : null}
        <div hidden={page !== 'discover'} className="space-y-6">
          <section className="discover-banner workflow-hero relative isolate grid overflow-hidden rounded-[1.75rem] border border-[#315649] text-white shadow-lg shadow-[#123b32]/10 sm:grid-cols-[1.2fr_1fr]">
            <div className="relative z-10 px-6 py-8 sm:px-8 lg:px-11 lg:py-11">
              <h1 className="text-4xl leading-[1.03] font-semibold tracking-[-0.055em] lg:text-6xl">
                Find compute <span className="block text-[#a8ebc5]">for your workload.</span>
              </h1>
              <p className="mt-4 max-w-md text-sm leading-relaxed text-[#d1e9de] sm:text-base">Browse CPU and GPU machines or search for a match by workload, budget, and booking window.</p>
              <a href="#compute-search" className="workspace-hero-action mt-5">Set search filters <span aria-hidden="true">↓</span></a>
            </div>
            <div className="discover-banner-art relative min-h-40 overflow-hidden" aria-hidden="true">
              <img src="/nodeva-compute-modules.webp" alt="" width="1586" height="992"
                className="absolute inset-0 h-full w-full object-cover object-[center_52%]" />
            </div>
          </section>
          <div className="grid items-start gap-5 lg:grid-cols-[350px_minmax(0,1fr)] lg:gap-7">
            <SearchForm onSearch={handleSearch} busy={searching} discovery />
            {page === 'discover' && <section aria-label="Machine listings" className="min-w-0 space-y-4">
              {(searchResponse || discoverView === 'matches') && <div className="flex w-fit flex-wrap items-center gap-1 rounded-xl border border-[#dbe5df] bg-white p-1 shadow-sm">
                <NavButton active={discoverView === 'browse'} onClick={() => setDiscoverView('browse')}>Browse machines</NavButton>
                <NavButton active={discoverView === 'matches'} onClick={() => setDiscoverView('matches')}>Search results{results && ` (${results.length})`}</NavButton>
              </div>}
              {discoverView === 'browse' ? (
                <BrowseNodes onReserve={(node, window) => reserveWindow(node.id, window.start, window.end, node)}
                  reservingId={reservingId} />
              ) : searching ? (
                <p role="status" className="rounded-xl border border-neutral-200 bg-white p-6 text-sm text-neutral-600">Finding matching machines…</p>
              ) : (
                <ResultsList
                  results={results} onReserve={handleReserve} reservingId={reservingId}
                  nextSlot={searchResponse?.next_slot}
                  onReserveNextSlot={(slot) => reserveWindow(slot.node.id, slot.starts_at, slot.ends_at, slot.node, lastQuery)}
                  verifyPrimary={verifyPrimary}
                  onStartVerification={handleStartVerification}
                  onPickPartner={handlePickPartner}
                  onCancelVerification={handleCancelVerification}
                />
              )}
            </section>}
          </div>
        </div>
      </main>
      {!session && <SignInDialog dialogRef={signInDialog} onAuth={onAuth} />}
      <HelpDialog dialogRef={helpDialog} help={help} />
    </div>
  )
}

function WorkspaceHero({ title, description, children, animate = true }) {
  return (
    <section className={`workspace-hero ${animate ? 'workflow-hero' : ''} relative isolate flex flex-wrap items-end justify-between gap-5 overflow-hidden rounded-[1.4rem] border border-[#315649] px-5 py-7 text-white sm:px-9 sm:py-10`}>
      <div className="max-w-xl">
        <h1 className="text-3xl font-semibold leading-tight tracking-[-0.045em] sm:text-5xl">{title}</h1>
        <p className="mt-2 max-w-md text-sm leading-relaxed text-[#d1e9de] sm:text-base">{description}</p>
      </div>
      {children}
    </section>
  )
}

function NavButton({ active, onClick, children }) {
  return (
    <button type="button" onClick={onClick} aria-current={active ? 'page' : undefined}
      className={`rounded-lg px-3 py-2 text-sm font-medium transition-colors ${
        active ? 'bg-[#123b32] text-white' : 'text-neutral-700 hover:bg-[#e2ebe5]'
      }`}>
      {children}
    </button>
  )
}
