// The provider may offer less than the container runtime supports. Both
// limits apply, including an explicit zero while Docker is unavailable.
export function rentableResources(listing, heartbeat) {
  function limit(declared, measured) {
    return Number.isSafeInteger(measured) && measured > 0 ? Math.min(declared, measured) : 0;
  }
  const capacity = heartbeat?.job_capacity;
  // The worker already accounts for system overhead and Docker's ceiling.
  // Apply the provider's reserve to physical RAM, never to the Docker limit.
  const hostRam = heartbeat?.ram_mb;
  const ramLimit = listing.reserved_ram_mb == null ? listing.ram_mb
    : Number.isSafeInteger(hostRam) ? hostRam - listing.reserved_ram_mb : 0;
  const gpuVram = listing.gpu_model ? limit(listing.gpu_vram_mb, heartbeat?.gpu?.vram_free_mb) : 0;
  return {
    cpu_cores: limit(listing.cpu_cores, capacity?.cpu_cores),
    ram_mb: Math.max(0, limit(Math.min(listing.ram_mb, ramLimit), capacity?.ram_mb)),
    gpu_model: gpuVram ? heartbeat.gpu.model : null,
    gpu_vram_mb: gpuVram,
    gpu_available: gpuVram > 0,
  };
}
