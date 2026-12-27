const crypto = require('crypto');
const { closeSessionImapClients } = require('./imapClientLifecycle');

const SESSION_TTL_MS = 30 * 60 * 1000; // 30 minutes
function parseCleanupInterval(value = process.env.CLEANUP_INTERVAL_MS) {
  if (value === undefined || value === '') return 60 * 1000;
  if (!/^\d+$/.test(String(value))) throw new Error('CLEANUP_INTERVAL_MS must be an integer');
  const interval = Number(value);
  if (!Number.isSafeInteger(interval) || interval < 10_000 || interval > 3_600_000) {
    throw new Error('CLEANUP_INTERVAL_MS must be between 10000 and 3600000');
  }
  return interval;
}

const SESSION_CLEANUP_INTERVAL_MS = parseCleanupInterval();
const sessions = new Map();

function makeSessionToken() {
  // 32 random bytes = 256 bits; base64url is 43 characters without padding.
  return crypto.randomBytes(32).toString('base64url');
}

function hashSessionToken(token) {
  return crypto.createHash('sha256').update(token, 'utf8').digest('hex');
}

function createSession({ email, imapConfig, smtpConfig, appPassword, now = Date.now }) {
  const sessionId = makeSessionToken();
  const sessionHash = hashSessionToken(sessionId);
  const timestamp = new Date(now()).toISOString();
  const session = {
    sessionHash,
    email,
    imapConfig: { ...imapConfig, user: email },
    smtpConfig: { ...smtpConfig, user: email },
    credentials: { appPassword },
    createdAt: timestamp,
    lastActivityAt: timestamp,
    mailCache: {
      syncedAt: null,
      messages: [],
      chats: [],
      warnings: [],
      syncInFlight: null,
      bodyCache: new Map(),
      mailboxSync: Object.create(null),
    },
    imapClients: {},
  };
  sessions.set(sessionHash, session);
  // The raw token is returned exactly once and is never retained in the session or Map.
  return { session, sessionId };
}

function getSession(token, { now = Date.now, closeExpired = true } = {}) {
  if (typeof token !== 'string' || !token) return null;
  const sessionHash = hashSessionToken(token);
  const session = sessions.get(sessionHash);
  if (!session) return null;

  const last = new Date(session.lastActivityAt).getTime();
  if (!Number.isFinite(last) || now() - last >= SESSION_TTL_MS) {
    if (closeExpired) {
      // Remove immediately; socket cleanup must not delay the 401 response.
      sessions.delete(sessionHash);
      void closeSessionResources(session).catch(() => {});
    }
    return null;
  }
  // Lookup never extends TTL. Only touchActivity() may do that.
  return session;
}

async function closeSessionResources(session) {
  await closeSessionImapClients(session);
  if (session.mailCache) {
    session.mailCache.messages = [];
    session.mailCache.chats = [];
    session.mailCache.warnings = [];
    session.mailCache.mailboxSync = Object.create(null);
    session.mailCache.syncInFlight = null;
    if (session.mailCache.bodyCache instanceof Map) session.mailCache.bodyCache.clear();
    if (session.mailCache.sendIdempotency instanceof Map) session.mailCache.sendIdempotency.clear();
  }
  if (session.credentials) session.credentials.appPassword = '';
}

async function closeSession(sessionHash) {
  if (typeof sessionHash !== 'string' || !sessionHash) return false;
  const session = sessions.get(sessionHash);
  if (!session) return false;
  sessions.delete(sessionHash);
  await closeSessionResources(session);
  return true;
}

const deleteSession = closeSession;

/**
 * Remove expired sessions and close their IMAP resources.
 * The Map entry is removed by closeSession before awaiting socket cleanup,
 * so expired credentials cannot be used while cleanup is in progress.
 */
async function cleanupExpiredSessions({ now = Date.now } = {}) {
  const currentTime = now();
  const expiredHashes = [];

  for (const [sessionHash, session] of sessions.entries()) {
    const lastActivity = new Date(session.lastActivityAt).getTime();
    if (!Number.isFinite(lastActivity) || currentTime - lastActivity >= SESSION_TTL_MS) {
      expiredHashes.push(sessionHash);
    }
  }

  const results = await Promise.allSettled(expiredHashes.map((hash) => closeSession(hash)));
  return {
    expired: expiredHashes.length,
    closed: results.filter((result) => result.status === 'fulfilled' && result.value).length,
    failed: results.filter((result) => result.status === 'rejected').length,
  };
}

function startSessionCleanup({
  intervalMs = SESSION_CLEANUP_INTERVAL_MS,
  onError = () => {},
} = {}) {
  if (!Number.isFinite(intervalMs) || intervalMs < 1) {
    throw new TypeError('intervalMs must be a positive number');
  }

  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await cleanupExpiredSessions();
    } catch (error) {
      onError(error);
    } finally {
      running = false;
    }
  }, intervalMs);

  // The cleanup timer must not keep the process alive during shutdown/tests.
  if (typeof timer.unref === 'function') timer.unref();
  return timer;
}

function touchActivity(session, { now = Date.now } = {}) {
  if (!session || !sessions.has(session.sessionHash)) return false;
  session.lastActivityAt = new Date(now()).toISOString();
  return true;
}

function getSessionFromRequest(req) {
  const headerId = req.headers['x-session-id'];
  const token = Array.isArray(headerId) ? headerId[0] : headerId;
  if (typeof token !== 'string' || !token.trim()) return null;
  const session = getSession(token.trim());
  if (session) req.sessionToken = token.trim();
  return session;
}

function requireSession(req, res, next) {
  const session = getSessionFromRequest(req);
  if (!session) {
    return res.status(401).json({
      ok: false,
      error: {
        code: 'SESSION_EXPIRED',
        message: 'Сессия истекла или не найдена. Подключитесь снова.',
      },
    });
  }
  req.session = session;
  next();
}

function touchUserInitiatedActivity(req, _res, next) {
  if (req.session && req.headers['x-user-initiated'] === '1') {
    touchActivity(req.session);
  }
  next();
}

module.exports = {
  sessions,
  SESSION_TTL_MS,
  SESSION_CLEANUP_INTERVAL_MS,
  parseCleanupInterval,
  createSession,
  makeSessionToken,
  hashSessionToken,
  getSession,
  deleteSession,
  closeSession,
  cleanupExpiredSessions,
  startSessionCleanup,
  touchActivity,
  getSessionFromRequest,
  requireSession,
  touchUserInitiatedActivity,
};
