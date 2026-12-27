require('dotenv').config();

const express = require('express');
const cors = require('cors');
const { testConnections } = require('./src/mailCheck');
const {
  createSession,
  getSessionFromRequest,
  deleteSession,
  requireSession,
  touchUserInitiatedActivity,
  startSessionCleanup,
} = require('./src/sessions');
const { AppError, sendAppError } = require('./src/errors');
const { sessions } = require('./src/sessions');
const {
  MAX_ACTIVE_SESSIONS,
  CONNECT_SLOT_RETRY_AFTER_SECONDS,
  hasSessionCapacity,
  reserveConnectAttempt,
} = require('./src/connectGuards');
const { syncMailbox, getCachedChats, getCachedChatMessages, loadFullBodiesForChat, markChatRead } = require('./src/mailSync');
const { securityHeaders, originGuard, parseTrustProxyHops } = require('./src/securityMiddleware');
const { validateMailTransportSecurity } = require('./src/tlsPolicy');
const { validateSendInput, sendMailForSession } = require('./src/smtpSend');
const {
  apiIpRateLimit, connectIpRateLimit, connectAccountIpRateLimit, sessionApiRateLimit, sendRateLimit, cleanupRateLimitBuckets,
} = require('./src/rateLimits');

// Public-safe diagnostics: keep event labels, discard variable payloads that may
// contain addresses, subjects, message bodies, credentials, provider responses or stacks.
for (const level of ['log', 'info', 'warn', 'error']) {
  const original = console[level].bind(console);
  console[level] = (...args) => {
    const label = typeof args[0] === 'string' ? args[0].slice(0, 120) : '[diagnostic]';
    original(label);
  };
}

process.on('unhandledRejection', (reason) => {
  console.error('[process] unhandledRejection:', reason?.code || reason?.name || reason?.message || reason);
  if (reason?.stack) console.error(reason.stack);
});
process.on('uncaughtException', (err) => {
  console.error('[process] uncaughtException:', err?.code || err?.name || err?.message || err);
  if (err?.stack) console.error(err.stack);
  // Keep server alive for coursework MVP; individual requests will return errors.
});

const app = express();
const PORT = Number(process.env.PORT) || 3001;
const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || 'http://localhost:5173';
const TRUST_PROXY_HOPS = parseTrustProxyHops();
app.set('trust proxy', TRUST_PROXY_HOPS === 0 ? false : TRUST_PROXY_HOPS);

app.use(securityHeaders());
app.use(originGuard(CLIENT_ORIGIN));
app.use(
  cors({
    origin: CLIENT_ORIGIN,
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'X-Session-Id', 'X-User-Initiated', 'Idempotency-Key'],
    exposedHeaders: ['Retry-After'],
  })
);
// Process-wide API ceiling; IP is taken from the socket until trusted proxies are configured.
app.use('/api', apiIpRateLimit);
app.use(express.json({ limit: '64kb' }));

// Basic malformed JSON handler
app.use((err, _req, res, next) => {
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Некорректный JSON в теле запроса.' },
    });
  }
  next(err);
});

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function isValidEmail(value) {
  // Simple pragmatic validation (sufficient for MVP; server also relies on IMAP/SMTP auth)
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value);
}

function isValidHost(value) {
  if (!isNonEmptyString(value)) return false;
  const host = value.trim();
  if (/\s/.test(host)) return false;
  if (host.includes('://') || host.includes('/')) return false;
  return /^[a-zA-Z0-9.-]+$/.test(host);
}

function parsePort(value) {
  const num = typeof value === 'number' ? value : Number(String(value ?? '').trim());
  if (!Number.isInteger(num) || num < 1 || num > 65535) return null;
  return num;
}

const ALLOWED_SECURE = new Set(['SSL/TLS', 'STARTTLS', 'NONE']);

