'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchMailboxMessages } = require('../src/mailSync');

function makeMessage(uid, subject = `Subject ${uid}`) {
  return {
    uid,
    envelope: {
      messageId: `<message-${uid}@example.test>`,
      from: [{ address: 'alice@example.test', name: 'Alice' }],
      to: [{ address: 'owner@example.test', name: 'Owner' }],
      subject,
      date: new Date(`2026-12-26T10:0${uid}:00Z`),
    },
    flags: [],
    internalDate: new Date('2026-12-26T10:00:00Z'),
    bodyStructure: { type: 'text', subtype: 'plain', part: '1', parameters: { charset: 'utf-8' }, encoding: '7bit', size: 5 },
  };
}

function makeClient({ uidNext, uidValidity = 77n, currentUids, messages, expectedFetchRange }) {
  const fetchCalls = [];
  const client = {
    mailbox: { uidNext: BigInt(uidNext), uidValidity, exists: currentUids.length },
    async getMailboxLock(_mailbox, options) {
      assert.deepEqual(options, { readOnly: true });
      return { release() {} };
    },
    async search(query, options) {
      assert.deepEqual(query, { uid: `${Math.max(1, uidNext - 50)}:${uidNext - 1}` });
      assert.deepEqual(options, { uid: true });
      return currentUids;
    },
    async *fetch(range, query, options) {
      fetchCalls.push({ range, query, options });
      if (query.flags && !query.envelope) {
        for (const uid of currentUids) yield { uid, flags: [] };
        return;
      }
      if (expectedFetchRange === null || range !== expectedFetchRange) return;
      for (const uid of currentUids) {
        if (range === `${uid}:${uid}` || range.includes(`${uid}`)) yield messages.get(uid);
      }
    },
    async fetchOne(uid, query, options) {
      assert.deepEqual(options, { uid: true });
      assert.equal(query.bodyParts[0].maxLength, 2048);
      assert.equal(query.bodyParts[0].start, 0);
      assert.equal(query.bodyParts[0].key, 'TEXT');
      return { bodyParts: new Map([['text', Buffer.from('Hello')]]) };
    },
    fetchCalls,
  };
  return client;
}

test('mailbox fetch opens read-only, searches the bounded UID window and limits preview bytes', async () => {
  const session = {
    email: 'owner@example.test',
    mailCache: { mailboxSync: {}, bodyCache: new Map() },
  };
  const client = makeClient({
    uidNext: 2,
    currentUids: [1],
    messages: new Map([[1, makeMessage(1)]]),
    expectedFetchRange: '1:1',
  });
  const result = await fetchMailboxMessages(client, 'INBOX', session, 50, false, 'inbox');
  assert.equal(result.plan.mode, 'reset');
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].bodyText, 'Hello');
  assert.equal(result.messages[0].mailboxKey, 'inbox');
  assert.ok(client.fetchCalls.some((call) => call.query.envelope && call.options.uid === true));
});

test('incremental mailbox fetch requests only UIDs above the stored checkpoint', async () => {
  const session = {
    email: 'owner@example.test',
    mailCache: {
      mailboxSync: { inbox: { uidValidity: '77', mailboxPath: 'INBOX', highestUid: 10 } },
      bodyCache: new Map(),
    },
  };
  const client = makeClient({
    uidNext: 12,
    currentUids: [10, 11],
    messages: new Map([[11, makeMessage(11)]]),
    expectedFetchRange: '11:11',
  });
  const result = await fetchMailboxMessages(client, 'INBOX', session, 50, false, 'inbox');
  assert.equal(result.plan.mode, 'incremental');
  assert.equal(result.plan.range, '11:11');
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].uid, 11);
});

