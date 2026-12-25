import http from 'node:http';
import https from 'node:https';
import { readFileSync } from 'node:fs';
import { createPool } from './db/pool.js';
import { createApp, attachWebSocketServer } from './api/server.js';
import {
  expireStaleHolds, reconcileExpiredMismatches, reconcileTerminalSlots, retryJobCancellations, releaseIdleReservations,
} from './reservations/reconciler.js';
import { processRefundRetries } from './payments/refunds.js';
import { releaseProviderEarnings } from './payments/settle.js';
import { logger } from './observability/logger.js';
import { refreshBacklogGauges } from './observability/backlog.js';

const pool = createPool();
const { app, hub, paymentGateway, releaseIdleReservation, reconcileInterruptedJobs, closeEndedBookings } = createApp(pool);
const { TLS_CERT_FILE, TLS_KEY_FILE } = process.env;
if (Boolean(TLS_CERT_FILE) !== Boolean(TLS_KEY_FILE)) {
  throw new Error('Set both TLS_CERT_FILE and TLS_KEY_FILE to enable HTTPS');
}
if (TLS_CERT_FILE && new URL(process.env.FRONTEND_URL ?? 'http://localhost:5173').protocol !== 'https:') {
  throw new Error('Set FRONTEND_URL to your HTTPS frontend address when enabling TLS');
}
const server = TLS_CERT_FILE
  ? https.createServer({ cert: readFileSync(TLS_CERT_FILE), key: readFileSync(TLS_KEY_FILE) }, app)
  : http.createServer(app);
attachWebSocketServer(server, hub);

// Detect nodes that have gone dark without a clean disconnect (crash, network
// drop). A clean close is handled immediately by the hub; this catches the
// unclean case.
setInterval(() => hub.sweepStale(), 15_000);

let checkingDisconnects = false;
setInterval(async () => {
  if (checkingDisconnects) return;
  checkingDisconnects = true;
  try {
    await reconcileInterruptedJobs();
  } catch (error) {
    logger.error('interrupted job reconciliation failed', { error });
  } finally {
    checkingDisconnects = false;
  }
}, 15_000);

// Backstop for abandoned reservations -- server.js also runs this
// opportunistically, scoped to one node, right before a booking attempt that
// might collide with a stale hold. This periodic, unscoped sweep is what
// catches everything else: a hold nobody ever tries to rebook just sits
// expired-but-marked-held forever without it, permanently squatting on that
// time window for no reason.
setInterval(() => {
  expireStaleHolds(pool).catch((e) => logger.error('reconciler sweep failed', { error: e }));
}, 15_000);

// The reservation-status-query reconciliation: for the narrower, rarer case
// where the platform lost a RESERVE_COMMIT acknowledgment and marked a
// reservation 'expired' without knowing whether the node actually applied
// it (docs/reservation-protocol.md's failure matrix, row 5). Runs less
// often than the others -- it involves a network round trip PER candidate
// reservation, unlike the other two sweeps which are pure SQL.
setInterval(() => {
  reconcileExpiredMismatches(pool, hub).catch((e) => logger.error('mismatch reconciliation sweep failed', { error: e }));
}, 60_000);

setInterval(() => {
  reconcileTerminalSlots(pool, hub).catch((e) => logger.error('terminal slot release sweep failed', { error: e }));
}, 60_000);

setInterval(() => {
  retryJobCancellations(pool, hub).catch((error) => logger.error('job cancellation retry failed', { error }));
}, 15_000);

let checkingBookings = false;
async function reconcileBookings() {
  if (checkingBookings) return;
  checkingBookings = true;
  try {
    await releaseIdleReservations(pool, releaseIdleReservation)
      .catch(error => logger.error('idle reservation release sweep failed', { error }));
    await closeEndedBookings().catch(error => logger.error('booking end sweep failed', { error }));
    await releaseProviderEarnings(pool).catch(error => logger.error('provider earnings release failed', { error }));
  } finally {
    checkingBookings = false;
  }
}
reconcileBookings();
setInterval(reconcileBookings, 15_000);

// Retries a compensating refund that failed on its first attempt (gateway
// outage, network blip, rate limit) -- see payments/refunds.js. A no-op
// (processRefundRetries checks isConfigured itself) when no live gateway is
// configured, since there is nothing to retry against.
setInterval(() => {
  processRefundRetries(pool, paymentGateway).catch((e) => logger.error('refund retry sweep failed', { error: e }));
}, 30_000);

// Keeps the backlog gauges (observability/metrics.js) fresh for whoever
// scrapes /metrics -- a snapshot query, same cadence as the refund retry
// sweep since they read overlapping tables. Failing to refresh must not
// crash the process; a stale gauge value for 30s is a far smaller problem
// than the backend going down over an observability query.
refreshBacklogGauges(pool).catch((e) => logger.error('backlog gauge refresh failed', { error: e }));
setInterval(() => {
  refreshBacklogGauges(pool).catch((e) => logger.error('backlog gauge refresh failed', { error: e }));
}, 30_000);

const port = process.env.PORT ?? 3000;
server.listen(port, () => logger.info('nodeva backend listening', { port }));
