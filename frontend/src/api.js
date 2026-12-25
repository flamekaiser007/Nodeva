// Thin fetch wrapper for the NODEVA backend. No SDK, no generated client --
// the API surface is small enough that a hand-written wrapper stays more
// readable than the machinery to generate one.

const BASE = import.meta.env.VITE_API_URL === '/'
  ? window.location.origin
  : import.meta.env.VITE_API_URL ?? `${window.location.protocol}//${window.location.hostname}:3100`

/**
 * The WebSocket URL a provider's worker must dial, derived from whichever
 * backend THIS build talks to.
 *
 * run_worker.py's --url defaults to a local dev backend, which is silently
 * wrong for anyone using a deployed site: the worker connects to localhost,
 * whose database has never heard of their node, and the handshake is
 * refused. Printing the correct URL alongside the command removes the guess
 * -- the page already knows the answer.
 */
export function workerWsUrl() {
  const workerOrigin = import.meta.env.VITE_WORKER_ORIGIN || BASE
  return `${workerOrigin.replace(/^http/, 'ws')}/worker`
}

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error ?? `request failed with ${status}`)
    this.status = status
    this.body = body
  }
}

async function request(path, options = {}) {
  const headers = { 'content-type': 'application/json', ...options.headers }
  const res = await fetch(`${BASE}${path}`, { ...options, headers, credentials: 'include' })
  const body = await res.json().catch(() => null)
  if (!res.ok) throw new ApiError(res.status, body)
  return body
}

