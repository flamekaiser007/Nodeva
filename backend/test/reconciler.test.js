// Runs against a REAL Postgres (the same one scripts/e2e_demo.sh and manual
// testing use) rather than a fake -- the bug this fixes is a property of the
// GiST exclusion constraint interacting with real rows, which nothing short
// of a real database actually exercises.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createPool } from '../src/db/pool.js';
import { createApp } from '../src/api/server.js';
import { signSession } from '../src/auth/jwt.js';
import { expireStaleHolds, reconcileExpiredMismatches, reconcileTerminalSlots, releaseIdleReservations } from '../src/reservations/reconciler.js';
import { processRefundRetries } from '../src/payments/refunds.js';

const DATABASE_URL = process.env.DATABASE_URL
  ?? 'postgresql://nodeva:nodeva_dev@localhost:5433/nodeva';

// Routes through createPool so the process-wide BIGINT type parser (see
// db/pool.js) is registered before any query touching a paise column runs --
// a test file that built its own `new pg.Pool(...)` here would silently get
// BIGINT columns back as strings instead of numbers, which is exactly the
// bug that first surfaced in this file's own settleReservation calls.
let pool;
let dbAvailable = false;
try {
  pool = createPool(DATABASE_URL, { connectionTimeoutMillis: 2000 });
  await pool.query('SELECT 1');
  dbAvailable = true;
} catch {
  // Skipped below rather than failing the whole suite -- matches
  // test_executor.py's pattern of skipping when its real dependency
  // (docker) is unavailable, rather than pretending to pass.
}

const skip = !dbAvailable && 'requires a reachable Postgres (see docker-compose.yml)';

