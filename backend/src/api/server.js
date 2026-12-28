// HTTP + WebSocket server.
//
// SCOPE NOTE: this wires the reservation/payment core loop end to end --
// signup/login, account recovery, enroll a node, search, book, confirm,
// complete a job, settle. See src/auth/ for password hashing, session
// issuance, and password reset.

import express from 'express';
import cors from 'cors';
import { resolve } from 'node:path';
import { WebSocketServer } from 'ws';
import crypto from 'node:crypto';
import { Hub, NodeOffline, NodeRefused, NodeTimeout } from '../ws/hub.js';
import { attachClusterRelay } from '../ws/clusterRelay.js';
import { admitReceipt } from '../lib/verify.js';
import { searchCandidates, browseCatalogue } from '../marketplace/nodeStore.js';
import { rentableResources } from '../marketplace/capacity.js';
import { nextBookableSlot, rank, subtractBusy } from '../marketplace/scheduler.js';
import { quote, meteredCharge, releaseProviderEarnings, sessionShares, sessionUsageCharge } from '../payments/settle.js';
import { S, canTransition, SETTLEMENT } from '../reservations/machine.js';
import { expireStaleHolds } from '../reservations/reconciler.js';
import { reputationEffect } from '../providers/reputation.js';
import { hashPassword, verifyPassword } from '../auth/password.js';
import { requireJwtSecret, requireJwtVerificationSecrets, signSession } from '../auth/jwt.js';
import { requireAuth, SESSION_COOKIE } from '../auth/middleware.js';
import { requireAdminToken } from '../auth/adminToken.js';
import { registerBilling } from './billing.js';
import { isDashboardAdmin, registerAdminReports } from './adminReports.js';
import { generateResetToken, hashResetToken } from '../auth/passwordReset.js';
import { rateLimit } from '../auth/rateLimit.js';
import { checkImageAllowed } from '../jobs/imageAllowlist.js';
import { logger } from '../observability/logger.js';
import {
  registry, metricsMiddleware, reservationsCreatedTotal, reservationsSettledTotal,
  jobsSubmittedTotal, disputeResolutionsTotal,
} from '../observability/metrics.js';
import { createEmailSenderFromEnv, createResendEmailSenderFromEnv, resetPasswordEmailBody } from '../auth/email.js';
import {
  createGatewayFromEnv, verifyPaymentSignature, verifyWebhookSignature,
} from '../payments/razorpay.js';
import { issueRefund, processRefundRetries } from '../payments/refunds.js';
import {
  computeResultHash, compareJobResults, groupIsComplete, attributeFaultFromTiebreaker,
} from '../jobs/verification.js';

// Job-level (not reservation-level) terminal statuses -- see the schema's
// CHECK constraint on jobs.status.
const TERMINAL_JOB_STATUSES = new Set(
  ['succeeded', 'failed_user', 'failed_provider', 'timed_out', 'cancelled']);
const METERED_JOB = "(provider_stopped OR status IN ('succeeded','failed_user','timed_out'))";
const IDLE_RELEASE_GRACE_MINUTES = 10;
const RECONNECT_FRACTION = 0.15;
// Anchor the deadline to the booking at disconnect, even if a later slot
// starts before the next sweep. A job already past its slot has no time left.
const retirementDeadline = `n.disconnected_at + GREATEST(interval '0', upper(r.slot) - n.disconnected_at) * ${RECONNECT_FRACTION}`;

// A REAL bcrypt hash of a fixed, never-used value -- not a made-up string.
// login compares against this when the email does not exist, so bcrypt does
// real work (and takes real, consistent time) either way. A syntactically
// invalid hash here would make bcrypt.compare's behavior on the "user does
// not exist" path unspecified, defeating the point.
const DUMMY_HASH_FOR_TIMING_SAFETY =
  '$2b$12$S166KyDHkghng0qE2TtfReFNZp3CAGlX/iFL1s1XgwlQrPyOrKtZi';

