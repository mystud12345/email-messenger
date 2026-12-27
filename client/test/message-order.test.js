import test from 'node:test';
import assert from 'node:assert/strict';
import { sortMessagesChronologically } from '../src/utils/messageOrder.js';

test('messages are ordered oldest first even when API returns newest first', () => {
  const input = [
    { id: 'new', sentAt: '2026-12-26T20:59:00.000Z' },
    { id: 'old', sentAt: '2026-12-26T05:41:00.000Z' },
    { id: 'middle', sentAt: '2026-12-26T18:00:00.000Z' },
  ];
  assert.deepEqual(sortMessagesChronologically(input).map((m) => m.id), ['old', 'middle', 'new']);
});

test('same timestamps retain their original order', () => {
  const input = [
    { id: 'a', sentAt: '2026-12-26T10:00:00.000Z' },
    { id: 'b', sentAt: '2026-12-26T10:00:00.000Z' },
  ];
  assert.deepEqual(sortMessagesChronologically(input).map((m) => m.id), ['a', 'b']);
});

test('invalid timestamps are kept stable after dated messages', () => {
  const input = [
    { id: 'unknown-1', sentAt: null },
    { id: 'dated', sentAt: '2026-12-26T10:00:00.000Z' },
    { id: 'unknown-2', sentAt: 'not-a-date' },
  ];
  assert.deepEqual(sortMessagesChronologically(input).map((m) => m.id), ['dated', 'unknown-1', 'unknown-2']);
});