// Minimal fixtures, created fresh per test and cleaned up after -- this file
// does not reset the whole schema, so it must not assume an empty database.
async function seed(overrides = {}) {
  const client = await pool.connect();
  const userId = (await client.query(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1,'x','x') RETURNING user_id`,
    [`reconciler-${crypto.randomUUID()}@test.local`])).rows[0].user_id;
  const providerUserId = (await client.query(
    `INSERT INTO users (email, password_hash, display_name)
     VALUES ($1,'x','x') RETURNING user_id`,
    [`reconciler-provider-${crypto.randomUUID()}@test.local`])).rows[0].user_id;
  const providerId = (await client.query(
    'INSERT INTO providers (user_id) VALUES ($1) RETURNING provider_id', [providerUserId]
  )).rows[0].provider_id;
  const nodeId = (await client.query(
    `INSERT INTO compute_nodes (provider_id, public_key, gpu_model, gpu_vram_mb, cpu_cores, ram_mb, price_paise_hr, status)
     VALUES ($1,$2,'Test GPU',24576,16,32768,4300,'online') RETURNING node_id`,
    [providerId, Buffer.from(crypto.getRandomValues(new Uint8Array(32)))]
  )).rows[0].node_id;
  client.release();
  return { userId, nodeId, ...overrides };
}

async function insertReservation(pool, { userId, nodeId, status, holdExpiresAt, start, end, receiptSig }) {
  const id = crypto.randomUUID();
  await pool.query(
    `INSERT INTO reservations
       (reservation_id, node_id, user_id, slot, price_paise_hr, quoted_paise, status, hold_expires_at, receipt_sig)
     VALUES ($1,$2,$3, tstzrange($4,$5), 4300, 4300, $6, $7, $8)`,
    [id, nodeId, userId, start, end, status, holdExpiresAt, receiptSig ?? null]);
  return id;
}

async function statusOf(pool, id) {
  const { rows } = await pool.query('SELECT status FROM reservations WHERE reservation_id=$1', [id]);
  return rows[0]?.status;
}

test('a held reservation past its hold_expires_at is expired', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'held',
    holdExpiresAt: new Date(Date.now() - 10_000), // 10s in the past
    start: new Date('2027-01-01T10:00:00Z'), end: new Date('2027-01-01T11:00:00Z'),
  });
  await expireStaleHolds(pool);
  assert.equal(await statusOf(pool, id), 'expired');
});

test('a held reservation still within its hold window is left alone', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'held',
    holdExpiresAt: new Date(Date.now() + 60_000), // 60s in the future
    start: new Date('2027-01-02T10:00:00Z'), end: new Date('2027-01-02T11:00:00Z'),
  });
  await expireStaleHolds(pool);
  assert.equal(await statusOf(pool, id), 'held');
});

test('a confirmed reservation (no TTL) is never touched by the sweep', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'confirmed',
    holdExpiresAt: null, // commit() clears this on the node; mirrored here
    start: new Date('2027-01-03T10:00:00Z'), end: new Date('2027-01-03T11:00:00Z'),
  });
  await expireStaleHolds(pool);
  assert.equal(await statusOf(pool, id), 'confirmed',
    'a confirmed booking must never be swept regardless of any stale timestamp');
});

test('an opted-in booking releases its slot once, retries worker delivery, and queues its refund', { skip }, async (t) => {
  process.env.JWT_SECRET ??= 'test secret only for the idle reservation integration test';
  const refunds = [];
  const gateway = { isConfigured: true, refund: async (ref, amount) => refunds.push([ref, amount]) };
  const { app, hub, releaseIdleReservation } = createApp(pool, { paymentGateway: gateway });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const { userId, nodeId } = await seed();
  const { userId: otherUser } = await seed();
  const start = new Date(Date.now() + 60_000);
  const end = new Date(start.getTime() + 3_600_000);
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'confirmed', start, end, receiptSig: Buffer.from('test-receipt'),
  });
  const paymentRef = `pay_${crypto.randomUUID()}`;
  await pool.query(
    `INSERT INTO payments (reservation_id, user_id, gateway, gateway_ref, amount_paise, status)
     VALUES ($1,$2,'razorpay',$3,4300,'captured')`, [id, userId, paymentRef]);
  const headers = (id) => ({
    authorization: `Bearer ${signSession(process.env.JWT_SECRET, { userId: id, email: 'reconciler@test.local' })}`,
    'content-type': 'application/json',
  });
  const setIdleRelease = (owner, enabled) => fetch(`${base}/reservations/${id}/idle-release`, {
    method: 'PATCH', headers: headers(owner), body: JSON.stringify({ enabled }),
  });
  assert.equal((await setIdleRelease(otherUser, true)).status, 404);
  const enabled = await setIdleRelease(userId, true);
  assert.equal(enabled.status, 200);
  assert.equal(Date.parse((await enabled.json()).idle_release_at), start.getTime() + 600_000);
  await releaseIdleReservations(pool, releaseIdleReservation);
  assert.equal(await statusOf(pool, id), 'confirmed');
  assert.deepEqual(await (await setIdleRelease(userId, false)).json(), { idle_release_at: null });
  assert.equal((await setIdleRelease(userId, true)).status, 200);

  const { rows: [bounds] } = await pool.query(
    `UPDATE reservations SET slot=tstzrange(now() - interval '11 minutes', upper(slot)),
       idle_release_at=now() - interval '1 minute' WHERE reservation_id=$1 RETURNING lower(slot) AS start`, [id]);
  const rebookStart = new Date(Date.now() + 30_000);
  const replacement = { userId: otherUser, nodeId, status: 'held', start: rebookStart, end };
  assert.ok(rebookStart > bounds.start);
  await assert.rejects(insertReservation(pool, replacement), { code: '23P01' });
  await Promise.all([
    releaseIdleReservations(pool, releaseIdleReservation),
    releaseIdleReservations(pool, releaseIdleReservation),
  ]);
  assert.equal(await statusOf(pool, id), 'cancelled');
  assert.equal(await reconciledAt(pool, id), null, 'offline release is left for reconciliation');
  const list = await (await fetch(`${base}/reservations`, { headers: headers(userId) })).json();
  assert.ok(list.reservations.find((row) => row.reservation_id === id).idle_released_at);
  const invalidJob = await fetch(`${base}/reservations/${id}/jobs`, {
    method: 'POST', headers: headers(userId), body: JSON.stringify({ image: 'alpine:3.20', command: ['true'] }),
  });
  assert.equal(invalidJob.status, 409);
  assert.equal((await invalidJob.json()).error, 'reservation_released_for_inactivity');
  const releaseCalls = [];
  hub.isOnline = (candidate) => candidate === nodeId;
  hub.releaseReservation = async (nodeId, reservationId) => releaseCalls.push({ nodeId, reservationId });
  await reconcileTerminalSlots(pool, hub);
  assert.deepEqual(releaseCalls, [{ nodeId, reservationId: id }]);
  assert.ok(await insertReservation(pool, replacement));
  await processRefundRetries(pool, gateway);
  // Other suites can have due refunds in this shared test database.
  assert.deepEqual(refunds.filter(([ref]) => ref === paymentRef), [[paymentRef, 4300]]);
  const settlement = await pool.query(
    "SELECT count(*)::integer AS count FROM ledger_transactions WHERE reservation_id=$1 AND kind='settle'", [id]);
  assert.equal(settlement.rows[0].count, 1);
});

test('idle release cannot settle a reservation that already has a job', { skip }, async () => {
  process.env.JWT_SECRET ??= 'test secret only for the idle reservation integration test';
  const { releaseIdleReservation } = createApp(pool);
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'confirmed',
    start: new Date(Date.now() - 700_000), end: new Date(Date.now() + 700_000),
  });
  await pool.query("UPDATE reservations SET idle_release_at = now() - interval '1 minute' WHERE reservation_id=$1", [id]);
  await pool.query("INSERT INTO jobs (reservation_id, image, status) VALUES ($1,'alpine:3.20','starting')", [id]);
  await releaseIdleReservation(id);
  assert.equal(await statusOf(pool, id), 'confirmed');
});

test('scoping to one node does not touch a stale hold on a different node', { skip }, async () => {
  const a = await seed();
  const b = await seed();
  const staleOnA = await insertReservation(pool, {
    userId: a.userId, nodeId: a.nodeId, status: 'held',
    holdExpiresAt: new Date(Date.now() - 10_000),
    start: new Date('2027-01-04T10:00:00Z'), end: new Date('2027-01-04T11:00:00Z'),
  });
  const staleOnB = await insertReservation(pool, {
    userId: b.userId, nodeId: b.nodeId, status: 'held',
    holdExpiresAt: new Date(Date.now() - 10_000),
    start: new Date('2027-01-04T10:00:00Z'), end: new Date('2027-01-04T11:00:00Z'),
  });
  await expireStaleHolds(pool, { nodeId: a.nodeId });
  assert.equal(await statusOf(pool, staleOnA), 'expired');
  assert.equal(await statusOf(pool, staleOnB), 'held', 'sweep scoped to node A must not touch node B');
});

// The actual bug this fixes, reproduced at the database level: an abandoned
// hold must not permanently block the slot it occupied. Confirmed originally
// by hand against a live worker (the node happily re-signed the "conflicting"
// window; only the platform's own stale row rejected it) -- this pins the
// same fix at the level the exclusion constraint actually operates on.
test('expiring a stale hold frees the slot for a real overlapping insert', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const start = new Date('2027-01-05T10:00:00Z');
  const end = new Date('2027-01-05T11:00:00Z');
  await insertReservation(pool, {
    userId, nodeId, status: 'held',
    holdExpiresAt: new Date(Date.now() - 10_000),
    start, end,
  });

  // Before reconciliation: exactly the bug. The old hold still blocks it.
  await assert.rejects(
    insertReservation(pool, { userId, nodeId, status: 'held', holdExpiresAt: new Date(Date.now() + 60_000), start, end }),
    /exclusion constraint/,
  );

  await expireStaleHolds(pool, { nodeId });

  // After reconciliation: the identical booking now succeeds.
  const secondId = await insertReservation(pool, {
    userId, nodeId, status: 'held', holdExpiresAt: new Date(Date.now() + 60_000), start, end,
  });
  assert.equal(await statusOf(pool, secondId), 'held');
});

// --- reconcileExpiredMismatches -------------------------------------------
//
// A fake hub, not a fake reservation or ledger: this function's whole job is
// to ask a node a question and act on the answer, so what needs faking is
// the network conversation, not the database.
function fakeHub({ online = true, statusReply = null, releaseCalls = [] } = {}) {
  return {
    isOnline: () => online,
    queryReservationStatus: async () => statusReply,
    releaseReservation: async (nodeId, reservationId) => {
      releaseCalls.push({ nodeId, reservationId });
    },
  };
}

async function reconciledAt(pool, id) {
  const { rows } = await pool.query('SELECT reconciled_at FROM reservations WHERE reservation_id=$1', [id]);
  return rows[0]?.reconciled_at;
}

test('an expired reservation with no receipt on file is not a mismatch candidate at all', { skip }, async () => {
  // No RESERVE_COMMIT was ever attempted for this one (it never got past
  // the initial hold) -- nothing to reconcile, and querying the node about
  // it would be a wasted round trip for a case that cannot mismatch.
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'expired', holdExpiresAt: new Date(Date.now() - 60_000),
    start: new Date('2027-02-01T10:00:00Z'), end: new Date('2027-02-01T11:00:00Z'),
    receiptSig: null,
  });
  const releaseCalls = [];
  const result = await reconcileExpiredMismatches(pool, fakeHub({ releaseCalls }));
  assert.equal(releaseCalls.length, 0);
  assert.equal(await reconciledAt(pool, id), null, 'nothing to check, nothing to mark checked');
});

test('the node agreeing (not confirmed) needs no release, and is marked checked', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'expired', holdExpiresAt: new Date(Date.now() - 60_000),
    start: new Date('2027-02-02T10:00:00Z'), end: new Date('2027-02-02T11:00:00Z'),
    receiptSig: Buffer.from('sig'),
  });
  const releaseCalls = [];
  const result = await reconcileExpiredMismatches(pool, fakeHub({ statusReply: 'released', releaseCalls }));
  assert.equal(result.checked, 1);
  assert.equal(result.mismatchesReleased, 0);
  assert.equal(releaseCalls.length, 0);
  assert.ok(await reconciledAt(pool, id), 'checked once, should not be re-queried forever');
});

test('the real bug this exists for: node says CONFIRMED, platform says expired -- gets released', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'expired', holdExpiresAt: new Date(Date.now() - 60_000),
    start: new Date('2027-02-03T10:00:00Z'), end: new Date('2027-02-03T11:00:00Z'),
    receiptSig: Buffer.from('sig'),
  });
  const releaseCalls = [];
  const result = await reconcileExpiredMismatches(pool, fakeHub({ statusReply: 'confirmed', releaseCalls }));
  assert.equal(result.mismatchesReleased, 1);
  assert.deepEqual(releaseCalls, [{ nodeId, reservationId: id }]);
  assert.ok(await reconciledAt(pool, id));

  // The important non-side-effect: the platform's own row is NOT resurrected
  // to 'confirmed' -- that would reopen the exact "charged but not
  // reserved" risk machine.js's illegal transitions exist to prevent, from
  // the other direction. It stays 'expired'; the NODE is the one that moves.
  assert.equal(await statusOf(pool, id), 'expired');
});

test('an offline node is skipped, not marked checked, so a later sweep retries it', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'expired', holdExpiresAt: new Date(Date.now() - 60_000),
    start: new Date('2027-02-04T10:00:00Z'), end: new Date('2027-02-04T11:00:00Z'),
    receiptSig: Buffer.from('sig'),
  });
  const result = await reconcileExpiredMismatches(pool, fakeHub({ online: false }));
  assert.equal(result.checked, 0);
  assert.equal(await reconciledAt(pool, id), null, 'must stay unreconciled so a future sweep, once the node is back, retries it');
});

test('an already-reconciled row is not queried a second time', { skip }, async () => {
  const { userId, nodeId } = await seed();
  const id = await insertReservation(pool, {
    userId, nodeId, status: 'expired', holdExpiresAt: new Date(Date.now() - 60_000),
    start: new Date('2027-02-05T10:00:00Z'), end: new Date('2027-02-05T11:00:00Z'),
    receiptSig: Buffer.from('sig'),
  });
  await reconcileExpiredMismatches(pool, fakeHub({ statusReply: 'released' }));
  let queried = 0;
  const hub = fakeHub({ statusReply: 'released' });
  hub.queryReservationStatus = async () => { queried += 1; return 'released'; };
  const result = await reconcileExpiredMismatches(pool, hub);
  assert.equal(queried, 0, 'a row already marked reconciled must not be picked up again');
  assert.equal(result.checked, 0);
});