function validateConnectBody(body) {
  const errors = [];
  const email = normalizeEmail(body?.email);
  const appPassword = typeof body?.appPassword === 'string' ? body.appPassword : '';

  if (!isNonEmptyString(body?.email)) errors.push('Email обязателен.');
  else if (!isValidEmail(email)) errors.push('Некорректный формат email.');

  if (!isNonEmptyString(appPassword)) errors.push('Пароль приложения обязателен.');

  function validateService(name, cfg) {
    if (!cfg || typeof cfg !== 'object') {
      errors.push(`Секция ${name} обязательна.`);
      return null;
    }
    const host = String(cfg.host ?? '').trim();
    const port = parsePort(cfg.port);
    const secure = String(cfg.secure ?? '').trim();

    if (!isValidHost(host)) errors.push(`${name.toUpperCase()}: укажите корректный host.`);
    if (port === null) errors.push(`${name.toUpperCase()}: порт должен быть числом от 1 до 65535.`);
    if (!ALLOWED_SECURE.has(secure)) errors.push(`${name.toUpperCase()}: некорректный тип шифрования.`);

    return { host, port, secure };
  }

  const imap = validateService('imap', body?.imap);
  const smtp = validateService('smtp', body?.smtp);

  if (imap && smtp) {
    const transportSecurity = validateMailTransportSecurity(imap, smtp);
    if (!transportSecurity.ok) errors.push(transportSecurity.message);
  }

  if (errors.length > 0) {
    throw new AppError({
      status: 400,
      code: 'VALIDATION_ERROR',
      message: errors[0],
      details: { fields: errors },
    });
  }

  return { email, appPassword, imap, smtp };
}

function perServiceStatus(result) {
  if (result.ok) return 'ok';
  return result.detail || 'error';
}

function buildConnectFailure(imapResult, smtpResult) {
  const details = {
    imap: perServiceStatus(imapResult),
    smtp: perServiceStatus(smtpResult),
  };

  // Prefer the more actionable side for top-level code/message.
  const primary = !imapResult.ok ? { service: 'IMAP', result: imapResult } : { service: 'SMTP', result: smtpResult };
  const secondaryOk = primary.service === 'IMAP' ? smtpResult.ok : imapResult.ok;

  let message = primary.result.message || 'Не удалось подключиться.';
  if (!imapResult.ok && !smtpResult.ok) {
    message = `Не удалось подключиться: IMAP — ${imapResult.message || 'ошибка'}; SMTP — ${smtpResult.message || 'ошибка'}`;
  } else if (primary.service === 'IMAP' && secondaryOk) {
    // shouldn't happen given primary selection, kept for clarity
    message = primary.result.message;
  } else if (primary.service === 'SMTP' && imapResult.ok) {
    message = `IMAP подключён, но SMTP не прошёл проверку: ${smtpResult.message}`;
  } else if (primary.service === 'IMAP' && smtpResult.ok) {
    message = `SMTP подключён, но IMAP не прошёл проверку: ${imapResult.message}`;
  }

  // If the "other" side was not checked (should not happen with current impl), keep message primary.
  if (smtpResult.skipped) {
    message = imapResult.message || 'Не удалось проверить IMAP подключение.';
  }
  if (imapResult.skipped) {
    message = smtpResult.message || 'Не удалось проверить SMTP подключение.';
  }

  return {
    status: primary.result.status || 502,
    code: primary.result.code || (primary.service === 'IMAP' ? 'IMAP_ERROR' : 'SMTP_ERROR'),
    message,
    details,
  };
}

// Health check (skeleton). Business logic (IMAP/SMTP) will be added later.
app.get('/api/health', (_req, res) => {
  res.json({ ok: true });
});

