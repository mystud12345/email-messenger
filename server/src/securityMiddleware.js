const DEFAULT_SECURITY_HEADERS = Object.freeze({
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
});

function securityHeaders({ production = process.env.NODE_ENV === 'production' } = {}) {
  return (req, res, next) => {
    for (const [name, value] of Object.entries(DEFAULT_SECURITY_HEADERS)) res.setHeader(name, value);
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    // HSTS is only meaningful when the browser reached this service over HTTPS.
    if (production && req.secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  };
}

function normalizeOrigin(value) {
  try { return new URL(value).origin; } catch (_) { return null; }
}

function originGuard(allowedOrigin) {
  const allowed = normalizeOrigin(allowedOrigin);
  return (req, res, next) => {
    if (req.method === 'OPTIONS') return next();
    const origin = req.get('Origin');
    // Non-browser clients may omit Origin. If present, it must match exactly.
    if (!origin || normalizeOrigin(origin) === allowed) return next();
    return res.status(403).json({
      ok: false,
      error: { code: 'ORIGIN_NOT_ALLOWED', message: 'Источник запроса не разрешён.' },
    });
  };
}

function parseTrustProxyHops(value = process.env.TRUST_PROXY_HOPS) {
  if (value === undefined || value === '') return 0;
  if (!/^\d+$/.test(String(value))) throw new Error('TRUST_PROXY_HOPS must be a non-negative integer');
  const hops = Number(value);
  if (!Number.isSafeInteger(hops) || hops > 10) throw new Error('TRUST_PROXY_HOPS must be between 0 and 10');
  return hops;
}

module.exports = { securityHeaders, originGuard, parseTrustProxyHops, normalizeOrigin };
