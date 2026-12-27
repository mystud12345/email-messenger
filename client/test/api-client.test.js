import test from 'node:test';
import assert from 'node:assert/strict';
import { apiRequest, getChats, sendChatMessage } from '../src/api/client.js';

function mockResponse(status, payload, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => JSON.stringify(payload),
    headers: { get: (name) => headers[name] ?? headers[name.toLowerCase()] ?? null },
  };
}

test('401 SESSION_EXPIRED notifies the app and throws a typed ApiError', async () => {
  const originalFetch = globalThis.fetch;
  let notified = 0;
  globalThis.fetch = async () => mockResponse(401, {
    ok: false,
    error: { code: 'SESSION_EXPIRED', message: 'expired' },
  });

  try {
    await assert.rejects(
      apiRequest('/api/chats', { sessionId: 'test-token', onSessionExpired: () => { notified += 1; } }),
      (error) => error.status === 401 && error.code === 'SESSION_EXPIRED'
        && error.message.includes('Подключитесь снова')
    );
    assert.equal(notified, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('429 preserves Retry-After and provides a wait message', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => mockResponse(429, {
    ok: false,
    error: { code: 'RATE_LIMITED', message: 'limited' },
  }, { 'Retry-After': '12' });

  try {
    await assert.rejects(
      apiRequest('/api/chats', { sessionId: 'test-token' }),
      (error) => error.status === 429 && error.code === 'RATE_LIMITED'
        && error.retryAfter === '12' && error.message.includes('12 сек.')
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('network failures are exposed as NETWORK_ERROR', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw new Error('offline'); };

  try {
    await assert.rejects(
      apiRequest('/api/chats'),
      (error) => error.code === 'NETWORK_ERROR'
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('user-initiated requests send the activity header', async () => {
  const originalFetch = globalThis.fetch;
  let requestOptions;
  globalThis.fetch = async (_url, options) => {
    requestOptions = options;
    return mockResponse(200, { ok: true });
  };

  try {
    await apiRequest('/api/chats', { sessionId: 'test-token', userInitiated: true });
    assert.equal(requestOptions.headers['X-Session-Id'], 'test-token');
    assert.equal(requestOptions.headers['X-User-Initiated'], '1');
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('forced chat refresh adds force=1 without marking polling as user activity', async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = '';
  let requestOptions;
  globalThis.fetch = async (url, options) => {
    requestedUrl = String(url);
    requestOptions = options;
    return mockResponse(200, { ok: true, chats: [] });
  };

  try {
    await getChats('test-token', { limit: 50, force: true, userInitiated: false });
    assert.equal(requestedUrl, '/api/chats?limit=50&force=1');
    assert.equal(requestOptions.headers['X-Session-Id'], 'test-token');
    assert.equal(requestOptions.headers['X-User-Initiated'], undefined);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('sendChatMessage posts plain text with session and idempotency headers', async () => {
  const originalFetch = globalThis.fetch;
  let requestUrl = '';
  let requestOptions;
  globalThis.fetch = async (url, options) => {
    requestUrl = String(url);
    requestOptions = options;
    return mockResponse(200, { ok: true, message: { id: '<id@example.com>' } });
  };
  try {
    const result = await sendChatMessage('session-token', 'user@example.com', 'Hello', 'idempotency-key-123456');
    assert.equal(result.message.id, '<id@example.com>');
    assert.equal(requestUrl, '/api/chats/user%40example.com/messages');
    assert.equal(requestOptions.method, 'POST');
    assert.equal(requestOptions.headers['X-Session-Id'], 'session-token');
    assert.equal(requestOptions.headers['Idempotency-Key'], 'idempotency-key-123456');
    assert.deepEqual(JSON.parse(requestOptions.body), { bodyText: 'Hello' });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