// POST /api/connect - validate creds, test IMAP+SMTP, create in-memory session.
app.post('/api/connect', connectIpRateLimit, connectAccountIpRateLimit, async (req, res) => {
  // Avoid expensive IMAP/SMTP probes when the process is already at capacity.
  if (!hasSessionCapacity(sessions)) {
    res.set('Retry-After', String(CONNECT_SLOT_RETRY_AFTER_SECONDS));
    return res.status(429).json({
      ok: false,
      error: { code: 'SESSION_LIMIT_REACHED', message: 'Сервер временно достиг лимита активных сессий. Попробуйте позже.' },
    });
  }

  const reservation = reserveConnectAttempt(req.ip);
  if (!reservation.ok) {
    res.set('Retry-After', String(reservation.retryAfter));
    return res.status(429).json({
      ok: false,
      error: { code: 'CONNECT_IN_PROGRESS_LIMIT', message: 'Слишком много одновременных попыток подключения. Попробуйте позже.' },
    });
  }

  try {
    const payload = validateConnectBody(req.body);
    const { imap, smtp } = await testConnections(payload);

    if (!imap.ok || !smtp.ok) {
      const failure = buildConnectFailure(imap, smtp);
      return res.status(failure.status).json({
        ok: false,
        error: { code: failure.code, message: failure.message, details: failure.details },
      });
    }

    // Re-check immediately before synchronous createSession() to close the race
    // between parallel requests that passed the early capacity check.
    if (!hasSessionCapacity(sessions)) {
      res.set('Retry-After', String(CONNECT_SLOT_RETRY_AFTER_SECONDS));
      return res.status(429).json({
        ok: false,
        error: { code: 'SESSION_LIMIT_REACHED', message: 'Сервер временно достиг лимита активных сессий. Попробуйте позже.' },
      });
    }

    const { session, sessionId } = createSession({
      email: payload.email,
      imapConfig: payload.imap,
      smtpConfig: payload.smtp,
      appPassword: payload.appPassword,
    });

    return res.json({ ok: true, sessionId, email: session.email, imap: 'ok', smtp: 'ok' });
  } catch (err) {
    if (err instanceof AppError) return sendAppError(res, err);
    console.error('[connect] unexpected error:', err?.code || err?.name || 'error');
    return res.status(500).json({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Внутренняя ошибка сервера. Попробуйте позже.' },
    });
  } finally {
    reservation.release();
  }
});

// GET /api/status - session check (protected)
app.get('/api/status', sessionApiRateLimit, requireSession, (req, res) => {
  const { session } = req;
  return res.json({
    ok: true,
    connected: true,
    email: session.email,
    createdAt: session.createdAt,
    lastActivityAt: session.lastActivityAt,
  });
});

function sendImapSyncError(res, err) {
  const status = err?.status || 503;
  const code = err?.code || 'IMAP_ERROR';
  const message = err?.message || 'Не удалось получить письма через IMAP. Попробуйте позже.';
  return res.status(status).json({
    ok: false,
    error: {
      code,
      message,
      details: { retryable: status >= 500 },
    },
  });
}

function logRouteError(route, err) {
  console.error(`[${route}] error:`, {
    name: err?.name,
    code: err?.code,
    message: err?.message,
    status: err?.status,
  });
  if (err?.stack) console.error(err.stack);
}

// GET /api/chats - list chats (protected)
app.get('/api/chats', sessionApiRateLimit, requireSession, touchUserInitiatedActivity, async (req, res) => {
  try {
    const limitRaw = req.query.limit;
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
    const sync = await syncMailbox(req.session, { force: req.query.force === '1' });
    const { chats, syncedAt, warnings } = getCachedChats(req.session);
    console.log('[chats] sync result:', {
      email: req.session.email,
      force: req.query.force === '1',
      fromCache: Boolean(sync?.fromCache),
      syncedAt,
      warningsCount: Array.isArray(warnings) ? warnings.length : 0,
      chatsCount: Array.isArray(chats) ? chats.length : 0,
      messageCount: Array.isArray(req.session.mailCache?.messages) ? req.session.mailCache.messages.length : 0,
    });
    return res.json({
      ok: true,
      chats: chats.slice(0, limit),
      syncedAt,
      warnings: Array.isArray(warnings) ? warnings : [],
    });
  } catch (err) {
    logRouteError('chats', err);
    if (err instanceof AppError) {
      return res.status(err.status || 500).json({
        ok: false,
        error: {
          code: err.code || 'IMAP_ERROR',
          message: err.publicMessage || err.message || 'Не удалось получить список чатов. Попробуйте позже.',
          details: { retryable: (err.status || 500) >= 500 },
        },
      });
    }
    if (err && (err.code === 'IMAP_UNAVAILABLE' || err.code === 'IMAP_ERROR' || err.code === 'AUTH_FAILED')) {
      return sendImapSyncError(res, err);
    }
      return res.status(503).json({
      ok: false,
      error: {
        code: 'IMAP_ERROR',
        message: 'Не удалось получить список чатов. Попробуйте позже.',
        details: { retryable: true },
      },
    });
  }
});

