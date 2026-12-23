import { test, expect, vi } from 'vitest'
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import ProviderDashboard from './ProviderDashboard'

vi.mock('../api', () => ({
  api: {
    providerDashboard: vi.fn(),
    becomeProvider: vi.fn(),
    enrollNode: vi.fn(),
    retireNode: vi.fn(),
    addAvailability: vi.fn(),
  },
  // Not part of `api` -- the printed run command needs the backend's real
  // WebSocket address, and a whole-module mock that omits it renders
  // undefined() and blows up the component.
  workerWsUrl: () => 'wss://backend.example.com/worker',
}))
import { api } from '../api'

function dashboardWithNoNodes() {
  return {
    reputation: { jobs_total: 0, reliability: null },
    earnings: { today_paise: 0, week_paise: 0, month_paise: 0, available_paise: 0 },
    nodes: [],
    disputes: [],
  }
}

// Regression test for a real bug: the enroll-a-node form used to default
// GPU model/VRAM/cores/RAM/price to plausible-looking real values ('RTX
// 4090', 24, 16, 32, 43) instead of empty fields with a placeholder --
// meaning a provider could click "Enroll this machine" without typing
// anything and register a node with fabricated specs. That's exactly the
// declared-vs-actual mismatch api/server.js's checkHardwareMismatch exists
// to catch, except the form itself was inviting it rather than provider
// dishonesty causing it.
test('the enroll form starts empty, not pre-filled with plausible example values', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)

  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  expect(screen.getByLabelText(/GPU model/)).toHaveValue('')
  expect(screen.getByLabelText(/VRAM/)).toHaveValue(null) // number input, empty
  expect(screen.getByLabelText('CPU cores')).toHaveValue(null)
  expect(screen.getByLabelText('RAM (GB)')).toHaveValue(null)
  expect(screen.getByLabelText('Price (₹/hr)')).toHaveValue(null)
})

test('submitting without filling in the numeric fields is blocked, not silently sent with garbage', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), {
    target: { value: 'a'.repeat(64) },
  })
  fireEvent.click(screen.getByRole('button', { name: /enroll this machine/i }))

  // The browser's native `required` validation blocks the submit -- api.enrollNode
  // must never be called with the fields left empty.
  await new Promise((r) => setTimeout(r, 50))
  expect(api.enrollNode).not.toHaveBeenCalled()
})

test('a fully filled-in form submits the exact typed values, correctly converted to the API shape', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  api.enrollNode.mockResolvedValue({ node_id: 'new-node' })
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: 'b'.repeat(64) } })
  fireEvent.change(screen.getByLabelText(/GPU model/), { target: { value: 'RTX 3080' } })
  fireEvent.change(screen.getByLabelText(/VRAM/), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('CPU cores'), { target: { value: '8' } })
  fireEvent.change(screen.getByLabelText('RAM (GB)'), { target: { value: '16' } })
  fireEvent.change(screen.getByLabelText('Price (₹/hr)'), { target: { value: '25.5' } })
  fireEvent.click(screen.getByRole('button', { name: /enroll this machine/i }))

  await waitFor(() => expect(api.enrollNode).toHaveBeenCalledTimes(1))
  expect(api.enrollNode).toHaveBeenCalledWith({
    public_key_hex: 'b'.repeat(64),
    gpu_model: 'RTX 3080',
    gpu_vram_mb: 10 * 1024,
    cpu_cores: 8,
    ram_mb: 16 * 1024,
    price_paise_hr: 2550,
  })
})

// --- availability window folded into enrollment itself ------------------
// Regression coverage: a node with zero node_availability rows never
// appears in search no matter what else matches. Availability used to be
// a separate step a provider had to remember to do afterward (the node
// card's own AvailabilityForm); it's now part of enrollment itself so a
// node is actually bookable the moment it's created, not silently inert
// until someone notices.

test('enrolling a node also sets its availability window with the SAME node_id enrollNode returned', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  api.enrollNode.mockResolvedValue({ node_id: 'brand-new-node' })
  api.addAvailability.mockResolvedValue({})
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: 'f'.repeat(64) } })
  fireEvent.change(screen.getByLabelText(/GPU model/), { target: { value: 'RTX 3080' } })
  fireEvent.change(screen.getByLabelText(/VRAM/), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('CPU cores'), { target: { value: '8' } })
  fireEvent.change(screen.getByLabelText('RAM (GB)'), { target: { value: '16' } })
  fireEvent.change(screen.getByLabelText('Price (₹/hr)'), { target: { value: '25' } })
  fireEvent.click(screen.getByRole('button', { name: /enroll this machine/i }))

  await waitFor(() => expect(api.addAvailability).toHaveBeenCalledTimes(1))
  const [nodeId, start, end] = api.addAvailability.mock.calls[0]
  expect(nodeId).toBe('brand-new-node')
  expect(new Date(end).getTime()).toBeGreaterThan(new Date(start).getTime())
})

