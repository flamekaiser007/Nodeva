import { useState } from 'react'
import { api } from '../api'
import { formatMemory } from '../lib/resources'

const messages = {
  machine_busy: 'The machine is running work or has a booking starting soon. Try again when it is idle.',
  node_offline: 'Reconnect the worker and try again.',
  readiness_unavailable: 'Wait for the updated worker to report that Docker is reachable.',
  readiness_request_timeout: 'The worker did not acknowledge the test. Try again after it reconnects.',
  docker_capacity_unavailable: 'Docker did not report enough CPU or RAM to start the test.',
  test_image_missing: 'The worker needs the alpine:3.20 image for this test. In NODEVA Provider, stop sharing and run setup again. For a manual worker, run docker pull alpine:3.20 on the provider machine.',
  container_test_failed: 'The test container failed. Check Docker and the worker logs.',
}

export default function MachineReadiness({ node }) {
  const [request, setRequest] = useState(null)
  const [sending, setSending] = useState(false)
  const [error, setError] = useState(null)
  const heartbeat = node.online ? node.heartbeat : null
  const docker = heartbeat?.docker_reachable
  const test = heartbeat?.readiness_test
  const waiting = node.online && request && test?.request_id !== request.id && Date.now() <= request.expiresAt
  const capacity = node.rentable
  const readyCapacity = node.online && capacity?.cpu_cores > 0 && capacity.ram_mb > 0

  async function runTest() {
    setSending(true)
    setError(null)
    try {
      const { request_id } = await api.runReadinessTest(node.node_id)
      setRequest({ id: request_id, expiresAt: Date.now() + 30_000 })
    } catch (failure) {
      setError(messages[failure.message] ?? failure.message)
    } finally {
      setSending(false)
    }
  }

  return (
    <section className="mt-3 rounded border border-neutral-200 bg-neutral-50 p-3 text-sm">
      <h4 className="font-semibold text-neutral-800">Machine readiness</h4>
      <dl className="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
        <div><dt className="text-xs text-neutral-500">Worker</dt><dd>{node.online ? 'Connected' : 'Disconnected'}</dd></div>
        <div><dt className="text-xs text-neutral-500">Docker</dt><dd>{docker === true ? 'Reachable' : docker === false ? 'Unreachable' : 'Unknown'}</dd></div>
        <div><dt className="text-xs text-neutral-500">Container test</dt>
          <dd role="status">{sending || waiting || test?.status === 'running' ? 'Running…' :
            test?.status === 'passed' ? 'Passed' : test?.status === 'failed' ? 'Failed' : 'Awaiting test'}</dd>
        </div>
      </dl>
      {test?.finished_at != null && !waiting && (
        <p className="mt-2 text-xs text-neutral-500">Last test {new Date(test.finished_at).toLocaleString()}</p>
      )}
      {!waiting && test?.status === 'failed' && <p className="mt-1 text-amber-800">{messages[test.reason] ?? messages.container_test_failed}</p>}
      {error && <p role="alert" className="mt-2 text-red-700">{error}</p>}

      <h5 className="mt-3 font-medium text-neutral-800">Renter capacity</h5>
      {readyCapacity ? (
        <>
          <p>{capacity.cpu_cores} CPU cores · {formatMemory(capacity.ram_mb)} RAM</p>
          <p>{capacity.gpu_available ? `${capacity.gpu_model} · ${formatMemory(capacity.gpu_vram_mb)} VRAM` : 'CPU-only'}</p>
          {node.has_open_window === false && <p className="mt-1 text-xs text-amber-800">No open booking window.</p>}
        </>
      ) : <p className="text-neutral-600">Currently unavailable to renters.</p>}

      <button type="button" onClick={runTest} disabled={docker !== true || sending || Boolean(waiting) || test?.status === 'running'}
        className="mt-3 rounded border border-neutral-300 bg-white px-3 py-1.5 font-medium text-neutral-800 disabled:opacity-50">
        Run container test
      </button>
      <p className="mt-1 text-xs text-neutral-500">Checks CPU container startup and workspace writes.</p>
    </section>
  )
}
