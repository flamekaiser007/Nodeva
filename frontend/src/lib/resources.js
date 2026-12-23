export function formatMemory(mb) {
  return mb % 1024 === 0 ? `${mb / 1024} GB` : `${mb} MB`
}

export function jobCapacityError(error) {
  const messages = {
    worker_capacity_changed: 'Worker capacity changed before the job could start. Try again after the listing refreshes.',
    worker_capacity_unavailable: 'The worker is missing usable container capacity. Try again when it reports capacity.',
    docker_unavailable_on_worker: 'Docker is unavailable on the provider’s worker.',
    gpu_unavailable_on_node: 'The selected machine has no available GPU runtime. Choose a CPU-compatible job or another machine.',
    gpu_unavailable_on_worker: 'The GPU runtime became unavailable on the provider’s worker.',
    reservation_released_for_inactivity: 'A booking was released because no job was submitted in time. Check My Reservations under History.',
  }
  return messages[error.message] ?? error.message
}
