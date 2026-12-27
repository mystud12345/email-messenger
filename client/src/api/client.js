export class ApiError extends Error {
  constructor(message, { status, code, details, payload, retryAfter } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.payload = payload;
    this.retryAfter = retryAfter;
  }
}

async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { ok: false, raw: text };
  }
}

export async function apiRequest(path, { method = 'GET', body, sessionId, headers, userInitiated = false, onSessionExpired } = {}) {
  const finalHeaders = {
    ...(headers || {}),
  };

  if (body !== undefined) {
    finalHeaders['Content-Type'] = 'application/json';
  }
  if (sessionId) {
    finalHeaders['X-Session-Id'] = sessionId;
  }
  if (userInitiated) {
    finalHeaders['X-User-Initiated'] = '1';
  }

  let response;
  try {
    response = await fetch(path, {
      method,
      headers: finalHeaders,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new ApiError('Не удалось связаться с сервером. Проверьте, запущен ли backend.', {
      code: 'NETWORK_ERROR',
      cause: err,
    });
  }

  const payload = await parseJsonSafe(response);

  if (!response.ok || payload?.ok === false) {
    const code = payload?.error?.code;
    const retryAfter = response.headers.get('Retry-After');
    const isSessionExpired = response.status === 401 && code === 'SESSION_EXPIRED';
    let message = payload?.error?.message || 'Запрос завершился ошибкой.';

    if (isSessionExpired) {
      message = 'Сессия истекла или больше недоступна. Подключитесь снова.';
      onSessionExpired?.();
    } else if (response.status === 429) {
      const seconds = Number.parseInt(retryAfter, 10);
      message = Number.isFinite(seconds) && seconds > 0
        ? `Слишком много запросов. Повторите попытку через ${seconds} сек.`
        : 'Слишком много запросов. Подождите немного и повторите попытку.';
    }

    throw new ApiError(message, {
      status: response.status,
      code,
      details: payload?.error?.details,
      payload,
      retryAfter,
    });
  }

  return payload;
}

export function connectMailbox(payload) {
  return apiRequest('/api/connect', { method: 'POST', body: payload });
}

export function getStatus(sessionId) {
  return apiRequest('/api/status', { method: 'GET', sessionId });
}

export function disconnectMailbox(sessionId) {
  return apiRequest('/api/disconnect', { method: 'POST', sessionId });
}

export function getChats(sessionId, { limit, force = false, userInitiated = false, onSessionExpired } = {}) {
  const params = new URLSearchParams();
  if (limit) params.set('limit', String(limit));
  if (force) params.set('force', '1');
  const q = params.toString() ? '?' + params.toString() : '';
  return apiRequest('/api/chats' + q, { method: 'GET', sessionId, userInitiated, onSessionExpired });
}

export function getChatMessages(sessionId, chatId, { limit, before, force = false, userInitiated = false, onSessionExpired } = {}) {
  const params = new URLSearchParams();
  if (limit) params.set('limit', String(limit));
  if (before) params.set('before', before);
  if (force) params.set('force', '1');
  const qs = params.toString() ? '?' + params.toString() : '';
  return apiRequest('/api/chats/' + encodeURIComponent(chatId) + '/messages' + qs, { method: 'GET', sessionId, userInitiated, onSessionExpired });
}

export function markChatRead(sessionId, chatId, { userInitiated = false, onSessionExpired } = {}) {
  return apiRequest('/api/chats/' + encodeURIComponent(chatId) + '/read', { method: 'POST', sessionId, userInitiated, onSessionExpired });
}

export function sendChatMessage(sessionId, chatId, bodyText, idempotencyKey, { onSessionExpired } = {}) {
  return apiRequest('/api/chats/' + encodeURIComponent(chatId) + '/messages', {
    method: 'POST',
    sessionId,
    body: { bodyText },
    headers: { 'Idempotency-Key': idempotencyKey },
    userInitiated: true,
    onSessionExpired,
  });
}
