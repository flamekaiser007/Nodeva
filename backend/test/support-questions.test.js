import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/api/server.js';

process.env.JWT_SECRET ??= crypto.randomBytes(32).toString('hex');

test('FAQ questions are validated and delivered only to the configured inbox', async (t) => {
  const sent = [];
  const { app } = createApp(null, {
    supportEmail: 'support@example.test',
    emailSender: { async send(message) { sent.push(message); return { accepted: [message.to] }; } },
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const submit = (body) => fetch(`http://127.0.0.1:${server.address().port}/support/questions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  const question = 'How do I book a CPU worker?';
  assert.equal((await submit({ email: 'invalid', question })).status, 400);
  assert.equal(sent.length, 0);
  assert.equal((await submit({ email: 'renter@example.test', question, to: 'other@example.test' })).status, 201);
  assert.equal(sent[0].to, 'support@example.test');
  assert.equal(sent[0].replyTo, 'renter@example.test');
  assert.ok(sent[0].text.includes(question));
});

test('FAQ delivery and password reset are unavailable without SMTP', async (t) => {
  const query = t.mock.fn();
  const { app } = createApp({ query }, {
    supportEmail: 'support@example.test', emailSender: null,
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const response = await fetch(`http://127.0.0.1:${server.address().port}/support/questions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'renter@example.test', question: 'How do I browse machines?' }),
  });
  assert.equal(response.status, 503);
  const reset = await fetch(`http://127.0.0.1:${server.address().port}/auth/forgot-password`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'renter@example.test' }),
  });
  assert.equal(reset.status, 503);
  assert.deepEqual(await reset.json(), { error: 'password_reset_unavailable' });
  assert.equal(query.mock.callCount(), 0);
});
