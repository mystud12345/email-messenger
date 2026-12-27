'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { validateMailTransportSecurity, isInsecureMailDevAllowed } = require('../src/tlsPolicy');
const { buildSmtpTransportOptions } = require('../src/mailCheck');

test('plaintext mail is rejected by default', () => {
  assert.deepEqual(
    validateMailTransportSecurity({ secure: 'NONE' }, { secure: 'STARTTLS' }, {}),
    { ok: false, message: 'Нешифрованное подключение к почте не поддерживается. Используйте SSL/TLS или STARTTLS.' }
  );
});

test('plaintext mail is allowed only with explicit non-production development flag', () => {
  assert.equal(isInsecureMailDevAllowed({ NODE_ENV: 'development', ALLOW_INSECURE_MAIL_DEV: '1' }), true);
  assert.equal(validateMailTransportSecurity({ secure: 'NONE' }, { secure: 'SSL/TLS' }, { NODE_ENV: 'development', ALLOW_INSECURE_MAIL_DEV: '1' }).ok, true);
  assert.equal(isInsecureMailDevAllowed({ NODE_ENV: 'production', ALLOW_INSECURE_MAIL_DEV: '1' }), false);
});

test('SMTP always verifies certificates and requires TLS 1.2+', () => {
  const options = buildSmtpTransportOptions({
    email: 'student@example.com', appPassword: 'test-only',
    smtp: { host: 'smtp.example.com', port: 587, secure: 'STARTTLS' },
  });
  assert.equal(options.requireTLS, true);
  assert.equal(options.tls.rejectUnauthorized, true);
  assert.equal(options.tls.minVersion, 'TLSv1.2');
  assert.equal(options.tls.servername, 'smtp.example.com');
});
