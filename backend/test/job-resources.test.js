// A reserved node's advertised ram_mb/cpu_cores must actually reach the
// worker that runs the container. ws-hub.test.js proves the Hub forwards
// whatever it is handed; this proves POST /reservations/:id/jobs actually
// LOOKS THEM UP for the reserved node and hands them over -- through the
// real app, a real Hub, and real Postgres rows, same pattern as
// imageAllowlist-integration.test.js.
//
// The bug this exists to prevent: submitJob originally sent no limits at
// all, so every job on every node ran at the worker's JobSpec defaults of
// 2048MB and 2 cores. /search filters on ram_mb/cpu_cores and the booking
// is priced from them, so the marketplace was selling numbers it never
// delivered -- a buyer renting a 32GB/16-core machine got 2GB/2 cores.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import crypto from 'node:crypto';
import { createPool } from '../src/db/pool.js';
import { retryJobCancellations } from '../src/reservations/reconciler.js';
import { processRefundRetries } from '../src/payments/refunds.js';
import { UnconfiguredGateway } from '../src/payments/razorpay.js';
import { createApp } from '../src/api/server.js';
import { TYPE } from '../src/ws/protocol.js';
import { encode } from '../src/lib/canonical.js';

const DATABASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://nodeva:nodeva_dev@localhost:5433/nodeva';
process.env.JWT_SECRET ??= crypto.randomBytes(32).toString('hex');

class FakeSocket extends EventEmitter {
  constructor(onSend) { super(); this._onSend = onSend; }
  send(raw) { this._onSend?.(JSON.parse(raw)); }
  close() { this.emit('close'); }
  receive(obj) { this.emit('message', Buffer.from(JSON.stringify(obj))); }
}

function keypair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { raw, sign: (buf) => crypto.sign(null, buf, privateKey) };
}

class HonestWorker {
  constructor(nodeId, kp) {
    this.nodeId = nodeId;
    this.kp = kp;
    this.sock = new FakeSocket((msg) => this._onHubMessage(msg));
    this.jobSubmit = null; // the JOB_SUBMIT message, verbatim
  }

  _awaitMessage(predicate) {
    return new Promise((resolve) => {
      this._waiters ??= [];
      this._waiters.push({ predicate, resolve });
    });
  }

  async connect(hub) {
    const challengeReceived = this._awaitMessage((m) => m.type === TYPE.CHALLENGE);
    hub.handleConnection(this.sock);
    this.sock.receive({ type: TYPE.HELLO, node_id: this.nodeId });
    const challenge = await challengeReceived;
    const sig = this.kp.sign(Buffer.from(challenge.nonce, 'utf8'));
    const welcomed = this._awaitMessage((m) => m.type === TYPE.WELCOME);
    this.sock.receive({ type: TYPE.CHALLENGE_RESPONSE, signature_hex: sig.toString('hex') });
    await welcomed;
  }

  async _onHubMessage(msg) {
    if (this._waiters?.length) {
      this._waiters = this._waiters.filter(({ predicate, resolve }) => {
        if (predicate(msg)) { resolve(msg); return false; }
        return true;
      });
    }
    if (msg.type === TYPE.RESERVE_REQUEST) {
      const body = {
        reservation_id: msg.reservation_id, node_id: this.nodeId,
        starts_at: msg.starts_at, ends_at: msg.ends_at,
        price_paise_hr: msg.price_paise_hr,
        hold_expires_at: Date.now() + 120_000, issued_at: Date.now(),
      };
      this.sock.receive({
        type: TYPE.RECEIPT, reservation_id: msg.reservation_id,
        body, signature_hex: this.kp.sign(encode(body)).toString('hex'),
      });
      return;
    }
    if (msg.type === TYPE.RESERVE_COMMIT) {
      this.sock.receive({ type: TYPE.COMMITTED, reservation_id: msg.reservation_id });
      return;
    }
    if (msg.type === TYPE.RESERVE_RELEASE) {
      this.sock.receive({ type: TYPE.RELEASE_ACK, reservation_id: msg.reservation_id });
    }
    if (msg.type === TYPE.JOB_CANCEL) {
      this.cancelledJob = msg.job_id;
      this.sock.receive({ type: TYPE.JOB_CANCEL_ACK, job_id: msg.job_id, accepted: true });
    }
    if (msg.type === TYPE.JOB_SUBMIT) {
      this.jobSubmit = msg;
      this.sock.receive({ type: TYPE.JOB_ACCEPTED, job_id: msg.job_id });
    }
  }
}