test('a sensible default availability window is pre-filled -- not left empty or a plausible fake value', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  const availabilityStart = screen.getByLabelText('Start')
  const now = Date.now()
  const startMs = new Date(availabilityStart.value).getTime()
  // Defaults to "starting in about an hour" -- close to now, not some far
  // future placeholder a provider would have to remember to fix.
  expect(startMs).toBeGreaterThan(now)
  expect(startMs).toBeLessThan(now + 2 * 60 * 60 * 1000)
})

test('enrollment succeeds even if setting availability afterward fails -- the node is not silently lost', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  api.enrollNode.mockResolvedValue({ node_id: 'partial-node' })
  api.addAvailability.mockRejectedValue(new Error('window_end must be after window_start'))
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: 'g'.repeat(64) } })
  fireEvent.change(screen.getByLabelText(/GPU model/), { target: { value: 'RTX 3080' } })
  fireEvent.change(screen.getByLabelText(/VRAM/), { target: { value: '10' } })
  fireEvent.change(screen.getByLabelText('CPU cores'), { target: { value: '8' } })
  fireEvent.change(screen.getByLabelText('RAM (GB)'), { target: { value: '16' } })
  fireEvent.change(screen.getByLabelText('Price (₹/hr)'), { target: { value: '25' } })
  fireEvent.click(screen.getByRole('button', { name: /enroll this machine/i }))

  // The real, already-created node is surfaced honestly -- not reported
  // as if enrollment itself failed -- and the form stays open (rather
  // than being force-closed, which would destroy this exact message
  // before anyone could read it).
  expect(await screen.findByText(/node enrolled, but setting its availability failed/i)).toBeInTheDocument()
  expect(screen.getByRole('button', { name: /enroll this machine/i })).toBeInTheDocument()
})

// Regression coverage for the follow-up gap: pasting a bare hex string
// used to be the ONLY thing this field accepted, leaving GPU
// model/VRAM/cores/RAM to be typed in by hand and guessed. The CLI
// snippet now prints a JSON blob (worker/nodeva_worker/hardware.py's
// describe_this_machine) instead of a bare hex string; pasting the WHOLE
// blob should auto-fill everything it detected.
test('pasting the JSON blob from the CLI snippet auto-fills the detected fields', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  const blob = JSON.stringify({
    public_key_hex: 'c'.repeat(64),
    gpu_model: 'NVIDIA GeForce RTX 4090',
    gpu_vram_gb: 24,
    cpu_cores: 16,
    ram_gb: 32,
  })
  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: blob } })

  // The field itself collapses down to just the extracted public key --
  // that's what actually gets submitted, not the raw JSON text.
  expect(screen.getByRole('textbox', { name: 'Public identity' })).toHaveValue('c'.repeat(64))
  expect(screen.getByLabelText(/GPU model/)).toHaveValue('NVIDIA GeForce RTX 4090')
  expect(screen.getByLabelText(/VRAM/)).toHaveValue(24)
  expect(screen.getByLabelText('CPU cores')).toHaveValue(16)
  expect(screen.getByLabelText('RAM (GB)')).toHaveValue(32)
  expect(screen.getByText(/detected from your machine/i)).toBeInTheDocument()
})

test('pasting a JSON blob for a CPU-only node (null GPU fields) clears and disables GPU fields', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  const blob = JSON.stringify({
    public_key_hex: 'd'.repeat(64),
    gpu_model: null, gpu_vram_gb: null, // NoGpu, per hardware.py's honest-unknown posture
    cpu_cores: 8, ram_gb: 16,
  })
  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: blob } })

  expect(screen.getByLabelText(/GPU model/)).toBeDisabled()
  expect(screen.getByLabelText(/GPU model/)).toHaveValue('') // still empty -- nothing to auto-fill, not a fabricated value
  expect(screen.getByLabelText(/VRAM/)).toHaveValue(null)
  expect(screen.getByLabelText('CPU cores')).toHaveValue(8)
  expect(screen.getByLabelText('RAM (GB)')).toHaveValue(16)
})

