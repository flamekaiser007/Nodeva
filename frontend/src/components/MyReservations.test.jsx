import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { api } from '../api'
import MyReservations from './MyReservations'

vi.mock('../api', () => ({
  api: { myReservations: vi.fn(), getReservation: vi.fn(), getJob: vi.fn(), cancelReservation: vi.fn(), setIdleRelease: vi.fn() },
}))

const running = {
  reservation_id: 'reservation-1',
  gpu_model: 'RTX 4090',
  status: 'running',
  job_status: 'running',
  has_job: true,
  quoted_paise: 4200,
  starts_at: '2035-01-01T12:00:00Z',
  ends_at: '2035-01-01T13:00:00Z',
}

beforeEach(() => {
  vi.resetAllMocks()
  localStorage.clear()
  api.myReservations.mockResolvedValue({ reservations: [running] })
})

afterEach(() => vi.restoreAllMocks())

test('Active shows metered compute and the estimated refund after the NODEVA fee', async () => {
  api.myReservations.mockResolvedValue({ reservations: [{
    ...running, compute_seconds: 125, estimated_refund_paise: 3969, estimated_nodeva_fee_paise: 21,
  }] })
  render(<MyReservations defaultOpen />)
  expect(await screen.findByText('2m 5s')).toBeVisible()
  expect(screen.getByText('Estimated refund if you end now')).toBeVisible()
  expect(screen.getByText('₹39.69')).toBeVisible()
  expect(screen.getByText(/₹0.21 NODEVA fee/)).toBeVisible()
})

test('lets renters opt into idle release and shows released bookings in History', async () => {
  const booking = {
    ...running, status: 'confirmed', job_status: null, has_job: false,
    idle_release_deadline: '2035-01-01T12:10:00Z',
  }
  api.myReservations.mockResolvedValue({ reservations: [booking] })
  api.setIdleRelease.mockImplementation(async () => {
    const result = { idle_release_at: booking.idle_release_deadline }
    api.myReservations.mockResolvedValue({ reservations: [{ ...booking, ...result }] })
    return result
  })
  render(<MyReservations defaultOpen />)
  const option = await screen.findByRole('checkbox', { name: 'Release this booking if idle' })
  expect(option).not.toBeChecked()
  fireEvent.click(option)
  await waitFor(() => expect(option).toBeChecked())
  expect(api.setIdleRelease).toHaveBeenCalledWith(booking.reservation_id, true)
  api.myReservations.mockResolvedValue({ reservations: [
    { ...booking, status: 'cancelled', idle_released_at: booking.idle_release_deadline },
  ] })
  fireEvent.click(await screen.findByRole('button', { name: 'Refresh' }))
  fireEvent.click(screen.getByRole('button', { name: /^History/ }))
  expect(await screen.findByText('Released for inactivity')).toBeInTheDocument()
  expect(screen.queryByRole('checkbox')).toBeNull()
})

test('retirement shows the full refund and distinguishes pending from issued', async () => {
  const stopped = { ...running, status: 'failed_provider', job_status: 'failed_provider',
    listing_retired_at: '2035-01-01T12:15:00Z', quoted_paise: 4300, refund_payment_status: 'captured' }
  api.myReservations.mockResolvedValue({ reservations: [stopped] })
  render(<MyReservations defaultOpen />)
  fireEvent.click(await screen.findByRole('button', { name: /^History/ }))
  expect(await screen.findByText('Listing retired')).toBeVisible()
  expect(screen.getByText('Full refund of ₹43.00 pending.')).toBeVisible()
  api.myReservations.mockResolvedValue({ reservations: [{ ...stopped, refund_payment_status: 'refunded' }] })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Full refund issued for ₹43.00.')).toBeVisible()
  api.myReservations.mockResolvedValue({ reservations: [{ ...stopped, refunded_paise: 2150 }] })
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  expect(await screen.findByText('Refund of ₹21.50 pending.')).toBeVisible()
})

test('a completed job shows the refund for unused time without the final charge', async () => {
  api.myReservations.mockResolvedValue({ reservations: [{ ...running, status: 'completed',
    job_status: 'succeeded', session_ended_at: '2035-01-01T12:30:00Z',
    refunded_paise: 2100, refund_payment_status: 'refunded' }] })
  render(<MyReservations defaultOpen />)
  fireEvent.click(await screen.findByRole('button', { name: /^History/ }))
  expect(await screen.findByText('Refund issued for ₹21.00.')).toBeVisible()
  expect(screen.queryByText(/charged.*for compute time/i)).not.toBeInTheDocument()
  expect(screen.getByText('Scheduled end')).toBeVisible()
  expect(screen.getByText(/Session ended early/)).toBeVisible()
})

