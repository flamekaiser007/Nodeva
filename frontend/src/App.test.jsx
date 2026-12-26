import { fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from './api'
import App from './App'

vi.mock('./api', async (importOriginal) => {
  const original = await importOriginal()
  return {
    ...original,
    api: {
      ...original.api,
      listNodes: vi.fn().mockResolvedValue({ nodes: [] }),
      login: vi.fn(),
      logout: vi.fn(),
      session: vi.fn(),
      getReservation: vi.fn(),
      billing: vi.fn(),
      myReservations: vi.fn().mockResolvedValue({ reservations: [] }),
      providerDashboard: vi.fn().mockResolvedValue({
        nodes: [], disputes: [],
        reputation: { jobs_total: 0, reliability: null },
        earnings: { today_paise: 0, week_paise: 0, month_paise: 0, available_paise: 0 },
      }),
      search: vi.fn().mockResolvedValue({ results: [], next_slot: null }),
    },
  }
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.spyOn(window, 'scrollTo').mockImplementation(() => {})
  api.session.mockResolvedValue(null)
  window.history.replaceState(null, '', '/discover')
})

afterEach(() => {
  localStorage.clear()
  vi.restoreAllMocks()
  window.history.replaceState(null, '', '/')
})

test('home introduces NODEVA and Start now links to the marketplace', async () => {
  window.history.replaceState(null, '', '/')
  render(<App />)
  expect(await screen.findByRole('heading', { name: /Rent compute.*Share spare capacity/i })).toBeInTheDocument()
  const start = await screen.findByRole('link', { name: 'Start now' })
  expect(start).toHaveAttribute('href', '/discover')
  expect(api.listNodes).not.toHaveBeenCalled()

  fireEvent.click(start)
  expect(await screen.findByRole('heading', { name: /Available machines/ })).toBeInTheDocument()
  expect(window.location.pathname).toBe('/discover')
  expect(api.session).toHaveBeenCalledTimes(1)
})

test('the homepage and About render while the backend session is still loading', () => {
  api.session.mockReturnValue(new Promise(() => {}))
  window.history.replaceState(null, '', '/')
  render(<App />)

  expect(screen.getByRole('link', { name: 'Start now' })).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Connecting…' })[0]).toBeDisabled()
  const nav = within(screen.getByRole('navigation', { name: 'Homepage' }))
  fireEvent.click(nav.getByRole('link', { name: 'About' }))
  expect(screen.getByRole('heading', { name: 'About NODEVA', level: 1 })).toBeInTheDocument()
})

test('public page links keep one document and respond to browser history', async () => {
  window.history.replaceState(null, '', '/')
  render(<App />)
  const nav = within(await screen.findByRole('navigation', { name: 'Homepage' }))
  fireEvent.click(nav.getByRole('link', { name: 'About' }))
  expect(screen.getByRole('heading', { name: 'About NODEVA', level: 1 })).toBeInTheDocument()
  expect(window.location.pathname).toBe('/about')
  window.history.back()
  expect(await screen.findByRole('heading', { name: /Rent compute.*Share spare capacity/i })).toBeInTheDocument()
  window.history.forward()
  expect(await screen.findByRole('heading', { name: 'About NODEVA', level: 1 })).toBeInTheDocument()
  expect(api.session).toHaveBeenCalledTimes(1)
})

test('Discover combines browse and search, while My Compute has its own page', async () => {
  api.session.mockResolvedValue({ user: { display_name: 'Test Renter', email: 'renter@example.test' } })
  render(<App />)
  expect(await screen.findByRole('heading', { name: 'Available machines (0)' })).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'AI inference' }))
  fireEvent.click(screen.getByRole('button', { name: 'Find Compute' }))
  expect(await screen.findByText(/No provider currently matches/)).toBeInTheDocument()
  expect(api.search).toHaveBeenCalledWith(expect.objectContaining({ min_vram_mb: 8192 }))
  fireEvent.click(screen.getByRole('button', { name: 'Browse machines' }))
  expect(await screen.findByRole('heading', { name: 'Available machines (0)' })).toBeInTheDocument()

  fireEvent.click(await screen.findByRole('button', { name: 'My Compute' }))
  expect(await screen.findByText(/No active reservations/)).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'Find Compute' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'Discover' }))
  expect(screen.getByRole('button', { name: 'AI inference' })).toHaveAttribute('aria-pressed', 'true')
})