let pool, server, base, hub, app, reconcileInterruptedJobs, closeEndedBookings;
const warnings = [];
const gateway = new UnconfiguredGateway();
let dbAvailable = false;
try {
  pool = createPool(DATABASE_URL, { connectionTimeoutMillis: 2000 });
  await pool.query('SELECT 1');
  dbAvailable = true;
} catch { /* skipped below */ }

const skip = !dbAvailable && 'requires a reachable Postgres (see docker-compose.yml)';
if (dbAvailable) {
  ({ app, hub, reconcileInterruptedJobs, closeEndedBookings } = createApp(pool, {
    paymentGateway: gateway,
    warningSender: { send: async message => warnings.push(message) },
  }));
  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, resolve));
  base = `http://localhost:${server.address().port}`;
}
test.after(() => { server?.close(); pool?.end(); });

function authed(token) { return { authorization: `Bearer ${token}` }; }
const json = (res) => res.json();

async function signUp(label) {
  return json(await fetch(`${base}/auth/signup`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      email: `jobres-${label}-${crypto.randomUUID()}@test.local`,
      password: 'correct horse battery staple', display_name: `Job Res ${label}`,
    }),
  }));
}

/** Enrolls a node with the given specs and books+confirms an hour on it. */
async function setUpConfirmedReservation({ cpuCores, ramMb, reserveMb, buyer = null, gpu = null, beforeBooking }) {
  buyer ??= await signUp('buyer');
  const providerAuth = await signUp('provider');
  await fetch(`${base}/providers/me`, { method: 'POST', headers: authed(providerAuth.token) });

  const kp = keypair();
  const { node_id } = await json(await fetch(`${base}/nodes`, {
    method: 'POST', headers: { ...authed(providerAuth.token), 'content-type': 'application/json' },
    body: JSON.stringify({
      public_key_hex: kp.raw.toString('hex'), gpu_model: 'RTX 4090',
      gpu_vram_mb: 24576, cpu_cores: cpuCores, ram_mb: ramMb, price_paise_hr: 4300,
      reserved_ram_mb: reserveMb,
    }),
  }));

  const worker = new HonestWorker(node_id, kp);
  await worker.connect(hub);

  worker.sock.receive({ type: TYPE.HEARTBEAT, gpu, ram_mb: ramMb,
    job_capacity: { cpu_cores: cpuCores, ram_mb: ramMb - 1024 } });
  const startsAt = Date.now() + 2000;
  const availability = await fetch(`${base}/nodes/${node_id}/availability`, {
    method: 'POST', headers: { ...authed(providerAuth.token), 'content-type': 'application/json' },
    body: JSON.stringify({ window_start: startsAt, window_end: startsAt + 3_600_000 }),
  });
  assert.equal(availability.status, 201);
  await beforeBooking?.({ providerAuth, buyer, node_id, startsAt });
  const reserveRes = await json(await fetch(`${base}/reservations`, {
    method: 'POST', headers: { ...authed(buyer.token), 'content-type': 'application/json' },
    body: JSON.stringify({ node_id, starts_at: startsAt, ends_at: startsAt + 3_600_000 }),
  }));
  await fetch(`${base}/reservations/${reserveRes.reservation_id}/confirm`, {
    method: 'POST', headers: authed(buyer.token),
  });
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, startsAt - Date.now() + 1)));
  return { buyer, worker, providerAuth, reservation_id: reserveRes.reservation_id };
}

test('a reserve chosen at enrollment limits the first job', { skip }, async () => {
  const { buyer, worker, reservation_id } = await setUpConfirmedReservation({
    cpuCores: 4, ramMb: 8192, reserveMb: 3072,
  });
  assert.equal((await submitJob(buyer, reservation_id)).status, 202);
  assert.equal(worker.jobSubmit.memory_mb, 5120);
});

