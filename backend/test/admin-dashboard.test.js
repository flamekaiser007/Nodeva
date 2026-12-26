import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { once } from 'node:events';
import { createPool } from '../src/db/pool.js';
import { createApp } from '../src/api/server.js';

process.env.JWT_SECRET ??= crypto.randomBytes(32).toString('hex');

test('admin reports require an approved account and show the actual payment split', async (t) => {
  const pool = createPool(process.env.DATABASE_URL ?? 'postgresql://nodeva:nodeva_dev@localhost:5433/nodeva',
    { connectionTimeoutMillis: 1000 });
  t.after(() => pool.end());
  try { await pool.query('SELECT 1'); } catch { return t.skip('requires local PostgreSQL'); }

  const origin = 'http://localhost:5174';
  const originalOrigin = process.env.ADMIN_DASHBOARD_ORIGIN;
  const originalIds = process.env.ADMIN_DASHBOARD_USER_IDS;
  process.env.ADMIN_DASHBOARD_ORIGIN = origin;
  t.after(() => {
    for (const [key, value] of Object.entries({ ADMIN_DASHBOARD_ORIGIN: originalOrigin, ADMIN_DASHBOARD_USER_IDS: originalIds })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const { app } = createApp(pool);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (path, method = 'GET', body, headers) => fetch(base + path, {
    method, body: JSON.stringify(body), headers: { 'Content-Type': 'application/json', ...headers },
  });
  const createAccount = async (name) => {
    const email = `${crypto.randomUUID()}@example.test`;
    const password = 'long-test-password-2026';
    const response = await request('/auth/signup', 'POST', { email, password, display_name: name });
    assert.equal(response.status, 201);
    return { ...await response.json(), email, password };
  };
  const admin = await createAccount('Admin Fixture');
  const renter = await createAccount('Renter Fixture');
  const provider = await createAccount('Provider Fixture');
  process.env.ADMIN_DASHBOARD_USER_IDS = admin.user.id;
  const adminRoute = '/admin/dashboard';
  const loginHeaders = { Origin: origin, 'X-Nodeva-Session': 'cookie' };
  const login = (account, headers = loginHeaders) => request(adminRoute + '/login', 'POST',
    { email: account.email, password: account.password }, headers);

  assert.equal((await request(adminRoute + '/payments')).status, 401);
  assert.equal((await request(adminRoute + '/payments', 'GET', undefined, { Authorization: `Bearer ${renter.token}` })).status, 403);
  assert.equal((await login(renter)).status, 403);
  assert.equal((await login(admin, { ...loginHeaders, Origin: 'https://untrusted.example' })).status, 403);
  const response = await login(admin);
  assert.equal(response.status, 200);
  const cookie = response.headers.get('Set-Cookie');
  assert.match(cookie, /HttpOnly/);
  assert.equal((await response.json()).token, undefined);
  const auth = { Cookie: cookie.split(';')[0] };

  const signupEvents = await request(adminRoute + '/sign-ins', 'GET', undefined, auth);
  assert.equal(signupEvents.headers.get('Cache-Control'), 'no-store');
  const activity = (await signupEvents.json()).rows;
  assert.ok(activity.some(row => row.user_id === renter.user.id && row.event === 'signup'));
  assert.ok(activity.some(row => row.user_id === admin.user.id && row.event === 'admin_login'));
  assert.ok(activity.every(row => row.password_hash === undefined));

  const ids = await pool.query(`WITH provider AS (
    INSERT INTO providers (user_id) VALUES ($1) RETURNING provider_id
  ), node AS (
    INSERT INTO compute_nodes (provider_id, public_key, gpu_model, gpu_vram_mb, cpu_cores, ram_mb, price_paise_hr)
    SELECT provider_id, $3, 'Test GPU', 1000, 1, 512, 4300 FROM provider RETURNING node_id, provider_id
  ), booking AS (
    INSERT INTO reservations (node_id,user_id,slot,price_paise_hr,quoted_paise,status)
    SELECT node_id,$2,tstzrange(now()-interval '2 hours',now()-interval '1 hour'),4300,4300,'completed' FROM node RETURNING reservation_id
  ), payment AS (
    INSERT INTO payments (user_id,reservation_id,gateway,gateway_ref,amount_paise,status)
    SELECT $2,reservation_id,'razorpay',$4,4300,'refunded' FROM booking RETURNING payment_id,reservation_id
  )
  SELECT * FROM payment CROSS JOIN node`, [provider.user.id,renter.user.id,crypto.randomBytes(32),crypto.randomUUID()]);
  const { payment_id, reservation_id, provider_id } = ids.rows[0];
  await pool.query('UPDATE reservations SET captured_payment_id=$1 WHERE reservation_id=$2', [payment_id, reservation_id]);

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`INSERT INTO ledger_accounts (kind,owner_provider_id) VALUES
      ('provider_balance',$1),('platform_revenue',NULL),('refunds',NULL),('gateway_clearing',NULL) ON CONFLICT DO NOTHING`, [provider_id]);
    await client.query(`WITH txn AS (
      INSERT INTO ledger_transactions (kind,reservation_id,idempotency_key) VALUES ('settle',$1,$2) RETURNING txn_id
    )
    INSERT INTO ledger_entries (txn_id, account_id, amount_paise)
    SELECT txn_id, account_id, CASE kind WHEN 'provider_balance' THEN 1935 WHEN 'platform_revenue' THEN 215
      WHEN 'refunds' THEN 2150 ELSE -4300 END
    FROM txn CROSS JOIN ledger_accounts WHERE owner_provider_id=$3 OR kind IN ('platform_revenue','refunds','gateway_clearing')`,
    [reservation_id, crypto.randomUUID(), provider_id]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }

  const report = await request(adminRoute + '/payments', 'GET', undefined, auth);
  assert.equal(report.status, 200);
  const row = (await report.json()).rows.find(item => item.payment_id === payment_id);
  assert.deepEqual([row.renter_email,row.provider_email,row.amount_paise,row.provider_paise,row.fee_paise,row.refund_paise],
    [renter.email,provider.email,4300,1935,215,2150]);
  assert.equal(row.charged_paise, 2150);
  const earnings = async (query, headers = auth) => request(adminRoute + '/earnings?' + query, 'GET', undefined, headers);
  assert.equal((await earnings('', {})).status, 401);
  const fees = await (await earnings('source=razorpay')).json();
  assert.equal(fees.rows.find(item => item.payment_id === payment_id).fee_paise, 215);
  assert.ok(fees.total_paise >= 215);
  const beyondLast = await (await earnings('source=razorpay&page=100000')).json();
  assert.equal(beyondLast.total_paise, fees.total_paise);
  assert.deepEqual(beyondLast.rows, []);
  const testFees = await (await earnings('source=none')).json();
  assert.ok(testFees.rows.every(item => item.payment_id !== payment_id));
  assert.equal((await request(adminRoute + '/logout', 'POST', undefined, { ...auth, Origin: origin })).status, 204);
  assert.equal((await request(adminRoute + '/payments', 'GET', undefined, auth)).status, 401);
});
