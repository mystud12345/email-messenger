const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sessions, SESSION_TTL_MS, createSession, hashSessionToken, getSession,
  touchActivity, closeSession, cleanupExpiredSessions,
} = require('../src/sessions');

function make(now = () => 1_000_000) {
  return createSession({
    email: 'student@example.com',
    imapConfig: { host: 'imap.example.com', port: 993, secure: true },
    smtpConfig: { host: 'smtp.example.com', port: 465, secure: true },
    appPassword: 'test-secret',
    now,
  });
}

test('session token has 256 bits and only its SHA-256 hash is used as Map key', async () => {
  const { session, sessionId } = make();
  assert.equal(Buffer.from(sessionId, 'base64url').length, 32);
  assert.equal(session.sessionHash, hashSessionToken(sessionId));
  assert.equal(sessions.has(session.sessionHash), true);
  assert.equal(sessions.has(sessionId), false);
  assert.equal(Object.hasOwn(session, 'sessionId'), false);
  await closeSession(session.sessionHash);
});

test('session lookup does not extend TTL', async () => {
  let now = 1_000_000;
  const { session, sessionId } = make(() => now);
  const originalActivity = session.lastActivityAt;
  now += SESSION_TTL_MS - 1;
  assert.equal(getSession(sessionId, { now: () => now }), session);
  assert.equal(session.lastActivityAt, originalActivity);
  await closeSession(session.sessionHash);
});

test('session expires at TTL and is removed from the Map', async () => {
  let now = 1_000_000;
  const { session, sessionId } = make(() => now);
  now += SESSION_TTL_MS;
  assert.equal(getSession(sessionId, { now: () => now }), null);
  assert.equal(sessions.has(session.sessionHash), false);
});

test('only explicit touchActivity extends session lifetime', async () => {
  let now = 1_000_000;
  const { session, sessionId } = make(() => now);
  const originalActivity = session.lastActivityAt;
  now += 10_000;
  assert.equal(touchActivity(session, { now: () => now }), true);
  assert.notEqual(session.lastActivityAt, originalActivity);
  assert.equal(getSession(sessionId, { now: () => now + SESSION_TTL_MS - 1 }), session);
  await closeSession(session.sessionHash);
});


test('background cleanup removes expired sessions and keeps active sessions', async () => {
  let now = 2_000_000;
  const expired = make(() => now);
  const active = make(() => now);
  now += SESSION_TTL_MS;

  // Make the second session active immediately before cleanup.
  assert.equal(touchActivity(active.session, { now: () => now }), true);
  const result = await cleanupExpiredSessions({ now: () => now });

  assert.deepEqual(result, { expired: 1, closed: 1, failed: 0 });
  assert.equal(sessions.has(expired.session.sessionHash), false);
  assert.equal(sessions.has(active.session.sessionHash), true);
  await closeSession(active.session.sessionHash);
});

test('background cleanup is safe when no sessions are expired', async () => {
  const { session } = make();
  const result = await cleanupExpiredSessions({ now: () => 1_000_001 });
  assert.deepEqual(result, { expired: 0, closed: 0, failed: 0 });
  assert.equal(sessions.has(session.sessionHash), true);
  await closeSession(session.sessionHash);
});


test('session cleanup clears IMAP UID checkpoints with the mailbox cache', async () => {
  const { session } = make();
  session.mailCache.mailboxSync.inbox = { uidValidity: '77', highestUid: 10 };
  session.mailCache.bodyCache.set('message', { bodyText: 'preview' });
  await closeSession(session.sessionHash);
  assert.deepEqual(Object.keys(session.mailCache.mailboxSync), []);
  assert.equal(session.mailCache.bodyCache.size, 0);
});
