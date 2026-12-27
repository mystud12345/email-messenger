'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  createUidSyncPlan,
  reconcileMailboxMessages,
  setBoundedMap,
  getBoundedMap,
} = require('../src/imapSyncState');

test('first sync fetches only the bounded latest UID window', () => {
  const plan = createUidSyncPlan(null, { uidValidity: 77n, uidNext: 151n }, 50);
  assert.equal(plan.mode, 'reset');
  assert.equal(plan.range, '101:150');
  assert.equal(plan.reconcileRange, '101:150');
  assert.equal(plan.highestUid, 150);
});

test('incremental sync requests only UIDs after the committed checkpoint', () => {
  const plan = createUidSyncPlan({ uidValidity: '77', highestUid: 150 }, { uidValidity: 77n, uidNext: 156n }, 50);
  assert.equal(plan.mode, 'incremental');
  assert.equal(plan.range, '151:155');
  assert.equal(plan.reset, false);
});

test('unchanged mailbox performs no new-message FETCH but retains a bounded reconciliation range', () => {
  const plan = createUidSyncPlan({ uidValidity: '77', highestUid: 150 }, { uidValidity: 77n, uidNext: 151n }, 50);
  assert.equal(plan.mode, 'unchanged');
  assert.equal(plan.range, null);
  assert.equal(plan.reconcileRange, '101:150');
});

test('UIDVALIDITY change invalidates the previous mailbox checkpoint', () => {
  const plan = createUidSyncPlan({ uidValidity: '77', highestUid: 150 }, { uidValidity: 78n, uidNext: 156n }, 50);
  assert.equal(plan.mode, 'reset');
  assert.equal(plan.reset, true);
  assert.equal(plan.range, '106:155');
});

test('large UID gap is caught up with a bounded latest window', () => {
  const plan = createUidSyncPlan({ uidValidity: '77', highestUid: 10 }, { uidValidity: 77n, uidNext: 1001n }, 50);
  assert.equal(plan.mode, 'catch-up');
  assert.equal(plan.reset, true);
  assert.equal(plan.range, '951:1000');
});

test('mailbox reconciliation removes expunged UIDs and preserves other mailbox data', () => {
  const source = [
    { mailboxKey: 'inbox', uid: 10 },
    { mailboxKey: 'inbox', uid: 11 },
    { mailboxKey: 'inbox', uid: 12 },
    { mailboxKey: 'sent', uid: 4 },
  ];
  const plan = { reset: false, windowStart: 10, lastUid: 12 };
  const result = reconcileMailboxMessages(source, 'inbox', new Set([10, 12]), plan, 50);
  assert.deepEqual(result.map((m) => `${m.mailboxKey}:${m.uid}`).sort(), ['inbox:10', 'inbox:12', 'sent:4']);
});

test('mailbox reconciliation resets old UIDs after UIDVALIDITY changes', () => {
  const source = [{ mailboxKey: 'inbox', uid: 10 }, { mailboxKey: 'sent', uid: 4 }];
  const result = reconcileMailboxMessages(source, 'inbox', new Set([1]), { reset: true, windowStart: 1, lastUid: 1 }, 50);
  assert.deepEqual(result, [{ mailboxKey: 'sent', uid: 4 }]);
});

test('preview cache is bounded and reads refresh recency', () => {
  const cache = new Map();
  setBoundedMap(cache, 'a', 1, 2);
  setBoundedMap(cache, 'b', 2, 2);
  assert.equal(getBoundedMap(cache, 'a'), 1);
  setBoundedMap(cache, 'c', 3, 2);
  assert.equal(cache.has('a'), true);
  assert.equal(cache.has('b'), false);
  assert.equal(cache.size, 2);
});

test('changing the resolved Sent mailbox path invalidates its old checkpoint', () => {
  const plan = createUidSyncPlan(
    { uidValidity: '77', mailboxPath: 'Sent', highestUid: 150 },
    { uidValidity: 77n, path: '[Gmail]/Sent Mail', uidNext: 156n },
    50,
  );
  assert.equal(plan.mode, 'reset');
  assert.equal(plan.reset, true);
});

test('invalid UID state is rejected instead of creating an unsafe checkpoint', () => {
  const plan = createUidSyncPlan(null, { uidValidity: null, uidNext: 10 }, 50);
  assert.equal(plan.mode, 'invalid');
  assert.equal(plan.range, null);
});
