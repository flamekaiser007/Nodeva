import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createApp } from '../src/api/server.js';
import { createResendEmailSenderFromEnv } from '../src/auth/email.js';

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

test('FAQ submits an HTTPS email through Resend and reports rejected sends', async (t) => {
  const fetchLocal = globalThis.fetch;
  let providerStatus = 200;
  const sendRequest = t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.resend.com/emails');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer test-key');
    assert.deepEqual(JSON.parse(options.body), {
      from: 'NODEVA <onboarding@resend.dev>',
      to: ['support@example.test'],
      subject: 'Question from NODEVA FAQ',
      text: 'Reply email: renter@example.test\n\nHow do I browse machines?',
      reply_to: 'renter@example.test',
    });
    return Response.json({ id: 'test-message' }, { status: providerStatus });
  });
  const { app } = createApp(null, {
    supportEmail: 'support@example.test',
    supportEmailSender: createResendEmailSenderFromEnv({ RESEND_API_KEY: 'test-key' }),
  });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const submit = () => fetchLocal(`http://127.0.0.1:${server.address().port}/support/questions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email: 'renter@example.test', question: 'How do I browse machines?' }),
  });
  const accepted = await submit();
  assert.equal(accepted.status, 201);
  assert.deepEqual(await accepted.json(), { sent: true });
  providerStatus = 403;
  const rejected = await submit();
  assert.equal(rejected.status, 502);
  assert.deepEqual(await rejected.json(), { error: 'question_delivery_failed' });
  assert.equal(sendRequest.mock.callCount(), 2);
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