// GET /api/chats/:id/messages - chat history (protected)
app.get('/api/chats/:id/messages', sessionApiRateLimit, requireSession, touchUserInitiatedActivity, async (req, res) => {
  try {
    const chatId = normalizeEmail(req.params.id);
    if (!chatId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(chatId)) {
      return res.status(400).json({
        ok: false,
        error: { code: 'VALIDATION_ERROR', message: 'Некорректный идентификатор чата.' },
      });
    }

    const limitRaw = req.query.limit;
    const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 200) : 50;
    const before = req.query.before ? new Date(String(req.query.before)) : null;

    await syncMailbox(req.session, { force: req.query.force === '1' });
    await loadFullBodiesForChat(req.session, chatId);
    const { chat, messages } = getCachedChatMessages(req.session, chatId);

    let filtered = messages;
    if (before && !Number.isNaN(before.getTime())) {
      filtered = filtered.filter((m) => new Date(m.sentAt) < before);
    }
    const limited = filtered.slice(-limit);

    return res.json({
      ok: true,
      chat: chat || {
        id: chatId,
        participantEmail: chatId,
        displayName: chatId,
        lastMessageAt: null,
        preview: '',
        unreadCount: 0,
      },
      messages: limited,
    });
  } catch (err) {
    logRouteError('chat-messages', err);
    if (err instanceof AppError) {
      return res.status(err.status || 500).json({
        ok: false,
        error: {
          code: err.code || 'IMAP_ERROR',
          message: err.publicMessage || err.message || 'Не удалось получить историю чата. Попробуйте позже.',
          details: { retryable: (err.status || 500) >= 500 },
        },
      });
    }
    if (err && (err.code === 'IMAP_UNAVAILABLE' || err.code === 'IMAP_ERROR' || err.code === 'AUTH_FAILED')) {
      return sendImapSyncError(res, err);
    }
      return res.status(503).json({
      ok: false,
      error: {
        code: 'IMAP_ERROR',
        message: 'Не удалось получить историю чата. Попробуйте позже.',
        details: { retryable: true },
      },
    });
  }
});

// POST /api/chats/:id/messages - send a plain-text email through the session SMTP account.
app.post('/api/chats/:id/messages', sessionApiRateLimit, requireSession, sendRateLimit, touchUserInitiatedActivity, async (req, res) => {
  try {
    const { recipient, bodyText } = validateSendInput(req.params.id, req.body?.bodyText);
    const suppliedKey = req.headers['idempotency-key'];
    const idempotencyKey = (Array.isArray(suppliedKey) ? suppliedKey[0] : suppliedKey) || require('crypto').randomUUID();
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 16 || idempotencyKey.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(idempotencyKey)) {
      throw new AppError({ status: 400, code: 'VALIDATION_ERROR', message: 'Некорректный ключ отправки.' });
    }

    const existingChat = (req.session.mailCache.chats || []).find((chat) => chat.id === recipient);
    const subject = existingChat?.lastSubject
      ? (/^re:/i.test(existingChat.lastSubject) ? existingChat.lastSubject : `Re: ${existingChat.lastSubject}`)
      : '';
    const previousMessage = existingChat?.messages?.slice().sort((a, b) => new Date(b.sentAt) - new Date(a.sentAt))[0];
    const previousMessageId = typeof previousMessage?.id === 'string'
      && /^<[^<>\s]+@[^<>\s]+>$/.test(previousMessage.id)
      ? previousMessage.id
      : null;
    const message = await sendMailForSession(req.session, {
      recipient, bodyText, subject, idempotencyKey,
      inReplyTo: previousMessageId || undefined,
      references: previousMessageId || undefined,
    });

    // Keep the accepted SMTP message visible before the Sent mailbox is synchronized.
    const cache = req.session.mailCache;
    if (!Array.isArray(cache.messages)) cache.messages = [];
    if (!cache.messages.some((item) => item.id === message.id)) cache.messages.push(message);

    let chat = (cache.chats || []).find((item) => item.id === recipient);
    if (!chat) {
      chat = {
        id: recipient, participantEmail: recipient, displayName: recipient,
        lastMessageAt: message.sentAt, preview: message.preview, unreadCount: 0,
        lastSubject: message.subject, messages: [],
      };
      cache.chats = [...(cache.chats || []), chat];
    }
    if (!Array.isArray(chat.messages)) chat.messages = [];
    if (!chat.messages.some((item) => item.id === message.id)) chat.messages.push(message);
    chat.messages.sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));
    chat.lastMessageAt = message.sentAt;
    chat.preview = message.preview;
    chat.lastSubject = message.subject;
    cache.chats.sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));
    cache.syncedAt = new Date().toISOString();

    return res.status(200).json({ ok: true, message });
  } catch (err) {
    if (err instanceof AppError) {
      return res.status(err.status || 500).json({
        ok: false,
        error: { code: err.code, message: err.publicMessage || err.message, ...(err.details ? { details: err.details } : {}) },
      });
    }
    logRouteError('send-message', err);
    return res.status(500).json({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Не удалось отправить сообщение. Попробуйте позже.' },
    });
  }
});