test('pasting a bare hex string (not JSON) still works exactly as before', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: 'e'.repeat(64) } })

  expect(screen.getByRole('textbox', { name: 'Public identity' })).toHaveValue('e'.repeat(64))
  expect(screen.getByLabelText(/GPU model/)).toHaveValue('') // nothing to auto-fill from a bare string
  expect(screen.queryByText(/detected from your machine/i)).not.toBeInTheDocument()
})

// --- removing a machine -------------------------------------------------

function dashboardWithOneNode(overrides = {}) {
  return {
    reputation: { jobs_total: 0, reliability: null },
    earnings: { today_paise: 0, week_paise: 0, month_paise: 0, available_paise: 0 },
    disputes: [],
    nodes: [{
      node_id: 'node-1', gpu_model: 'RTX 4090', gpu_vram_mb: 24576, cpu_cores: 16,
      ram_mb: 32768, price_paise_hr: 4300, status: 'online', online: true,
      heartbeat: null, hardware_mismatch: null, ...overrides,
    }],
  }
}

test('clicking Remove asks for confirmation, then calls retireNode and refreshes the dashboard', async () => {
  api.providerDashboard
    .mockResolvedValueOnce(dashboardWithOneNode())
    .mockResolvedValueOnce(dashboardWithNoNodes()) // the refresh after a successful retire
  api.retireNode.mockResolvedValue({ ok: true })
  vi.spyOn(window, 'confirm').mockReturnValue(true)

  render(<ProviderDashboard />)
  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /retire listing/i }))

  expect(window.confirm).toHaveBeenCalledTimes(1)
  await waitFor(() => expect(api.retireNode).toHaveBeenCalledWith('node-1'))
  // The onRetired callback re-fetches the dashboard, which now has no nodes.
  await waitFor(() => expect(screen.queryByText('RTX 4090')).not.toBeInTheDocument())
})

test('declining the confirmation does not call retireNode', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode())
  vi.spyOn(window, 'confirm').mockReturnValue(false)

  render(<ProviderDashboard />)
  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /retire listing/i }))

  expect(api.retireNode).not.toHaveBeenCalled()
  expect(screen.getByText('RTX 4090')).toBeInTheDocument() // still there
})

test('a refused retire (409, e.g. a live reservation) shows the real error, not a silent failure', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode())
  api.retireNode.mockRejectedValue(Object.assign(new Error('node has a live reservation; wait for it to settle first'), { status: 409 }))
  vi.spyOn(window, 'confirm').mockReturnValue(true)

  render(<ProviderDashboard />)
  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()

  fireEvent.click(screen.getByRole('button', { name: /retire listing/i }))

  expect(await screen.findByText(/live reservation/i)).toBeInTheDocument()
  expect(screen.getByText('RTX 4090')).toBeInTheDocument() // the node is still listed -- nothing was removed
})

// --- no-GPU-detected messaging ------------------------------------------
// Regression coverage: hardware.py's describe_this_machine() correctly
// reports gpu_model: null on a CPU-only machine (or a Mac/AMD card
// nvidia-smi can't see) -- a real user's own Apple Silicon MacBook Air hit
// this and had no idea why GPU model stayed blank, then submitted VRAM: 0
// and got a raw "internal_error" back (fixed server-side too; see
// dashboard.test.js's gpu_vram_mb validation tests).

test('pasting a blob with gpu_model: null shows a clear explanation, not a silent blank', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  const blob = JSON.stringify({
    public_key_hex: 'f'.repeat(64),
    gpu_model: null, gpu_vram_gb: null, cpu_cores: 8, ram_gb: 8,
  })
  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: blob } })

  expect(screen.getByText(/no supported gpu runtime was detected/i)).toBeInTheDocument()
})

test('the VRAM/CPU/RAM/price fields reject 0 client-side (min=1), so a CPU-only paste cannot be submitted with a fabricated 0', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  expect(screen.getByLabelText(/VRAM/)).toHaveAttribute('min', String(1 / 1024))
  expect(screen.getByLabelText('CPU cores')).toHaveAttribute('min', '1')
  expect(screen.getByLabelText('RAM (GB)')).toHaveAttribute('min', String(1 / 1024))
  expect(screen.getByLabelText('Price (₹/hr)')).toHaveAttribute('min', '1')
})