test('opens job setup from a previously confirmed reservation', async () => {
  api.session.mockResolvedValue({ user: { display_name: 'Test Renter', email: 'renter@example.test' } })
  const booking = { reservation_id: 'saved-booking', status: 'confirmed', quoted_paise: 4200, has_job: false }
  api.myReservations.mockResolvedValue({ reservations: [booking] })
  api.getReservation.mockResolvedValue({ ...booking, reserved_gpu_model: null, job: null })
  render(<App />)
  fireEvent.click(await screen.findByRole('button', { name: 'My Compute' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Open job setup' }))
  expect(await screen.findByRole('button', { name: 'Submit Job' })).toBeInTheDocument()
  expect(api.getReservation).toHaveBeenCalledWith('saved-booking')
})

test('both landing-page sign-in buttons open the same login form', async () => {
  window.history.replaceState(null, '', '/')
  const { container } = render(<App />)
  await screen.findAllByRole('button', { name: 'Sign in' })
  const dialog = container.querySelector('dialog[aria-labelledby="sign-in-title"]')
  dialog.showModal = vi.fn(() => { dialog.open = true })
  const buttons = screen.getAllByRole('button', { name: 'Sign in' })
  expect(buttons).toHaveLength(2)
  buttons.forEach((button) => fireEvent.click(button))
  expect(dialog.showModal).toHaveBeenCalledTimes(2)
  expect(screen.getByRole('dialog', { name: 'Sign in' })).toBeInTheDocument()
  expect(await screen.findByRole('form', { name: 'Account access' })).toBeInTheDocument()
  expect(screen.getByRole('textbox', { name: 'Email' })).toHaveFocus()
  expect(window.location.pathname).toBe('/')
})

test('landing sign-in and sign-out update the homepage session without reloading', async () => {
  window.history.replaceState(null, '', '/')
  api.login.mockResolvedValue({ user: { display_name: 'Test Renter' } })
  api.logout.mockResolvedValue(undefined)
  const { container } = render(<App />)
  const [trigger] = await screen.findAllByRole('button', { name: 'Sign in' })
  const signInDialog = container.querySelector('dialog[aria-labelledby="sign-in-title"]')
  signInDialog.showModal = () => { signInDialog.open = true }
  fireEvent.click(trigger)
  const form = screen.getByRole('form', { name: 'Account access' })
  fireEvent.change(within(form).getByLabelText('Email'), { target: { value: 'renter@example.test' } })
  fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'test-password' } })
  fireEvent.submit(form)

  const [signOut] = await screen.findAllByRole('button', { name: 'Sign out' })
  expect(window.location.pathname).toBe('/')
  expect(screen.queryByRole('dialog', { name: 'Sign in' })).toBeNull()
  const signOutDialog = container.querySelector('dialog[aria-labelledby="sign-out-title"]')
  signOutDialog.showModal = () => { signOutDialog.open = true }
  fireEvent.click(signOut)
  fireEvent.click(within(screen.getByRole('dialog', { name: 'Sign out of NODEVA?' })).getByRole('button', { name: 'Sign out' }))

  expect(await screen.findAllByRole('button', { name: 'Sign in' })).toHaveLength(2)
  expect(window.location.pathname).toBe('/')
  expect(api.logout).toHaveBeenCalledTimes(1)
  expect(api.session).toHaveBeenCalledTimes(1)
})

test('marketplace sign-in opens in place and goes to the homepage after login', async () => {
  api.login.mockResolvedValue({ user: { display_name: 'Test Renter' } })
  const { container } = render(<App />)
  await screen.findAllByRole('button', { name: 'Sign in' })
  const dialog = container.querySelector('dialog[aria-labelledby="sign-in-title"]')
  dialog.showModal = () => { dialog.open = true }
  dialog.close = () => { dialog.open = false }
  fireEvent.click(screen.getByRole('button', { name: 'AI inference' }))
  fireEvent.click(screen.getByRole('button', { name: 'Sign in' }))
  expect(window.location.pathname).toBe('/discover')
  const popup = within(screen.getByRole('dialog', { name: 'Sign in' }))
  fireEvent.change(popup.getByLabelText('Email'), { target: { value: 'renter@example.test' } })
  fireEvent.change(popup.getByLabelText('Password'), { target: { value: 'test-password' } })
  fireEvent.submit(popup.getByRole('form', { name: 'Account access' }))
  expect(await screen.findByRole('link', { name: 'Start now' })).toBeInTheDocument()
  expect(screen.getAllByRole('button', { name: 'Sign out' })).toHaveLength(2)
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(window.location.pathname).toBe('/')
})

