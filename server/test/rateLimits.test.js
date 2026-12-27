const test = require('node:test');
const assert = require('node:assert/strict');
const {
  LIMITS, normalizeRateLimitEmail, consume, cleanupRateLimitBuckets, resetRateLimitsForTests, sendRateLimit,
} = require('../src/rateLimits');

test('email normalization is limited to trim and lowercase', () => {
  assert.equal(normalizeRateLimitEmail(' User+tag@Example.COM '), 'user+tag@example.com');
  assert.equal(normalizeRateLimitEmail('First.Last@example.com'), 'first.last@example.com');
});

test('fixed-window limiter allows limit then returns retryAfter', () => {
  resetRateLimitsForTests();
  const key = 'test:connect';
  for (let i = 0; i < LIMITS.connectIp.limit; i += 1) {
    assert.equal(consume(key, LIMITS.connectIp, 1000).allowed, true);
  }
  const blocked = consume(key, LIMITS.connectIp, 1000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.retryAfter, 600);
});

test('rate limit buckets expire and can be cleaned', () => {
  resetRateLimitsForTests();
  consume('test:short', { limit: 1, windowMs: 1000 }, 1000);
  assert.equal(cleanupRateLimitBuckets(1500), 1);
  assert.equal(cleanupRateLimitBuckets(2000), 0);
});

test('window resets after its duration', () => {
  resetRateLimitsForTests();
  const policy = { limit: 1, windowMs: 1000 };
  assert.equal(consume('test:reset', policy, 1000).allowed, true);
  assert.equal(consume('test:reset', policy, 1500).allowed, false);
  assert.equal(consume('test:reset', policy, 2000).allowed, true);
});


test('send rate limiter applies session and account-IP policies', () => {
  resetRateLimitsForTests();
  const req = {
    session: { sessionHash: 'session-hash', email: 'me@example.com' },
    ip: '192.0.2.10',
    socket: { remoteAddress: '192.0.2.10' },
  };
  let passed = 0;
  let status = 0;
  let retryAfter = null;
  const res = {
    set(name, value) { if (name === 'Retry-After') retryAfter = value; return this; },
    status(value) { status = value; return this; },
    json() { return this; },
  };
  for (let i = 0; i < LIMITS.sendSessionMinute.limit; i += 1) sendRateLimit(req, res, () => { passed += 1; });
  sendRateLimit(req, res, () => { passed += 1; });
  assert.equal(passed, LIMITS.sendSessionMinute.limit);
  assert.equal(status, 429);
  assert.ok(Number(retryAfter) > 0);
});
