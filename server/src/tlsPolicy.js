'use strict';

/**
 * Plaintext mail transport is permitted only for explicit local development.
 * It must never be enabled in production, even if the override is set.
 */
function isInsecureMailDevAllowed(env = process.env) {
  return env.NODE_ENV !== 'production' && env.ALLOW_INSECURE_MAIL_DEV === '1';
}

function validateMailTransportSecurity(imap, smtp, env = process.env) {
  const insecureRequested = imap?.secure === 'NONE' || smtp?.secure === 'NONE';
  if (insecureRequested && !isInsecureMailDevAllowed(env)) {
    return {
      ok: false,
      message: 'Нешифрованное подключение к почте не поддерживается. Используйте SSL/TLS или STARTTLS.',
    };
  }
  return { ok: true };
}

module.exports = { isInsecureMailDevAllowed, validateMailTransportSecurity };