export const api = {
  sendQuestion: (email, question) =>
    request('/support/questions', { method: 'POST', body: JSON.stringify({ email, question }) }),

  // --- auth --------------------------------------------------------
  signup: (email, password, display_name) =>
    request('/auth/signup', { method: 'POST', headers: { 'x-nodeva-session': 'cookie' }, body: JSON.stringify({ email, password, display_name }) }),

  login: (email, password) =>
    request('/auth/login', { method: 'POST', headers: { 'x-nodeva-session': 'cookie' }, body: JSON.stringify({ email, password }) }),

  async session({ signal } = {}) {
    // The static frontend can load while Render is still starting the API.
    const deadline = Date.now() + 70_000
    while (!signal?.aborted) {
      try {
        const session = await request('/auth/session', { signal })
        if (session) return session
      } catch (error) {
        if (!(error instanceof TypeError || (error instanceof ApiError && [502, 503, 504].includes(error.status)))) throw error
        if (Date.now() >= deadline) throw error
      }
      if (Date.now() >= deadline) throw new Error('NODEVA is taking longer than expected to start.')
      await new Promise((resolve) => setTimeout(resolve, 2_000))
    }
  },

  logout: () => request('/auth/logout', { method: 'POST' }),

  // Always resolves with the same generic message whether the email exists
  // or not -- the backend deliberately never reveals which, see server.js.
  forgotPassword: (email) =>
    request('/auth/forgot-password', { method: 'POST', body: JSON.stringify({ email }) }),

  resetPassword: (token, new_password) =>
    request('/auth/reset-password', { method: 'POST', body: JSON.stringify({ token, new_password }) }),

  // --- marketplace --------------------------------------------------------
  search: (requirements) =>
    request('/search', { method: 'POST', body: JSON.stringify(requirements) }),

  listNodes: () => request('/nodes'),

  // --- reservations --------------------------------------------------------
  // No user_id parameter: the backend derives the owner from the bearer
  // token, never from a client-supplied field (see server.js's ownership
  // checks -- that used to be a real authorization hole).
  reserve: (node_id, starts_at, ends_at, requirements) =>
    request('/reservations', {
      method: 'POST',
      body: JSON.stringify({ node_id, starts_at, ends_at, requirements }),
    }),

  billing: (kind, page, options) => request(`/billing?${new URLSearchParams({ kind, page })}`, options),

  myReservations: () => request('/reservations'),

  // Returns either {status:'confirmed', ...} directly (no live gateway
  // configured on the backend) or {requires_payment:true, order_id,
  // amount_paise, currency, razorpay_key_id} (a live gateway IS configured
  // -- the caller must run Checkout.js and then call verifyPayment).
  confirmReservation: (reservationId) =>
    request(`/reservations/${reservationId}/confirm`, { method: 'POST' }),

  cancelReservation: (reservationId) =>
    request(`/reservations/${reservationId}/cancel`, { method: 'POST' }),

  setIdleRelease: (reservationId, enabled) =>
    request(`/reservations/${reservationId}/idle-release`, {
      method: 'PATCH', body: JSON.stringify({ enabled }),
    }),

  verifyPayment: (reservationId, { razorpay_order_id, razorpay_payment_id, razorpay_signature }) =>
    request(`/reservations/${reservationId}/confirm/verify`, {
      method: 'POST',
      body: JSON.stringify({ razorpay_order_id, razorpay_payment_id, razorpay_signature }),
    }),

  // Used to poll whether a reservation reached 'disputed' -- a job's own
  // status (getJob below) doesn't tell you that; see server.js's
  // jobRowStatusToOutcome comment for why the two vocabularies diverge.
  getReservation: (reservationId) => request(`/reservations/${reservationId}`),

  // --- jobs --------------------------------------------------------
  // Pass verify_against_reservation_id (a second, separately booked and
  // confirmed reservation on a DIFFERENT node) to run this identical job on
  // both and compare results -- see docs/security-model.md's Direction 2.
  submitJob: (reservationId, { image, command, timeout_seconds, verify_against_reservation_id, use_gpu }) =>
    request(`/reservations/${reservationId}/jobs`, {
      method: 'POST',
      body: JSON.stringify({ image, command, timeout_seconds, verify_against_reservation_id, use_gpu }),
    }),

  getJob: (jobId) => request(`/jobs/${jobId}`),

  // --- dispute resolution --------------------------------------------------
  // Submits a third, independently-booked reservation as a tiebreaker
  // against a verification group that came back disputed. Reputation-only:
  // never re-litigates the refund already issued to both original nodes.
  submitTiebreaker: (groupId, reservationId) =>
    request(`/verification-groups/${groupId}/tiebreak`, {
      method: 'POST',
      body: JSON.stringify({ reservation_id: reservationId }),
    }),

  getDisputeResolution: (groupId) => request(`/verification-groups/${groupId}/resolution`),

  // --- provider --------------------------------------------------------
  becomeProvider: () => request('/providers/me', { method: 'POST' }),

  providerDashboard: () => request('/providers/me/dashboard'),

  enrollNode: (node) => request('/nodes', { method: 'POST', body: JSON.stringify(node) }),

  // Marks a node 'draining' (never a real delete -- compute_nodes rows are
  // referenced by past reservations with ON DELETE RESTRICT). Refused with
  // 409 while the node has a live reservation, so a provider can't strand
  // a paying user's in-progress booking.
  runReadinessTest: (nodeId) => request(`/nodes/${nodeId}/readiness-test`, { method: 'POST' }),
  retireNode: (nodeId) => request(`/nodes/${nodeId}/retire`, { method: 'POST' }),
  setRamReserve: (nodeId, reserved_ram_mb) => request(`/nodes/${nodeId}/ram-reserve`, {
    method: 'PATCH', body: JSON.stringify({ reserved_ram_mb }),
  }),

  addAvailability: (nodeId, window_start, window_end) =>
    request(`/nodes/${nodeId}/availability`, {
      method: 'POST', body: JSON.stringify({ window_start, window_end }),
    }),

  removeAvailability: (nodeId, window_start, window_end) =>
    request(`/nodes/${nodeId}/availability`, {
      method: 'DELETE', body: JSON.stringify({ window_start, window_end }),
    }),
}

export { ApiError }