export function createApp(pool, {
  paymentGateway,
  emailSender: mailer = createEmailSenderFromEnv(),
  supportEmail = process.env.SUPPORT_EMAIL,
  supportEmailSender = createResendEmailSenderFromEnv() ?? mailer,
  warningSender = supportEmailSender,
} = {}) {
  const app = express();
  const jwtSecret = requireJwtSecret();
  // Signing always uses the single current secret (jwtSecret, above);
  // verifying accepts it plus JWT_SECRET_PREVIOUS -- see jwt.js's own
  // comment on why rotation is asymmetric between the two.

  // Rate limits for the three auth endpoints exposed to abuse before a
  // session even exists (see auth/rateLimit.js for the honest per-process
  // limitation and why the thresholds are illustrative, not researched).
  // Login gets TWO limiters: by IP (a single source hammering many
  // accounts) and by email (one account targeted from many sources,
  // e.g. a botnet) -- either alone misses half the threat.
  const signupLimiter = rateLimit({ windowMs: 15 * 60_000, max: 100, keyFn: (req) => `signup:${req.ip}` });
  const loginLimiterByIp = rateLimit({ windowMs: 15 * 60_000, max: 50, keyFn: (req) => `login-ip:${req.ip}` });
  const loginLimiterByEmail = rateLimit({
    windowMs: 15 * 60_000, max: 8,
    keyFn: (req) => req.body?.email && `login-email:${String(req.body.email).toLowerCase()}`,
  });
  const forgotPasswordLimiter = rateLimit({
    windowMs: 15 * 60_000, max: 10, keyFn: (req) => `forgot-password:${req.ip}`,
  });
  const resetPasswordLimiter = rateLimit({
    windowMs: 15 * 60_000, max: 30, keyFn: (req) => `reset-password:${req.ip}`,
  });
  // /search is unauthenticated (no session to key on, and it must stay
  // usable before signup) -- by IP, generous enough for real browsing
  // (adjusting filters, re-searching) while still bounding a scraper.
  const searchLimiter = rateLimit({ windowMs: 60_000, max: 120, keyFn: (req) => `search:${req.ip}` });
  // These two run AFTER `auth`, so req.userId is real, not client-supplied --
  // keyed per user rather than per IP since the actions they gate (locking
  // a node's slot with a hold, occupying a worker with a job) are already
  // authenticated and priced; the concern here is a runaway or malicious
  // client hammering its OWN account, not credential-style abuse.
  const reservationLimiter = rateLimit({
    windowMs: 15 * 60_000, max: 30, keyFn: (req) => `reservation:${req.userId}`,
  });
  const jobSubmitLimiter = rateLimit({
    windowMs: 15 * 60_000, max: 60, keyFn: (req) => `job-submit:${req.userId}`,
  });
  // Injectable for tests; defaults to reading RAZORPAY_KEY_ID/SECRET from the
  // environment. Falls back to UnconfiguredGateway (loud, honest, ledger-only)
  // when they are absent -- see payments/razorpay.js's file header for what
  // that does and does not mean. Named distinctly from the existing local
  // `gateway` variable used elsewhere for the internal 'gateway_clearing'
  // LEDGER ACCOUNT -- same word, two different things, kept apart on purpose.
  const razorpay = paymentGateway ?? createGatewayFromEnv();
  // Where a password-reset link should point. Defaults to the Vite dev
  // server's own origin so the flow works out of the box in local dev.
  const frontendUrl = process.env.FRONTEND_URL ?? process.env.RENDER_EXTERNAL_URL ?? 'http://localhost:5173';
  const allowedOrigins = process.env.CORS_ALLOWED_ORIGINS?.split(',').map((origin) => origin.trim()).filter(Boolean);
  const production = process.env.NODE_ENV === 'production';
  const frontendOrigin = new URL(frontendUrl).origin;
  const adminOrigin = process.env.ADMIN_DASHBOARD_ORIGIN;
  const isBrowserOrigin = (origin, req) => {
    if (!origin) return false;
    if (adminOrigin && origin === adminOrigin && req.path.startsWith('/admin/dashboard/')) return true;
    if (allowedOrigins?.length) return allowedOrigins.includes(origin);
    if (origin === frontendOrigin) return true;
    if (production) return false;
    try {
      const url = new URL(origin);
      return url.hostname === req.hostname && url.port === '5173' && ['http:', 'https:'].includes(url.protocol);
    } catch { return false; }
  };
  const auth = requireAuth(requireJwtVerificationSecrets(), pool, isBrowserOrigin);
  app.use(cors((req, callback) => callback(null, {
    origin: isBrowserOrigin(req.get('origin'), req), credentials: true,
  })));
  const cookieOptions = (req) => ({
    httpOnly: true, secure: production || req.secure,
    sameSite: production && !process.env.NODEVA_STATIC_DIR ? 'none' : 'lax', path: '/',
  });
  const browserSession = (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    const origin = req.get('origin');
    const browserRequest = origin || req.get('sec-fetch-site');
    if (browserRequest && (!isBrowserOrigin(origin, req) || req.get('x-nodeva-session') !== 'cookie')) {
      return res.status(403).json({ error: 'untrusted_origin' });
    }
    if (req.get('x-nodeva-session') === 'cookie' && !isBrowserOrigin(origin, req)) {
      return res.status(403).json({ error: 'untrusted_origin' });
    }
    next();
  };
  const sendSession = (req, res, token, user, status = 200) => {
    if (req.get('x-nodeva-session') !== 'cookie') return res.status(status).json({ token, user });
    res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: 8 * 60 * 60_000 });
    return res.status(status).json({ user });
  };
  // A request id lets every log line touched while handling ONE request be
  // grepped/joined together after the fact -- without this, two concurrent
  // requests' log lines interleave with no way to tell which line belongs
  // to which. Trusts an incoming x-request-id (a load balancer or upstream
  // proxy may already have assigned one for this exact purpose) rather
  // than always minting a fresh one, so a trace started further upstream
  // doesn't get discarded here.
  app.use((req, res, next) => {
    req.requestId = req.get('x-request-id') || crypto.randomUUID();
    req.log = logger.child({ request_id: req.requestId });
    res.set('x-request-id', req.requestId);
    next();
  });
  // Registered before any route so it wraps every request, regardless of
  // which handler (or none, for a 404) eventually serves it.
  app.use(metricsMiddleware);
  // `verify` captures the exact raw bytes alongside the parsed body -- the
  // Razorpay webhook handler below needs those raw bytes for signature
  // verification (re-serializing req.body is not guaranteed to reproduce
  // what Razorpay actually signed; see razorpay.js's own note on this, which
  // is the same canonical-encoding lesson this project already learned once
  // for node-to-platform receipts).
  app.use(express.json({ verify: (req, res, buf) => { req.rawBody = buf; } }));

  // In-memory only, deliberately: heartbeats arrive every 15s and are
  // superseded by the next one almost immediately, so persisting them to
  // Postgres would be a lot of writes for data nobody reads historically.
  // Lost on restart, which is fine -- the next heartbeat repopulates it
  // within 15s of a node reconnecting.
  const heartbeats = new Map(); // node_id -> { gpu, live_reservations, received_at }

  function gpuPeak(value) {
    return Number.isInteger(value) && value >= 0 && value <= 2147483647 ? value : null;
  }

  const presenceUpdates = new Map();
  const disconnectTimers = new Map();
  const rawHub = new Hub({
    lookupPublicKey: async (nodeId) => {
      const { rows } = await pool.query(
        "SELECT public_key FROM compute_nodes WHERE node_id = $1 AND status <> 'draining'", [nodeId]);
      return rows[0]?.public_key ?? null;
    },
    onPresence: (nodeId, online) => {
      heartbeats.delete(nodeId);
      clearTimeout(disconnectTimers.get(nodeId));
      disconnectTimers.delete(nodeId);
      // Preserve socket event order across pooled connections.
      const previous = presenceUpdates.get(nodeId) ?? Promise.resolve();
      const update = previous.then(async () => {
        await pool.query(
          `UPDATE compute_nodes SET status=$2, last_seen_at=now(),
                  disconnected_at=CASE WHEN $2='offline' AND EXISTS (
                    SELECT 1 FROM reservations r WHERE r.node_id=compute_nodes.node_id
                      AND (r.status='running' OR (r.status='confirmed' AND r.slot @> now()))
                  ) THEN COALESCE(disconnected_at,now()) END,
                  disconnect_warnings=CASE WHEN $2='online' THEN 0 ELSE disconnect_warnings END
            WHERE node_id=$1 AND status <> 'draining'`, [nodeId, online ? 'online' : 'offline']);
        if (online) await restoreInterruptedBookings(nodeId);
        else await checkDisconnectedNode(nodeId);
      }).catch(error => logger.error('worker presence update failed', { node_id: nodeId, error }));
      presenceUpdates.set(nodeId, update);
      update.finally(() => {
        if (presenceUpdates.get(nodeId) === update) presenceUpdates.delete(nodeId);
      });
      return update;
    },
    onHeartbeat: (nodeId, msg) => {
      // Previously this discarded msg entirely -- the worker has been
      // sending real GPU utilization/temperature/VRAM every 15s since the
      // job-execution commit, and nothing ever stored or exposed it. A
      // provider dashboard showing live hardware state needs this cache;
      // without it there is no live data to show, only last_seen_at.
      heartbeats.set(nodeId, {
        gpu: msg.gpu ?? null,
        job_capacity: msg.job_capacity ?? null,
        docker_reachable: typeof msg.docker_reachable === 'boolean' ? msg.docker_reachable : null,
        readiness_test: msg.readiness_test ?? null,
        cpu_cores: msg.cpu_cores ?? null,
        ram_mb: msg.ram_mb ?? null,
        live_reservations: msg.live_reservations ?? null,
        active_job_ids: Array.isArray(msg.active_job_ids) ? msg.active_job_ids : null,
        received_at: Date.now(),
      });
      pool.query('UPDATE compute_nodes SET last_seen_at = now() WHERE node_id = $1',
        [nodeId]).catch(() => {});
    },
    onJobGpuMetrics: async (nodeId, msg) => {
      const peak = gpuPeak(msg.gpu_peak_memory_mib);
      if (peak === null) return;
      try {
        await pool.query(
          `UPDATE jobs SET gpu_peak_memory_mib=GREATEST(gpu_peak_memory_mib,$2)
            WHERE job_id=$1 AND gpu_requested AND status IN ('starting','running')
              AND EXISTS (SELECT 1 FROM reservations r WHERE r.reservation_id=jobs.reservation_id AND r.node_id=$3)`,
          [msg.job_id, peak, nodeId]);
      } catch (error) {
        logger.error('failed to record job GPU memory', { job_id: msg.job_id, error });
      }
    },
    onJobStarted: async (nodeId, msg) => {
      // The worker emits this only after Docker successfully starts the
      // container with its requested device access. Persist it so the renter
      // can see GPU attachment continuously through GET /jobs/:id polling.
      try {
        await pool.query(
          `UPDATE jobs
              SET gpu_attached=$2, gpu_model=$3,
                  gpu_attached_at=CASE WHEN $2 THEN now() ELSE NULL END
            WHERE job_id=$1 AND gpu_requested AND EXISTS (
              SELECT 1 FROM reservations r
               WHERE r.reservation_id=jobs.reservation_id AND r.node_id=$4
            )`,
          [msg.job_id, msg.gpu_attached === true, msg.gpu_model ?? null, nodeId]);
      } catch (error) {
        logger.error('failed to record worker GPU attachment', { job_id: msg.job_id, node_id: nodeId, error });
      }
    },
    // Arrives asynchronously, any time after JOB_ACCEPTED -- possibly hours
    // later for a real workload. Maps the executor's outcome to a reservation
    // settlement outcome and runs real money through settleReservation, the
    // same function the manual /complete endpoint uses. A job submitted with
    // duplicate-execution verification (jobs/verification.js) takes a
    // different path: settlement waits until BOTH nodes in its group have
    // reported in, then compares their results before either reservation
    // is allowed to settle.
    onJobResult: async (nodeId, msg) => {
      try {
        const stopped = msg.status === 'provider_stopped';
        if (stopped) {
          const { rows } = await pool.query(
            `UPDATE jobs j SET status='cancelled', provider_stopped=true, completed_at=now(),
                compute_seconds=GREATEST(0, floor(extract(epoch FROM LEAST(now(), upper(r.slot)) - j.started_at)))
              FROM reservations r WHERE r.reservation_id=j.reservation_id AND r.node_id=$2
                AND j.job_id=$1 AND j.status IN ('starting','running')
              RETURNING j.job_id`, [msg.job_id, nodeId]);
          if (rows.length) {
            // A durable stop report can arrive after the next connection
            // has already authenticated. Only a replay permits an immediate retry.
            if (msg.replayed === true && hub.isOnline(nodeId)) await restoreInterruptedBookings(nodeId);
            return true;
          }
          const existing = await pool.query(
            `SELECT 1 FROM jobs j JOIN reservations r USING (reservation_id)
              WHERE j.job_id=$1 AND r.node_id=$2 AND j.status NOT IN ('starting','running')`, [msg.job_id, nodeId]);
          return existing.rowCount > 0;
        }
        const resultHash = computeResultHash({
          status: mapJobStatus(msg.status), exit_code: msg.exit_code,
          stdout: msg.stdout, stderr: msg.stderr,
        });
        const seconds = Number.isFinite(msg.duration_seconds)
          ? Math.min(2147483647, Math.max(0, Math.ceil(msg.duration_seconds))) : 0;
        const outcome = jobStatusToSettlement(msg.status);
        const client = await pool.connect();
        let jobRow;
        let resumed = false;
        let finishedSession = false;
        try {
          await client.query('BEGIN');
          const { rows: [booking] } = await client.query(
            `SELECT r.reservation_id, r.status, upper(r.slot) <= clock_timestamp() AS ended
               FROM reservations r JOIN jobs j USING (reservation_id)
              WHERE j.job_id=$1 AND r.node_id=$2 FOR UPDATE OF r`, [msg.job_id, nodeId]);
          const { rows } = await client.query(
            `UPDATE jobs SET status=$2, exit_code=$3, compute_seconds=$4,
                  stdout=$5, stderr=$6, completed_at=now(), result_hash=$7, slot_retained=$12,
                  gpu_attached=gpu_attached OR (gpu_requested AND $9),
                  gpu_attached_at=COALESCE(gpu_attached_at, CASE WHEN gpu_requested AND $9 THEN now() END),
                  gpu_model=COALESCE(gpu_model, CASE WHEN gpu_requested AND $9 THEN $10 END),
                  gpu_peak_memory_mib=GREATEST(gpu_peak_memory_mib, CASE WHEN gpu_requested AND $9 THEN $11::integer END)
             WHERE job_id=$1 AND status IN ('starting','running')
               AND EXISTS (SELECT 1 FROM reservations r WHERE r.reservation_id=jobs.reservation_id AND r.node_id=$8)
             RETURNING reservation_id, verification_group_id, cancel_requested_at`,
            [msg.job_id, mapJobStatus(msg.status), msg.exit_code,
             seconds, msg.stdout ?? null, msg.stderr ?? null, resultHash, nodeId,
             msg.gpu_attached === true, msg.gpu_model ?? null, gpuPeak(msg.gpu_peak_memory_mib), msg.slot_retained === true]);
          jobRow = rows[0];
          finishedSession = Boolean(jobRow && (booking.ended || jobRow.cancel_requested_at));
          // The worker retains a successful job's slot. Newer workers also
          // retain it after a workload error, and report that explicitly.
          resumed = jobRow && !jobRow.verification_group_id && !finishedSession && booking.status === S.RUNNING &&
            (outcome === S.COMPLETED || (outcome === S.FAILED_USER && msg.slot_retained === true));
          if (resumed) {
            await client.query("UPDATE reservations SET status='confirmed', updated_at=now() WHERE reservation_id=$1",
              [jobRow.reservation_id]);
          }
          await client.query('COMMIT');
        } catch (error) {
          await client.query('ROLLBACK');
          throw error;
        } finally {
          client.release();
        }
        if (!jobRow || resumed) return true;

        if (!jobRow.verification_group_id) {
          const result = await settleReservation(
            pool, jobRow.reservation_id, finishedSession && outcome === S.CANCELLED ? S.COMPLETED : outcome,
            seconds, razorpay, S.RUNNING, { finalJobId: msg.job_id });
          // settleReservation reports problems by RETURNING an {error}
          // object, not by throwing -- the catch block below does not see
          // these. This is exactly the shape of bug that left a reservation
          // stuck at 'confirmed' forever with no log line the first time
          // this ran.
          if (result.error) {
            logger.error('settlement failed', {
              reservation_id: jobRow.reservation_id, job_id: msg.job_id, error: result.error,
            });
          } else {
            // Terminal sessions free the unused part of a slot.
            // Tell the node now; the periodic terminal-slot sweep is the
            // backstop if this release message is lost.
            await releaseUnusedSlot(nodeId, jobRow.reservation_id);
          }
          return !result.error;
        }

        // A group of 2 is the normal duplicate-execution case; it grows to
        // 3 only when a dispute tiebreaker was submitted against an already-
        // disputed group (POST /verification-groups/:id/tiebreak) -- that
        // needs fault-attribution logic instead of settleVerificationGroup's
        // match/mismatch settlement, since the two original reservations
        // are already terminal (DISPUTED) and must not be settled again.
        const { rows: groupCountRows } = await pool.query(
          'SELECT count(*)::int AS n FROM jobs WHERE verification_group_id = $1',
          [jobRow.verification_group_id]);
        if (groupCountRows[0].n >= 3) {
          await resolveDisputeTiebreaker(pool, razorpay, jobRow.verification_group_id);
        } else {
          await settleVerificationGroup(pool, razorpay, jobRow.verification_group_id, hub);
        }
        return true;
      } catch (e) {
        // Money must not silently fail to settle. This is exactly the class
        // of drift docs/reservation-protocol.md's reconciler exists for; for
        // now, loud logging is the safety net until that reconciler exists.
        logger.error('failed to settle reservation for job result', { job_id: msg.job_id, node_id: nodeId, error: e });
      }
    },
  });

  // Cross-instance routing (ws/clusterRelay.js) -- a no-op wrapper that
  // hands back `rawHub` unchanged when REDIS_URL is unset, which is every
  // existing test and the single-instance deployment this MVP actually
  // runs today. See that module's file header for what this closes and why
  // it's off by default.
  rawHub.getHeartbeat = (nodeId) => heartbeats.get(nodeId) ?? null;
  const hub = attachClusterRelay(rawHub, { redisUrl: process.env.REDIS_URL });

  async function restoreInterruptedBookings(nodeId) {
    // A closed container cannot resume. Let the renter submit a new job
    // against the same paid slot, preserving the previous attempt in history.
    const { rows } = await pool.query(
      `UPDATE reservations r SET status='confirmed', updated_at=now()
        FROM jobs j WHERE r.node_id=$1 AND r.status='running'
          AND j.reservation_id=r.reservation_id AND j.provider_stopped
          AND j.job_id=(SELECT job_id FROM jobs WHERE reservation_id=r.reservation_id
                        ORDER BY created_at DESC LIMIT 1)
        RETURNING j.verification_group_id`, [nodeId]);
    for (const { verification_group_id: groupId } of rows) {
      if (groupId) await settleVerificationGroup(pool, razorpay, groupId, hub);
    }
  }

  async function checkDisconnectedNode(nodeId) {
    if (hub.isOnline(nodeId)) return;
    const { rows: [node] } = await pool.query(
      `SELECT n.disconnected_at::text AS disconnected_at, n.disconnect_warnings, u.email,
              extract(epoch FROM now()-n.disconnected_at) AS elapsed,
              extract(epoch FROM (${retirementDeadline})-n.disconnected_at) AS grace
         FROM compute_nodes n JOIN providers p USING (provider_id) JOIN users u USING (user_id)
         JOIN reservations r USING (node_id)
        WHERE n.node_id=$1 AND n.status='offline' AND n.disconnected_at IS NOT NULL
          AND (r.status='running' OR (r.status='confirmed' AND r.slot @> n.disconnected_at))
        ORDER BY upper(r.slot) LIMIT 1`, [nodeId]);
    if (!node || hub.isOnline(nodeId)) return;
    if (Number(node.elapsed) >= Number(node.grace)) {
      await retireListing(nodeId, null, node.disconnected_at);
      return;
    }
    const warning = Math.floor(3 * node.elapsed / node.grace) + 1;
    // The periodic sweep recovers after restarts. A short booking can reach
    // its next warning or retirement deadline before that sweep runs.
    const delay = Math.ceil((node.grace * warning / 3 - node.elapsed) * 1000);
    if (delay <= 15000 && !disconnectTimers.has(nodeId)) {
      const timer = setTimeout(() => {
        disconnectTimers.delete(nodeId);
        checkDisconnectedNode(nodeId).catch(error => logger.error('disconnect check failed', { node_id: nodeId, error }));
      }, delay);
      timer.unref();
      disconnectTimers.set(nodeId, timer);
    }
    if (warning <= node.disconnect_warnings) return;
    const claimed = await pool.query(
      `UPDATE compute_nodes SET disconnect_warnings=$3
        WHERE node_id=$1 AND disconnected_at=$2 AND status='offline' AND disconnect_warnings<$3`,
      [nodeId, node.disconnected_at, warning]);
    if (!claimed.rowCount || hub.isOnline(nodeId) || !warningSender) return;
    const remaining = Math.ceil(node.grace - node.elapsed);
    warningSender.send({
      to: node.email, subject: 'NODEVA worker disconnected',
      text: `Your machine ${nodeId} is offline during a booking. Reconnect within ${remaining} seconds to keep your listing active. Otherwise NODEVA will retire the listing and refund unused time.`,
    }).catch(error => logger.warn('provider warning delivery failed', { node_id: nodeId, code: error.code }));
  }

  async function reconcileInterruptedJobs() {
    // An expired or cancelled booking must not carry its countdown into a later slot.
    await pool.query(
      `UPDATE compute_nodes n SET disconnected_at=NULL, disconnect_warnings=0
        WHERE n.status='offline' AND n.disconnected_at IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM reservations r WHERE r.node_id=n.node_id
            AND (r.status='running' OR (r.status='confirmed' AND r.slot @> now())))`);
    const { rows } = await pool.query(
      `SELECT DISTINCT n.node_id FROM compute_nodes n JOIN reservations r USING (node_id)
        WHERE n.status <> 'draining' AND (r.status='running' OR (r.status='confirmed' AND r.slot @> now()))`);
    for (const { node_id: id } of rows) {
      await presenceUpdates.get(id);
      if (hub.isOnline(id)) {
        // A worker that crashed may restart without a shutdown report. Allow
        // time for job delivery before treating an absent job as interrupted.
        const heartbeat = heartbeats.get(id);
        if (heartbeat?.active_job_ids) {
          const interrupted = await pool.query(
            `UPDATE jobs j SET status='cancelled', provider_stopped=true, completed_at=now(),
                compute_seconds=GREATEST(0, floor(extract(epoch FROM LEAST(now(), upper(r.slot)) - j.started_at)))
              FROM reservations r WHERE r.reservation_id=j.reservation_id AND r.node_id=$1
                AND r.status='running' AND j.status='running'
                AND j.started_at < $2::timestamptz - interval '30 seconds'
                AND NOT (j.job_id::text = ANY($3::text[]))`,
            [id, new Date(heartbeat.received_at), heartbeat.active_job_ids]);
          if (interrupted.rowCount) await restoreInterruptedBookings(id);
        }
        continue;
      }
      // Recover after a server restart or a missed socket-close event.
      await pool.query(
        `UPDATE compute_nodes SET status='offline', disconnected_at=COALESCE(disconnected_at,now())
          WHERE node_id=$1 AND status <> 'draining' AND disconnected_at IS NULL`, [id]);
      await checkDisconnectedNode(id);
    }
  }

  async function readHeartbeat(nodeId) {
    try {
      return await hub.getHeartbeat(nodeId);
    } catch (error) {
      if (error instanceof NodeOffline || error instanceof NodeTimeout) return null;
      throw error;
    }
  }

  async function jobWithTelemetry(job, nodeId) {
    if (!job || !['starting', 'running'].includes(job.status)) return job;
    const heartbeat = await readHeartbeat(nodeId);
    return {
      ...job,
      gpu_telemetry: heartbeat?.gpu ?? null,
      gpu_telemetry_age_ms: heartbeat ? Date.now() - heartbeat.received_at : null,
    };
  }

  async function liveResources(node) {
    const hb = await readHeartbeat(node.id ?? node.node_id);
    const { reserved_ram_mb, ...publicNode } = node;
    return { ...publicNode, ...rentableResources(node, hb) };
  }

  async function rentableNodes(nodes) {
    const measured = await Promise.all(nodes.map(liveResources));
    return measured.filter((n) => n.cpu_cores > 0 && n.ram_mb > 0);
  }

  async function nodeJobLimits(nodeId, useGpu) {
    const { rows } = await pool.query(
      'SELECT node_id, cpu_cores, ram_mb, reserved_ram_mb, gpu_model, gpu_vram_mb FROM compute_nodes WHERE node_id=$1',
      [nodeId]);
    const node = await liveResources(rows[0]);
    if (!node.cpu_cores || !node.ram_mb) throw new NodeRefused('worker_capacity_unavailable');
    if (useGpu && !node.gpu_available) throw new NodeRefused('gpu_unavailable_on_node');
    return { memoryMb: node.ram_mb, cpus: node.cpu_cores };
  }

  const questionLimiter = rateLimit({ windowMs: 15 * 60_000, max: 5, keyFn: (req) => `support:${req.ip}` });

  app.post('/support/questions', questionLimiter, async (req, res) => {
    const { email, question } = req.body ?? {};
    const replyTo = typeof email === 'string' ? email.trim() : '';
    const text = typeof question === 'string' ? question.trim() : '';
    const isEmail = (value) => value.length <= 254 && /^[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+$/.test(value);
    if (!isEmail(replyTo) || text.length < 10 || text.length > 2000) {
      return res.status(400).json({ error: 'invalid_question' });
    }
    const recipient = supportEmail?.trim() ?? '';
    if (!isEmail(recipient) || !supportEmailSender) {
      return res.status(503).json({ error: 'support_email_unavailable' });
    }
    try {
      const result = await supportEmailSender.send({
        to: recipient, replyTo, subject: 'Question from NODEVA FAQ',
        text: `Reply email: ${replyTo}\n\n${text}`,
      });
      if (!result?.accepted?.length) throw new Error('Mail provider did not accept the support message');
      res.status(201).json({ sent: true });
    } catch (error) {
      logger.warn('support question delivery failed', { code: error.code });
      res.status(502).json({ error: 'question_delivery_failed' });
    }
  });

  // --- auth ------------------------------------------------------------

  app.post('/auth/signup', browserSession, signupLimiter, async (req, res, next) => {
    try {
      const { email, password, display_name } = req.body;
      if (!email || !password || !display_name) {
        return res.status(400).json({ error: 'email, password, and display_name are required' });
      }
      let hash;
      try {
        hash = await hashPassword(password);
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }
      const { rows } = await pool.query(
        `WITH account AS (
           INSERT INTO users (email, password_hash, display_name)
           VALUES ($1,$2,$3) RETURNING user_id, email, display_name
         ), audit AS (
           INSERT INTO account_sign_ins (user_id, event) SELECT user_id, 'signup' FROM account
         )
         SELECT * FROM account`,
        [email, hash, display_name]);
      const user = rows[0];
      const token = signSession(jwtSecret, { userId: user.user_id, email: user.email });
      sendSession(req, res, token, { id: user.user_id, email: user.email, display_name: user.display_name }, 201);
    } catch (e) {
      // Unique violation on email -- don't reveal via a different status code
      // whether an email is registered beyond what "signup failed" already
      // implies; 409 with a generic reason is enough for this MVP's threat
      // model (this is not trying to defend against email enumeration via
      // timing, only against a needlessly specific error message).
      if (e.code === '23505') return res.status(409).json({ error: 'email already registered' });
      next(e);
    }
  });

  app.post(['/auth/login', '/admin/dashboard/login'], browserSession, loginLimiterByIp, loginLimiterByEmail, async (req, res, next) => {
    try {
      const { email, password } = req.body;
      const { rows } = await pool.query(
        'SELECT user_id, email, display_name, password_hash, account_status, session_version FROM users WHERE email = $1',
        [email]);
      const user = rows[0];
      // Constant-shape response whether the email exists or the password is
      // wrong -- run verifyPassword against a hash either way (a real one, or
      // this fixed dummy) so a missing account does not respond measurably
      // faster than a wrong password, which would let an attacker enumerate
      // registered emails by timing.
      const hashToCheck = user?.password_hash ?? DUMMY_HASH_FOR_TIMING_SAFETY;
      const ok = await verifyPassword(password ?? '', hashToCheck);
      if (!user || !ok) {
        return res.status(401).json({ error: 'invalid email or password' });
      }
      if (user.account_status !== 'active') {
        return res.status(403).json({ error: `account is ${user.account_status}` });
      }
      const adminLogin = req.path.toLowerCase().replace(/\/$/, '') === '/admin/dashboard/login';
      if (adminLogin && !isDashboardAdmin(user.user_id)) {
        return res.status(403).json({ error: 'admin_access_required' });
      }
      await pool.query('INSERT INTO account_sign_ins (user_id, event) VALUES ($1, $2)',
        [user.user_id, adminLogin ? 'admin_login' : 'login']);
      const token = signSession(jwtSecret, { userId: user.user_id, email: user.email, sessionVersion: user.session_version });
      sendSession(req, res, token, { id: user.user_id, email: user.email, display_name: user.display_name });
    } catch (e) { next(e); }
  });

  app.get('/auth/session', (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); }, auth, async (req, res, next) => {
    try {
      const { rows: [user] } = await pool.query('SELECT user_id AS id, email, display_name FROM users WHERE user_id=$1', [req.userId]);
      res.json({ user });
    } catch (e) { next(e); }
  });

  app.post(['/auth/logout', '/admin/dashboard/logout'], auth, async (req, res, next) => {
    try {
      await pool.query('DELETE FROM revoked_sessions WHERE expires_at <= now()');
      await pool.query(`INSERT INTO revoked_sessions (token_hash, expires_at)
        VALUES ($1, to_timestamp($2)) ON CONFLICT DO NOTHING`, [req.sessionTokenHash, req.sessionExpiresAt]);
      res.clearCookie(SESSION_COOKIE, cookieOptions(req)).sendStatus(204);
    } catch (e) { next(e); }
  });

  // Always the same generic response whether the email exists or not --
  // the SAME email-enumeration reasoning as login's timing-safe compare,
  // applied to the response body instead of response time. A password-reset
  // endpoint that says "no account with that email" is a very convenient
  // oracle for finding out who has an account here.
  app.post('/auth/forgot-password', forgotPasswordLimiter, async (req, res, next) => {
    if (!mailer) return res.status(503).json({ error: 'password_reset_unavailable' });
    const GENERIC_RESPONSE = { message: 'If an account exists for that email, a reset link has been sent.' };
    try {
      const { email } = req.body;
      const { rows } = await pool.query('SELECT user_id FROM users WHERE email = $1', [email ?? '']);
      const user = rows[0];
      if (user) {
        const { token, tokenHash, expiresAt } = generateResetToken();
        // Invalidate any earlier outstanding token for this user first --
        // only the most recently requested reset link should ever work, so
        // an old email sitting in an inbox cannot
        // be used after the user has already asked for a newer one.
        await pool.query(
          "UPDATE password_reset_tokens SET used_at = now() WHERE user_id = $1 AND used_at IS NULL",
          [user.user_id]);
        await pool.query(
          `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1,$2,$3)`,
          [user.user_id, tokenHash, expiresAt]);
        const resetUrl = `${frontendUrl}/reset-password?token=${token}`;
        await mailer.send({
          to: email,
          subject: 'Reset your NODEVA password', text: resetPasswordEmailBody(resetUrl),
        }).catch(() => logger.error('failed to send password reset email'));
      }
      res.json(GENERIC_RESPONSE);
    } catch (e) { next(e); }
  });

  app.post('/auth/reset-password', resetPasswordLimiter, async (req, res, next) => {
    try {
      const { token, new_password } = req.body;
      if (!token || !new_password) {
        return res.status(400).json({ error: 'token and new_password are required' });
      }
      const tokenHash = hashResetToken(token);
      const { rows } = await pool.query(
        `SELECT * FROM password_reset_tokens
          WHERE token_hash = $1 AND used_at IS NULL AND expires_at > now()`,
        [tokenHash]);
      const resetRow = rows[0];
      // One generic error for "no such token", "already used", and
      // "expired" -- same reasoning as everywhere else in this file:
      // distinguishing them tells a prober which guesses are close.
      if (!resetRow) return res.status(400).json({ error: 'invalid_or_expired_token' });

      let hash;
      try {
        hash = await hashPassword(new_password);
      } catch (e) {
        return res.status(400).json({ error: e.message });
      }

      const result = await pool.query(`WITH consumed AS (
        UPDATE password_reset_tokens SET used_at=now()
         WHERE token_id=$2 AND used_at IS NULL AND expires_at > now()
         RETURNING user_id
      ) UPDATE users SET password_hash=$1, session_version=session_version+1
         WHERE user_id IN (SELECT user_id FROM consumed)`, [hash, resetRow.token_id]);
      if (!result.rowCount) return res.status(400).json({ error: 'invalid_or_expired_token' });
      res.json({ message: 'password updated' });
    } catch (e) { next(e); }
  });

  // --- providers ------------------------------------------------------------

  // Any authenticated user can become a provider -- matches the master
  // design's "a user can potentially also become a provider" (a single
  // account, not two separate signups). Idempotent: calling it again for an
  // already-provider user returns their existing provider_id rather than
  // erroring, since "become a provider" is a state, not a one-shot action.
  app.post('/providers/me', auth, async (req, res, next) => {
    try {
      const existing = await pool.query(
        'SELECT provider_id FROM providers WHERE user_id = $1', [req.userId]);
      if (existing.rows[0]) {
        return res.json({ provider_id: existing.rows[0].provider_id });
      }
      const { rows } = await pool.query(
        'INSERT INTO providers (user_id) VALUES ($1) RETURNING provider_id', [req.userId]);
      res.status(201).json({ provider_id: rows[0].provider_id });
    } catch (e) { next(e); }
  });

  // Everything a provider dashboard needs in one round trip: their nodes
  // (with live status merged from the hub -- compute_nodes.status is
  // advisory, updated on presence change, so it can lag a clean disconnect
  // by nothing but is still cross-checked against hub.isOnline() the same
  // way search does), live hardware telemetry from the last heartbeat,
  // reputation, and earnings broken into the buckets a real dashboard shows
  // (available/today/week/month) -- not just a lifetime total, which is not
  // what "how did I do today" actually asks.
  app.get('/providers/me/dashboard', auth, async (req, res, next) => {
    try {
      const providerRow = await pool.query(
        'SELECT provider_id, rep_jobs_total, rep_jobs_failed FROM providers WHERE user_id = $1',
        [req.userId]);
      if (!providerRow.rows[0]) {
        return res.status(404).json({ error: 'not a provider yet -- call POST /providers/me first' });
      }
      const provider = providerRow.rows[0];

      const nodesResult = await pool.query(
        `SELECT node_id, gpu_model, gpu_vram_mb, cpu_cores, ram_mb, reserved_ram_mb, price_paise_hr,
                status, cuda_version, last_seen_at, created_at, disconnected_at, disconnect_warnings, encode(public_key, 'hex') AS public_key_hex,
                (SELECT min(${retirementDeadline}) FROM reservations r WHERE r.node_id=n.node_id
                  AND (r.status='running' OR (r.status='confirmed' AND r.slot @> n.disconnected_at))) AS retirement_deadline
           FROM compute_nodes n
          WHERE provider_id = $1 AND status <> 'draining'
          ORDER BY created_at DESC`,
        [provider.provider_id]);
      const nodeIds = nodesResult.rows.map((n) => n.node_id);
      const [availabilityResult, bookedResult] = nodeIds.length ? await Promise.all([
        pool.query(
          `SELECT node_id, window_start, window_end FROM node_availability
            WHERE node_id = ANY($1::uuid[]) AND window_end >= now()
            ORDER BY window_start`, [nodeIds]),
        pool.query(
          `SELECT reservation_id, node_id, lower(slot) AS starts_at, upper(slot) AS ends_at, status
             FROM reservations
            WHERE node_id = ANY($1::uuid[])
              AND status IN ('held','confirmed','running')
              AND upper(slot) >= now()
            ORDER BY lower(slot)`, [nodeIds]),
      ]) : [{ rows: [] }, { rows: [] }];
      const availabilityByNode = new Map();
      for (const window of availabilityResult.rows) {
        const list = availabilityByNode.get(window.node_id) ?? [];
        list.push({ start: window.window_start.getTime(), end: window.window_end.getTime() });
        availabilityByNode.set(window.node_id, list);
      }
      const bookingsByNode = new Map();
      for (const booking of bookedResult.rows) {
        const list = bookingsByNode.get(booking.node_id) ?? [];
        list.push({
          reservation_id: booking.reservation_id,
          start: booking.starts_at.getTime(), end: booking.ends_at.getTime(), status: booking.status,
        });
        bookingsByNode.set(booking.node_id, list);
      }
      const nodes = await Promise.all(nodesResult.rows.map(async (n) => {
        const online = hub.isOnline(n.node_id);
        const hb = online ? await readHeartbeat(n.node_id) : null;
        const availability = availabilityByNode.get(n.node_id) ?? [];
        const bookings = bookingsByNode.get(n.node_id) ?? [];
        const hasOpenWindow = subtractBusy(availability, bookings)
          .some(({ start, end }) => end > Math.max(start, Date.now() + 60_000));
        // hub.isOnline() reflects the live socket right now; n.status is the
        // last presence event Postgres was told about. They can disagree for
        // an instant around a reconnect -- report both rather than picking
        // one and hiding a real transient state from the person watching it.
        return {
          ...n,
          online,
          retirement_deadline: !online && n.disconnect_warnings ? n.retirement_deadline?.getTime() ?? null : null,
          rentable: online ? rentableResources(n, hb) : null,
          heartbeat: hb ? { ...hb, age_ms: Date.now() - hb.received_at } : null,
          hardware_mismatch: checkHardwareMismatch(n, hb),
          availability, bookings, has_open_window: hasOpenWindow,
        };
      }));

      // Buckets computed in one query rather than four round trips. FILTER
      // is the readable way to express "same aggregate, different WHERE" in
      // Postgres without four separate SUMs each needing their own subquery.
      // Postgres promotes SUM(bigint) to NUMERIC, not BIGINT -- our type
      // parser (db/pool.js) only overrides OID 20 (int8), so an uncast SUM
      // here comes back from node-pg as a STRING, silently, no error, no
      // NaN, just "0" !== 0 the first time anything compares it. Every
      // amount in this schema is documented to stay within
      // Number.isSafeInteger range, so casting back to bigint is exactly as
      // safe as the rest of the codebase already assumes.
      const earningsRow = await pool.query(
        `SELECT
            (SELECT COALESCE(SUM(provider_paise), 0)::bigint FROM provider_earnings
              WHERE provider_id=$1 AND released_at IS NULL) AS pending_paise,
            (SELECT min(release_at) FROM provider_earnings
              WHERE provider_id=$1 AND released_at IS NULL AND provider_paise > 0) AS next_release_at,
            COALESCE(SUM(e.amount_paise), 0)::bigint AS available_paise,
            COALESCE(SUM(e.amount_paise) FILTER (WHERE e.created_at >= now() - interval '1 day'), 0)::bigint AS today_paise,
            COALESCE(SUM(e.amount_paise) FILTER (WHERE e.created_at >= now() - interval '7 days'), 0)::bigint AS week_paise,
            COALESCE(SUM(e.amount_paise) FILTER (WHERE e.created_at >= now() - interval '30 days'), 0)::bigint AS month_paise
           FROM ledger_entries e
           JOIN ledger_accounts a ON a.account_id = e.account_id
          WHERE a.kind = 'provider_balance' AND a.owner_provider_id = $1`,
        [provider.provider_id]);

      // A provider's rep_jobs_failed can move for a reason that never shows
      // up anywhere else on this dashboard: a duplicate-execution mismatch
      // on one of their nodes, resolved (or still pending resolution) via a
      // third-node tiebreaker (jobs/verification.js, resolveDisputeTiebreaker
      // in this file). Without this, a provider sees their reliability
      // number move and has no way to find out why. LEFT JOIN so a dispute
      // that hasn't been tiebroken yet still shows up, with resolution null.
      //
      // Joined via jobs.verification_group_id, NOT via
      // vindicated/at_fault_reservation_id -- caught live: an 'inconclusive'
      // verdict leaves BOTH of those columns NULL (nothing was attributed),
      // so a join keyed on them can never match an inconclusive resolution,
      // and a genuinely resolved dispute would sit forever labeled "awaiting
      // tiebreaker". The group id is the one thing every resolution always
      // has, resolved or not.
      const disputesResult = await pool.query(
        `SELECT r.reservation_id, r.node_id, r.updated_at AS disputed_at,
                dr.verdict, dr.vindicated_reservation_id, dr.at_fault_reservation_id
           FROM reservations r
           JOIN compute_nodes cn ON cn.node_id = r.node_id
           JOIN jobs j ON j.reservation_id = r.reservation_id
           LEFT JOIN dispute_resolutions dr ON dr.verification_group_id = j.verification_group_id
          WHERE cn.provider_id = $1 AND r.status = 'disputed'
          ORDER BY r.updated_at DESC
          LIMIT 20`,
        [provider.provider_id]);
      const disputes = disputesResult.rows.map((d) => ({
        reservation_id: d.reservation_id,
        node_id: d.node_id,
        disputed_at: d.disputed_at,
        resolution: d.verdict ? {
          verdict: d.verdict,
          outcome: d.at_fault_reservation_id === d.reservation_id ? 'at_fault'
            : d.vindicated_reservation_id === d.reservation_id ? 'vindicated'
              : null, // inconclusive: this reservation is named on neither side
        } : null, // no tiebreaker requested (yet) for this dispute
      }));

      res.json({
        provider_id: provider.provider_id,
        reputation: {
          jobs_total: provider.rep_jobs_total,
          jobs_failed: provider.rep_jobs_failed,
          reliability: provider.rep_jobs_total > 0
            ? 1 - provider.rep_jobs_failed / provider.rep_jobs_total
            : null, // no jobs yet -- null, not a misleading 100% or 0%
        },
        earnings: earningsRow.rows[0],
        nodes,
        disputes,
      });
    } catch (e) { next(e); }
  });

  // --- node enrollment -------------------------------------------------------

  // Requires the caller to already be a provider (via /providers/me) and
  // derives provider_id from THEIR session -- previously this trusted a
  // provider_id sent in the request body, so anyone could enroll a node
  // under a provider account that was not theirs. The worker process is not
  // the one authenticating here; in practice a human enrolls the node's
  // public key through this endpoint (or a future provider dashboard) once,
  // then hands the worker its keypair to run with.
  app.post('/nodes', auth, async (req, res, next) => {
    try {
      const providerRow = await pool.query(
        'SELECT provider_id FROM providers WHERE user_id = $1', [req.userId]);
      if (!providerRow.rows[0]) {
        return res.status(403).json({ error: 'call POST /providers/me first' });
      }
      const { public_key_hex, gpu_model, gpu_vram_mb,
              cpu_cores, ram_mb, price_paise_hr, cuda_version, reserved_ram_mb } = req.body;
      if (reserved_ram_mb !== undefined && !validRamReserve(reserved_ram_mb)) {
        return res.status(400).json({ error: 'invalid_ram_reserve' });
      }
      const gpuModel = gpu_model || null;
      const gpuVramMb = gpuModel ? Number(gpu_vram_mb) : 0;
      if (typeof public_key_hex !== 'string' || !/^[0-9a-f]{64}$/i.test(public_key_hex)) {
        return res.status(400).json({ error: 'public_key_hex must decode to 32 bytes' });
      }
      const pub = Buffer.from(public_key_hex, 'hex');
      // GPU is optional: CPU-only workers are useful compute nodes too.
      // Specs remain positive for the actual CPU, RAM, and price fields.
      const positiveFields = { cpu_cores, ram_mb, price_paise_hr };
      for (const [field, value] of Object.entries(positiveFields)) {
        if (!(Number(value) > 0)) {
          return res.status(400).json({ error: `${field} must be greater than 0` });
        }
      }
      if (gpuModel && !(gpuVramMb > 0)) {
        return res.status(400).json({ error: 'gpu_vram_mb must be greater than 0 when a GPU is listed' });
      }

      // compute_nodes.public_key is UNIQUE, and a real, live-caught gap
      // followed directly from that: retiring a node (POST
      // /nodes/:id/retire) never freed up its key, so once the
      // ~-expansion fix (identity.py) made a machine's identity correctly
      // STABLE across runs, retiring became a one-way trap -- the exact
      // same physical machine could never re-enroll, ever, because its
      // own retired row still owned the key forever. A public key
      // identifies a physical machine, not a single listing's lifetime;
      // re-enrolling a machine you already own and already retired should
      // reactivate that listing with the fresh specs, not be rejected.
      const existing = await pool.query(
        'SELECT node_id, provider_id, status FROM compute_nodes WHERE public_key = $1', [pub]);
      if (existing.rows[0]) {
        const conflict = existing.rows[0];
        if (conflict.provider_id !== providerRow.rows[0].provider_id) {
          // Deliberately the same generic message regardless of whose it
          // is or what state it's in -- confirming another account
          // already holds this exact key is itself information a caller
          // has no legitimate reason to get more specific about.
          return res.status(409).json({ error: 'a node with this public key is already enrolled' });
        }
        if (conflict.status !== 'draining') {
          return res.status(409).json({
            node_id: conflict.node_id,
            error: 'This identity already has a listing. Use its reconnect command in My Machines.',
          });
        }
        await pool.query(
          `UPDATE compute_nodes
              SET gpu_model = $2, gpu_vram_mb = $3, cpu_cores = $4, ram_mb = $5,
                  price_paise_hr = $6, cuda_version = $7, status = 'enrolling', disconnected_at=NULL, disconnect_warnings=0,
                  reserved_ram_mb = COALESCE($8, reserved_ram_mb)
            WHERE node_id = $1`,
          [conflict.node_id, gpuModel, gpuVramMb, cpu_cores, ram_mb,
           price_paise_hr, cuda_version ?? null, reserved_ram_mb ?? null]);
        return res.status(200).json({ node_id: conflict.node_id, reactivated: true });
      }

      const { rows } = await pool.query(
        `INSERT INTO compute_nodes
           (provider_id, public_key, gpu_model, gpu_vram_mb, cpu_cores, ram_mb,
            price_paise_hr, cuda_version, reserved_ram_mb)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING node_id`,
        [providerRow.rows[0].provider_id, pub, gpuModel, gpuVramMb, cpu_cores, ram_mb,
         price_paise_hr, cuda_version ?? null, reserved_ram_mb ?? null]);
      res.status(201).json({ node_id: rows[0].node_id });
    } catch (e) {
      // Still possible under a genuine race (two concurrent enrollment
      // requests for the same brand-new key) even with the pre-check
      // above -- the SELECT-then-branch above is not atomic with the
      // INSERT. A raw 500 leaking the Postgres message here was the
      // original live-caught rough edge; kept as a last-resort net.
      if (e.code === '23505') {
        return res.status(409).json({ error: 'a node with this public key is already enrolled' });
      }
      next(e);
    }
  });

  app.post('/nodes/:id/readiness-test', auth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT 1 FROM compute_nodes n JOIN providers p USING (provider_id)
          WHERE n.node_id=$1 AND p.user_id=$2 AND n.status <> 'draining'`,
        [req.params.id, req.userId]);
      if (!rows.length) return res.status(404).json({ error: 'not_found' });

      const heartbeat = await readHeartbeat(req.params.id);
      if (!hub.isOnline(req.params.id)) return res.status(409).json({ error: 'node_offline' });
      if (heartbeat?.docker_reachable !== true) {
        return res.status(409).json({ error: 'readiness_unavailable' });
      }
      res.status(202).json(await hub.requestReadinessTest(req.params.id));
    } catch (error) {
      if (error instanceof NodeRefused) return res.status(409).json({ error: error.reason });
      if (error instanceof NodeOffline) return res.status(409).json({ error: 'node_offline' });
      if (error instanceof NodeTimeout) return res.status(504).json({ error: 'readiness_request_timeout' });
      next(error);
    }
  });

  app.patch('/nodes/:id/ram-reserve', auth, async (req, res, next) => {
    const reserve = req.body?.reserved_ram_mb;
    if (!validRamReserve(reserve)) {
      return res.status(400).json({ error: 'invalid_ram_reserve' });
    }
    let client;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      const { rows: [node] } = await client.query(
        `SELECT n.node_id FROM compute_nodes n JOIN providers p USING (provider_id)
          WHERE n.node_id=$1 AND p.user_id=$2 AND n.status <> 'draining' FOR UPDATE OF n`,
        [req.params.id, req.userId]);
      if (!node) return res.status(404).json({ error: 'not_found' });
      const hb = await readHeartbeat(node.node_id);
      if (!hub.isOnline(node.node_id) || !Number.isSafeInteger(hb?.ram_mb)) {
        return res.status(409).json({ error: 'host_ram_unavailable' });
      }
      if (reserve >= hb.ram_mb) {
        return res.status(400).json({ error: 'invalid_ram_reserve' });
      }
      const bookings = await client.query(
        `SELECT 1 FROM reservations WHERE node_id=$1 AND status IN ('held','confirmed','running')
           AND (status='running' OR upper(slot)>now()) LIMIT 1`, [node.node_id]);
      if (bookings.rowCount) return res.status(409).json({ error: 'ram_reserve_has_bookings' });
      await client.query('UPDATE compute_nodes SET reserved_ram_mb=$2 WHERE node_id=$1', [node.node_id, reserve]);
      await client.query('COMMIT');
      client.release();
      client = null;
      res.json({ reserved_ram_mb: reserve });
    } catch (error) { next(error); }
    finally {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
    }
  });

  // Manual and automatic retirement share one transaction. Lock the node
  // before its bookings, as the booking insert also locks the node.
  async function retireListing(nodeId, userId, disconnectedAt = null) {
    const client = await pool.connect();
    const jobs = [];
    const groups = new Set();
    const refunds = [];
    try {
      await client.query('BEGIN');
      const { rows: [node] } = await client.query(
        `SELECT n.status, n.disconnected_at::text AS disconnected_at FROM compute_nodes n JOIN providers p USING (provider_id)
          WHERE n.node_id=$1 AND ($2::uuid IS NULL OR p.user_id=$2) FOR UPDATE OF n`, [nodeId, userId]);
      if (!node || node.status === 'draining' || (disconnectedAt &&
          (node.status !== 'offline' || hub.isOnline(nodeId) ||
           node.disconnected_at !== disconnectedAt))) {
        await client.query('ROLLBACK');
        return Boolean(node);
      }
      const { rows: bookings } = await client.query(
        `SELECT reservation_id, status, slot @> now() AS current_slot, upper(slot) AS ends_at, upper(slot)>now() AS ends_early FROM reservations
          WHERE node_id=$1 AND status IN ('pending','held','confirmed','running')
          ORDER BY reservation_id FOR UPDATE`, [nodeId]);
      if (disconnectedAt && !bookings.some(b => b.status === S.RUNNING || (b.status === S.CONFIRMED && b.current_slot))) {
        await client.query('ROLLBACK');
        return true;
      }
      await client.query("UPDATE compute_nodes SET status='draining', disconnected_at=NULL, disconnect_warnings=0 WHERE node_id=$1", [nodeId]);
      for (const booking of bookings) {
        const id = booking.reservation_id;
        if (booking.status === S.HELD || booking.status === S.PENDING) {
          await client.query("UPDATE reservations SET status='cancelled', updated_at=now() WHERE reservation_id=$1", [id]);
          continue;
        }
        const { rows: [job] } = await client.query(
          `SELECT job_id, status, verification_group_id, provider_stopped FROM jobs
            WHERE reservation_id=$1 ORDER BY created_at DESC LIMIT 1 FOR UPDATE`, [id]);
        if (job && !job.provider_stopped && TERMINAL_JOB_STATUSES.has(job.status) && booking.status === S.RUNNING) continue;
        if (job && !job.provider_stopped && !TERMINAL_JOB_STATUSES.has(job.status)) {
          await client.query(
            `UPDATE jobs SET status='cancelled', completed_at=now(), provider_stopped=true,
                compute_seconds=GREATEST(0, floor(extract(epoch FROM LEAST(COALESCE($2::timestamptz, statement_timestamp()), $3::timestamptz) - started_at)))
              WHERE job_id=$1`, [job.job_id, disconnectedAt, booking.ends_at]);
          jobs.push(job.job_id);
        }
        if (job?.verification_group_id) groups.add(job.verification_group_id);
        // Exclude idle time, outages and the grace period.
        const result = await settleReservation(pool, id, S.FAILED_PROVIDER, 0, razorpay, booking.status,
          { retirementClient: client, prorate: Boolean(disconnectedAt) || booking.ends_early });
        if (result.error) throw new Error(result.error);
        if (result.refunded_paise > 0) refunds.push(id);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    if (hub.isOnline(nodeId)) {
      await Promise.allSettled(jobs.map(jobId => hub.cancelJob(nodeId, jobId)));
      rawHub.disconnect(nodeId);
    }
    for (const group of groups) {
      await settleVerificationGroup(pool, razorpay, group, hub);
    }
    for (const id of refunds) await submitSettlementRefund(pool, razorpay, id);
    return true;
  }

  app.post('/nodes/:id/retire', auth, async (req, res, next) => {
    try {
      if (!await retireListing(req.params.id, req.userId)) return res.status(404).json({ error: 'not_found' });
      res.json({ ok: true });
    } catch (e) { next(e); }
  });

  // The browse catalogue: what a buyer could rent right now WITHOUT having
  // to state requirements first, which /search demands.
  //
  // This used to be a raw dump of every row in compute_nodes, ordered by
  // newest. Nothing consumed it (api.js exported a listNodes() no component
  // ever called), and the shape was wrong for anything that might: it
  // included 'draining' nodes the provider had already retired, reported a
  // `status` column the hub can contradict, and carried no availability at
  // all -- so a caller could not tell which listings were actually bookable.
  // browseCatalogue applies exactly the bar /search applies; see its own
  // comment.
  app.get('/nodes', async (req, res, next) => {
    try {
      const nodes = await browseCatalogue(pool, hub);
      res.json({ nodes: await rentableNodes(nodes) });
    } catch (e) { next(e); }
  });

  // Previously anyone could add availability windows to ANY node -- e.g.
  // advertising a competitor's GPU as available 24/7 at a price the actual
  // owner never set, or the reverse (no direct exploit there, but no reason
  // to leave it open). Ownership check mirrors /nodes above.
  app.post('/nodes/:id/availability', auth, async (req, res, next) => {
    try {
      const owned = await pool.query(
        `SELECT 1 FROM compute_nodes n JOIN providers p ON p.provider_id = n.provider_id
          WHERE n.node_id = $1 AND p.user_id = $2`,
        [req.params.id, req.userId]);
      if (!owned.rows[0]) return res.status(404).json({ error: 'not_found' });
      const { window_start, window_end } = req.body;
      await pool.query(
        'INSERT INTO node_availability (node_id, window_start, window_end) VALUES ($1,$2,$3)',
        [req.params.id, new Date(window_start), new Date(window_end)]);
      res.status(201).end();
    } catch (e) { next(e); }
  });

  app.delete('/nodes/:id/availability', auth, async (req, res, next) => {
    try {
      const owned = await pool.query(
        `SELECT 1 FROM compute_nodes n JOIN providers p ON p.provider_id = n.provider_id
          WHERE n.node_id = $1 AND p.user_id = $2`,
        [req.params.id, req.userId]);
      if (!owned.rows[0]) return res.status(404).json({ error: 'not_found' });
      const { window_start, window_end } = req.body;
      const removed = await pool.query(
        `DELETE FROM node_availability
          WHERE node_id = $1 AND window_start = $2 AND window_end = $3
          RETURNING availability_id`,
        [req.params.id, new Date(window_start), new Date(window_end)]);
      if (!removed.rowCount) return res.status(404).json({ error: 'availability_window_not_found' });
      res.json({ removed: true });
    } catch (e) { next(e); }
  });

  // --- search ------------------------------------------------------------

  app.post('/search', searchLimiter, async (req, res, next) => {
    try {
      const req_ = req.body;
      const now = Date.now();
      if (!Number.isSafeInteger(req_?.starts_at) || !Number.isSafeInteger(req_?.ends_at) ||
          req_.starts_at < now || req_.ends_at <= req_.starts_at) {
        return res.status(400).json({ error: 'invalid_search_window' });
      }
      const candidates = await searchCandidates(pool, hub, req_);
      const ranked = rank(await rentableNodes(candidates), req_, req_.mode ?? 'best_value');
      if (ranked.length) return res.json({ results: ranked });
      const laterCandidates = await searchCandidates(pool, hub, req_, { includeLaterWindows: true });
      const available = await rentableNodes(laterCandidates);
      res.json({ results: ranked, next_slot: nextBookableSlot(available, req_, Date.now()) });
    } catch (e) { next(e); }
  });

  // --- reservations --------------------------------------------------------

  // Lock-then-capture, in that order (see docs/reservation-protocol.md).
  // Money is never touched until the node has signed a receipt.
  // user_id comes from the session, never the request body -- previously a
  // caller could book (and later confirm/run jobs on) a reservation under
  // ANY user_id they cared to type in, since nothing verified they owned it.
  app.post('/reservations', auth, reservationLimiter, async (req, res, next) => {
    const { node_id, starts_at, ends_at, requirements } = req.body;
    const user_id = req.userId;
    try {
      // Slot timestamps are epoch milliseconds throughout the signed worker
      // protocol. Reject malformed, non-future, and empty windows before they
      // reach SQLite (where mixed string/number timestamps are unsafe).
      const now = Date.now();
      if (!Number.isSafeInteger(starts_at) || !Number.isSafeInteger(ends_at) ||
          starts_at < now || ends_at <= starts_at) {
        return res.status(400).json({ error: 'invalid_reservation_window' });
      }

      // Opportunistic reconciliation before touching the exclusion
      // constraint: a hold the node already gave up on (its TTL elapsed)
      // but that the platform never got around to expiring would otherwise
      // block this exact booking with a false conflict -- confirmed by
      // hand: the node happily signs a fresh receipt for the "conflicting"
      // window, which then goes nowhere because our own stale row rejects
      // the insert. Scoped to this node so it stays cheap on a hot path;
      // the periodic sweep in index.js catches everything else.
      await expireStaleHolds(pool, { nodeId: node_id });

      const nodeRow = await pool.query(
        `SELECT n.node_id, n.price_paise_hr, n.cpu_cores, n.ram_mb, n.reserved_ram_mb, n.gpu_model, n.gpu_vram_mb, n.status,
                EXISTS (
                  SELECT 1 FROM node_availability a
                   WHERE a.node_id = n.node_id
                     AND a.window_start <= $2 AND a.window_end >= $3
                ) AS window_available
           FROM compute_nodes n WHERE n.node_id = $1`,
        [node_id, new Date(starts_at), new Date(ends_at)]);
      if (!nodeRow.rows[0]) return res.status(404).json({ error: 'unknown node' });
      if (!nodeRow.rows[0].window_available) {
        return res.status(409).json({ error: 'window_not_available' });
      }
      if (nodeRow.rows[0].status !== 'online' || !hub.isOnline(node_id)) {
        return res.status(409).json({ error: 'node_offline' });
      }
      const capacity = await liveResources(nodeRow.rows[0]);
      if (!capacity.cpu_cores || !capacity.ram_mb) {
        return res.status(409).json({ error: 'worker_capacity_unavailable' });
      }
      if (requirements) {
        const minimums = [requirements.min_cpu_cores, requirements.min_ram_mb, requirements.min_vram_mb];
        if (!minimums.every((n) => Number.isSafeInteger(n) && n >= 0)) {
          return res.status(400).json({ error: 'invalid_resource_requirements' });
        }
        if (capacity.cpu_cores < minimums[0] || capacity.ram_mb < minimums[1] ||
            capacity.gpu_vram_mb < minimums[2] ||
            (requirements.max_price_paise_hr != null &&
             capacity.price_paise_hr > requirements.max_price_paise_hr)) {
          return res.status(409).json({ error: 'worker_capacity_changed' });
        }
      }
      if (starts_at <= Date.now()) {
        return res.status(400).json({ error: 'invalid_reservation_window' });
      }
      const pricePaiseHr = nodeRow.rows[0].price_paise_hr;
      const quotedPaise = quote(pricePaiseHr, new Date(starts_at), new Date(ends_at));

      const reservationId = crypto.randomUUID();

      let receiptMsg;
      try {
        receiptMsg = await hub.requestReservation(node_id, {
          reservationId, startsAt: starts_at, endsAt: ends_at, pricePaiseHr,
        });
      } catch (e) {
        if (e instanceof NodeOffline) return res.status(409).json({ error: 'node_offline' });
        if (e instanceof NodeRefused) return res.status(409).json({ error: e.reason });
        if (e instanceof NodeTimeout) return res.status(504).json({ error: 'node_unresponsive' });
        throw e;
      }

      const nodeKeyRow = await pool.query(
        'SELECT public_key FROM compute_nodes WHERE node_id = $1', [node_id]);
      const admission = admitReceipt({
        publicKeyRaw: nodeKeyRow.rows[0].public_key,
        body: receiptMsg.body,
        signature: Buffer.from(receiptMsg.signature_hex, 'hex'),
        expected: {
          node_id, reservation_id: reservationId,
          starts_at, ends_at, price_paise_hr: pricePaiseHr,
        },
      });
      if (!admission.ok) {
        // The node signed something, but not the thing we asked for. Treat as
        // a refusal rather than trusting a malformed or manipulated receipt.
        return res.status(502).json({ error: `invalid_receipt:${admission.reason}` });
      }

      // Serialize with RAM changes after the worker round trip. If the
      // provider changed the reserve in flight, discard the stale hold.
      const inserted = await pool.query(
        `WITH current_node AS (
           SELECT node_id FROM compute_nodes WHERE node_id=$2 AND status='online'
             AND reserved_ram_mb IS NOT DISTINCT FROM $12::integer FOR UPDATE
         )
         INSERT INTO reservations
           (reservation_id, node_id, user_id, slot, price_paise_hr, quoted_paise,
            status, receipt_sig, receipt_body, hold_expires_at, reserved_gpu_model)
         SELECT $1,node_id,$3,tstzrange($4,$5),$6,$7,'held',$8,$9,$10,$11 FROM current_node`,
        [reservationId, node_id, user_id, new Date(starts_at), new Date(ends_at),
         pricePaiseHr, quotedPaise,
         Buffer.from(receiptMsg.signature_hex, 'hex'), receiptMsg.body,
         new Date(receiptMsg.body.hold_expires_at), capacity.gpu_model, nodeRow.rows[0].reserved_ram_mb]);
      if (!inserted.rowCount) {
        await hub.releaseReservation(node_id, reservationId).catch(() => {});
        return res.status(409).json({ error: 'worker_capacity_changed' });
      }

      reservationsCreatedTotal.inc();
      res.status(201).json({
        reservation_id: reservationId, status: S.HELD, quoted_paise: quotedPaise,
        hold_expires_at: receiptMsg.body.hold_expires_at,
        reserved_gpu_model: capacity.gpu_model,
      });
    } catch (e) {
      // A double-booking slipping past the node (shouldn't happen, but the DB
      // is the last line of defense) surfaces as our GiST exclusion violation.
      if (e.code === '23P01') return res.status(409).json({ error: 'slot_conflict' });
      next(e);
    }
  });

  // Read-only status check, ownership-scoped the same way every other
  // reservation route is (404, not 403, on mismatch -- see the comment
  // below on /confirm for why). Added specifically so a client can poll
  // whether a reservation reached 'disputed' -- a job's own GET /jobs/:id
  // still reports its own outcome (e.g. 'succeeded') even when the
  // RESERVATION was disputed by a verification mismatch, since the two are
  // genuinely different vocabularies (see jobRowStatusToOutcome's comment).
  // Includes the reservation's own job (if any), most-recent first -- a
  // client that remounts (a tab switch, a page reload) has no other way to
  // recover which job_id belongs to this reservation, since nothing else
  // persists that mapping outside whatever component last held it in
  // memory. A provider interruption can leave an earlier attempt in history.
  // Persistent renter view: the client can recover bookings after a reload
  // and cancel eligible reservations without relying on component state.
  app.get('/reservations', auth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `WITH recent_reservations AS (
           SELECT reservation_id FROM reservations
            WHERE user_id = $1 AND status NOT IN ('running','confirmed')
              AND (status <> 'cancelled' OR idle_released_at IS NOT NULL)
            ORDER BY (status='held') DESC, lower(slot) DESC
            LIMIT 50
         )
         SELECT r.reservation_id, r.node_id, lower(r.slot) AS starts_at,
                upper(r.slot) AS ends_at, r.status, r.quoted_paise,
                r.price_paise_hr, n.gpu_model, r.idle_release_at, r.idle_released_at,
                lower(r.slot) + ($2::integer * interval '1 minute') AS idle_release_deadline,
                EXISTS (SELECT 1 FROM jobs j WHERE j.reservation_id = r.reservation_id AND NOT j.provider_stopped) AS has_job,
                r.listing_retired_at,
                CASE WHEN n.disconnect_warnings > 0 AND n.status='offline' AND (r.status='running'
                  OR (r.status='confirmed' AND r.slot @> n.disconnected_at))
                  THEN ${retirementDeadline} END AS retirement_deadline,
                CASE WHEN r.listing_retired_at IS NOT NULL OR r.status IN ('completed','failed_user') THEN COALESCE((
                  SELECT e.amount_paise FROM ledger_transactions t JOIN ledger_entries e USING (txn_id)
                  JOIN ledger_accounts a USING (account_id)
                  WHERE t.reservation_id=r.reservation_id AND t.kind='settle' AND a.kind='refunds'
                ), 0) END AS refunded_paise,
                latest.status AS job_status, latest.completed_at AS job_completed_at,
                CASE WHEN r.status='completed' THEN r.updated_at END AS session_ended_at,
                latest.provider_stopped,
                (SELECT p.status FROM payments p WHERE p.reservation_id = r.reservation_id
                  AND p.gateway = 'razorpay' AND p.status IN ('captured','refunded')
                  ORDER BY p.created_at DESC LIMIT 1) AS refund_payment_status,
                latest.verification_group_id, latest.cancel_requested_at,
                usage.seconds AS compute_seconds, usage.failed AS workload_failed
           FROM reservations r
           JOIN compute_nodes n ON n.node_id = r.node_id
           LEFT JOIN LATERAL (
             SELECT status, completed_at, provider_stopped, verification_group_id, cancel_requested_at
               FROM jobs WHERE reservation_id = r.reservation_id
              ORDER BY created_at DESC LIMIT 1
           ) latest ON true
           LEFT JOIN LATERAL (
             SELECT COALESCE(sum(CASE
               WHEN ${METERED_JOB} THEN compute_seconds
               WHEN status IN ('starting','running') AND started_at IS NOT NULL THEN
                 GREATEST(0, floor(extract(epoch FROM
                   LEAST(statement_timestamp(), upper(r.slot), cancel_requested_at) - started_at)))::bigint
               ELSE 0 END), 0)::bigint AS seconds,
               bool_or(status IN ('failed_user','timed_out')) AS failed
               FROM jobs WHERE reservation_id=r.reservation_id
           ) usage ON r.status IN ('confirmed','running')
          WHERE r.user_id = $1 AND (r.status IN ('running','confirmed')
            OR r.reservation_id IN (SELECT reservation_id FROM recent_reservations))
          ORDER BY (r.status = 'running') DESC,
                   (r.status IN ('held','confirmed')) DESC, lower(r.slot) DESC`,
        [req.userId, IDLE_RELEASE_GRACE_MINUTES]);
      res.json({ reservations: rows.map(({ workload_failed, ...row }) => {
        if (row.compute_seconds == null || row.verification_group_id || row.cancel_requested_at ||
            Date.parse(row.ends_at) <= Date.now()) return row;
        const usage = sessionUsageCharge(row, row.compute_seconds, workload_failed);
        const estimate = sessionShares(row.quoted_paise, usage, true);
        return { ...row, estimated_refund_paise: estimate.refund,
          estimated_nodeva_fee_paise: estimate.charged - estimate.provider };
      }) });
    } catch (e) { next(e); }
  });

  app.get('/reservations/:id', auth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'SELECT * FROM reservations WHERE reservation_id = $1 AND user_id = $2',
        [req.params.id, req.userId]);
      const resv = rows[0];
      if (!resv) return res.status(404).json({ error: 'not_found' });
      const { rows: jobs } = await pool.query(
        'SELECT job_id, status, created_at, provider_stopped FROM jobs WHERE reservation_id=$1 ORDER BY created_at DESC',
        [req.params.id]);
      const current = jobs[0];
      const jobRows = current && !(resv.status === S.CONFIRMED && current.provider_stopped)
        ? await pool.query('SELECT * FROM jobs WHERE job_id=$1', [current.job_id]) : { rows: [] };
      res.json({ ...resv, jobs, job: await jobWithTelemetry(jobRows.rows[0] ?? null, resv.node_id) });
    } catch (e) { next(e); }
  });

  app.patch('/reservations/:id/idle-release', auth, async (req, res, next) => {
    try {
      const { enabled } = req.body ?? {};
      if (typeof enabled !== 'boolean') return res.status(400).json({ error: 'enabled_must_be_boolean' });
      const { rows } = await pool.query(
        `UPDATE reservations r
            SET idle_release_at = CASE WHEN $3::boolean THEN lower(r.slot) + ($4::integer * interval '1 minute') END
          WHERE r.reservation_id = $1 AND r.user_id = $2 AND r.status = 'confirmed'
            AND upper(r.slot) > clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.reservation_id = r.reservation_id)
            AND (NOT $3 OR lower(r.slot) + ($4::integer * interval '1 minute') > now()
              AND lower(r.slot) + ($4::integer * interval '1 minute') < upper(r.slot))
          RETURNING idle_release_at`,
        [req.params.id, req.userId, enabled, IDLE_RELEASE_GRACE_MINUTES]);
      if (rows[0]) return res.json(rows[0]);
      const owned = await pool.query('SELECT 1 FROM reservations WHERE reservation_id = $1 AND user_id = $2',
        [req.params.id, req.userId]);
      if (!owned.rowCount) return res.status(404).json({ error: 'not_found' });
      return res.status(409).json({ error: 'idle_release_not_available' });
    } catch (e) { next(e); }
  });

  async function releaseUnusedSlot(nodeId, reservationId) {
    try {
      await hub.releaseReservation(nodeId, reservationId);
      await pool.query('UPDATE reservations SET reconciled_at = now() WHERE reservation_id = $1', [reservationId]);
    } catch (error) {
      logger.warn('cancelled reservation slot release deferred to reconciler', {
        reservation_id: reservationId, node_id: nodeId, error,
      });
    }
  }

  async function releaseIdleReservation(reservationId) {
    const result = await settleReservation(pool, reservationId, S.CANCELLED, 0, razorpay, S.CONFIRMED,
      { idleRelease: true });
    if (!result.error) await releaseUnusedSlot(result.node_id, reservationId);
  }

  // A reserved slot is billable even if the renter never submits a job.
  // An opted-in idle release takes precedence, including after a restart.
  async function closeEndedBookings() {
    const running = await pool.query(
      `UPDATE jobs j SET cancel_requested_at=now() FROM reservations r
        WHERE r.reservation_id=j.reservation_id AND r.status='running' AND upper(r.slot)<=now()
          AND j.status IN ('starting','running') AND j.cancel_requested_at IS NULL
        RETURNING r.node_id, j.job_id`);
    await Promise.allSettled(running.rows.filter(job => hub.isOnline(job.node_id))
      .map(job => hub.cancelJob(job.node_id, job.job_id)));
    const { rows } = await pool.query(
      `SELECT r.reservation_id FROM reservations r
        WHERE r.status='confirmed' AND r.settle_at_slot_end AND upper(r.slot) <= now()
          AND (r.idle_release_at IS NULL OR EXISTS (SELECT 1 FROM jobs j WHERE j.reservation_id=r.reservation_id))
          AND NOT EXISTS (SELECT 1 FROM jobs j WHERE j.reservation_id=r.reservation_id AND j.status IN ('starting','running','queued'))
        ORDER BY upper(r.slot) LIMIT 100`);
    for (const { reservation_id } of rows) {
      const result = await settleReservation(pool, reservation_id, S.COMPLETED, 0, razorpay, S.CONFIRMED, { endedBooking: true });
      if (result.error && result.status !== 409) logger.error('booking settlement failed', { reservation_id, error: result.error });
    }
  }

  // Ending a running session is an intent. Keep the reservation locked until
  // the worker has stopped and reported its metered result.
  app.post('/reservations/:id/cancel', auth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'SELECT node_id, status FROM reservations WHERE reservation_id = $1 AND user_id = $2',
        [req.params.id, req.userId]);
      const reservation = rows[0];
      if (!reservation) return res.status(404).json({ error: 'not_found' });
      let result;
      if (reservation.status === S.HELD) {
        // A held reservation has not been captured. Lock the row so confirm
        // and cancel cannot both win; a payment that completes late is
        // handled by the verify/webhook compensating-refund paths below.
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const locked = await client.query(
            'SELECT status FROM reservations WHERE reservation_id=$1 AND user_id=$2 FOR UPDATE',
            [req.params.id, req.userId]);
          if (!locked.rows[0] || locked.rows[0].status !== S.HELD) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: `cannot cancel from ${locked.rows[0]?.status ?? 'missing'}` });
          }
          const job = await client.query(
            'SELECT 1 FROM jobs WHERE reservation_id=$1 LIMIT 1', [req.params.id]);
          if (job.rows[0]) {
            await client.query('ROLLBACK');
            return res.status(409).json({ error: 'reservation_has_a_job' });
          }
          await client.query(
            "UPDATE reservations SET status='cancelled', updated_at=now() WHERE reservation_id=$1",
            [req.params.id]);
          await client.query('COMMIT');
          result = { reservation_id: req.params.id, status: S.CANCELLED, refunded_paise: 0 };
        } catch (e) {
          await client.query('ROLLBACK').catch(() => {});
          throw e;
        } finally {
          client.release();
        }
      } else if (reservation.status === S.CONFIRMED) {
        result = await settleReservation(pool, req.params.id, S.CANCELLED, 0, razorpay, S.CONFIRMED, { endSession: true });
        if (result.error) return res.status(result.status).json({ error: result.error });
      } else if (reservation.status === S.RUNNING) {
        const { rows: jobs } = await pool.query(
          `SELECT job_id, status, verification_group_id FROM jobs
            WHERE reservation_id=$1 ORDER BY created_at DESC LIMIT 1`, [req.params.id]);
        const job = jobs[0];
        if (!job?.verification_group_id && !['starting', 'running'].includes(job?.status)) {
          return res.status(409).json({ error: 'job_not_cancellable' });
        }
        if (job.verification_group_id) {
          const { rows } = await pool.query(
            'SELECT count(*)::int AS count FROM jobs WHERE verification_group_id=$1',
            [job.verification_group_id]);
          if (rows[0].count < 2) return res.status(409).json({ error: 'verification_still_starting' });
        }
        const { rows: targets } = await pool.query(
          `UPDATE jobs j SET cancel_requested_at = COALESCE(j.cancel_requested_at, now())
             FROM reservations r
            WHERE j.reservation_id=r.reservation_id AND r.user_id=$1 AND r.status='running'
              AND (j.job_id=$2 OR j.verification_group_id=$3)
              AND j.status IN ('starting','running')
            RETURNING j.job_id, r.node_id`, [req.userId, job.job_id, job.verification_group_id]);
        if (!targets.length) return res.status(409).json({ error: 'job_not_cancellable' });
        // Dispatch now for responsive workers. The retry sweep owns delivery
        // when a worker is offline, busy starting the job, or reconnecting.
        await Promise.allSettled(targets.filter((target) => hub.isOnline(target.node_id))
          .map((target) => hub.cancelJob(target.node_id, target.job_id)));
        return res.status(202).json({ reservation_id: req.params.id, status: 'cancellation_requested' });
      } else {
        return res.status(409).json({ error: `cannot cancel from ${reservation.status}` });
      }

      // The terminal reservation row is already authoritative for search.
      // Release the worker's local slot eagerly; the terminal-slot sweep
      // retries if the node is temporarily offline.
      await releaseUnusedSlot(reservation.node_id, req.params.id);

      const refund = await pool.query(
        `SELECT p.gateway, p.status AS payment_status, rr.status AS retry_status
           FROM payments p
           LEFT JOIN refund_retries rr ON rr.payment_id = p.payment_id
          WHERE p.reservation_id = $1
          ORDER BY p.created_at DESC LIMIT 1`, [req.params.id]);
      const payment = refund.rows[0];
      const refundStatus = payment?.gateway === 'razorpay' && payment.payment_status === 'captured'
        ? payment.retry_status === 'pending' ? 'queued_for_retry' : 'processing'
        : payment?.gateway === 'razorpay' && payment.payment_status === 'refunded'
          ? 'refunded' : 'not_applicable';
      res.json({
        reservation_id: result.reservation_id, status: result.status,
        refunded_paise: result.refunded_paise, refund_status: refundStatus,
      });
    } catch (e) { next(e); }
  });

  // Payment capture + committing the node's hold. In production the capture
  // step calls a real gateway; here it is a stub that always succeeds, kept
  // separate from escrow bookkeeping on purpose (see docs/reservation-protocol.md's
  // distinction between gateway, escrow, and settlement).
  // Without an ownership check here, anyone who learned a reservation_id
  // (sequential-feeling UUIDs still leak via logs, referrers, browser
  // history) could pay for -- or worse, run arbitrary jobs against -- a
  // reservation that was not theirs. auth + the owner check below close
  // that; a 404 rather than 403 on mismatch avoids confirming to a prober
  // that the id exists at all.
  // Two phases when a live gateway is configured (Razorpay's own documented
  // integration model): this endpoint creates an ORDER and hands it to the
  // client for Checkout.js -- it does NOT touch the node or escrow yet, on
  // purpose. Only a verified payment signature (POST .../confirm/verify
  // below) or the webhook may do that. With no live gateway configured, it
  // falls back to the previous immediate behavior unchanged, so every
  // existing test and the e2e script keep working without needing real
  // Razorpay credentials.
  app.post('/reservations/:id/confirm', auth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'SELECT * FROM reservations WHERE reservation_id = $1', [req.params.id]);
      const resv = rows[0];
      if (!resv || resv.user_id !== req.userId) return res.status(404).json({ error: 'not_found' });
      if (!canTransition(resv.status, S.CONFIRMED)) {
        return res.status(409).json({ error: `cannot confirm from ${resv.status}` });
      }

      const order = await razorpay.createOrder(resv.quoted_paise, resv.reservation_id);
      const { rows: [orderPayment] } = await pool.query(
        `INSERT INTO payments (user_id, reservation_id, gateway, gateway_ref, amount_paise, status)
         VALUES ($1,$2,$3,$4,$5,'created') RETURNING payment_id`,
        [resv.user_id, resv.reservation_id, razorpay.isConfigured ? 'razorpay' : 'none',
         order.id, resv.quoted_paise]);

      if (!razorpay.isConfigured) {
        const client = await pool.connect();
        try {
          const result = await commitNodeAndCapture(client, hub, resv, orderPayment.payment_id);
          if (result.error) return res.status(result.status).json({ error: result.error });
          return res.json(result);
        } finally {
          client.release();
        }
      }

      res.json({
        requires_payment: true, order_id: order.id,
        amount_paise: resv.quoted_paise, currency: 'INR', razorpay_key_id: razorpay.keyId,
      });
    } catch (e) {
      if (e.code === '23505') return res.status(409).json({ error: 'already_captured' });
      next(e);
    }
  });

  // Checkout.js hands the client {order_id, payment_id, signature} after a
  // successful payment. The signature is the ONLY thing that turns "the
  // browser says it worked" into "Razorpay's servers say it worked" -- see
  // payments/razorpay.js's verifyPaymentSignature for why the callback firing
  // is not, on its own, proof of anything.
  app.post('/reservations/:id/confirm/verify', auth, async (req, res, next) => {
    if (!razorpay.isConfigured) {
      return res.status(400).json({ error: 'no_live_gateway_configured' });
    }
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = req.body;
    const client = await pool.connect();
    try {
      const { rows } = await client.query(
        'SELECT * FROM reservations WHERE reservation_id = $1 FOR UPDATE', [req.params.id]);
      const resv = rows[0];
      if (!resv || resv.user_id !== req.userId) return res.status(404).json({ error: 'not_found' });

      const paymentRow = await client.query(
        `SELECT * FROM payments WHERE reservation_id=$1 AND gateway_ref=$2 AND status='created'`,
        [resv.reservation_id, razorpay_order_id]);
      if (!paymentRow.rows[0]) return res.status(404).json({ error: 'payment_order_not_found' });
      const payment = paymentRow.rows[0];

      const valid = verifyPaymentSignature({
        orderId: razorpay_order_id, paymentId: razorpay_payment_id,
        signature: razorpay_signature, keySecret: razorpay.keySecret,
      });
      if (!valid) {
        await client.query("UPDATE payments SET status='failed' WHERE payment_id=$1", [payment.payment_id]);
        return res.status(400).json({ error: 'invalid_payment_signature' });
      }

      // Past this point, real money has moved -- Razorpay's signature proves
      // Razorpay itself considers the payment captured. This is the fork the
      // no-gateway path never had to make: if the node turns out unreachable
      // NOW, we are not "safely never captured" any more, we are holding a
      // real charge for a slot we cannot deliver, and that needs an actual
      // refund through the gateway, not just an internal status flip.
      await client.query(
        "UPDATE payments SET status='captured', gateway_ref=$2 WHERE payment_id=$1",
        [payment.payment_id, razorpay_payment_id]);

      const result = await commitNodeAndCapture(client, hub, resv, payment.payment_id);
      if (result.error) {
        const refundResult = await issueRefund(pool, razorpay, {
          paymentId: payment.payment_id, reservationId: resv.reservation_id,
          gatewayRef: razorpay_payment_id, amountPaise: resv.quoted_paise,
        });
        return res.status(result.status).json({
          error: result.error,
          refund_status: refundResult.ok ? 'refunded' : 'queued_for_retry',
        });
      }
      res.json(result);
    } catch (e) {
      next(e);
    } finally {
      client.release();
    }
  });

  // Razorpay's server-to-server notification -- more authoritative than the
  // client-side callback above (it comes from Razorpay directly, not
  // relayed through a browser that could close, crash, or lie). Handles
  // payment.captured as a backstop for a verify call that never arrived
  // (e.g. the user closed the tab right after paying) -- idempotent, since a
  // webhook can be, and often is, delivered more than once by design.
  app.post('/webhooks/razorpay', async (req, res) => {
    const webhookSecret = process.env.RAZORPAY_WEBHOOK_SECRET;
    if (!webhookSecret) {
      // Distinct from "gateway not configured": a deployment could plausibly
      // take payments via Checkout+verify alone and skip webhooks, but a
      // webhook endpoint that accepts unsigned events is a way to inject
      // fake payment confirmations. Refuse outright rather than trusting it.
      return res.status(500).json({ error: 'RAZORPAY_WEBHOOK_SECRET not configured' });
    }
    const signature = req.get('x-razorpay-signature');
    if (!signature || !verifyWebhookSignature({ rawBody: req.rawBody, signature, webhookSecret })) {
      return res.status(400).json({ error: 'invalid_webhook_signature' });
    }

    const event = req.body?.event;
    const paymentEntity = req.body?.payload?.payment?.entity;
    if (event === 'payment.captured' && paymentEntity) {
      try {
        const orderId = paymentEntity.order_id;
        const paymentRow = await pool.query(
          `SELECT * FROM payments WHERE gateway_ref = $1 AND status = 'created'`, [orderId]);
        const payment = paymentRow.rows[0];
        if (payment) {
          // Same idempotent path the verify endpoint uses -- if verify
          // already ran (the common case), this UPDATE affects zero rows
          // and commitNodeAndCapture is never reached a second time,
          // because the reservation's own status is no longer transitionable.
          const client = await pool.connect();
          try {
            await client.query(
              "UPDATE payments SET status='captured', gateway_ref=$2 WHERE payment_id=$1",
              [payment.payment_id, paymentEntity.id]);
            const { rows } = await client.query(
              'SELECT * FROM reservations WHERE reservation_id = $1 FOR UPDATE',
              [payment.reservation_id]);
            const resv = rows[0];
            if (resv) {
              const result = await commitNodeAndCapture(client, hub, resv, payment.payment_id);
              // Mirrors the /confirm/verify endpoint's compensating refund via
              // the same issueRefund() helper -- this branch was missing it
              // entirely on the first pass, which would have left a payment
              // captured-but-unrefunded for a slot the node never delivered
              // whenever the WEBHOOK (rather than the client callback) was the
              // path that observed the failure. Both paths now share one
              // implementation instead of two copies that could drift again.
              if (result.error) {
                await issueRefund(pool, razorpay, {
                  paymentId: payment.payment_id, reservationId: payment.reservation_id,
                  gatewayRef: paymentEntity.id, amountPaise: payment.amount_paise,
                });
              }
            }
          } finally {
            client.release();
          }
        }
      } catch (e) {
        logger.error('failed to process payment.captured webhook', { error: e });
      }
    }
    // Razorpay only cares that this returns 2xx; the actual side effect
    // already happened (or didn't, and was logged) above.
    res.json({ received: true });
  });

  // Job completion + settlement, shared by the manual endpoint below and
  // by onJobResult once a real job actually finishes -- one settlement path,
  // not two copies that could drift apart.
  // MANUAL settlement override -- exists for driving the money side of the
  // pipeline without a real job (see scripts/e2e_demo.sh's fallback path
  // for when Docker isn't available, and tests written before job
  // execution existed at all). Ownership alone does NOT make this safe to
  // expose to arbitrary users: a user could call it with
  // outcome='failed_provider' on their own reservation to claim a refund
  // for work that actually ran and succeeded, with nothing checking that
  // against reality the way onJobResult's automatic path does (it settles
  // based on what the sandboxed executor actually observed, not a
  // client's say-so). There is no admin/support role system in this
  // codebase to gate it behind instead, so the honest fix available now is
  // the same pattern used elsewhere for dev/test-only surfaces
  // (such as UnconfiguredGateway): off by default, explicit
  // opt-in via ALLOW_MANUAL_SETTLEMENT, 404 rather than 403 when disabled
  // so a prober cannot even confirm the route exists. A real deployment
  // leaves this unset; e2e_demo.sh and any test relying on it set it
  // explicitly.
  const manualSettlementAllowed = process.env.ALLOW_MANUAL_SETTLEMENT === 'true';
  app.post('/reservations/:id/complete', auth, async (req, res, next) => {
    if (!manualSettlementAllowed) return res.status(404).json({ error: 'not_found' });
    try {
      const owned = await pool.query(
        'SELECT 1 FROM reservations WHERE reservation_id = $1 AND user_id = $2',
        [req.params.id, req.userId]);
      if (!owned.rows[0]) return res.status(404).json({ error: 'not_found' });
      const result = await settleReservation(
        pool, req.params.id, req.body.outcome, req.body.compute_seconds, razorpay);
      if (result.error) return res.status(result.status).json({ error: result.error });
      res.json(result);
    } catch (e) { next(e); }
  });

  // --- jobs ------------------------------------------------------------

  // Submit a job against a CONFIRMED reservation. Resolves once the node has
  // started the container -- not when the job finishes, which may be hours
  // later and arrives asynchronously via onJobResult below.
  // Pass verify_against_reservation_id (a second, separately booked and
  // confirmed reservation the SAME user already owns, on a DIFFERENT node)
  // to run this identical job on both and compare results --
  // docs/security-model.md's Direction 2 (protecting the user from a
  // malicious or lying provider). Opt-in and manual by design: nothing here
  // decides automatically that a job is worth the doubled cost of running
  // twice, see jobs/verification.js's file header for the honest limits of
  // what two-node comparison can and cannot prove.
  app.post('/reservations/:id/jobs', auth, jobSubmitLimiter, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        'SELECT * FROM reservations WHERE reservation_id = $1', [req.params.id]);
      const resv = rows[0];
      if (!resv || resv.user_id !== req.userId) return res.status(404).json({ error: 'not_found' });
      if (resv.status !== S.CONFIRMED) {
        return res.status(409).json({ error: resv.idle_released_at ? 'reservation_released_for_inactivity'
          : `reservation is ${resv.status}, not confirmed` });
      }

      const slotBounds = await pool.query(
        'SELECT lower(slot) AS starts_at, upper(slot) AS ends_at FROM reservations WHERE reservation_id = $1',
        [resv.reservation_id]);
      const slotStart = slotBounds.rows[0].starts_at.getTime();
      const slotEnd = slotBounds.rows[0].ends_at.getTime();
      const now = Date.now();
      if (now < slotStart) return res.status(409).json({ error: 'reservation_not_started' });
      if (now >= slotEnd) return res.status(409).json({ error: 'reservation_window_ended' });

      const { image, command, env, verify_against_reservation_id } = req.body;
      const { use_gpu: useGpu = false } = req.body;
      if (typeof useGpu !== 'boolean') {
        return res.status(400).json({ error: 'use_gpu_must_be_boolean' });
      }

      // docs/security-model.md's Direction 1 supply-chain gap: `docker run`
      // pulls whatever image reference is given it, and a malicious image
      // is itself a payload independent of the sandbox flags around it.
      // Checked here, before anything else about this job is touched, so a
      // disallowed image never reaches hub.submitJob (and therefore never
      // reaches a worker's `docker run`) regardless of what else is true
      // about the request.
      const imageCheck = checkImageAllowed(image);
      if (!imageCheck.allowed) {
        return res.status(400).json({ error: `image_not_allowed: ${imageCheck.reason}` });
      }

      let sibling = null;
      if (verify_against_reservation_id) {
        const siblingRows = await pool.query(
          'SELECT * FROM reservations WHERE reservation_id = $1', [verify_against_reservation_id]);
        sibling = siblingRows.rows[0];
        if (!sibling || sibling.user_id !== req.userId) {
          return res.status(404).json({ error: 'verify_against_reservation_not_found' });
        }
        if (sibling.status !== S.CONFIRMED) {
          return res.status(409).json({ error: sibling.idle_released_at ? 'reservation_released_for_inactivity'
            : `verification reservation is ${sibling.status}, not confirmed` });
        }
        if (sibling.node_id === resv.node_id) {
          // Comparing a node against itself proves nothing -- a single
          // compromised or buggy node would agree with its own lie every time.
          return res.status(400).json({ error: 'verification requires two different nodes' });
        }
        const siblingBounds = await pool.query(
          'SELECT lower(slot) AS starts_at, upper(slot) AS ends_at FROM reservations WHERE reservation_id = $1',
          [sibling.reservation_id]);
        const siblingStart = siblingBounds.rows[0].starts_at.getTime();
        const siblingEnd = siblingBounds.rows[0].ends_at.getTime();
        const siblingNow = Date.now();
        if (siblingNow < siblingStart) {
          return res.status(409).json({ error: 'verification_reservation_not_started' });
        }
        if (siblingNow >= siblingEnd) {
          return res.status(409).json({ error: 'verification_reservation_window_ended' });
        }
        const siblingJobRows = await pool.query(
          "SELECT 1 FROM jobs WHERE reservation_id = $1 AND status IN ('queued','starting','running')", [verify_against_reservation_id]);
        if (siblingJobRows.rows[0]) {
          return res.status(409).json({ error: 'verification reservation already has a job' });
        }
      }

      const limitsByNode = new Map();
      try {
        for (const r of sibling ? [resv, sibling] : [resv]) {
          limitsByNode.set(r.node_id, await nodeJobLimits(r.node_id, useGpu));
        }
      } catch (error) {
        if (error instanceof NodeRefused) return res.status(409).json({ error: error.reason });
        throw error;
      }
      const gpu = useGpu ? ['all'] : [];

      const jobId = crypto.randomUUID();
      const verificationGroupId = sibling ? crypto.randomUUID() : null;

      // Claim the confirmed reservation and persist the job together. This
      // serializes job start against renter cancellation: once either action
      // wins the row lock, the other sees the resulting status/job row.
      const claim = await pool.connect();
      const claimedReservationIds = sibling
        ? [resv.reservation_id, sibling.reservation_id]
        : [resv.reservation_id];
      try {
        await claim.query('BEGIN');
        const locked = await claim.query(
          `SELECT reservation_id, status, idle_released_at, upper(slot) <= clock_timestamp() AS ended FROM reservations
            WHERE reservation_id = ANY($1::uuid[]) AND user_id = $2
            ORDER BY reservation_id FOR UPDATE`,
          [claimedReservationIds, req.userId]);
        if (locked.rows.some(row => row.ended)) {
          await claim.query('ROLLBACK');
          return res.status(409).json({ error: 'reservation_window_ended' });
        }
        if (locked.rows.length !== claimedReservationIds.length ||
            locked.rows.some((row) => row.status !== S.CONFIRMED)) {
          await claim.query('ROLLBACK');
          return res.status(409).json({ error: locked.rows.some((row) => row.idle_released_at)
            ? 'reservation_released_for_inactivity' : 'reservation_not_available_for_job' });
        }
        const existingJob = await claim.query(
          "SELECT 1 FROM jobs WHERE reservation_id = ANY($1::uuid[]) AND status IN ('queued','starting','running') LIMIT 1", [claimedReservationIds]);
        if (existingJob.rows[0]) {
          await claim.query('ROLLBACK');
          return res.status(409).json({ error: 'reservation already has a job' });
        }
        await claim.query(
          `INSERT INTO jobs
             (job_id, reservation_id, image, command, status, started_at,
              verification_group_id, gpu_requested)
           VALUES ($1,$2,$3,$4,'starting',now(),$5,$6)`,
          [jobId, resv.reservation_id, image, command, verificationGroupId, useGpu]);
        await claim.query(
          "UPDATE reservations SET status='running', idle_release_at=NULL, updated_at=now() WHERE reservation_id=ANY($1::uuid[])",
          [claimedReservationIds]);
        await claim.query('COMMIT');
      } catch (e) {
        await claim.query('ROLLBACK').catch(() => {});
        throw e;
      } finally {
        claim.release();
      }

      try {
        await hub.submitJob(resv.node_id, {
          jobId, reservationId: resv.reservation_id, image, command, env, gpu,
          ...limitsByNode.get(resv.node_id),
        });
      } catch (e) {
        if (e instanceof NodeOffline || e instanceof NodeRefused) {
          const rollbackClaim = await pool.connect();
          try {
            await rollbackClaim.query('BEGIN');
            await rollbackClaim.query('DELETE FROM jobs WHERE job_id=$1', [jobId]);
            await rollbackClaim.query(
              "UPDATE reservations SET status='confirmed', updated_at=now() WHERE reservation_id = ANY($1::uuid[]) AND status='running'",
              [claimedReservationIds]);
            await rollbackClaim.query('COMMIT');
          } catch (rollbackError) {
            await rollbackClaim.query('ROLLBACK').catch(() => {});
            throw rollbackError;
          } finally {
            rollbackClaim.release();
          }
          if (e instanceof NodeOffline) return res.status(409).json({ error: 'node_offline' });
          return res.status(409).json({ error: e.reason });
        }
        // A timeout is ambiguous: the worker might have started the job and
        // lost only its acknowledgment. Keep the starting row so a late
        // JOB_STARTED/JOB_RESULT can still update the renter's view.
        if (e instanceof NodeTimeout) return res.status(504).json({ error: 'node_unresponsive' });
        throw e;
      }

      await pool.query("UPDATE jobs SET status='running' WHERE job_id=$1 AND status='starting'", [jobId]);

      let siblingJobId = null;
      let verificationDegraded = false;
      if (sibling) {
        siblingJobId = crypto.randomUUID();
        try {
          await pool.query(
            `INSERT INTO jobs
               (job_id, reservation_id, image, command, status, started_at,
                verification_group_id, gpu_requested)
             VALUES ($1,$2,$3,$4,'starting',now(),$5,$6)`,
            [siblingJobId, sibling.reservation_id, image, command, verificationGroupId, useGpu]);
          await hub.submitJob(sibling.node_id, {
            jobId: siblingJobId, reservationId: sibling.reservation_id, image, command, env, gpu,
            ...limitsByNode.get(sibling.node_id),
          });
          await pool.query("UPDATE jobs SET status='running' WHERE job_id=$1 AND status='starting'", [siblingJobId]);
          // Rendezvous (Phase 2 P2P discovery groundwork, see
          // ws/hub.js#introducePeers): the only two nodes in this whole
          // system that ever have a real reason to talk to each other
          // directly are a verification pair, since they are about to
          // (independently) run the identical workload. Best-effort and
          // silent by design -- introducePeers itself never throws, and
          // whether either node is even listening for peer connections is
          // opt-in on the worker side, so "nothing happened" is the normal
          // case today, not a failure of this job submission.
          hub.introducePeers(resv.node_id, sibling.node_id);
        } catch (e) {
          // Graceful degradation, not a hard failure: the first job is
          // ALREADY running by this point (its JOB_ACCEPTED already came
          // back). Strip its verification_group_id so onJobResult settles
          // it normally, solo, once it finishes -- rather than leaving it
          // waiting forever for a sibling that will never arrive.
          await pool.query('UPDATE jobs SET verification_group_id = NULL WHERE job_id = $1', [jobId]);
          if (siblingJobId && e instanceof NodeTimeout) {
            // The worker may have started but lost only its acknowledgment.
            // Keep the job and reservation live so cancellation cannot free
            // the slot underneath work that might still be running.
            await pool.query('UPDATE jobs SET verification_group_id = NULL WHERE job_id = $1', [siblingJobId]);
          } else {
            if (siblingJobId) await pool.query('DELETE FROM jobs WHERE job_id=$1', [siblingJobId]);
            await pool.query(
              "UPDATE reservations SET status='confirmed', updated_at=now() WHERE reservation_id=$1 AND status='running'",
              [sibling.reservation_id]);
          }
          verificationDegraded = true;
          siblingJobId = null;
          logger.warn('verification sibling submission failed -- job continues solo, unverified', {
            verify_against_reservation_id, job_id: jobId, error: e,
          });
        }
      }

      jobsSubmittedTotal.inc({ verified: sibling ? 'true' : 'false' });
      res.status(202).json({
        job_id: jobId, status: 'running', gpu_requested: useGpu,
        ...(sibling ? { verification_degraded: verificationDegraded, sibling_job_id: siblingJobId } : {}),
      });
    } catch (e) { next(e); }
  });

  // Third-node fault attribution for a duplicate-execution group that came
  // back MISMATCHED (docs/security-model.md's Direction 2). This does NOT
  // touch money -- the dispute already refunded both original reservations
  // in full via settleVerificationGroup; this is purely about which node's
  // reputation should carry the disagreement, decided by a majority vote
  // against an independently-booked third node running the identical
  // workload. Like verify_against_reservation_id, this is opt-in: nothing
  // automatically books a tiebreaker on a dispute, since that would spend
  // the user's money a second time without their say-so.
  app.post('/verification-groups/:groupId/tiebreak', auth, async (req, res, next) => {
    try {
      // All rows in the group, whatever its current size -- a group already
      // carrying a resolved tiebreaker has grown to 3, and that must still
      // be detected as "already resolved" rather than falling through to
      // "not found" just because it no longer looks like a plain pair.
      const { rows: allGroupJobs } = await pool.query(
        `SELECT j.job_id, j.reservation_id, j.image, j.command, j.gpu_requested,
                r.user_id, r.node_id, r.status AS reservation_status
           FROM jobs j JOIN reservations r ON r.reservation_id = j.reservation_id
          WHERE j.verification_group_id = $1`,
        [req.params.groupId]);
      if (allGroupJobs.length === 0 || allGroupJobs.some((j) => j.user_id !== req.userId)) {
        return res.status(404).json({ error: 'verification_group_not_found' });
      }
      const existingResolution = await pool.query(
        'SELECT 1 FROM dispute_resolutions WHERE verification_group_id = $1', [req.params.groupId]);
      if (existingResolution.rows[0]) {
        return res.status(409).json({ error: 'already_resolved' });
      }
      const groupJobs = allGroupJobs.filter((j) => j.reservation_status === S.DISPUTED);
      if (groupJobs.length !== 2) {
        return res.status(409).json({ error: 'verification_group_not_disputed' });
      }

      const { reservation_id: tiebreakerReservationId } = req.body;
      const { rows: tbRows } = await pool.query(
        'SELECT * FROM reservations WHERE reservation_id = $1', [tiebreakerReservationId]);
      const tiebreakerResv = tbRows[0];
      if (!tiebreakerResv || tiebreakerResv.user_id !== req.userId) {
        return res.status(404).json({ error: 'tiebreaker_reservation_not_found' });
      }
      if (tiebreakerResv.status !== S.CONFIRMED) {
        return res.status(409).json({ error: tiebreakerResv.idle_released_at ? 'reservation_released_for_inactivity'
          : `tiebreaker reservation is ${tiebreakerResv.status}, not confirmed` });
      }
      if (groupJobs.some((j) => j.node_id === tiebreakerResv.node_id)) {
        // A tiebreaker run on either of the two disputing nodes proves
        // nothing -- it would just be that node agreeing with itself again.
        return res.status(400).json({ error: 'tiebreaker requires a third, different node' });
      }
      // Reuse the ORIGINAL workload's image/command rather than trusting the
      // client to resupply an "identical" one -- the whole point of a
      // tiebreaker is that it ran the same thing the disputing nodes did.
      const { image, command } = groupJobs[0];
      const jobId = crypto.randomUUID();
      let limits;
      try {
        limits = await nodeJobLimits(tiebreakerResv.node_id, groupJobs[0].gpu_requested);
      } catch (error) {
        if (error instanceof NodeRefused) return res.status(409).json({ error: error.reason });
        throw error;
      }
      // Claim before contacting the worker so idle release cannot free a
      // slot after a tiebreaker has already been accepted by the worker.
      const claim = await pool.connect();
      try {
        await claim.query('BEGIN');
        const locked = await claim.query(
          'SELECT status, idle_released_at FROM reservations WHERE reservation_id = $1 FOR UPDATE',
          [tiebreakerReservationId]);
        const current = locked.rows[0];
        if (current?.status !== S.CONFIRMED) {
          await claim.query('ROLLBACK');
          return res.status(409).json({ error: current?.idle_released_at
            ? 'reservation_released_for_inactivity' : 'reservation_not_available_for_job' });
        }
        const existingJob = await claim.query('SELECT 1 FROM jobs WHERE reservation_id = $1 LIMIT 1',
          [tiebreakerReservationId]);
        if (existingJob.rowCount) {
          await claim.query('ROLLBACK');
          return res.status(409).json({ error: 'tiebreaker reservation already has a job' });
        }
        await claim.query(
          `INSERT INTO jobs (job_id, reservation_id, image, command, status, started_at, verification_group_id, gpu_requested)
           VALUES ($1,$2,$3,$4,'starting',now(),$5,$6)`,
          [jobId, tiebreakerReservationId, image, command, req.params.groupId, groupJobs[0].gpu_requested]);
        await claim.query("UPDATE reservations SET status='running', updated_at=now() WHERE reservation_id=$1",
          [tiebreakerReservationId]);
        await claim.query('COMMIT');
      } catch (error) {
        await claim.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        claim.release();
      }
      try {
        await hub.submitJob(tiebreakerResv.node_id, {
          jobId, reservationId: tiebreakerResv.reservation_id, image, command,
          gpu: groupJobs[0].gpu_requested ? ['all'] : [],
          ...limits,
        });
      } catch (e) {
        if (e instanceof NodeOffline || e instanceof NodeRefused) {
          await pool.query(
            `WITH refused AS (DELETE FROM jobs WHERE job_id=$1 AND status='starting' RETURNING reservation_id)
             UPDATE reservations SET status='confirmed', updated_at=now()
              WHERE status='running' AND reservation_id IN (SELECT reservation_id FROM refused)`, [jobId]);
          return res.status(409).json({ error: e instanceof NodeOffline ? 'node_offline' : e.reason });
        }
        if (e instanceof NodeTimeout) return res.status(504).json({ error: 'node_unresponsive' });
        throw e;
      }

      await pool.query("UPDATE jobs SET status='running' WHERE job_id=$1 AND status='starting'", [jobId]);

      jobsSubmittedTotal.inc({ verified: 'tiebreak' });
      res.status(202).json({ job_id: jobId, status: 'running' });
    } catch (e) { next(e); }
  });

  app.get('/verification-groups/:groupId/resolution', auth, async (req, res, next) => {
    try {
      const { rows } = await pool.query(
        `SELECT dr.* FROM dispute_resolutions dr
           JOIN reservations r ON r.reservation_id = dr.tiebreaker_reservation_id
          WHERE dr.verification_group_id = $1 AND r.user_id = $2`,
        [req.params.groupId, req.userId]);
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json(rows[0]);
    } catch (e) { next(e); }
  });

  app.get('/jobs/:id', auth, async (req, res, next) => {
    try {
      // A job's stdout/stderr can contain whatever the user's own code
      // printed -- possibly sensitive to THEM, not something another
      // authenticated user should be able to read by guessing/enumerating
      // job ids. Join to reservations to check ownership.
      const { rows } = await pool.query(
        `SELECT j.*, r.node_id, r.reserved_gpu_model, r.listing_retired_at, r.status AS reservation_status
           FROM jobs j JOIN reservations r ON r.reservation_id = j.reservation_id
          WHERE j.job_id = $1 AND r.user_id = $2`,
        [req.params.id, req.userId]);
      if (!rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json(await jobWithTelemetry(rows[0], rows[0].node_id));
    } catch (e) { next(e); }
  });

  // The admin-tooling gap this project has had since day one: nothing
  // surfaced the two categories of row that explicitly need a human to
  // look at them -- refund_retries rows that hit the retry ceiling
  // (refund_retries' own migration comment: "this is the row a human
  // actually needs to look at") and disputes still waiting on a
  // tiebreaker. Cross-tenant by nature (every user's stuck refunds, every
  // provider's open disputes), so it sits behind requireAdminToken, not
  // requireAuth -- see auth/adminToken.js for why a normal session's JWT
  // is deliberately not accepted here.
  app.get('/admin/ops-summary', requireAdminToken, async (req, res, next) => {
    try {
      const refundRetryCounts = await pool.query(
        `SELECT status, count(*)::int AS n FROM refund_retries GROUP BY status`);
      const exhaustedRefunds = await pool.query(
        `SELECT retry_id, payment_id, reservation_id, gateway_ref, amount_paise, attempts, last_error, updated_at
           FROM refund_retries WHERE status = 'exhausted'
          ORDER BY updated_at DESC LIMIT 50`);

      const disputeCounts = await pool.query(
        `SELECT
            count(*) FILTER (WHERE dr.resolution_id IS NULL)::int AS awaiting_tiebreaker,
            count(*) FILTER (WHERE dr.verdict = 'attributed')::int AS resolved_attributed,
            count(*) FILTER (WHERE dr.verdict = 'inconclusive')::int AS resolved_inconclusive
           FROM reservations r
           JOIN jobs j ON j.reservation_id = r.reservation_id
           LEFT JOIN dispute_resolutions dr ON dr.verification_group_id = j.verification_group_id
          WHERE r.status = 'disputed'`);
      const awaitingTiebreak = await pool.query(
        `SELECT DISTINCT r.reservation_id, r.node_id, r.updated_at AS disputed_at
           FROM reservations r
           JOIN jobs j ON j.reservation_id = r.reservation_id
           LEFT JOIN dispute_resolutions dr ON dr.verification_group_id = j.verification_group_id
          WHERE r.status = 'disputed' AND dr.resolution_id IS NULL
          ORDER BY r.updated_at DESC LIMIT 50`);

      res.json({
        refund_retries: {
          by_status: Object.fromEntries(refundRetryCounts.rows.map((r) => [r.status, r.n])),
          exhausted: exhaustedRefunds.rows,
        },
        disputes: {
          ...disputeCounts.rows[0],
          awaiting_tiebreak: awaitingTiebreak.rows,
        },
      });
    } catch (e) { next(e); }
  });

  // Prometheus scrape target. Gated behind the same requireAdminToken as
  // /admin/ops-summary -- request/route-level counts are lower-sensitivity
  // than that endpoint's per-user financial data, but still real
  // operational detail (which routes exist, their traffic shape) not
  // meant to be public. A scrape config authenticates via the
  // `Authorization: Bearer <ADMIN_TOKEN>` header (Prometheus's
  // `bearer_token` scrape option), same as any other client of this route.
  app.get('/metrics', requireAdminToken, async (req, res, next) => {
    try {
      res.set('Content-Type', registry.contentType);
      res.send(await registry.metrics());
    } catch (e) { next(e); }
  });

  app.get('/health', (req, res) => res.json({ ok: true }));
  registerAdminReports(app, pool, auth);
  registerBilling(app, pool, auth);

  if (process.env.NODEVA_STATIC_DIR) {
    const staticDir = resolve(process.env.NODEVA_STATIC_DIR);
    app.use((req, res, next) => {
      res.set({ 'X-Frame-Options': 'DENY', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
      next();
    });
    // Keep the dashboard outside the public build, including its scripts and styles.
    const adminDir = resolve(staticDir, '../admin/dist');
    const notFound = (req, res) => {
      if (!['/', '/index.html'].includes(req.path)) return res.sendStatus(404);
      res.status(404).type('html').send(`<!doctype html>
        <html lang="en"><head><meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>404 – Page not found</title></head>
        <body><main><h1>404 – Page not found</h1>
        <p><a href="/">Go to the homepage</a></p></main></body></html>`);
    };
    const adminAuth = requireAuth(requireJwtVerificationSecrets(), pool, isBrowserOrigin, notFound);
    app.use('/admin', (req, res, next) => {
      res.set('Cache-Control', 'private, no-store');
      res.vary('Cookie');
      res.vary('Authorization');
      next();
    }, adminAuth, (req, res, next) => {
      if (!isDashboardAdmin(req.userId)) return notFound(req, res);
      next();
    });
    app.get(['/admin', '/admin/index.html'], (_req, res) => {
      res.sendFile(resolve(adminDir, 'index.html'));
    });
    app.use('/admin/assets', express.static(resolve(adminDir, 'assets'), {
      cacheControl: false, index: false, redirect: false,
    }));
    app.use('/admin', (_req, res) => res.sendStatus(404));
    app.use(express.static(staticDir, { index: false }));
    app.get(['/', '/about', '/faq', '/how-it-works', '/discover', '/sign-in', '/sign-out', '/reset-password'], (_req, res) => {
      res.set('Cache-Control', 'no-cache');
      res.sendFile(resolve(staticDir, 'index.html'));
    });
  }

  app.use((err, req, res, _next) => {
    (req.log ?? logger).error('unhandled request error', { error: err, method: req.method, path: req.path });
    res.status(500).json({ error: 'internal_error' });
  });

  // `razorpay` exposed so index.js can run the periodic refund-retry sweep
  // (payments/refunds.js's processRefundRetries) against the same gateway
  // instance the app itself uses -- not a second one reading env vars again.
  return { app, hub, paymentGateway: razorpay, releaseIdleReservation, reconcileInterruptedJobs, closeEndedBookings };
}

function validRamReserve(mb) {
  return Number.isSafeInteger(mb) && mb >= 1024 && mb <= 2147483647;
}

// Compares a node's ENROLLED specs (worker/hardware.py's file header: self-
// reported at enrollment, never verifiable -- a deliberately malicious
// operator can always claim whatever they want) against what its own
// worker most recently reported over a live heartbeat. This is explicitly
// NOT a security check: both numbers come from the same operator, so a
// dishonest one can make them agree trivially by lying consistently. What
// it catches is an HONEST drift -- upgraded RAM without updating the
// listing, a typo at enrollment, a swapped GPU -- surfaced to the provider
// (and, via the same shape, could be shown to a buyer) as a "your listing
// doesn't match what your machine reports" flag, not an accusation.
//
// Tolerant on RAM/VRAM (10%) since a heartbeat reports what the OS/driver
// actually sees (rounded, minus reserved regions) while an enrollment form
// value is often a rounded marketing number (32 vs 34359738368 bytes) --
// exact-equality would falsely flag every honest node. CPU cores has no
// tolerance: a logical core count is exact on both sides, so any
// difference is worth surfacing.
function checkHardwareMismatch(declared, heartbeat) {
  if (!heartbeat) return null; // nothing reported yet -- not a mismatch, just unknown
  const mismatches = [];
  const withinTolerance = (a, b, pct) => a == null || b == null || Math.abs(a - b) <= a * pct;

  if (heartbeat.job_capacity?.cpu_cores != null && declared.cpu_cores > heartbeat.job_capacity.cpu_cores) {
    mismatches.push({ field: 'cpu_cores', declared: declared.cpu_cores, reported: heartbeat.job_capacity.cpu_cores });
  }
  if (declared.reserved_ram_mb == null && heartbeat.job_capacity?.ram_mb != null && declared.ram_mb > heartbeat.job_capacity.ram_mb) {
    mismatches.push({ field: 'ram_mb', declared: declared.ram_mb, reported: heartbeat.job_capacity.ram_mb });
  }
  if (heartbeat.gpu?.vram_total_mb != null
      && !withinTolerance(declared.gpu_vram_mb, heartbeat.gpu.vram_total_mb, 0.10)) {
    mismatches.push({
      field: 'gpu_vram_mb', declared: declared.gpu_vram_mb, reported: heartbeat.gpu.vram_total_mb,
    });
  }
  return mismatches.length > 0 ? mismatches : null;
}

// executor.py's JobResult.status vocabulary -> jobs.status (schema-constrained).
function mapJobStatus(execStatus) {
  return {
    succeeded: 'succeeded',
    cancelled: 'cancelled',
    failed: 'failed_user',
    // A job that hit its own wall-clock timeout or was OOM-killed consumed
    // the resources it was given; that is the user's workload misbehaving,
    // not the provider's. Bill it, don't refund it.
    timed_out: 'failed_user',
    oom_killed: 'failed_user',
    // `error` means the EXECUTOR could not run the job at all -- docker
    // unavailable, or similar infrastructure failure on the node's side.
    // Simplification worth flagging: a job that fails because the user gave
    // a nonexistent image also surfaces as `error` today (docker run itself
    // fails), and gets refunded as if it were the provider's fault. That is
    // generous to the user rather than dangerous, so it is left as a known
    // gap rather than solved here -- distinguishing "bad image" from "no
    // docker" needs the executor to parse docker's stderr, which is not
    // done yet.
    error: 'failed_provider',
  }[execStatus] ?? 'failed_provider';
}

// A DIFFERENT vocabulary from mapJobStatus above, despite the overlap --
// jobs.status uses 'succeeded', but reservations.status (and SETTLEMENT's
// keys) use 'completed'. Conflating these two by reusing one function was a
// real bug caught by the e2e script: the job row updated correctly but
// settleReservation was then called with outcome='succeeded', which
// SETTLEMENT has no entry for, so canTransition/SETTLEMENT lookups silently
// no-op'd and the reservation was left stuck at 'confirmed' forever.
function jobStatusToSettlement(execStatus) {
  return {
    succeeded: 'completed',
    cancelled: S.CANCELLED,
    failed: 'failed_user',
    timed_out: 'failed_user',
    oom_killed: 'failed_user',
    error: 'failed_provider',
  }[execStatus] ?? 'failed_provider';
}

// A THIRD vocabulary, distinct from both of the above -- settleVerification
// Group reads jobs.status back OUT of the database, which already holds
// mapJobStatus's OUTPUT ('succeeded'/'failed_user'/'failed_provider'), not
// the raw executor status jobStatusToSettlement expects. Feeding
// jobs.status into jobStatusToSettlement would look up a key that function
// never defines ('failed_user' is not one of ITS keys) and silently fall
// through to 'failed_provider' regardless of what actually happened --
// caught here specifically because it is the same class of vocabulary-
// conflation bug documented above, not a new kind of mistake.
function jobRowStatusToOutcome(jobStatus) {
  return {
    succeeded: 'completed',
    failed_user: 'failed_user',
    failed_provider: 'failed_provider',
    timed_out: 'failed_user',
    cancelled: S.CANCELLED,
  }[jobStatus] ?? 'failed_provider';
}

// Shared by settleReservation and resolveDisputeTiebreaker below -- one
// place that moves rep_jobs_total/rep_jobs_failed, so a settlement path and
// a fault-attribution path cannot drift into two different ideas of what
// counts as a "failure" for reputation purposes.
async function bumpReputation(client, providerId, effect) {
  if (!effect) return;
  await client.query(
    `UPDATE providers SET rep_jobs_total = rep_jobs_total + 1,
            rep_jobs_failed = rep_jobs_failed + $2
      WHERE provider_id = $1`,
    [providerId, effect === 'failure' ? 1 : 0]);
}

async function providerIdForNode(client, nodeId) {
  const { rows } = await client.query(
    'SELECT provider_id FROM compute_nodes WHERE node_id = $1', [nodeId]);
  return rows[0]?.provider_id ?? null;
}

// The settlement side of duplicate-execution verification
// (jobs/verification.js): once every job sharing a verification_group_id
// has reached a terminal status, compares their results and settles BOTH
// reservations together -- a match settles each on its own outcome (no
// different from an unverified job), a mismatch disputes both in full,
// since two nodes disagreeing proves at least one is wrong but not which
// (see machine.js's DISPUTED state and reputation.js's handling of it).
//
// Only ever called for a 2-job group. A group grows to 3 when a dispute
// tiebreaker is later submitted (see resolveDisputeTiebreaker) -- that path
// is deliberately kept separate rather than generalizing this function,
// since the two answer different questions (settle the money vs. attribute
// fault after money is already settled).
async function settleVerificationGroup(pool, paymentGateway, groupId, hub) {
  const { rows: jobs } = await pool.query(
    'SELECT job_id, reservation_id, status, result_hash, compute_seconds, provider_stopped, cancel_requested_at, slot_retained FROM jobs WHERE verification_group_id = $1',
    [groupId]);
  if (jobs.some(job => job.provider_stopped)) {
    // A stopped verification attempt can be retried after reconnection.
    // Only settle its peer once the interrupted booking has been restored
    // or retired. An interrupted tiebreaker cannot attribute fault.
    if (jobs.length !== 2) return;
    const { rows } = await pool.query(
      "SELECT 1 FROM reservations WHERE reservation_id=ANY($1::uuid[]) AND status='running'",
      [jobs.filter(job => job.provider_stopped).map(job => job.reservation_id)]);
    if (rows.length) return;
  }
  if (!groupIsComplete(jobs, TERMINAL_JOB_STATUSES)) return; // the sibling hasn't finished yet

  const wasCancelled = jobs.some((job) => !job.provider_stopped && (job.status === 'cancelled' || job.cancel_requested_at));
  const interrupted = jobs.some(job => job.provider_stopped);
  const verdict = wasCancelled || interrupted ? null : compareJobResults(jobs[0], jobs[1]);
  const settleAs = wasCancelled || interrupted || verdict === 'match'
    ? (job) => jobRowStatusToOutcome(job.status)
    : () => S.DISPUTED;

  if (verdict === 'mismatch') {
    logger.warn('verification group mismatched -- disputing both reservations, refunding in full', {
      verification_group_id: groupId, job_ids: jobs.map((j) => j.job_id),
    });
  }

  for (const job of jobs) {
    if (job.provider_stopped) continue;
    const outcome = settleAs(job);
    if (!wasCancelled && (outcome === S.COMPLETED || (outcome === S.FAILED_USER && job.slot_retained))) {
      // Concurrent reports must never reopen a subsequent job.
      const resumed = await pool.query(
        `UPDATE reservations r SET status='confirmed', updated_at=now()
          WHERE r.reservation_id=$1 AND r.status='running' AND upper(r.slot)>clock_timestamp()
            AND (SELECT job_id FROM jobs WHERE reservation_id=r.reservation_id
                  ORDER BY created_at DESC LIMIT 1)=$2`, [job.reservation_id, job.job_id]);
      if (resumed.rowCount) continue;
    }
    const result = await settleReservation(
      pool, job.reservation_id, outcome, job.compute_seconds ?? 0, paymentGateway, S.RUNNING, { finalJobId: job.job_id });
    if (result.status === 409) continue; // a concurrent result settled this booking
    if (result.error) {
      logger.error('verification-group settlement failed', { reservation_id: job.reservation_id, error: result.error });
    } else {
      try {
        const { rows: reservationRows } = await pool.query(
          'SELECT node_id FROM reservations WHERE reservation_id=$1', [job.reservation_id]);
        await hub.releaseReservation(reservationRows[0].node_id, job.reservation_id);
      } catch (error) {
        logger.warn('could not release terminal verification slot; reconciliation will retry', {
          reservation_id: job.reservation_id, error,
        });
      }
    }
  }
}

// Runs once a dispute tiebreaker job (see POST /verification-groups/:id/tiebreak
// below) reaches a terminal status -- the group is now 3 jobs, two of them
// already DISPUTED (settled, refunded in full by settleVerificationGroup
// above) and a third that just finished. This function does two genuinely
// separate things:
//   1. Settles the TIEBREAKER's own reservation normally, on its own
//      outcome -- whoever booked it is paying for a fresh, ordinary job,
//      not re-litigating the original dispute's money.
//   2. Majority-votes fault: if the tiebreaker agrees with exactly one of
//      the two original (disputed) nodes, that node is vindicated (no
//      reputation effect -- it was never charged with anything) and the
//      other is marked at-fault (a reputation failure, applied directly
//      since settleReservation cannot re-settle an already-terminal
//      DISPUTED reservation). A three-way split attributes nothing.
// Idempotent via dispute_resolutions' UNIQUE(verification_group_id): a
// duplicate JOB_RESULT delivery (see hub.js's at-least-once semantics)
// must not double-bump reputation or insert a second resolution row.
async function resolveDisputeTiebreaker(pool, paymentGateway, groupId) {
  const { rows: jobs } = await pool.query(
    `SELECT j.job_id, j.reservation_id, j.status, j.result_hash, j.compute_seconds,
            r.status AS reservation_status, r.node_id
       FROM jobs j JOIN reservations r ON r.reservation_id = j.reservation_id
      WHERE j.verification_group_id = $1`,
    [groupId]);
  if (!groupIsComplete(jobs, TERMINAL_JOB_STATUSES)) return; // tiebreaker hasn't finished yet

  const original = jobs.filter((j) => j.reservation_status === S.DISPUTED);
  const tiebreaker = jobs.find((j) => j.reservation_status !== S.DISPUTED);
  if (original.length !== 2 || !tiebreaker) {
    logger.error('verification group has 3 jobs but not the expected shape -- skipping fault attribution', {
      verification_group_id: groupId, reservation_statuses: jobs.map((j) => j.reservation_status),
    });
    return;
  }

  const result = await settleReservation(
    pool, tiebreaker.reservation_id, jobRowStatusToOutcome(tiebreaker.status),
    tiebreaker.compute_seconds ?? 0, paymentGateway, S.RUNNING, { finalJobId: tiebreaker.job_id });
  if (result.error) {
    logger.error('tiebreaker settlement failed', { reservation_id: tiebreaker.reservation_id, error: result.error });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // FOR UPDATE-free: the UNIQUE constraint below is the actual guard
    // against a concurrent duplicate; this SELECT is just an early,
    // cheaper exit for the common case (one JOB_RESULT, not a race).
    const existing = await client.query(
      'SELECT 1 FROM dispute_resolutions WHERE verification_group_id = $1', [groupId]);
    if (existing.rows[0]) { await client.query('ROLLBACK'); return; }

    const verdict = tiebreaker.status === 'cancelled'
      ? { verdict: 'inconclusive' }
      : attributeFaultFromTiebreaker(original, tiebreaker);
    if (verdict.verdict === 'attributed') {
      const atFaultProviderId = await providerIdForNode(client, verdict.atFault.node_id);
      await bumpReputation(client, atFaultProviderId, 'failure');
      logger.warn('tiebreaker attributed fault -- no money moves, both already refunded in full', {
        verification_group_id: groupId,
        at_fault_reservation_id: verdict.atFault.reservation_id, at_fault_node_id: verdict.atFault.node_id,
        vindicated_reservation_id: verdict.vindicated.reservation_id,
      });
    } else {
      logger.warn('tiebreaker inconclusive -- agrees with neither original node, no fault attributed', {
        verification_group_id: groupId,
      });
    }

    await client.query(
      `INSERT INTO dispute_resolutions
         (verification_group_id, tiebreaker_reservation_id, tiebreaker_job_id, verdict,
          vindicated_reservation_id, at_fault_reservation_id)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [groupId, tiebreaker.reservation_id, tiebreaker.job_id, verdict.verdict,
        verdict.vindicated?.reservation_id ?? null, verdict.atFault?.reservation_id ?? null]);
    await client.query('COMMIT');
    disputeResolutionsTotal.inc({ verdict: verdict.verdict });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return; // lost the race to a concurrent resolution -- fine, already recorded
    throw e;
  } finally {
    client.release();
  }
}