// POST /api/chats/:id/read - mark incoming messages of a chat as \Seen
app.post('/api/chats/:id/read', sessionApiRateLimit, requireSession, touchUserInitiatedActivity, async (req, res) => {
  const chatId = normalizeEmail(req.params.id);
  if (!chatId || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(chatId)) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Некорректный идентификатор чата.' },
    });
  }
  try {
    const result = await markChatRead(req.session, chatId);
    console.log('[chats] mark read:', {
      chatId,
      unreadCount: result.unreadCount,
      serverMarked: Boolean(result.serverMarked),
      warnings: result.warnings.length,
    });
    return res.json({ ok: true, ...result });
  } catch (err) {
    // Marking read must not break chat viewing: report warning instead.
    logRouteError('chat-read', err);
    return res.json({
      ok: true,
      chatId,
      unreadCount: null,
      warnings: [{ code: 'SEEN_MARK_FAILED', message: 'Не удалось пометить письма прочитанными.' }],
    });
  }
});

// POST /api/disconnect - idempotent, closes/removes session
app.post('/api/disconnect', async (req, res) => {
  const session = getSessionFromRequest(req);
  // Spec allows idempotent 200 when session is already absent.
  if (session) {
    await deleteSession(session.sessionHash);
  }
  return res.json({ ok: true });
});

// Optional same-origin production frontend. Build client first; in development Vite
// serves the UI independently and this directory is absent.
const path = require('path');
const fs = require('fs');
const clientDist = path.resolve(__dirname, '../client/dist');
if (fs.existsSync(clientDist)) {
  app.use((req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
    );
    next();
  });
  app.use(express.static(clientDist, {
    index: false,
    setHeaders(res, filePath) {
      if (filePath.endsWith('index.html')) res.setHeader('Cache-Control', 'no-store');
      else if (/\.[a-f0-9]{8,}\./i.test(path.basename(filePath))) {
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
      }
    },
  }));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(path.join(clientDist, 'index.html'));
  });
}

// Global JSON error handler (must be after routes)
// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({
      ok: false,
      error: { code: 'VALIDATION_ERROR', message: 'Некорректный JSON в теле запроса.' },
    });
  }
  if (err instanceof AppError) {
    return sendAppError(res, err);
  }

  const status = err?.status || 500;
  const code = err?.code || (status >= 500 ? 'IMAP_ERROR' : 'REQUEST_ERROR');
  console.error('[unhandled] error:', { name: err?.name, code: err?.code, message: err?.message, status });
  if (err?.stack) console.error(err.stack);

  return res.status(status).json({
    ok: false,
    error: {
      code,
      message: status >= 500 ? 'Внутренняя ошибка сервера. Попробуйте позже.' : 'Ошибка запроса.',
      details: { retryable: status >= 500 },
    },
  });
});

app.listen(PORT, () => {
  startSessionCleanup({
    onError: (error) => console.error('[sessions] cleanup failed:', error?.code || error?.name || 'error'),
  });
  const rateLimitCleanup = setInterval(() => cleanupRateLimitBuckets(), 60 * 1000);
  if (typeof rateLimitCleanup.unref === 'function') rateLimitCleanup.unref();
  console.log(`[server] listening on http://localhost:${PORT}`);
  console.log(`[server] allowed CORS origin: ${CLIENT_ORIGIN}`);
});