test('a bare hex paste (no JSON) does not show the no-GPU warning -- nothing was actually detected either way', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))

  fireEvent.change(screen.getByRole('textbox', { name: 'Public identity' }), { target: { value: 'a'.repeat(64) } })

  expect(screen.queryByText(/no supported gpu runtime was detected/i)).not.toBeInTheDocument()
})

// --- surfacing node_id + the run command for an offline node -----------
// Regression coverage for a real gap: node_id was used internally (React
// key, the retire API call) but never shown anywhere, even though it's a
// required argument to actually run the worker (`nodeva-worker`). A
// provider who enrolled a node had no way to discover the one thing they
// needed to bring it online.

test('an offline node shows its node_id and the exact run command', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode({ online: false, status: 'enrolling' }))
  render(<ProviderDashboard />)

  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
  expect(screen.getByText(/--node-id node-1/)).toBeInTheDocument()
  expect(screen.getByText(/^nodeva-worker /)).toBeInTheDocument()
  expect(screen.getByText(/--price-paise-hr 4300/)).toBeInTheDocument()
})

test('an online node does not show the offline run-command hint', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode({
    online: true, heartbeat: { gpu: null, live_reservations: 0 },
  }))
  render(<ProviderDashboard />)

  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
  expect(screen.queryByText(/--price-paise-hr/)).not.toBeInTheDocument()
})

test('an offline node with a STALE heartbeat from before it disconnected still shows the run command, not the CPU-only text', async () => {
  // Real, live-caught bug: the backend keeps a node's last heartbeat in
  // memory forever (api/server.js's `heartbeats` map is never cleared on
  // disconnect), so a node that had ever reported in before going offline
  // still arrives here with a non-null `heartbeat`, even though `online`
  // is false. The branch order used to check `heartbeat` before `online`,
  // so this exact node fell into the CPU-only branch forever instead of
  // ever showing the run command.
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode({
    online: false, heartbeat: { gpu: null, live_reservations: 0 },
  }))
  render(<ProviderDashboard />)

  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
  expect(screen.getByText(/^nodeva-worker /)).toBeInTheDocument()
  expect(screen.queryByText(/CPU-only node/)).not.toBeInTheDocument()
})

// --- availability window form -------------------------------------------
// Regression coverage for a real, significant gap: api.addAvailability
// existed in api.js but nothing in the UI ever called it. A node with zero
// node_availability rows can never appear in search results
// (searchCandidates joins against it), no matter how well it otherwise
// matches -- there was simply no way for a provider to make a node
// bookable through the app at all.

test('every node card shows an availability form, and submitting it calls addAvailability', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode())
  api.addAvailability.mockResolvedValue({})
  render(<ProviderDashboard />)

  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /open availability calendar/i }))
  fireEvent.click(screen.getByRole('button', { name: /add window/i }))

  await waitFor(() => expect(api.addAvailability).toHaveBeenCalledTimes(1))
  const [nodeId, start, end] = api.addAvailability.mock.calls[0]
  assert_iso(start); assert_iso(end)
  expect(nodeId).toBe('node-1')
  expect(await screen.findByText(/added -- bookable from/i)).toBeInTheDocument()
})

function assert_iso(value) {
  expect(() => new Date(value).toISOString()).not.toThrow()
  expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
}

test('a failed addAvailability call shows the real error, not a silent failure', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode())
  api.addAvailability.mockRejectedValue(new Error('window_end must be after window_start'))
  render(<ProviderDashboard />)

  expect(await screen.findByText('RTX 4090')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: /open availability calendar/i }))
  fireEvent.click(screen.getByRole('button', { name: /add window/i }))

  expect(await screen.findByText(/window_end must be after window_start/i)).toBeInTheDocument()
})

// --- setup instructions a provider can actually follow -----------------
// These printed commands used to require cloning the repo, making a venv,
// cd-ing to the right directory and running a multi-line `python -c` --
// four chances to get it wrong before reaching the product, in a spelling
// that only worked on macOS/Linux. A real Windows machine hit exactly that.
// The worker is a pip package now, so enrolling needs no source checkout.

