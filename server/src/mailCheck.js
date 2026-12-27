const { classifyMailError } = require('./errors');

const IMAP_CONNECT_TIMEOUT_MS = 12000;
const SMTP_CONNECTION_TIMEOUT_MS = 20000;
const SMTP_GREETING_TIMEOUT_MS = 20000;
const SMTP_SOCKET_TIMEOUT_MS = 30000;

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} timeout`);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function normalizeSecure(value) {
  if (value === 'SSL/TLS') return 'ssl';
  if (value === 'STARTTLS') return 'starttls';
  if (value === 'NONE') return 'none';
  return 'ssl';
}

function buildImapOptions({ email, appPassword, imap }) {
  const secureMode = normalizeSecure(imap.secure);
  const options = {
    host: imap.host,
    port: imap.port,
    secure: secureMode === 'ssl',
    auth: { user: email, pass: appPassword },
    logger: false,
    greetingTimeout: IMAP_CONNECT_TIMEOUT_MS,
    socketTimeout: IMAP_CONNECT_TIMEOUT_MS,
  };

  if (secureMode === 'starttls') {
    options.secure = false;
    options.tls = { servername: imap.host, minVersion: 'TLSv1.2' };
  }

  if (secureMode === 'none') {
    options.secure = false;
    options.disableAutoIdle = true;
  }

  return options;
}

function buildSmtpTransportOptions({ email, appPassword, smtp }) {
  const secureMode = normalizeSecure(smtp.secure);

  return {
    host: smtp.host,
    port: smtp.port,
    // Port 465 uses implicit TLS: secure=true and NO STARTTLS upgrade.
    secure: secureMode === 'ssl',
    requireTLS: secureMode === 'starttls',
    pool: false, // no pooled connections in MVP
    from: email,
    auth: { user: email, pass: appPassword },
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    tls: {
      ...(smtp.host ? { servername: smtp.host } : {}),
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
    },
    logger: false,
    debug: false,
  };
}

async function testImapConnection(payload) {
  // Lazy require so server can still boot for /api/health if deps are missing.
  const { ImapFlow } = require('imapflow');
  const client = new ImapFlow(buildImapOptions(payload));
  let opened = false;
  try {
    await withTimeout(client.connect(), IMAP_CONNECT_TIMEOUT_MS, 'IMAP connect');
    opened = true;
    // Read-only mailbox check is enough for connect validation.
    await withTimeout(client.mailboxOpen('INBOX', { readOnly: true }), IMAP_CONNECT_TIMEOUT_MS, 'IMAP mailbox');
    await withTimeout(client.logout().catch(() => client.close()), IMAP_CONNECT_TIMEOUT_MS, 'IMAP logout');
    return { ok: true };
  } catch (err) {
    try {
      if (opened) await client.logout().catch(() => client.close());
      else client.close();
    } catch (_) {
      // ignore cleanup errors
    }
    const mapped = classifyMailError(err, 'imap');
    return { ok: false, ...mapped, rawCode: err?.code };
  }
}

async function testSmtpConnection(payload) {
  const nodemailer = require('nodemailer');
  const transporter = nodemailer.createTransport(buildSmtpTransportOptions(payload));
  try {
    // verify() performs connect + auth check (no email is sent).
    // Rely on nodemailer's own connection/greeting/socket timeouts instead of
    // an outer Promise.race, so the configured values actually apply.
    await transporter.verify();
    transporter.close();
    return { ok: true };
  } catch (err) {
    try {
      transporter.close();
    } catch (_) {
      // ignore cleanup errors
    }

    // Log diagnostic details without credentials.
    console.error('[smtp] verify failed:', {
      server: { host: payload.smtp.host, port: payload.smtp.port, secure: payload.smtp.secure },
      name: err?.name,
      code: err?.code,
      command: err?.command,
      response: err?.response,
      responseCode: err?.responseCode,
      reason: err?.reason,
      message: err?.message,
    });

    const mapped = classifyMailError(err, 'smtp');
    return { ok: false, ...mapped, rawCode: err?.code };
  }
}

async function testConnections(payload) {
  // Run independent checks concurrently so the combined connect flow is bounded
  // by the slower provider check instead of the sum of both timeout budgets.
  const [imap, smtp] = await Promise.all([
    testImapConnection(payload),
    testSmtpConnection(payload),
  ]);
  return { imap, smtp };
}

module.exports = {
  testConnections,
  testSmtpConnection,
  buildSmtpTransportOptions,
  IMAP_CONNECT_TIMEOUT_MS,
  SMTP_CONNECTION_TIMEOUT_MS,
  SMTP_GREETING_TIMEOUT_MS,
  SMTP_SOCKET_TIMEOUT_MS,
};