// The node+escrow half of confirming a reservation: commit the node's hold
// permanently, then move the quoted amount from user_escrow into
// gateway_clearing. Shared by the no-live-gateway immediate path, the
// Razorpay signature-verify endpoint, and the webhook handler -- one
// implementation, so "does confirming actually move the ledger the same
// way regardless of which path got you there" is true by construction
// rather than something three copies could quietly drift apart on.
async function commitNodeAndCapture(client, hub, resv, paymentId) {
  try {
    await client.query('BEGIN');
    const { rows: lockedRows } = await client.query(
      'SELECT status, upper(slot) AS slot_ends_at FROM reservations WHERE reservation_id = $1 FOR UPDATE',
      [resv.reservation_id]);
    const locked = lockedRows[0];
    if (!locked || !canTransition(locked.status, S.CONFIRMED)) {
      await client.query('ROLLBACK');
      return { error: `cannot confirm from ${locked?.status ?? 'missing'}`, status: 409 };
    }
    if (locked.slot_ends_at.getTime() <= Date.now()) {
      await client.query('ROLLBACK');
      return { error: 'reservation_window_ended', status: 409 };
    }

    try {
      await hub.commitReservation(resv.node_id, resv.reservation_id);
    } catch (e) {
      if (e instanceof NodeOffline || e instanceof NodeTimeout) {
        // The hold likely lapsed on the node's side too. Do not capture money
        // for a slot we cannot prove the node still honours.
        await client.query(
          "UPDATE reservations SET status='expired', updated_at=now() WHERE reservation_id=$1",
          [resv.reservation_id]);
        await client.query('COMMIT');
        return { error: 'node_unreachable_hold_not_confirmed', status: 409 };
      }
      throw e;
    }

    await ensureAccounts(client, resv.user_id, null);
    const gatewayAcct = await accountId(client, 'gateway_clearing', null, null);
    const escrow = await accountId(client, 'user_escrow', resv.user_id, null);

    const txn = await client.query(
      `INSERT INTO ledger_transactions (kind, reservation_id, idempotency_key)
       VALUES ('capture', $1, $2) RETURNING txn_id`,
      [resv.reservation_id, `capture-${resv.reservation_id}`]);
    const txnId = txn.rows[0].txn_id;
    await client.query(
      'INSERT INTO ledger_entries (txn_id, account_id, amount_paise) VALUES ($1,$2,$3),($1,$4,$5)',
      [txnId, gatewayAcct, -resv.quoted_paise, escrow, resv.quoted_paise]);

    await client.query("UPDATE payments SET status='captured' WHERE payment_id=$1", [paymentId]);
    await client.query(
      "UPDATE reservations SET status='confirmed', captured_payment_id=$2, settle_at_slot_end=true, updated_at=now() WHERE reservation_id=$1",
      [resv.reservation_id, paymentId]);
    await client.query('COMMIT');

    return { reservation_id: resv.reservation_id, status: S.CONFIRMED };
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return { error: 'already_captured', status: 409 };
    throw e;
  }
}