test('only the provider can set a RAM reserve and the job respects the advertised limit', { skip }, async () => {
  const setReserve = (nodeId, user, mb) => fetch(`${base}/nodes/${nodeId}/ram-reserve`, {
    method: 'PATCH', headers: { ...authed(user.token), 'content-type': 'application/json' },
    body: JSON.stringify({ reserved_ram_mb: mb }),
  });
  const { buyer, worker, providerAuth, reservation_id } = await setUpConfirmedReservation({
    cpuCores: 4, ramMb: 8192,
    async beforeBooking({ providerAuth, buyer, node_id }) {
      assert.equal((await setReserve(node_id, buyer, 3072)).status, 404);
      assert.equal((await setReserve(node_id, providerAuth, 8192)).status, 400);
      assert.equal((await setReserve(node_id, providerAuth, 3072)).status, 200);
      const { nodes } = await json(await fetch(`${base}/nodes`));
      const listing = nodes.find((node) => node.id === node_id);
      assert.equal(listing.ram_mb, 5120);
      assert.equal(listing.reserved_ram_mb, undefined);
    },
  });
  assert.equal((await setReserve(worker.nodeId, providerAuth, 4096)).status, 409);
  assert.equal((await submitJob(buyer, reservation_id)).status, 202);
  assert.equal(worker.jobSubmit.memory_mb, 5120);
});

async function submitJob(buyer, reservationId, partnerId, useGpu = false) {
  return fetch(`${base}/reservations/${reservationId}/jobs`, {
    method: 'POST', headers: { ...authed(buyer.token), 'content-type': 'application/json' },
    body: JSON.stringify({ image: 'alpine:3.20', command: ['echo', 'hi'], verify_against_reservation_id: partnerId, use_gpu: useGpu }),
  });
}

