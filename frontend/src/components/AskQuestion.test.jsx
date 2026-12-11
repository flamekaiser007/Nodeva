import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { api } from '../api'
import AskQuestion from './AskQuestion'

vi.mock('../api', () => ({ api: { sendQuestion: vi.fn() } }))

test('submits a question and confirms delivery only after the API succeeds', async () => {
  api.sendQuestion.mockResolvedValue({ sent: true })
  render(<AskQuestion />)
  fireEvent.change(screen.getByLabelText('Your email'), { target: { value: 'renter@example.test' } })
  fireEvent.change(screen.getByLabelText('Your question'), { target: { value: 'How do I book a CPU worker?' } })
  fireEvent.click(screen.getByRole('button', { name: 'Send question' }))
  expect(await screen.findByRole('status')).toHaveTextContent('Your question was sent.')
  expect(api.sendQuestion).toHaveBeenCalledWith('renter@example.test', 'How do I book a CPU worker?')
})
