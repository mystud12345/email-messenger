const test = require('node:test');
const assert = require('node:assert/strict');
const {
  MAX_ACTIVE_SESSIONS,
  MAX_INFLIGHT_CONNECTS_PER_IP,
  hasSessionCapacity,
  reserveConnectAttempt,
  getInFlightConnectCount,
} = require('../src/connectGuards');

test('active session capacity is limited to ten', () => {
  assert.equal(MAX_ACTIVE_SESSIONS, 10);
  assert.equal(hasSessionCapacity(new Map()), true);
  assert.equal(hasSessionCapacity(new Map(Array.from({ length: 10 }, (_, i) => [String(i), {}]))), false);
});

test('at most three concurrent connect attempts are reserved per IP', () => {
  const ip = '198.51.100.10';
  const slots = Array.from({ length: MAX_INFLIGHT_CONNECTS_PER_IP }, () => reserveConnectAttempt(ip));
  assert.ok(slots.every((slot) => slot.ok));
  assert.equal(getInFlightConnectCount(ip), 3);
  const rejected = reserveConnectAttempt(ip);
  assert.equal(rejected.ok, false);
  assert.equal(getInFlightConnectCount(ip), 3);
  slots.forEach((slot) => slot.release());
  assert.equal(getInFlightConnectCount(ip), 0);
});

test('connect reservation release is idempotent and isolated by IP', () => {
  const first = reserveConnectAttempt('198.51.100.11');
  const second = reserveConnectAttempt('198.51.100.12');
  first.release();
  first.release();
  assert.equal(getInFlightConnectCount('198.51.100.11'), 0);
  assert.equal(getInFlightConnectCount('198.51.100.12'), 1);
  second.release();
});
