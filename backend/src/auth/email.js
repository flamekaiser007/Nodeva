// Outbound email. Unlike Razorpay (docs/payment-architecture.md), this one
// genuinely CAN be verified end to end without a persistent business
// account: nodemailer's Ethereal test accounts are created on demand via a
// live API call, no signup required, and a message sent through one can be
// read back via its own preview URL -- see test/email.test.js, which sends
// a real email over real SMTP and confirms it. Production SMTP (a real
// provider's host/port/credentials) is the same code path, just different
// environment variables.

import nodemailer from 'nodemailer';

export class SmtpEmailSender {
  constructor(transportOptions, { from = 'NODEVA <noreply@nodeva.local>' } = {}) {
    this._transporter = nodemailer.createTransport(transportOptions);
    this._from = from;
  }

  async send({ to, subject, text, replyTo }) {
    return this._transporter.sendMail({ from: this._from, to, subject, text, replyTo });
  }
}

export function createEmailSenderFromEnv(env = process.env) {
  const { SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_FROM } = env;
  if (SMTP_HOST && SMTP_PORT && SMTP_USER && SMTP_PASS) {
    return new SmtpEmailSender(
      { host: SMTP_HOST, port: Number(SMTP_PORT), secure: Number(SMTP_PORT) === 465,
        connectionTimeout: 8_000,
        auth: { user: SMTP_USER, pass: SMTP_PASS } },
      { from: SMTP_FROM || undefined },
    );
  }
  return null;
}

export function createResendEmailSenderFromEnv(env = process.env) {
  const apiKey = env.RESEND_API_KEY?.trim();
  if (!apiKey) return null;

  const from = env.RESEND_FROM?.trim() || 'NODEVA <onboarding@resend.dev>';
  return {
    async send({ to, subject, text, replyTo }) {
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from, to: [to], subject, text, reply_to: replyTo }),
        signal: AbortSignal.timeout(8_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error('Resend rejected the support message'), {
          code: `resend_http_${response.status}`,
        });
      }
      const { id } = await response.json();
      if (!id) throw new Error('Resend did not return a message ID');
      return { messageId: id, accepted: [to] };
    },
  };
}

export function resetPasswordEmailBody(resetUrl) {
  return (
    `Someone (hopefully you) asked to reset the password on your NODEVA account.\n\n` +
    `Reset it here: ${resetUrl}\n\n` +
    `This link expires in 1 hour. If you didn't request this, you can ignore this email --\n` +
    `your password will not change unless you click the link above.`
  );
}
