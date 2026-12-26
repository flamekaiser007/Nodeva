import { test, expect, vi, beforeEach } from 'vitest'
import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

vi.mock('../api', () => ({
  api: { listNodes: vi.fn() },
}))

import { api } from '../api'
import BrowseNodes from './BrowseNodes'

const HOUR = 3_600_000

function node(overrides = {}) {
  const start = new Date(2030, 0, 1, 9).getTime()
  return {
    id: 'node-1', gpu_model: 'RTX 4090', gpu_vram_mb: 24576, cpu_cores: 16,
    ram_mb: 32768, price_paise_hr: 4300, reliability: 0.95, rep_jobs_total: 20,
    availability: [{ start, end: start + 2 * HOUR }],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  api.listNodes.mockResolvedValue({ nodes: [] })
})

test('loads the catalogue on mount without the user having to search first', async () => {
  // The whole point of this view: /search requires requirements and a time
  // window up front, which a new user does not yet have.
  api.listNodes.mockResolvedValue({ nodes: [node()] })
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
  expect(api.listNodes).toHaveBeenCalledTimes(1)
})

test('shows each machine\'s real specs and hourly price', async () => {
  api.listNodes.mockResolvedValue({ nodes: [node()] })
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  expect(await screen.findByText(/24 GB VRAM · 16 cores · 32 GB RAM/)).toBeInTheDocument()
  expect(screen.getByText('₹43.00/hr')).toBeInTheDocument()
})

test('shows when each machine is actually available, not just that it exists', async () => {
  // A listing with no bookable window was the exact thing that made search
  // return "no provider matches" for a node the provider could see online.
  api.listNodes.mockResolvedValue({ nodes: [node()] })
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  // A concrete window with a readable duration, not just "this node exists".
  expect(await screen.findByText(/→/)).toBeInTheDocument()
  expect(screen.getByText(/\(2h\)/)).toBeInTheDocument()
})

test('renting a window passes that exact node and window up', async () => {
  const onReserve = vi.fn()
  const n = node()
  api.listNodes.mockResolvedValue({ nodes: [n] })
  render(<BrowseNodes onReserve={onReserve} reservingId={null} />)

  await userEvent.click(await screen.findByRole('button', { name: /rent this window/i }))

  expect(onReserve).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'node-1' }),
    n.availability[0],
  )
})

test('a machine with several windows offers each one separately', async () => {
  const start = new Date(2030, 0, 1, 9).getTime()
  api.listNodes.mockResolvedValue({
    nodes: [node({
      availability: [
        { start, end: start + HOUR },
        { start: start + 5 * HOUR, end: start + 8 * HOUR },
      ],
    })],
  })
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  expect(await screen.findAllByRole('button', { name: /rent this window/i })).toHaveLength(2)
})

test('bookings run for 24 hours from the first available time and stop at the provider’s end time', async () => {
  const start = new Date(2026, 11, 25, 10, 1).getTime()
  const dayTwo = new Date(2026, 11, 26, 10, 1).getTime()
  const dayThree = new Date(2026, 11, 27, 10, 1).getTime()
  const end = new Date(2026, 11, 28, 10, 0).getTime()
  const n = node({ availability: [{ start, end }] })
  const onReserve = vi.fn()
  api.listNodes.mockResolvedValue({ nodes: [n] })
  render(<BrowseNodes onReserve={onReserve} reservingId={null} />)
  const buttons = await screen.findAllByRole('button', { name: /rent this window/i })
  expect(buttons).toHaveLength(3)
  expect(screen.getAllByText('(24h)')).toHaveLength(2)
  expect(screen.getByText('(23h 59 min)')).toBeVisible()
  for (const button of buttons) await userEvent.click(button)
  expect(onReserve.mock.calls.map(([, slot]) => slot)).toEqual([
    { start, end: dayTwo },
    { start: dayTwo, end: dayThree },
    { start: dayThree, end },
  ])
})

test('keeps the exact earliest start and the provider’s daily start', async () => {
  const dayAnchor = new Date(2030, 0, 1, 19, 44).getTime()
  const start = new Date(2030, 0, 1, 19, 58, 42).getTime()
  const end = dayAnchor + 48 * HOUR
  const onReserve = vi.fn()
  api.listNodes.mockResolvedValue({ nodes: [node({ availability: [{ start, end, dayAnchor }] })] })
  render(<BrowseNodes onReserve={onReserve} reservingId={null} />)
  const [first, second] = await screen.findAllByLabelText(/start time for/i)
  expect(new Date(first.value).getTime()).toBe(start)
  expect(second).toHaveValue('2030-01-02T19:44')
  expect(screen.getByText('(23h 46 min)')).toBeVisible()
  await userEvent.click(screen.getAllByRole('button', { name: /rent this window/i })[0])
  expect(onReserve.mock.calls[0][1]).toEqual({
    start: new Date(2030, 0, 1, 19, 58, 42).getTime(), end: dayAnchor + 24 * HOUR,
  })
})