test('shows status and actions on the card and expands GPU and job details on demand', async () => {
  api.getReservation.mockResolvedValue({
    ...running, reserved_gpu_model: 'RTX 4090',
    job: { job_id: 'job-1', status: 'running', gpu_attached: true, gpu_peak_memory_mib: 512 },
  })
  render(<MyReservations />)
  expect(screen.queryByRole('heading', { name: 'RTX 4090' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'My Reservations' }))
  expect(await screen.findByRole('heading', { name: 'RTX 4090' })).toBeInTheDocument()
  expect(screen.getByText('In progress')).toBeInTheDocument()
  expect(screen.getByText('Running')).toBeInTheDocument()
  expect(screen.getByText('₹42.00')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'End session' })).toBeEnabled()

  fireEvent.click(screen.getByRole('button', { name: 'View job and GPU details' }))
  expect(await screen.findByText('512 MiB')).toBeInTheDocument()
  expect(screen.getByRole('heading', { name: 'GPU details' })).toBeInTheDocument()
  expect(screen.getByText('job-1')).toBeInTheDocument()
})

test('keeps a verified reservation visible while cancellation is pending', async () => {
  const verified = { ...running, verification_group_id: 'group-1' }
  api.myReservations
    .mockResolvedValueOnce({ reservations: [verified] })
    .mockResolvedValue({ reservations: [{ ...verified, cancel_requested_at: '2035-01-01T12:01:00Z' }] })
  api.cancelReservation.mockResolvedValue({ status: 'cancellation_requested' })
  vi.spyOn(window, 'confirm').mockReturnValue(true)
  render(<MyReservations />)
  fireEvent.click(screen.getByRole('button', { name: 'My Reservations' }))
  fireEvent.click(await screen.findByRole('button', { name: 'Cancel verified jobs' }))
  await waitFor(() => expect(api.cancelReservation).toHaveBeenCalledWith(running.reservation_id))
  expect(await screen.findByText('Cancellation pending')).toBeInTheDocument()
  expect(screen.getByRole('button', { name: 'Cancellation requested' })).toBeDisabled()
  expect(screen.queryByRole('button', { name: 'Hide from this browser' })).toBeNull()
})

test('puts active bookings first and shows logs in history', async () => {
  const completed = { ...running, gpu_model: 'RTX 3090', reservation_id: 'finished', status: 'completed', job_status: 'succeeded' }
  api.myReservations.mockResolvedValue({ reservations: [completed, running] })
  api.getReservation.mockResolvedValue({
    ...completed, job: { job_id: 'done', status: 'succeeded', stdout: 'Render finished', stderr: 'Test warning' },
  })

  render(<MyReservations defaultOpen />)
  expect(await screen.findByRole('heading', { name: 'RTX 4090' })).toBeInTheDocument()
  expect(screen.queryByRole('heading', { name: 'RTX 3090' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: /History 1/ }))
  expect(screen.getByRole('heading', { name: 'RTX 3090' })).toBeInTheDocument()
  expect(screen.queryByRole('button', { name: 'End session' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: 'View job and GPU details' }))
  expect(await screen.findByText('Job logs')).toBeInTheDocument()
  expect(screen.getByText('Render finished')).toBeInTheDocument()
  expect(screen.getByText('Test warning')).toBeInTheDocument()
})

test('a successful job stays in Active and can be followed by another job', async () => {
  const booked = { ...running, status: 'confirmed', job_status: 'succeeded' }
  api.myReservations.mockResolvedValue({ reservations: [booked] })
  const job = { job_id: 'second', status: 'succeeded', stdout: 'second output' }
  const earlier = { ...job, job_id: 'first', stdout: 'first output' }
  api.getReservation.mockResolvedValue({ ...booked, job, jobs: [job, earlier] })
  api.getJob.mockResolvedValue(earlier)
  const openBooking = vi.fn()
  render(<MyReservations defaultOpen onOpenBooking={openBooking} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Run another job' }))
  expect(openBooking).toHaveBeenCalledWith(booked)
  expect(screen.getByRole('button', { name: 'Active 1' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'History 0' })).toBeVisible()
  expect(screen.getByRole('button', { name: 'End session' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: 'View job and GPU details' }))
  expect(await screen.findByText('second output')).toBeInTheDocument()
  fireEvent.change(screen.getByRole('combobox', { name: 'Job' }), { target: { value: 'first' } })
  expect(await screen.findByText('first output')).toBeInTheDocument()
})

test('can reopen a confirmed booking for job setup', async () => {
  const booked = { ...running, status: 'confirmed', job_status: null, has_job: false }
  api.myReservations.mockResolvedValue({ reservations: [booked] })
  const openBooking = vi.fn()
  render(<MyReservations defaultOpen onOpenBooking={openBooking} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Open job setup' }))
  expect(openBooking).toHaveBeenCalledWith(booked)
})