// Settlement, usable both from the manual /complete route and from
// onJobResult once a real job finishes. Returns a plain result object rather
// than writing to `res` directly, so callers that are not HTTP handlers (the
// hub's job-result callback) can use it identically.
export async function settleReservation(pool, reservationId, outcome, computeSeconds, paymentGateway, expectedStatus,
  { idleRelease = false, retirementClient, prorate = false, endedBooking = false, endSession = false, finalJobId } = {}) {
  let client = retirementClient ?? await pool.connect();
  try {
    if (!retirementClient) await client.query('BEGIN');
    const { rows } = await client.query(
      `SELECT *, idle_release_at <= clock_timestamp() AS idle_release_due,
              upper(slot) <= clock_timestamp() AS slot_ended, upper(slot) AS slot_end
         FROM reservations WHERE reservation_id = $1 FOR UPDATE`, [reservationId]);
    const resv = rows[0];
    let failure;
    if (!resv) failure = { error: 'not_found', status: 404 };
    else if (!SETTLEMENT[outcome]) failure = { error: 'unknown_outcome', status: 400 };
    else if ((expectedStatus && expectedStatus !== resv.status) || !canTransition(resv.status, outcome)) {
      failure = { error: `cannot settle from ${resv.status}`, status: 409 };
    }
    if (!failure && resv.status === S.CONFIRMED && outcome === S.COMPLETED && !endedBooking) {
      failure = { error: 'job_required', status: 409 };
    }
    if (!failure && resv.status === S.CONFIRMED && resv.settle_at_slot_end && resv.slot_ended &&
        outcome === S.CANCELLED && !idleRelease) {
      failure = { error: 'reservation_window_ended', status: 409 };
    }
    const { rows: [usage] } = await client.query(
      `SELECT count(*)::int AS jobs, bool_or(status IN ('queued','starting','running')) AS active,
              (array_agg(job_id ORDER BY created_at DESC))[1] AS latest_job_id,
              sum(compute_seconds) FILTER (WHERE job_id IS DISTINCT FROM $2::uuid
                AND ${METERED_JOB}) AS seconds,
              bool_or(status IN ('failed_user','timed_out')) AS failed,
              bool_or(job_id=$2::uuid AND cancel_requested_at < $3::timestamptz) AS renter_cancelled
         FROM jobs WHERE reservation_id=$1`, [reservationId, finalJobId ?? null, resv?.slot_end ?? null]);
    if (!failure && finalJobId && (usage.latest_job_id !== finalJobId || usage.active)) {
      failure = { error: 'job_superseded', status: 409 };
    }
    if (!failure && (idleRelease || endedBooking || endSession)) {
      const eligible = idleRelease ? resv.idle_release_due && !usage.jobs
        : endSession || (resv.settle_at_slot_end && resv.slot_ended && (!resv.idle_release_at || usage.jobs));
      if (!eligible || usage.active) failure = { error: idleRelease ? 'idle_release_not_available' : 'booking_not_due', status: 409 };
      if (endSession && usage.jobs) outcome = S.COMPLETED;
    }
    if (failure) {
      if (!retirementClient) await client.query('ROLLBACK');
      return failure;
    }

    const escrow = await accountId(client, 'user_escrow', resv.user_id, null);
    const providerRow = await client.query(
      'SELECT provider_id FROM compute_nodes WHERE node_id = $1', [resv.node_id]);
    const providerId = providerRow.rows[0].provider_id;

    const rule = SETTLEMENT[outcome];
    let usagePaise = 0;
    const renterEndedEarly = Boolean(endSession || usage.renter_cancelled);
    const seconds = Number(usage.seconds ?? 0) + (computeSeconds ?? 0);
    if (endedBooking || outcome === S.COMPLETED || (renterEndedEarly && rule === 'settle_metered')) {
      usagePaise = endedBooking && !usage.jobs ? resv.quoted_paise
        : sessionUsageCharge(resv, seconds, usage.failed);
    } else if (rule === 'settle_metered' || prorate) {
      usagePaise = meteredCharge(resv.quoted_paise, resv.price_paise_hr, seconds,
        idleRelease || prorate ? { minimumMinutes: 0 } : undefined);
    } // refund_full and refund_per_policy leave chargePaise at 0

    const { charged: chargePaise, provider: providerPaise, refund } =
      sessionShares(resv.quoted_paise, usagePaise, renterEndedEarly);

    // Make the earned share available in the settlement transaction.
    if (chargePaise > 0) {
      await accountId(client, 'provider_balance', null, providerId);
      await accountId(client, 'platform_revenue', null, null);
      await client.query(
        `INSERT INTO provider_earnings (reservation_id, provider_id, charge_paise, provider_paise, release_at)
         VALUES ($1, $2, $3, $4, statement_timestamp())`,
        [reservationId, providerId, chargePaise, providerPaise]);
    }
    if (refund > 0) {
      const refundsAcct = await accountId(client, 'refunds', null, null);
      const txn = await client.query(
        `INSERT INTO ledger_transactions (kind, reservation_id, idempotency_key)
         VALUES ('settle', $1, $2) RETURNING txn_id`, [reservationId, `settle-${reservationId}`]);
      await client.query(
        'INSERT INTO ledger_entries (txn_id, account_id, amount_paise) VALUES ($1,$2,$3),($1,$4,$5)',
        [txn.rows[0].txn_id, escrow, -refund, refundsAcct, refund]);
    }

    await client.query(
      `UPDATE reservations SET status=$2, updated_at=now(),
         idle_released_at=CASE WHEN $3::boolean THEN now() ELSE idle_released_at END,
         listing_retired_at=CASE WHEN $4::boolean THEN now() ELSE listing_retired_at END
       WHERE reservation_id=$1`,
      [resv.reservation_id, outcome, idleRelease, Boolean(retirementClient)]);

    // Persist the refund with automatic settlement so a restart between
    // releasing the booking and contacting the payment gateway cannot lose it.
    if (refund > 0) {
      await client.query(
        `INSERT INTO refund_retries (payment_id, reservation_id, gateway_ref, amount_paise)
         SELECT payment_id, reservation_id, gateway_ref, $2 FROM payments
          WHERE reservation_id = $1 AND status = 'captured' AND gateway = 'razorpay'
            AND ($3::uuid IS NULL OR payment_id=$3)
         ON CONFLICT (payment_id) DO NOTHING`, [reservationId, refund, resv.captured_payment_id]);
    }

    // providers.rep_jobs_total/rep_jobs_failed were being read by the
    // scheduler (marketplace/nodeStore.js) and NEVER written anywhere --
    // every provider's computed reliability was permanently stuck at the
    // neutral default (0.8) regardless of how many jobs actually succeeded
    // or failed. See src/providers/reputation.js for the policy: only
    // outcomes where a job actually ran on the node move these counters,
    // and the user's own workload failing does not count against the
    // provider that faithfully ran it.
    if ((!endedBooking || usage.jobs) && (!retirementClient || resv.status === S.RUNNING || usage.jobs)) {
      await bumpReputation(client, providerId, reputationEffect(outcome));
    }

    if (chargePaise) await releaseProviderEarnings(client, reservationId);
    if (!retirementClient) {
      await client.query('COMMIT');
      client.release();
      client = null;
      if (refund > 0) await submitSettlementRefund(pool, paymentGateway, reservationId);
    }
    reservationsSettledTotal.inc({ outcome });

    return { reservation_id: resv.reservation_id, status: outcome,
             ...(idleRelease ? { node_id: resv.node_id } : {}),
             charged_paise: chargePaise, refunded_paise: refund };
  } catch (e) {
    if (!retirementClient) await client?.query('ROLLBACK').catch(() => {});
    if (e.code === '23505') return { error: 'already_settled', status: 409 };
    throw e;
  } finally {
    if (!retirementClient) client?.release();
  }
}

