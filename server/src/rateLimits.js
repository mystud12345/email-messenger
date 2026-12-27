const crypto = require('crypto');

const LIMITS = Object.freeze({
  connectIp: { limit: 30, windowMs: 10 * 60 * 1000 },
  connectAccountIp: { limit: 5, windowMs: 10 * 60 * 1000 },
  invalidSessionIp: { limit: 60, windowMs: 60 * 1000 },
  apiSession: { limit: 60, windowMs: 60 * 1000 },
  apiIp: { limit: 600, windowMs: 60 * 1000 },
  sendSessionMinute: { limit: 20, windowMs: 60 * 1000 },
  sendSessionTenMinutes: { limit: 60, windowMs: 10 * 60 * 1000 },
  sendAccountIp: { limit: 40, windowMs: 10 * 60 * 1000 },
});

const buckets = new Map();

function normalizeRateLimitEmail(value) {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

function hashKey(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function consume(key, { limit, windowMs }, now = Date.now()) {
  const bucketKey = String(key);
  let bucket = buckets.get(bucketKey);
  if (!bucket || now - bucket.startedAt >= windowMs || now < bucket.startedAt) {
    bucket = { startedAt: now, count: 0, windowMs };
    buckets.set(bucketKey, bucket);
  }
  if (bucket.count >= limit) {
    const retryAfter = Math.max(1, Math.ceil((bucket.startedAt + windowMs - now) / 1000));
    return { allowed: false, retryAfter, remaining: 0 };
  }
  bucket.count += 1;
  return { allowed: true, retryAfter: 0, remaining: limit - bucket.count };
}

function ipKey(req) {
  // Until an explicit trusted-proxy configuration is implemented, never trust X-Forwarded-For.
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

function rateLimitMiddleware(keyFactory, policy, code = 'RATE_LIMITED') {
  return (req, res, next) => {
    const result = consume(keyFactory(req), policy);
    if (!result.allowed) {
      res.set('Retry-After', String(result.retryAfter));
      return res.status(429).json({
        ok: false,
        error: { code, message: 'Слишком много запросов. Попробуйте позже.' },
      });
    }
    next();
  };
}

function apiIpRateLimit(req, res, next) {
  return rateLimitMiddleware(() => `api-ip:${hashKey(ipKey(req))}`, LIMITS.apiIp)(req, res, next);
}

function connectIpRateLimit(req, res, next) {
  return rateLimitMiddleware(() => `connect-ip:${hashKey(ipKey(req))}`, LIMITS.connectIp, 'CONNECT_RATE_LIMITED')(req, res, next);
}

function connectAccountIpRateLimit(req, res, next) {
  const email = normalizeRateLimitEmail(req.body?.email);
  if (!email) return next(); // malformed/missing email is handled by request validation
  const key = `connect-account-ip:${hashKey(email)}:${hashKey(ipKey(req))}`;
  return rateLimitMiddleware(() => key, LIMITS.connectAccountIp, 'CONNECT_RATE_LIMITED')(req, res, next);
}

function invalidSessionRateLimit(req, res, next) {
  const tokenHeader = req.headers['x-session-id'];
  const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
  const { getSession } = require('./sessions');
  if (typeof token === 'string' && getSession(token.trim())) return next();
  return rateLimitMiddleware(() => `invalid-session-ip:${hashKey(ipKey(req))}`, LIMITS.invalidSessionIp, 'TOO_MANY_INVALID_SESSIONS')(req, res, next);
}

function sessionApiRateLimit(req, res, next) {
  const { getSession } = require('./sessions');
  const tokenHeader = req.headers['x-session-id'];
  const token = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
  const session = typeof token === 'string' ? getSession(token.trim()) : null;
  if (!session) return invalidSessionRateLimit(req, res, next);
  return rateLimitMiddleware(() => `api-session:${session.sessionHash}`, LIMITS.apiSession)(req, res, next);
}


function sendRateLimit(req, res, next) {
  const session = req.session;
  if (!session) return next();
  const ip = ipKey(req);
  const checks = [
    [`send-session-minute:${session.sessionHash}`, LIMITS.sendSessionMinute],
    [`send-session-ten-minutes:${session.sessionHash}`, LIMITS.sendSessionTenMinutes],
    [`send-account-ip:${hashKey(normalizeRateLimitEmail(session.email))}:${hashKey(ip)}`, LIMITS.sendAccountIp],
  ];
  let retryAfter = 0;
  for (const [key, policy] of checks) {
    const result = consume(key, policy);
    if (!result.allowed) retryAfter = Math.max(retryAfter, result.retryAfter);
  }
  if (retryAfter > 0) {
    res.set('Retry-After', String(retryAfter));
    return res.status(429).json({
      ok: false,
      error: { code: 'SEND_RATE_LIMITED', message: 'Слишком часто отправляете сообщения. Подождите и повторите попытку.' },
    });
  }
  next();
}

function cleanupRateLimitBuckets(now = Date.now()) {
  for (const [key, bucket] of buckets) {
    if (now - bucket.startedAt >= bucket.windowMs || now < bucket.startedAt) buckets.delete(key);
  }
  return buckets.size;
}

function resetRateLimitsForTests() { buckets.clear(); }

module.exports = {
  LIMITS,
  normalizeRateLimitEmail,
  consume,
  apiIpRateLimit,
  connectIpRateLimit,
  connectAccountIpRateLimit,
  invalidSessionRateLimit,
  sessionApiRateLimit,
  sendRateLimit,
  cleanupRateLimitBuckets,
  resetRateLimitsForTests,
};