test.each([
  ['How it works', 'How it works', 'Enroll your machine'],
  ['FAQ', 'Frequently asked questions', 'How do I book compute and start my first job?'],
])('marketplace opens %s in a pop-up', async (label, title, detail) => {
  const { container } = render(<App />)
  await screen.findByRole('button', { name: label })
  const dialog = container.querySelector('dialog[aria-labelledby="help-dialog-title"]')
  dialog.showModal = () => { dialog.open = true }
  fireEvent.click(screen.getByRole('button', { name: label }))
  expect(within(screen.getByRole('dialog', { name: title })).getByText(detail)).toBeInTheDocument()
  expect(window.location.pathname).toBe('/discover')
  expect(await screen.findByRole('heading', { name: 'Available machines (0)' })).toBeInTheDocument()
})

test('the landing page shows sign out for a signed-in user', async () => {
  window.history.replaceState(null, '', '/')
  api.session.mockResolvedValue({ user: {} })
  const { container } = render(<App />)
  await screen.findAllByRole('button', { name: 'Sign out' })
  const dialog = container.querySelector('dialog[aria-labelledby="sign-out-title"]')
  dialog.showModal = () => { dialog.open = true }
  expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull()
  const signOutButtons = screen.getAllByRole('button', { name: 'Sign out' })
  expect(signOutButtons).toHaveLength(2)
  fireEvent.click(signOutButtons[0])
  expect(screen.getByRole('dialog', { name: 'Sign out of NODEVA?' })).toBeInTheDocument()
})

test.each([
  ['/', 'Share compute'],
  ['/', 'For providers', 'Homepage'],
  ['/', 'For providers', 'Footer'],
  ['/how-it-works', 'Start sharing'],
])('%s links %s to the provider dashboard (%s)', async (path, label, navigation) => {
  api.session.mockResolvedValue({ user: { display_name: 'Test Provider' } })
  window.history.replaceState(null, '', path)
  render(<App />)
  const scope = navigation ? within(await screen.findByRole('navigation', { name: navigation })) : screen
  const shareLink = await scope.findByRole('link', { name: label, exact: true })
  expect(shareLink).toHaveAttribute('href', '/discover?view=share')

  fireEvent.click(shareLink)
  expect(await screen.findByRole('heading', { name: 'Share Compute' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'Sign in' })).toBeNull()
  expect(await screen.findByRole('heading', { name: 'My Machines' })).toBeInTheDocument()
})

test.each(['/sign-in', '/discover?view=share'])('sign-in from %s goes to the homepage', async (path) => {
  window.history.replaceState(null, '', path)
  api.login.mockResolvedValue({ user: { display_name: 'Test Provider' } })
  render(<App />)
  const form = await screen.findByRole('form', { name: 'Account access' })
  fireEvent.change(within(form).getByLabelText('Email'), { target: { value: 'provider@example.test' } })
  fireEvent.change(within(form).getByLabelText('Password'), { target: { value: 'test-password' } })
  fireEvent.submit(form)
  expect(await screen.findByRole('link', { name: 'Start now' })).toBeInTheDocument()
  expect(window.location.pathname + window.location.search).toBe('/')
  expect(api.providerDashboard).not.toHaveBeenCalled()
})

test.each([
  ['Main navigation', 'How it works', 'How it works', 'Enroll your machine'],
  ['Main navigation', 'FAQ', 'Frequently asked questions', 'How do I book compute and start my first job?'],
  ['Footer', 'How it works', 'How it works', 'Enroll your machine'],
  ['Footer', 'FAQ', 'Frequently asked questions', 'How do I book compute and start my first job?'],
  [null, 'Read the FAQ', 'Frequently asked questions', 'How do I book compute and start my first job?'],
])('About opens %s %s in a pop-up', (navigation, label, title, detail) => {
  window.history.replaceState(null, '', '/about')
  const { container } = render(<App />)
  const dialog = container.querySelector('dialog[aria-labelledby="help-dialog-title"]')
  dialog.showModal = () => { dialog.open = true }
  const scope = navigation ? within(screen.getByRole('navigation', { name: navigation })) : screen
  fireEvent.click(scope.getByRole('button', { name: label }))
  expect(within(screen.getByRole('dialog', { name: title })).getByText(detail)).toBeInTheDocument()
  expect(window.location.pathname).toBe('/about')
})

