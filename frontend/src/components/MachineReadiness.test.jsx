import { fireEvent, render, screen } from '@testing-library/react'
import { expect, test, vi } from 'vitest'
import { api } from '../api'
import MachineReadiness from './MachineReadiness'

vi.mock('../api', () => ({ api: { runReadinessTest: vi.fn() } }))

test('starts a readiness test and displays the worker result and bookable resources', async () => {
  api.runReadinessTest.mockResolvedValue({ request_id: 'test-1' })
  const node = {
    node_id: 'node-1', online: true, has_open_window: false,
    heartbeat: { docker_reachable: true },
    rentable: { cpu_cores: 4, ram_mb: 7168, gpu_model: 'RTX 4090', gpu_vram_mb: 20480, gpu_available: true },
  }
  const { rerender } = render(<MachineReadiness node={node} />)
  expect(screen.getByText('Connected')).toBeInTheDocument()
  expect(screen.getByText('Reachable')).toBeInTheDocument()
  expect(screen.getByText('4 CPU cores · 7 GB RAM')).toBeInTheDocument()
  expect(screen.getByText('RTX 4090 · 20 GB VRAM')).toBeInTheDocument()
  expect(screen.getByText('No open booking window.')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Run container test' }))
  expect(api.runReadinessTest).toHaveBeenCalledWith('node-1')
  rerender(<MachineReadiness node={{ ...node, heartbeat: {
    ...node.heartbeat, readiness_test: { request_id: 'test-1', status: 'passed' },
  } }} />)
  expect(await screen.findByText('Passed')).toBeInTheDocument()
})