test('enrollment starts with compact setup options and visible machine details', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))
  const manualSetup = screen.getByText(/Manual worker setup for Windows/)
  expect(manualSetup.closest('details')).not.toHaveAttribute('open')
  expect(screen.getByRole('form', { name: 'Enroll a machine' })).toHaveFocus()
  expect(screen.getByLabelText('Public identity')).toBeVisible()
  expect(screen.getByRole('group', { name: 'Pricing and availability' })).toBeVisible()
  const appSetup = screen.getByText('Windows & Linux packaged setup')
  const macSetup = screen.getByText('Mac setup requirements')
  expect(appSetup.closest('details')).not.toHaveAttribute('open')
  expect(macSetup.closest('details')).not.toHaveAttribute('open')
  fireEvent.click(screen.getByText('Windows terminal setup'))
  expect(screen.getByText(/^winget install --exact --id Docker\.DockerDesktop/)).toBeVisible()
  expect(screen.getByText(/^py -3\.13 -m venv/)).toBeVisible()
  fireEvent.click(screen.getByText('Linux terminal setup'))
  expect(screen.getByText(/^sudo apt update && sudo apt install docker\.io/)).toBeVisible()
  expect(screen.getByText(/^python3 -m venv/)).toBeVisible()
  fireEvent.click(appSetup)
  expect(screen.getByText('./NODEVA-Provider', { exact: true })).toBeVisible()
  expect(screen.getByRole('heading', { name: 'Check that jobs can run' })).toBeVisible()
  expect(screen.getAllByRole('link', { name: /Download NODEVA Provider for/ }).map((link) => link.href.split('/').at(-1))).toEqual([
    'NODEVA-Provider-Windows-x64.zip',
    'NODEVA-Provider-Linux-x86_64.tar.gz',
  ])
  const permissions = screen.getByText('Admin access or virtualization errors')
  expect(permissions.closest('details')).not.toHaveAttribute('open')
  fireEvent.click(permissions)
  expect(within(permissions.closest('details')).getByText('wsl --install --no-distribution')).toBeVisible()
  expect(screen.getByText('sudo adduser "$USER" kvm')).toBeVisible()
  fireEvent.click(macSetup)
  expect(screen.getByText('Python 3.11 or newer with pip')).toBeVisible()
  expect(within(macSetup.closest('details')).getByRole('heading', { name: 'Install Python and Git' })).toBeVisible()
  expect(within(macSetup.closest('details')).getByText('docker info', { exact: true })).toBeVisible()
  expect(screen.getByText(/^python3\.13 -m venv/)).toBeVisible()
  expect(within(macSetup.closest('details')).getByRole('heading', { name: 'Install the worker and get your public identity' })).toBeVisible()
  expect(screen.getByText('brew install --cask docker-desktop')).toBeVisible()
  const dockerFallback = screen.getByText('Download a Docker Desktop installer without Homebrew')
  expect(dockerFallback.closest('details')).not.toHaveAttribute('open')
  fireEvent.click(dockerFallback)
  expect(screen.getByRole('link', { name: 'Download Docker Desktop for Apple chip' })).toHaveAttribute('href', 'https://desktop.docker.com/mac/main/arm64/Docker.dmg')
  expect(screen.getByRole('link', { name: 'Download Docker Desktop for Intel chip' })).toHaveAttribute('href', 'https://desktop.docker.com/mac/main/amd64/Docker.dmg')
  fireEvent.click(manualSetup)
  expect(manualSetup.closest('details')).toHaveAttribute('open')

  expect(screen.getByText(/python3 -m pip install .*nodeva-worker/)).toBeInTheDocument()
  // The things a provider should never have to do to list a machine.
  expect(screen.queryByText(/git clone/)).not.toBeInTheDocument()
  expect(screen.queryByText(/sys\.path/)).not.toBeInTheDocument()
})

test('the identity step is one command, on every platform', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))
  fireEvent.click(screen.getByText(/Manual worker setup for Windows/))

  expect(screen.getByText('nodeva-identity')).toBeInTheDocument()

  fireEvent.click(screen.getAllByRole('button', { name: /^Windows$/ })[0])
  expect(screen.getByText('nodeva-identity')).toBeInTheDocument()
})

test('the install command is spelled for the chosen platform', async () => {
  // pip3 on macOS/Linux, where `pip` often is not on PATH at all; plain pip
  // on Windows, where `pip3` is the one that may be missing.
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))
  fireEvent.click(screen.getByText(/Manual worker setup for Windows/))

  expect(screen.getByText(/^python3 -m pip install /)).toBeInTheDocument()

  fireEvent.click(screen.getAllByRole('button', { name: /^Windows$/ })[0])
  expect(screen.getByText(/^py -3 -m pip install /)).toBeInTheDocument()
})

