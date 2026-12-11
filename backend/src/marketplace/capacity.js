// The provider may offer less than the container runtime supports. Both
// limits apply, including an explicit zero while Docker is unavailable.
export function rentableResources(listing, heartbeat) {
  function limit(declared, measured) {
    return Number.isSafeInteger(measured) && measured > 0 ? Math.min(declared, measured) : 0;
  }
  const capacity = heartbeat?.job_capacity;
  const gpuVram = listing.gpu_model ? limit(listing.gpu_vram_mb, heartbeat?.gpu?.vram_free_mb) : 0;
  return {
    cpu_cores: limit(listing.cpu_cores, capacity?.cpu_cores),
    ram_mb: limit(listing.ram_mb, capacity?.ram_mb),
    gpu_model: gpuVram ? heartbeat.gpu.model : null,
    gpu_vram_mb: gpuVram,
    gpu_available: gpuVram > 0,
  };
}
