const test = require('node:test');
const assert = require('node:assert/strict');
const { parseBoundedInteger } = require('../src/connectGuards');
const { parseCleanupInterval } = require('../src/sessions');

test('MAX_ACTIVE_SESSIONS configuration accepts bounded integers and defaults to ten', () => {
  const options = { name: 'MAX_ACTIVE_SESSIONS', fallback: 10, min: 1, max: 100 };
  assert.equal(parseBoundedInteger(undefined, options), 10);
  assert.equal(parseBoundedInteger('25', options), 25);
  assert.throws(() => parseBoundedInteger('0', options));
  assert.throws(() => parseBoundedInteger('101', options));
  assert.throws(() => parseBoundedInteger('1.5', options));
});

test('CLEANUP_INTERVAL_MS defaults to 60 seconds and accepts only 10 seconds to one hour', () => {
  assert.equal(parseCleanupInterval(undefined), 60_000);
  assert.equal(parseCleanupInterval('30000'), 30_000);
  assert.throws(() => parseCleanupInterval('9999'));
  assert.throws(() => parseCleanupInterval('3600001'));
  assert.throws(() => parseCleanupInterval('abc'));
});