test('renters can book fewer GPU hours on one day and keep the other day intact', async () => {
  const start = new Date(2030, 0, 1, 10, 1).getTime()
  const nextDay = start + 24 * HOUR
  const end = nextDay + 2 * HOUR + 30 * 60_000
  const onReserve = vi.fn()
  api.listNodes.mockResolvedValue({ nodes: [node({ availability: [{ start, end }] })] })
  render(<BrowseNodes onReserve={onReserve} reservingId={null} />)
  const [first, second] = await screen.findAllByRole('combobox', { name: /duration for/i })
  await userEvent.selectOptions(first, '3')
  expect(screen.getByText('Estimated total ₹129.00')).toBeVisible()
  const toggle = screen.getByText('Availability & booking')
  const panel = toggle.closest('details')
  await userEvent.click(toggle)
  expect(panel.open).toBe(false)
  expect(screen.getByText('₹43.00/hr')).toBeVisible()
  await userEvent.click(toggle)
  expect(panel.open).toBe(true)
  expect(first).toHaveValue('3')
  expect(second).toHaveValue('0')
  expect(Array.from(second.options, option => option.value)).toEqual(['0', '1', '2'])
  const buttons = screen.getAllByRole('button', { name: /rent this window/i })
  await userEvent.click(buttons[0])
  await userEvent.click(buttons[1])
  expect(onReserve.mock.calls.map(([, slot]) => slot)).toEqual([
    { start, end: start + 3 * HOUR },
    { start: nextDay, end },
  ])
})

test('a custom start can cross midnight but the booking must fit inside its window', async () => {
  const start = new Date(2030, 0, 1, 15, 7).getTime()
  const onReserve = vi.fn()
  api.listNodes.mockResolvedValue({ nodes: [node({ availability: [{ start, end: start + 24 * HOUR }] })] })
  render(<BrowseNodes onReserve={onReserve} reservingId={null} />)
  const input = await screen.findByLabelText(/start time for/i)
  const button = screen.getByRole('button', { name: /rent this window/i })
  await userEvent.selectOptions(screen.getByRole('combobox', { name: /duration for/i }), '3')
  fireEvent.change(input, { target: { value: '2030-01-02T14:00' } })
  expect(button).toBeDisabled()
  fireEvent.change(input, { target: { value: '2030-01-01T14:00' } })
  expect(button).toBeDisabled()
  fireEvent.change(input, { target: { value: '2030-01-01T23:30' } })
  expect(screen.getByText('Estimated total ₹129.00')).toBeVisible()
  await userEvent.click(button)
  expect(onReserve).toHaveBeenCalledWith(expect.objectContaining({ id: 'node-1' }), {
    start: new Date(2030, 0, 1, 23, 30).getTime(),
    end: new Date(2030, 0, 2, 2, 30).getTime(),
  })
})

test('a shorter window covered by another does not add a duplicate option', async () => {
  const start = new Date(2030, 0, 1, 18, 55).getTime()
  const n = node({ availability: [
    { start, end: start + 300_000 },
    { start, end: start + 420_000 },
  ] })
  api.listNodes.mockResolvedValue({ nodes: [n] })
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)
  expect(await screen.findAllByRole('button', { name: /rent this window/i })).toHaveLength(1)
  expect(screen.getByText('(7 min)')).toBeVisible()
})

test('the empty state explains WHY nothing is listed', async () => {
  // "None" alone sent providers hunting for a bug. The two real causes are
  // not running the worker, and not having set an availability window.
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  expect(await screen.findByText(/no machines are available/i)).toBeInTheDocument()
  expect(screen.getByText(/running the worker/i)).toBeInTheDocument()
  expect(screen.getByText(/availability window/i)).toBeInTheDocument()
})

test('a node with no verified track record says so rather than looking proven', async () => {
  api.listNodes.mockResolvedValue({ nodes: [node({ rep_jobs_total: 0, reliability: 0.8 })] })
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  expect(await screen.findByText(/no track record yet/i)).toBeInTheDocument()
})

test('a failed load is reported and retryable, not a blank page', async () => {
  api.listNodes.mockRejectedValueOnce(new Error('network down'))
  render(<BrowseNodes onReserve={() => {}} reservingId={null} />)

  expect(await screen.findByText(/could not load the catalogue/i)).toBeInTheDocument()

  api.listNodes.mockResolvedValue({ nodes: [node()] })
  await userEvent.click(screen.getByRole('button', { name: /retry/i }))
  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
})

test('the reserving node\'s button is disabled while its booking is in flight', async () => {
  api.listNodes.mockResolvedValue({ nodes: [node()] })
  render(<BrowseNodes onReserve={() => {}} reservingId="node-1" />)

  expect(await screen.findByRole('button', { name: /reserving/i })).toBeDisabled()
})