for (const scenario of [
  { name: 'early', seconds: 900, refund: 1935, provider: 2150 },
  { name: 'at expiry', seconds: 900, refund: 2150, provider: 1935 },
  { name: 'during a job', seconds: 900, refund: 1935, provider: 2150 },
  { name: 'on time', seconds: 3600, refund: 0, provider: 3870 },
]) {
  test(`a session ending ${scenario.name} settles both shares once`, { skip }, async (t) => {
    const { buyer, worker, providerAuth, reservation_id } = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
    const paymentRef = `pay_${crypto.randomUUID()}`;
    await pool.query("UPDATE payments SET gateway='razorpay', gateway_ref=$2 WHERE reservation_id=$1", [reservation_id, paymentRef]);
    const refunds = [];
    t.mock.getter(gateway, 'isConfigured', () => true);
    t.mock.method(gateway, 'refund', async (ref, amount) => refunds.push([ref, amount]));

    const earnings = async () => (await json(await fetch(`${base}/providers/me/dashboard`,
      { headers: authed(providerAuth.token) }))).earnings;
    assert.equal((await earnings()).available_paise, 0);
    const booking = async () => (await json(await fetch(`${base}/reservations`, { headers: authed(buyer.token) })))
      .reservations.find(r => r.reservation_id === reservation_id);
    if (scenario.name !== 'on time') {
      assert.equal((await submitJob(buyer, reservation_id)).status, 202);
      const first = { type: TYPE.JOB_RESULT, job_id: worker.jobSubmit.job_id, status: 'succeeded', duration_seconds: 900 };
      worker.sock.receive(first);
      for (let i = 0; i < 40 && (await booking()).status !== 'confirmed'; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal((await booking()).status, 'confirmed');
      assert.equal((await booking()).refunded_paise, null);
      assert.equal((await booking()).compute_seconds, 900);
      assert.equal((await booking()).estimated_refund_paise, 3117);
      assert.equal((await booking()).estimated_nodeva_fee_paise, 108);
      assert.equal((await earnings()).available_paise, 0);
      assert.deepEqual(refunds, []);
      assert.equal((await submitJob(buyer, reservation_id)).status, 202);
      assert.notEqual(worker.jobSubmit.job_id, first.job_id);
      worker.sock.receive(first);
      assert.equal((await submitJob(buyer, reservation_id)).status, 409);
    } else {
      assert.equal((await submitJob(buyer, reservation_id)).status, 202);
    }
    if (scenario.name === 'on time') {
      await pool.query("UPDATE reservations SET slot=tstzrange(now()-interval '1 hour', now()) WHERE reservation_id=$1", [reservation_id]);
    }
    const stopping = scenario.name === 'during a job';
    if (stopping) {
      const response = await fetch(`${base}/reservations/${reservation_id}/cancel`, { method: 'POST', headers: authed(buyer.token) });
      assert.equal(response.status, 202);
      assert.equal(worker.cancelledJob, worker.jobSubmit.job_id);
      assert.deepEqual(refunds, []);
    }
    const result = { type: TYPE.JOB_RESULT, job_id: worker.jobSubmit.job_id,
      status: stopping ? 'cancelled' : 'succeeded', duration_seconds: scenario.seconds };
    worker.sock.receive(result);
    worker.sock.receive(result);

    if (scenario.name !== 'on time' && !stopping) {
      for (let i = 0; i < 40 && (await booking()).status !== 'confirmed'; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      assert.equal((await booking()).status, 'confirmed');
      assert.equal((await earnings()).available_paise, 0);
      assert.deepEqual(refunds, []);
      if (scenario.name === 'early') {
        const end = () => fetch(`${base}/reservations/${reservation_id}/cancel`, { method: 'POST', headers: authed(buyer.token) });
        const results = await Promise.all([end(), end()]);
        assert.deepEqual(results.map(r => r.status).sort(), [200, 409]);
        const receipt = await results.find(r => r.ok).json();
        assert.equal(receipt.refunded_paise, scenario.refund);
        assert.equal(receipt.charged_paise, undefined);
      } else {
        await pool.query("UPDATE reservations SET slot=tstzrange(now()-interval '1 hour', now()) WHERE reservation_id=$1", [reservation_id]);
        await Promise.all([closeEndedBookings(), closeEndedBookings()]);
      }
    }
    const expectedStatus = scenario.refund > 0 ? 'refunded' : 'captured';
    for (let i = 0; i < 40; i++) {
      const snapshot = await booking();
      if (snapshot.status === 'completed' && snapshot.refund_payment_status === expectedStatus) break;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    const snapshot = await booking();
    assert.equal(snapshot.status, 'completed');
    assert.ok(Date.parse(snapshot.job_completed_at));
    const details = await json(await fetch(`${base}/reservations/${reservation_id}`, { headers: authed(buyer.token) }));
    assert.equal(details.jobs.length, scenario.name === 'on time' ? 1 : 2);
    assert.equal(details.job.job_id, result.job_id);
    assert.equal(snapshot.refunded_paise, scenario.refund);
    assert.equal(snapshot.refund_payment_status, expectedStatus);
    if (scenario.name === 'early') {
      assert.ok(Date.parse(snapshot.ends_at) > Date.now());
      const { nodes } = await json(await fetch(`${base}/nodes`));
      assert.ok(nodes.some(node => node.id === worker.nodeId && node.availability.length > 0));
    }
    assert.equal((await earnings()).available_paise, scenario.provider);
    assert.equal((await earnings()).pending_paise, 0);
    await processRefundRetries(pool, gateway, reservation_id);
    assert.deepEqual(refunds, scenario.refund ? [[paymentRef, scenario.refund]] : []);

    const { rows } = await pool.query(
      `SELECT a.kind, sum(e.amount_paise)::bigint AS amount FROM ledger_transactions t
        JOIN ledger_entries e USING (txn_id) JOIN ledger_accounts a USING (account_id)
        WHERE t.reservation_id=$1 GROUP BY a.kind`, [reservation_id]);
    const balances = Object.fromEntries(rows.map(({ kind, amount }) => [kind, amount]));
    assert.equal(balances.user_escrow, 0);
    assert.equal(balances.provider_balance, scenario.provider);
    assert.equal(balances.refunds ?? 0, scenario.refund);
    assert.equal(Object.values(balances).reduce((total, amount) => total + amount, 0), 0);
  });
}

test('a paid slot without a job closes at its end without counting a job', { skip }, async () => {
  const { buyer, providerAuth, reservation_id } = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  await closeEndedBookings();
  const dashboard = async () => json(await fetch(`${base}/providers/me/dashboard`, { headers: authed(providerAuth.token) }));
  assert.equal((await dashboard()).earnings.available_paise, 0);
  await pool.query(`UPDATE reservations SET slot=tstzrange(now()-interval '1 hour',now()) WHERE reservation_id=$1`, [reservation_id]);
  const lateCancel = await fetch(`${base}/reservations/${reservation_id}/cancel`, { method: 'POST', headers: authed(buyer.token) });
  assert.equal(lateCancel.status, 409);
  await Promise.all([closeEndedBookings(), closeEndedBookings()]);
  const result = await dashboard();
  assert.equal(result.earnings.available_paise, 3870);
  assert.equal(result.reputation.jobs_total, 0);
});

test('a provider stop leaves the booking intact until retirement refunds unused time once', { skip }, async () => {
  const { buyer, worker, providerAuth, reservation_id } = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  const paymentRef = `pay_${crypto.randomUUID()}`;
  await pool.query("UPDATE payments SET gateway='razorpay', gateway_ref=$2 WHERE reservation_id=$1", [reservation_id, paymentRef]);
  assert.equal((await submitJob(buyer, reservation_id)).status, 202);
  const stop = { type: TYPE.JOB_RESULT, job_id: worker.jobSubmit.job_id, status: 'provider_stopped', duration_seconds: 15 };
  const ack = worker._awaitMessage((msg) => msg.type === TYPE.PROVIDER_STOP_ACK);
  worker.sock.receive(stop);
  assert.equal((await ack).job_id, stop.job_id);
  // A sweep between the shutdown report and socket closure is not a reconnect.
  await reconcileInterruptedJobs();
  worker.sock.receive(stop);
  worker.sock.receive({ ...stop, status: 'succeeded' });
  const booking = await json(await fetch(`${base}/reservations/${reservation_id}`, { headers: authed(buyer.token) }));
  assert.equal(booking.status, 'running');
  assert.equal(booking.job.provider_stopped, true);
  const queued = await pool.query('SELECT 1 FROM refund_retries WHERE reservation_id=$1', [reservation_id]);
  assert.equal(queued.rowCount, 0);
  await pool.query('UPDATE jobs SET compute_seconds=900 WHERE job_id=$1', [stop.job_id]);
  const retire = () => fetch(`${base}/nodes/${worker.nodeId}/retire`, { method: 'POST', headers: authed(providerAuth.token) });
  assert.equal((await retire()).status, 200);
  assert.equal((await retire()).status, 200);
  const retired = await json(await fetch(`${base}/reservations/${reservation_id}`, { headers: authed(buyer.token) }));
  assert.equal(retired.status, 'failed_provider');
  assert.ok(retired.listing_retired_at);
  const refunds = [];
  const gateway = { isConfigured: true, refund: async (ref, amount) => refunds.push([ref, amount]) };
  await processRefundRetries(pool, gateway);
  await processRefundRetries(pool, gateway);
  assert.deepEqual(refunds.filter(([ref]) => ref === paymentRef), [[paymentRef, 3225]]);
  const { rows: [earnings] } = await pool.query(
    'SELECT charge_paise, provider_paise FROM provider_earnings WHERE reservation_id=$1', [reservation_id]);
  assert.deepEqual(earnings, { charge_paise: 1075, provider_paise: 967 });
  const { rows } = await pool.query("SELECT count(*)::int AS count FROM ledger_transactions WHERE reservation_id=$1 AND kind='settle'", [reservation_id]);
  assert.equal(rows[0].count, 1);
});

test('a reconnect allows a replacement job on the same paid booking, then retirement cancels it', { skip }, async () => {
  const { buyer, worker, providerAuth, reservation_id } = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  assert.equal((await submitJob(buyer, reservation_id)).status, 202);
  const firstJob = worker.jobSubmit.job_id;
  const ack = worker._awaitMessage(msg => msg.type === TYPE.PROVIDER_STOP_ACK);
  worker.sock.receive({ type: TYPE.JOB_RESULT, job_id: firstJob, status: 'provider_stopped' });
  await ack;
  worker.sock.close();
  await reconcileInterruptedJobs();
  worker.sock = new FakeSocket(msg => worker._onHubMessage(msg));
  await worker.connect(hub);
  worker.sock.receive({ type: TYPE.HEARTBEAT, ram_mb: 8192, job_capacity: { cpu_cores: 4, ram_mb: 7168 } });
  await reconcileInterruptedJobs();
  const booking = await json(await fetch(`${base}/reservations/${reservation_id}`, { headers: authed(buyer.token) }));
  assert.equal(booking.status, 'confirmed');
  assert.equal(booking.job, null);
  assert.equal((await submitJob(buyer, reservation_id)).status, 202);
  assert.notEqual(worker.jobSubmit.job_id, firstJob);
  const retire = await fetch(`${base}/nodes/${worker.nodeId}/retire`, { method: 'POST', headers: authed(providerAuth.token) });
  assert.equal(retire.status, 200);
  assert.equal(worker.cancelledJob, worker.jobSubmit.job_id);
  const { rows } = await pool.query('SELECT status FROM reservations WHERE reservation_id=$1', [reservation_id]);
  assert.equal(rows[0].status, 'failed_provider');
});

test('reconnect clears warnings, while a sustained disconnect retires the listing and refunds once', { skip }, async () => {
  const { buyer, worker, reservation_id, providerAuth } = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  assert.equal((await submitJob(buyer, reservation_id)).status, 202);
  const booking = async () => json(await fetch(`${base}/reservations/${reservation_id}`, { headers: authed(buyer.token) }));
  const notices = () => warnings.filter(w => w.text.includes(worker.nodeId));
  worker.sock.close();
  await reconcileInterruptedJobs();
  assert.equal(notices().length, 1);
  const renterBookings = async () => (await json(await fetch(`${base}/reservations`, { headers: authed(buyer.token) }))).reservations;
  const deadline = Date.parse((await renterBookings()).find(r => r.reservation_id === reservation_id).retirement_deadline);
  const dashboard = await json(await fetch(`${base}/providers/me/dashboard`, { headers: authed(providerAuth.token) }));
  const machine = dashboard.nodes.find(n => n.node_id === worker.nodeId);
  assert.equal(machine.retirement_deadline, deadline);
  assert.ok(Math.abs(deadline - Date.parse(machine.disconnected_at) - 540000) < 1000);
  await pool.query("UPDATE compute_nodes SET disconnected_at=now()-interval '3 minutes 15 seconds' WHERE node_id=$1", [worker.nodeId]);
  await reconcileInterruptedJobs();
  assert.equal(notices().length, 2);
  worker.sock = new FakeSocket((msg) => worker._onHubMessage(msg));
  await worker.connect(hub);
  await reconcileInterruptedJobs();
  assert.equal((await booking()).status, 'running');
  assert.equal(notices().length, 2);
  worker.sock.close();
  await reconcileInterruptedJobs();
  // Simulate 30 minutes of work, followed by an outage with 30 minutes left.
  const elapsed = async seconds => {
    await pool.query(`WITH offline AS (
      UPDATE compute_nodes SET disconnected_at=now()-$2::integer*interval '1 second'
      WHERE node_id=$1 RETURNING disconnected_at
    ), booking AS (
      UPDATE reservations SET slot=tstzrange(disconnected_at-interval '30 minutes', disconnected_at+interval '30 minutes')
      FROM offline WHERE reservation_id=$3 RETURNING lower(slot) AS started
    )
    UPDATE jobs SET started_at=started FROM booking WHERE reservation_id=$3`, [worker.nodeId, seconds, reservation_id]);
    await Promise.all([reconcileInterruptedJobs(), reconcileInterruptedJobs()]);
  };
  await elapsed(91);
  await elapsed(181);
  assert.equal(notices().length, 5);
  assert.equal((await booking()).status, 'running');
  const before = await pool.query("SELECT 1 FROM ledger_transactions WHERE reservation_id=$1 AND kind='settle'", [reservation_id]);
  assert.equal(before.rowCount, 0);
  await elapsed(269);
  assert.equal((await booking()).status, 'running');
  await elapsed(271);
  assert.equal((await booking()).status, 'failed_provider');
  assert.ok((await booking()).listing_retired_at);
  const { rows } = await pool.query('SELECT status FROM compute_nodes WHERE node_id=$1', [worker.nodeId]);
  assert.equal(rows[0].status, 'draining');
  const refunds = await pool.query(`SELECT e.amount_paise FROM ledger_entries e JOIN ledger_transactions t USING(txn_id)
    JOIN ledger_accounts a USING(account_id) WHERE t.reservation_id=$1 AND a.kind='refunds'`, [reservation_id]);
  assert.deepEqual(refunds.rows, [{ amount_paise: 2150 }]);
  const partial = await json(await fetch(`${base}/providers/me/dashboard`, { headers: authed(providerAuth.token) }));
  assert.equal(partial.earnings.pending_paise, 0);
  assert.equal(partial.earnings.available_paise, 1935);
  assert.equal((await renterBookings()).find(r => r.reservation_id === reservation_id).refunded_paise, 2150);
});

test('a short booking receives all warnings before retirement without a periodic sweep', { skip }, async () => {
  const { worker, reservation_id } = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  await pool.query(`UPDATE reservations SET slot=tstzrange(lower(slot),now()+interval '20 seconds')
    WHERE reservation_id=$1`, [reservation_id]);
  worker.sock.close();
  await reconcileInterruptedJobs();
  const end = Date.now() + 6000;
  while (Date.now() < end) {
    const { rows } = await pool.query('SELECT status FROM reservations WHERE reservation_id=$1', [reservation_id]);
    if (rows[0].status === 'failed_provider') break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const notices = warnings.filter(w => w.text.includes(worker.nodeId));
  assert.equal(notices.length, 3);
  const { rows } = await pool.query('SELECT listing_retired_at FROM reservations WHERE reservation_id=$1', [reservation_id]);
  assert.ok(rows[0].listing_retired_at);
});

test('a job carries the reserved node\'s own advertised RAM and CPU limits', { skip }, async () => {
  const { buyer, worker, reservation_id } = await setUpConfirmedReservation({
    cpuCores: 16, ramMb: 32768,
  });

  const res = await submitJob(buyer, reservation_id);
  assert.equal(res.status, 202);

  assert.ok(worker.jobSubmit, 'the node must actually have received the job');
  assert.equal(worker.jobSubmit.memory_mb, 31744, 'must respect the worker RAM ceiling');
  assert.equal(worker.jobSubmit.cpus, 16, 'must be the node\'s enrolled cpu_cores');
});

test('a differently specced node gets its OWN limits, not a shared constant', { skip }, async () => {
  // The regression that would otherwise hide here: any hardcoded value
  // passes the test above on its own. Two nodes with different specs must
  // produce two different limits.
  const { buyer, worker, reservation_id } = await setUpConfirmedReservation({
    cpuCores: 4, ramMb: 8192,
  });

  const res = await submitJob(buyer, reservation_id);
  assert.equal(res.status, 202);

  assert.equal(worker.jobSubmit.memory_mb, 7168);
  assert.equal(worker.jobSubmit.cpus, 4);
});


test('a verification peer can settle after the interrupted worker reconnects', { skip }, async () => {
  const a = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  const b = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192, buyer: a.buyer });
  assert.equal((await submitJob(a.buyer, a.reservation_id, b.reservation_id)).status, 202);
  const ack = b.worker._awaitMessage(msg => msg.type === TYPE.PROVIDER_STOP_ACK);
  b.worker.sock.receive({ type: TYPE.JOB_RESULT, job_id: b.worker.jobSubmit.job_id, status: 'provider_stopped' });
  await ack;
  b.worker.sock.close();
  await reconcileInterruptedJobs();
  a.worker.sock.receive({ type: TYPE.JOB_RESULT, job_id: a.worker.jobSubmit.job_id,
    status: 'succeeded', exit_code: 0, duration_seconds: 5 });
  const status = async id => (await json(await fetch(`${base}/reservations/${id}`, { headers: authed(a.buyer.token) }))).status;
  assert.equal(await status(b.reservation_id), 'running');
  b.worker.sock = new FakeSocket(msg => b.worker._onHubMessage(msg));
  await b.worker.connect(hub);
  await reconcileInterruptedJobs();
  assert.equal(await status(b.reservation_id), 'confirmed');
  assert.equal(await status(a.reservation_id), 'confirmed');
});

test('a verified cancellation is queued for an offline worker and settles both reservations', { skip }, async () => {
  const a = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192 });
  const b = await setUpConfirmedReservation({ cpuCores: 4, ramMb: 8192, buyer: a.buyer });
  assert.equal((await submitJob(a.buyer, a.reservation_id, b.reservation_id)).status, 202);
  b.worker.sock.close();
  const headers = authed(a.buyer.token);
  const response = await fetch(`${base}/reservations/${a.reservation_id}/cancel`, { method: 'POST', headers });
  assert.equal(response.status, 202);
  assert.equal(a.worker.cancelledJob, a.worker.jobSubmit.job_id);
  assert.equal(b.worker.cancelledJob, undefined);

  const pending = await json(await fetch(`${base}/reservations`, { headers }));
  assert.equal(pending.reservations.filter((row) => row.cancel_requested_at && row.status === 'running').length, 2);

  b.worker.sock = new FakeSocket((msg) => b.worker._onHubMessage(msg));
  await b.worker.connect(hub);
  await retryJobCancellations(pool, hub);
  assert.equal(b.worker.cancelledJob, b.worker.jobSubmit.job_id);
  for (const { worker } of [a, b]) {
    worker.sock.receive({ type: TYPE.JOB_RESULT, job_id: worker.jobSubmit.job_id,
      status: 'cancelled', exit_code: 137, duration_seconds: 5 });
  }
  for (let attempts = 0; attempts < 40; attempts++) {
    const result = await json(await fetch(`${base}/reservations`, { headers }));
    if (result.reservations.length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail('cancelled reservations remained in the active list');
});


test('GPU booking, device attachment, peak memory and machine readings stay distinct', { skip }, async () => {
  const gpu = { model: 'RTX 4090', vram_free_mb: 20000, utilization_pct: 91 };
  const { buyer, worker, reservation_id } = await setUpConfirmedReservation({ cpuCores: 8, ramMb: 8192, gpu });
  const response = await submitJob(buyer, reservation_id, undefined, true);
  assert.equal(response.status, 202);
  const { job_id } = await json(response);
  worker.sock.receive({ type: TYPE.JOB_STARTED, job_id, gpu_attached: true, gpu_model: gpu.model });
  worker.sock.receive({ type: TYPE.JOB_GPU_METRICS, job_id, gpu_peak_memory_mib: 512 });
  worker.sock.receive({ type: TYPE.JOB_GPU_METRICS, job_id, gpu_peak_memory_mib: 256 });
  const getJob = async () => json(await fetch(`${base}/jobs/${job_id}`, { headers: authed(buyer.token) }));
  let running;
  for (let attempt = 0; attempt < 40; attempt++) {
    running = await getJob();
    if (running.gpu_peak_memory_mib === 512 && running.gpu_attached) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(running.gpu_peak_memory_mib, 512);
  assert.equal(running.gpu_attached, true);
  assert.equal(running.reserved_gpu_model, gpu.model);
  assert.equal(running.gpu_telemetry.utilization_pct, 91);
  worker.sock.receive({ type: TYPE.JOB_RESULT, job_id, status: 'succeeded', exit_code: 0,
    duration_seconds: 2, gpu_attached: true, gpu_model: gpu.model, gpu_peak_memory_mib: 768 });
  let finished;
  for (let attempt = 0; attempt < 40; attempt++) {
    finished = await getJob();
    if (finished.status === 'succeeded') break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(finished.status, 'succeeded');
  assert.equal(finished.gpu_peak_memory_mib, 768);
});
