const test = require('node:test');
const assert = require('node:assert/strict');
const { securityHeaders, originGuard, parseTrustProxyHops, normalizeOrigin } = require('./securityMiddleware');

function response() {
  return { headers: {}, statusCode: 200, body: null,
    setHeader(k, v) { this.headers[k] = v; },
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
}

test('trust proxy hops defaults to zero and accepts bounded integers only', () => {
  assert.equal(parseTrustProxyHops(undefined), 0);
  assert.equal(parseTrustProxyHops('1'), 1);
  assert.throws(() => parseTrustProxyHops('true'));
  assert.throws(() => parseTrustProxyHops('11'));
});

test('origin guard allows same origin and requests without Origin, rejects foreign origin', () => {
  const guard = originGuard('https://app.example');
  let nextCalled = false;
  const req = { method: 'POST', get: () => 'https://app.example' };
  guard(req, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  const foreignRes = response();
  guard({ method: 'POST', get: () => 'https://evil.example' }, foreignRes, () => assert.fail('must reject'));
  assert.equal(foreignRes.statusCode, 403);
  assert.equal(foreignRes.body.error.code, 'ORIGIN_NOT_ALLOWED');
});

test('origin guard lets CORS preflight pass through', () => {
  let nextCalled = false;
  originGuard('https://app.example')({ method: 'OPTIONS', get: () => 'https://evil.example' }, response(), () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test('security headers disable API caching and set baseline browser protections', () => {
  const res = response();
  securityHeaders({ production: false })({ path: '/api/status', secure: false }, res, () => {});
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Content-Type-Options'], 'nosniff');
  assert.equal(res.headers['X-Frame-Options'], 'DENY');
  assert.equal(res.headers['Referrer-Policy'], 'no-referrer');
  assert.equal(res.headers['Strict-Transport-Security'], undefined);
});

test('HSTS is emitted only for production HTTPS requests', () => {
  const res = response();
  securityHeaders({ production: true })({ path: '/api/health', secure: true }, res, () => {});
  assert.match(res.headers['Strict-Transport-Security'], /max-age=31536000/);
});

test('normalizeOrigin compares normalized origins, not arbitrary URL paths', () => {
  assert.equal(normalizeOrigin('https://app.example/path'), 'https://app.example');
});
