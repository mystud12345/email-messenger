const test = require('node:test');
const assert = require('node:assert/strict');
const {
  sessions, SESSION_TTL_MS, createSession, requireSession, closeSession,
} = require('../src/sessions');

const config = {
  imapConfig: { host: 'imap.example.test', port: 993, secure: true },
  smtpConfig: { host: 'smtp.example.test', port: 465, secure: true },
  appPassword: 'test-only-secret',
};

function invokeRequireSession(token) {
  const req = { headers: token === undefined ? {} : { 'x-session-id': token } };
  const res = {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  let nextCalled = false;
  requireSession(req, res, () => { nextCalled = true; });
  return { req, res, nextCalled };
}

test('different accounts resolve to isolated session objects and caches', async () => {
  const a = createSession({ ...config, email: 'a@example.test' });
  const b = createSession({ ...config, email: 'b@example.test' });
  try {
    a.session.mailCache.chats.push({ id: 'a-chat' });
    b.session.mailCache.chats.push({ id: 'b-chat' });

    const resolvedA = invokeRequireSession(a.sessionId);
    const resolvedB = invokeRequireSession(b.sessionId);

    assert.equal(resolvedA.nextCalled, true);
    assert.equal(resolvedB.nextCalled, true);
    assert.equal(resolvedA.req.session, a.session);
    assert.equal(resolvedB.req.session, b.session);
    assert.deepEqual(resolvedA.req.session.mailCache.chats.map((chat) => chat.id), ['a-chat']);
    assert.deepEqual(resolvedB.req.session.mailCache.chats.map((chat) => chat.id), ['b-chat']);
    assert.notEqual(a.session.sessionHash, b.session.sessionHash);
  } finally {
    await closeSession(a.session.sessionHash);
    await closeSession(b.session.sessionHash);
  }
});

test('two sessions for the same email remain independent', async () => {
  const first = createSession({ ...config, email: 'same@example.test' });
  const second = createSession({ ...config, email: 'same@example.test' });
  try {
    first.session.mailCache.chats.push({ id: 'first-only' });
    second.session.mailCache.chats.push({ id: 'second-only' });

    assert.notEqual(first.sessionId, second.sessionId);
    assert.equal(invokeRequireSession(first.sessionId).req.session, first.session);
    assert.equal(invokeRequireSession(second.sessionId).req.session, second.session);

    await closeSession(first.session.sessionHash);
    assert.equal(sessions.has(first.session.sessionHash), false);
    assert.equal(sessions.has(second.session.sessionHash), true);
    assert.deepEqual(second.session.mailCache.chats.map((chat) => chat.id), ['second-only']);
  } finally {
    await closeSession(first.session.sessionHash);
    await closeSession(second.session.sessionHash);
  }
});

test('missing, unknown and expired tokens return the same unauthorized contract', async () => {
  const expired = createSession({
    ...config,
    email: 'expired@example.test',
    now: () => Date.now() - SESSION_TTL_MS - 1,
  });
  try {
    const missing = invokeRequireSession(undefined);
    const unknown = invokeRequireSession('unknown-token-value');
    const timedOut = invokeRequireSession(expired.sessionId);

    for (const result of [missing, unknown, timedOut]) {
      assert.equal(result.nextCalled, false);
      assert.equal(result.res.statusCode, 401);
      assert.deepEqual(result.res.body, {
        ok: false,
        error: {
          code: 'SESSION_EXPIRED',
          message: 'Сессия истекла или не найдена. Подключитесь снова.',
        },
      });
    }
    assert.deepEqual(missing.res.body, unknown.res.body);
    assert.deepEqual(unknown.res.body, timedOut.res.body);
  } finally {
    await closeSession(expired.session.sessionHash);
  }
});
