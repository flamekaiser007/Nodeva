export default function JobGpuDetails({ job, reservedGpu }) {
  const running = ['queued', 'starting', 'running'].includes(job?.status)
  const peak = job?.gpu_peak_memory_mib
  const machine = job?.gpu_telemetry
  const access = !job
    ? 'Waiting for a job'
    : job.gpu_attached
      ? `Attached${job.gpu_model ? ` (${job.gpu_model})` : ''}`
      : job.gpu_requested
        ? running ? 'Waiting for worker confirmation' : 'Attachment unconfirmed'
        : 'CPU-only job'

  return (
    <div className="mt-2 space-y-2 text-sm text-neutral-700">
      <dl className="grid gap-1 sm:grid-cols-2">
        <div><dt className="text-xs text-neutral-500">Reserved GPU</dt><dd>{reservedGpu === undefined ? 'Unknown' : reservedGpu ?? 'None'}</dd></div>
        <div><dt className="text-xs text-neutral-500">Container GPU access</dt><dd>{access}</dd></div>
        {(job?.gpu_requested || job?.gpu_attached) && (
          <div><dt className="text-xs text-neutral-500">Peak job GPU memory (sampled)</dt>
            <dd>{peak != null ? `${peak.toLocaleString()} MiB` : running ? 'Awaiting a supported sample' : 'Unavailable'}</dd>
          </div>
        )}
      </dl>
      {machine && running && job.gpu_telemetry_age_ms < 45_000 && (
        <div className="rounded border border-neutral-200 bg-white p-2 text-xs text-neutral-600">
          <div className="font-medium">Machine-wide GPU readings{machine.model ? ` · ${machine.model}` : ''}</div>
          {machine.utilization_pct != null && <p>GPU utilization {machine.utilization_pct}%</p>}
          {machine.vram_free_mb != null && <p>VRAM available for jobs {machine.vram_free_mb.toLocaleString()} MiB</p>}
        </div>
      )}
    </div>
  )
}
