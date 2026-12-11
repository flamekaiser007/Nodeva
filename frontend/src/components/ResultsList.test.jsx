import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import ResultsList from './ResultsList'

test('offers and reserves the suggested window when the requested window has no matches', () => {
  const onReserveNextSlot = vi.fn()
  const slot = {
    node: { id: 'n1', gpu_model: 'RTX 4090', cpu_cores: 8, ram_mb: 16384, gpu_vram_mb: 16384 },
    starts_at: Date.UTC(2035, 0, 1, 12), ends_at: Date.UTC(2035, 0, 1, 13), quoted_paise: 4000,
  }
  render(<ResultsList results={[]} nextSlot={slot} onReserveNextSlot={onReserveNextSlot} />)
  expect(screen.getByRole('heading', { name: 'Next bookable time' })).toBeInTheDocument()
  expect(screen.getByText('Estimated total ₹40.00')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Reserve this time' }))
  expect(onReserveNextSlot).toHaveBeenCalledWith(slot)
})
