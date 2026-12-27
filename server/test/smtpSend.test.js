const test = require('node:test');
const assert = require('node:assert/strict');
const { validateSendInput, classifySmtpSendError, sendMailForSession, MAX_BODY_CHARS } = require('../src/smtpSend');

test('send validation trims edges, normalizes newlines and preserves internal line breaks', () => {
  assert.deepEqual(
    validateSendInput('User@Example.com', '  first\r\nsecond  '),
    { recipient: 'user@example.com', bodyText: 'first\nsecond' }
  );
});

test('send validation rejects invalid recipient, empty body and oversized text', () => {
  assert.throws(() => validateSendInput('not-an-email', 'hello'), { code: 'VALIDATION_ERROR' });
  assert.throws(() => validateSendInput('a@example.com', '  \n '), { code: 'VALIDATION_ERROR' });
  assert.throws(() => validateSendInput('a@example.com', 'x'.repeat(MAX_BODY_CHARS + 1)), { code: 'VALIDATION_ERROR' });
});

test('SMTP errors are mapped without exposing provider diagnostics', () => {
  assert.equal(classifySmtpSendError({ code: 'EAUTH' }).code, 'SMTP_AUTH_FAILED');
  assert.equal(classifySmtpSendError({ code: 'ETIMEDOUT' }).code, 'SMTP_RESULT_UNKNOWN');
  assert.equal(classifySmtpSendError({ responseCode: 550, command: 'RCPT TO' }).code, 'SMTP_RECIPIENT_REJECTED');
  assert.equal(classifySmtpSendError({ code: 'ECONNREFUSED' }).code, 'SMTP_CONNECTION_ERROR');
});


test('same idempotency key and payload sends once and returns the cached result', async () => {
  const session = {
    email: 'me@example.com',
    smtpConfig: { host: 'smtp.example.com', port: 465, secure: 'SSL/TLS' },
    credentials: { appPassword: 'test-secret' },
    mailCache: {},
  };
  let sends = 0;
  const createTransport = () => ({
    sendMail: async (message) => {
      sends += 1;
      assert.equal(message.to, 'you@example.com');
      assert.equal(message.text, 'Hello');
      return { messageId: message.messageId };
    },
    close() {},
  });
  const input = {
    recipient: 'you@example.com', bodyText: 'Hello',
    subject: 'Re: Test', idempotencyKey: 'same-key-1234567890',
  };
  const first = await sendMailForSession(session, input, { createTransport });
  const second = await sendMailForSession(session, input, { createTransport });
  assert.equal(first.id, second.id);
  assert.equal(first.status, 'sent');
  assert.equal(sends, 1);
});

test('idempotency key cannot be reused with different content', async () => {
  const session = {
    email: 'me@example.com',
    smtpConfig: { host: 'smtp.example.com', port: 465, secure: 'SSL/TLS' },
    credentials: { appPassword: 'test-secret' },
    mailCache: {},
  };
  const createTransport = () => ({
    sendMail: async (message) => ({ messageId: message.messageId }),
    close() {},
  });
  const key = 'same-key-1234567890';
  await sendMailForSession(session, {
    recipient: 'you@example.com', bodyText: 'Hello', subject: '', idempotencyKey: key,
  }, { createTransport });
  await assert.rejects(
    sendMailForSession(session, {
      recipient: 'you@example.com', bodyText: 'Different', subject: '', idempotencyKey: key,
    }, { createTransport }),
    { code: 'IDEMPOTENCY_KEY_REUSED' }
  );
});