async function submitSettlementRefund(pool, gateway, reservationId) {
  try {
    await processRefundRetries(pool, gateway, reservationId);
  } catch (error) {
    logger.error('refund submission deferred to retry sweep', { reservation_id: reservationId, error });
  }
}

async function accountId(client, kind, ownerUserId, ownerProviderId) {
  const { rows } = await client.query(
    `SELECT account_id FROM ledger_accounts
      WHERE kind=$1 AND owner_user_id IS NOT DISTINCT FROM $2
        AND owner_provider_id IS NOT DISTINCT FROM $3`,
    [kind, ownerUserId ?? null, ownerProviderId ?? null]);
  if (rows[0]) return rows[0].account_id;
  const ins = await client.query(
    `INSERT INTO ledger_accounts (kind, owner_user_id, owner_provider_id)
     VALUES ($1,$2,$3) RETURNING account_id`,
    [kind, ownerUserId ?? null, ownerProviderId ?? null]);
  return ins.rows[0].account_id;
}

async function ensureAccounts(client, userId) {
  await accountId(client, 'gateway_clearing', null, null);
  await accountId(client, 'user_escrow', userId, null);
  await accountId(client, 'platform_revenue', null, null);
  await accountId(client, 'refunds', null, null);
}

export function attachWebSocketServer(server, hub, path = '/worker') {
  // Two bounded log streams can expand after JSON escaping.
  const wss = new WebSocketServer({ server, path, maxPayload: 16 * 1024 * 1024,
    verifyClient: ({ req }) => hub.canAcceptConnection(req.socket.remoteAddress),
  });
  wss.on('connection', (socket, req) => hub.handleConnection(socket, { remoteAddress: req.socket.remoteAddress }));
  return wss;
}
