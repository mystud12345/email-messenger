const test = require('node:test');
const assert = require('node:assert/strict');
const { closeImapClient, closeSessionImapClients } = require('../src/imapClientLifecycle');
const { sessions, createSession, closeSession } = require('../src/sessions');

test('closeImapClient logs out a usable client and always closes it', async () => {
  const calls = [];
  const client = {
    usable: true,
    closed: false,
    async logout() { calls.push('logout'); },
    close() { calls.push('close'); },
  };

  await closeImapClient(client);
  assert.deepEqual(calls, ['logout', 'close']);
});

test('closeImapClient force-closes when logout fails', async () => {
  let closed = false;
  const client = {
    usable: true,
    closed: false,
    async logout() { throw new Error('logout failed'); },
    close() { closed = true; },
  };

  await closeImapClient(client);
  assert.equal(closed, true);
});

test('closeSessionImapClients detaches and closes each distinct client once', async () => {
  const calls = [];
  const sharedClient = {
    usable: false,
    closed: false,
    close() { calls.push('shared'); },
  };
  const secondClient = {
    usable: false,
    closed: false,
    close() { calls.push('second'); },
  };
  const session = {
    imapClients: {
      inbox: { client: sharedClient },
      sent: { client: secondClient },
      mark: { client: sharedClient },
    },
  };

  await closeSessionImapClients(session);
  assert.deepEqual(session.imapClients, {});
  assert.deepEqual(calls.sort(), ['second', 'shared']);
});

test('closeSessionImapClients tolerates an empty session', async () => {
  await closeSessionImapClients(null);
  await closeSessionImapClients({});
  assert.equal(true, true);
});


test('closeSession removes the session, clears cached data and drops password reference', async () => {
  const { session, sessionId } = createSession({
    email: 'test@example.com',
    imapConfig: { host: 'imap.example.com', port: 993, secure: true },
    smtpConfig: { host: 'smtp.example.com', port: 465, secure: true },
    appPassword: 'test-only-secret',
  });
  let closed = false;
  session.imapClients.inbox = {
    client: { usable: false, closed: false, close() { closed = true; } },
  };
  session.mailCache.messages.push({ id: 'message-1' });
  session.mailCache.chats.push({ id: 'chat-1' });
  session.mailCache.bodyCache.set('message-1', { bodyText: 'private text' });

  assert.equal(await closeSession(session.sessionHash), true);
  assert.equal(sessions.has(session.sessionHash), false);
  assert.equal(closed, true);
  assert.deepEqual(session.imapClients, {});
  assert.deepEqual(session.mailCache.messages, []);
  assert.deepEqual(session.mailCache.chats, []);
  assert.equal(session.mailCache.bodyCache.size, 0);
  assert.equal(session.credentials.appPassword, '');
});
