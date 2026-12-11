import { render, screen } from '@testing-library/react'
import { expect, test } from 'vitest'
import JobGpuDetails from './JobGpuDetails'

test('job peak and machine-wide readings are shown separately', () => {
  render(<JobGpuDetails reservedGpu="RTX 4090" job={{
    status: 'running', gpu_requested: true, gpu_attached: true, gpu_model: 'RTX 4090',
    gpu_peak_memory_mib: 512, gpu_telemetry: { utilization_pct: 91 }, gpu_telemetry_age_ms: 300,
  }} />)
  expect(screen.getByText('RTX 4090')).toBeInTheDocument()
  expect(screen.getByText('Attached (RTX 4090)')).toBeInTheDocument()
  expect(screen.getByText('512 MiB')).toBeInTheDocument()
  expect(screen.getByText('Machine-wide GPU readings')).toBeInTheDocument()
})

test('an unsupported finished job shows missing peak data as unavailable', () => {
  render(<JobGpuDetails reservedGpu="Radeon" job={{ status: 'succeeded', gpu_attached: true }} />)
  expect(screen.getByText('Unavailable')).toBeInTheDocument()
  expect(screen.queryByText('0 MiB')).toBeNull()
})