test('reused IMAP client refreshes stale uidNext via STATUS and fetches newly arrived mail', async () => {
  const messages = new Map([[11, makeMessage(11, 'New message')]]);
  let serverUidNext = 11;
  let serverUids = [];
  const statusCalls = [];
  const metadataFetchRanges = [];
  let released = 0;

  // One reusable connection: untagged EXISTS updates mailbox.exists, while
  // mailbox.uidNext stays frozen at the last SELECT until STATUS refreshes it.
  const client = {
    mailbox: { path: 'INBOX', uidNext: 11n, uidValidity: 77n, exists: 0 },
    async getMailboxLock(mailbox, options) {
      assert.equal(mailbox, 'INBOX');
      assert.deepEqual(options, { readOnly: true });
      return { release() { released += 1; } };
    },
    async status(mailbox, query) {
      assert.equal(mailbox, 'INBOX');
      assert.deepEqual(query, { uidNext: true, uidValidity: true });
      statusCalls.push({ mailbox, query });
      // ImapFlow's STATUS handler updates connection.mailbox.uidNext when the
      // queried path is the currently selected mailbox.
      client.mailbox.uidNext = BigInt(serverUidNext);
      return { path: mailbox, uidNext: BigInt(serverUidNext), uidValidity: 77n };
    },
    async search(query, options) {
      assert.deepEqual(options, { uid: true });
      assert.equal(query.uid, `${Math.max(1, serverUidNext - 50)}:${serverUidNext - 1}`);
      return serverUids;
    },
    async *fetch(range, query, options) {
      assert.deepEqual(options, { uid: true });
      if (query.flags && !query.envelope) {
        for (const uid of serverUids) yield { uid, flags: [] };
        return;
      }
      metadataFetchRanges.push(range);
      for (const uid of serverUids) {
        if (messages.has(uid) && (range === `${uid}:${uid}` || range.includes(`${uid}`))) {
          yield messages.get(uid);
        }
      }
    },
    async fetchOne(uid, query, options) {
      assert.deepEqual(options, { uid: true });
      assert.equal(query.bodyParts[0].maxLength, 2048);
      return { bodyParts: new Map([['text', Buffer.from('Hello')]]) };
    },
  };

  const session = {
    email: 'owner@example.test',
    mailCache: {
      mailboxSync: { inbox: { uidValidity: '77', mailboxPath: 'INBOX', highestUid: 10 } },
      bodyCache: new Map(),
    },
  };

  // First pass: checkpoint at 10, uidNext=11 -> unchanged, no metadata FETCH.
  const first = await fetchMailboxMessages(client, 'INBOX', session, 50, false, 'inbox');
  assert.equal(first.plan.mode, 'unchanged');
  assert.equal(first.messages.length, 0);
  assert.equal(statusCalls.length, 1);
  assert.deepEqual(metadataFetchRanges, []);

  // New mail arrives; untagged EXISTS updates exists only, uidNext stays stale.
  serverUidNext = 12;
  serverUids = [11];
  client.mailbox.exists = 1;
  assert.equal(client.mailbox.uidNext, 11n);

  const second = await fetchMailboxMessages(client, 'INBOX', session, 50, false, 'inbox');
  assert.equal(statusCalls.length, 2);
  assert.notEqual(second.plan.mode, 'unchanged');
  assert.equal(second.plan.mode, 'incremental');
  assert.equal(second.plan.range, '11:11');
  assert.equal(second.plan.highestUid, 11);
  assert.equal(second.checkpoint.highestUid, 11);
  assert.deepEqual(metadataFetchRanges, ['11:11']);
  assert.equal(second.messages.length, 1);
  assert.equal(second.messages[0].uid, 11);
  assert.equal(second.messages[0].bodyText, 'Hello');
  assert.equal(released, 2);
});

test('failed STATUS raises IMAP_UID_STATE_INVALID instead of reusing stale uidNext', async () => {
  const client = {
    mailbox: { path: 'INBOX', uidNext: 11n, uidValidity: 77n, exists: 1 },
    async getMailboxLock() {
      return { release() {} };
    },
    async status() {
      return false;
    },
  };
  const session = {
    email: 'owner@example.test',
    mailCache: {
      mailboxSync: { inbox: { uidValidity: '77', mailboxPath: 'INBOX', highestUid: 10 } },
      bodyCache: new Map(),
    },
  };
  await assert.rejects(
    () => fetchMailboxMessages(client, 'INBOX', session, 50, false, 'inbox'),
    (err) => err.code === 'IMAP_UID_STATE_INVALID',
  );
});