test.each([
  ['/about', 'About NODEVA', 'Why we built NODEVA'],
  ['/faq', 'Frequently asked questions', 'How do I book compute and start my first job?'],
  ['/how-it-works', 'How it works', 'Enroll your machine'],
])('renders the dedicated %s page', (path, title, detail) => {
  window.history.replaceState(null, '', path)
  render(<App />)
  expect(screen.getByRole('heading', { name: title, level: 1 })).toBeInTheDocument()
  expect(screen.getByText(detail, { exact: true })).toBeInTheDocument()
  expect(api.listNodes).not.toHaveBeenCalled()
})

test('the marketplace opens a sign-out confirmation without leaving the page', async () => {
  api.session.mockResolvedValue({ user: { display_name: 'Test Renter', email: 'renter@example.test' } })
  const { container } = render(<App />)
  await screen.findByRole('button', { name: 'Sign out' })
  const dialog = container.querySelector('dialog')
  dialog.showModal = () => { dialog.open = true }
  const trigger = screen.getByRole('button', { name: 'Sign out' })
  expect(screen.queryByRole('dialog')).toBeNull()
  fireEvent.click(trigger)
  const confirmation = within(screen.getByRole('dialog', { name: 'Sign out of NODEVA?' }))
  expect(confirmation.getByRole('button', { name: 'Cancel' })).toBeInTheDocument()
  expect(confirmation.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
  expect(localStorage.getItem('nodeva_session')).toBeNull()
  expect(window.location.pathname).toBe('/discover')
  expect(await screen.findByRole('heading', { name: 'Available machines (0)' })).toBeInTheDocument()
})

test('the renter and provider walkthroughs expand independently', () => {
  window.history.replaceState(null, '', '/how-it-works')
  render(<App />)
  const first = screen.getByRole('button', { name: 'Find a machine' })
  const booking = screen.getByRole('button', { name: 'Reserve a window' })
  const provider = screen.getByRole('button', { name: 'Enroll your machine' })
  expect(first).toHaveAttribute('aria-expanded', 'true')
  fireEvent.click(booking)
  expect(first).toHaveAttribute('aria-expanded', 'false')
  expect(booking).toHaveAttribute('aria-expanded', 'true')
  expect(provider).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText(/review the quoted total/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Run and monitor jobs' }))
  expect(screen.getByText(/use more of the same booking/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'End the session' }))
  expect(screen.getByText(/check compute time used and the estimated refund/i)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: 'Check your refund in Bill' }))
  expect(screen.getByText(/Bill → Renter refunds/)).toBeVisible()
  expect(provider).toHaveAttribute('aria-expanded', 'true')
})

test('Bill shows provider credits and renter refunds in their respective histories', async () => {
  api.session.mockResolvedValue({ user: { display_name: 'Test account' } })
  const booking = { id: 'entry', recorded_at: '2026-12-25T18:00:00Z', payment_source: 'none' }
  api.billing.mockImplementation(async (kind) => ({
    rows: [kind === 'earnings'
      ? { ...booking, amount_paise: 5151 }
      : { ...booking, amount_paise: 8224430, status: 'ledger_credit' }],
    has_more: false,
  }))
  render(<App />)

  const nav = await screen.findByRole('navigation', { name: 'Main navigation' })
  const bill = await within(nav).findByRole('button', { name: 'Bill' })
  fireEvent.click(bill)
  expect(bill).toHaveAttribute('aria-current', 'page')
  const payments = within(screen.getByRole('region', { name: 'Provider payments' }))
  const refunds = within(screen.getByRole('region', { name: 'Renter refunds' }))
  expect(await payments.findByText('₹51.51')).toBeInTheDocument()
  expect(await refunds.findByText('₹82,244.30')).toBeInTheDocument()
  expect(refunds.getByText('Ledger credit')).toBeInTheDocument()
  expect(refunds.getByText('NODEVA test ledger')).toBeInTheDocument()

  fireEvent.click(payments.getByRole('button', { name: 'Minimize provider payments' }))
  expect(payments.getByRole('button', { name: 'Expand provider payments' })).toHaveAttribute('aria-expanded', 'false')
  expect(payments.getByText('₹51.51')).not.toBeVisible()
  expect(refunds.getByText('₹82,244.30')).toBeVisible()

  fireEvent.click(refunds.getByRole('button', { name: 'Minimize renter refunds' }))
  expect(refunds.getByText('₹82,244.30')).not.toBeVisible()
  fireEvent.click(payments.getByRole('button', { name: 'Expand provider payments' }))
  expect(payments.getByText('₹51.51')).toBeVisible()
  expect(refunds.getByText('₹82,244.30')).not.toBeVisible()
  fireEvent.click(refunds.getByRole('button', { name: 'Expand renter refunds' }))
  expect(refunds.getByText('₹82,244.30')).toBeVisible()
})