test('the enrollment copy icons copy the full command for the selected platform', async () => {
  const user = userEvent.setup()
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  await user.click(await screen.findByRole('button', { name: /enroll a node/i }))
  await user.click(screen.getByText('Mac setup requirements'))
  await user.click(screen.getByRole('button', { name: 'Copy Homebrew Docker install command' }))
  expect(await navigator.clipboard.readText()).toBe('brew install --cask docker-desktop')
  await user.click(screen.getByText(/Manual worker setup for Windows/))
  await user.click(screen.getAllByRole('button', { name: /^Windows$/ })[0])
  const [copyInstall, copyIdentity] = screen.getAllByRole('button', { name: 'Copy command' })
  await user.click(copyInstall)
  expect(await navigator.clipboard.readText()).toBe(screen.getByText(/^py -3 -m pip install /).textContent)
  await user.click(copyIdentity)
  expect(await navigator.clipboard.readText()).toBe('nodeva-identity')
})

test('the offline run command includes --url, pointing at THIS deployment', async () => {
  // Omitting it silently falls back to the worker's local-dev default, so a
  // provider on a deployed site connects to their own localhost, whose
  // database has never heard of the node, and the handshake is refused.
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode({ online: false, status: 'enrolling' }))
  render(<ProviderDashboard />)

  expect(await screen.findByText(/--url wss:\/\/backend\.example\.com\/worker/)).toBeInTheDocument()
})

test('the offline run command is the installed command, not a path into a checkout', async () => {
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode({ online: false, status: 'enrolling' }))
  render(<ProviderDashboard />)

  expect(await screen.findByText(/^nodeva-worker /)).toBeInTheDocument()
  expect(screen.queryByText(/run_worker\.py/)).not.toBeInTheDocument()
  expect(screen.queryByText(/\.venv/)).not.toBeInTheDocument()
})

test('one platform choice applies to every snippet in the enroll form', async () => {
  // Independently-toggled blocks would let a provider switch step 1 to
  // Windows, follow it, then hit a macOS command in step 2.
  api.providerDashboard.mockResolvedValue(dashboardWithNoNodes())
  render(<ProviderDashboard />)
  fireEvent.click(await screen.findByRole('button', { name: /enroll a node/i }))
  fireEvent.click(screen.getByText(/Manual worker setup for Windows/))

  expect(screen.getByText(/^python3 -m pip install /)).toBeInTheDocument()
  fireEvent.click(screen.getAllByRole('button', { name: /^Windows$/ })[0])

  expect(screen.getByText(/^py -3 -m pip install /)).toBeInTheDocument()
  expect(screen.queryByText(/^python3 -m pip install /)).not.toBeInTheDocument()
})

test('the calendar shows the reservation end to the minute on its final day', async () => {
  const today = new Date()
  const start = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 12, 48).getTime()
  const end = new Date(today.getFullYear(), today.getMonth(), today.getDate(), 15, 27).getTime()
  api.providerDashboard.mockResolvedValue(dashboardWithOneNode({
    bookings: [{ reservation_id: 'short-booking', status: 'confirmed', start, end }],
  }))
  render(<ProviderDashboard />)

  fireEvent.click(await screen.findByRole('button', { name: /open availability calendar/i }))
  expect(screen.getByText('12:48p–3:27p')).toBeInTheDocument()
  expect(screen.queryByText('All day')).not.toBeInTheDocument()
})

test('leads with booking readiness and opens the selected machine schedule', async () => {
  const dashboard = dashboardWithOneNode({
    heartbeat: { docker_reachable: true },
    has_open_window: true,
    rentable: { cpu_cores: 8, ram_mb: 8192, gpu_available: true, gpu_vram_mb: 16384 },
  })
  dashboard.nodes.push({
    ...dashboard.nodes[0], node_id: 'node-2', gpu_model: 'RTX 3080',
    heartbeat: { docker_reachable: false }, rentable: null, has_open_window: false,
  })
  api.providerDashboard.mockResolvedValue(dashboard)
  render(<ProviderDashboard />)

  expect(await screen.findByText('Bookable')).toBeInTheDocument()
  expect(screen.getByText('Docker unreachable')).toBeInTheDocument()
  fireEvent.click(screen.getAllByRole('button', { name: 'Manage availability' })[1])
  expect(screen.getByRole('combobox', { name: 'Machine' })).toHaveValue('node-2')
  expect(screen.getByRole('region', { name: 'Availability schedule' })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: 'Close schedule' }))
  expect(screen.queryByRole('region', { name: 'Availability schedule' })).toBeNull()
})
