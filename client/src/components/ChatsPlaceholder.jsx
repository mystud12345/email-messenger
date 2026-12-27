import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { disconnectMailbox, getChats, getChatMessages, markChatRead, sendChatMessage } from '../api/client.js';
import { sortMessagesChronologically } from '../utils/messageOrder.js';

const POLL_INTERVAL_MS = 7000;

function formatChatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay) {
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return 'Вчера';
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit' });
}

function formatMessageTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

function initials(nameOrEmail) {
  const s = String(nameOrEmail || '').trim();
  if (!s) return '?';
  const parts = s.split(/[\s@._-]+/).filter(Boolean);
  const letters = (parts[0]?.[0] || '') + (parts[1]?.[0] || '');
  return letters.toUpperCase().slice(0, 2) || '?';
}

function formatDaySeparator(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const startOfThat = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const diffDays = Math.round((startOfToday - startOfThat) / 86400000);
  if (diffDays === 0) return 'Сегодня';
  if (diffDays === 1) return 'Вчера';
  return d.toLocaleDateString([], { day: '2-digit', month: '2-digit', year: 'numeric' });
}

export default function ChatsPlaceholder({ session, onDisconnect, onSessionExpired }) {
  const [chats, setChats] = useState([]);
  const [chatsLoading, setChatsLoading] = useState(true);
  const [chatsError, setChatsError] = useState(null);
  const [warnings, setWarnings] = useState([]);
  const [syncedAt, setSyncedAt] = useState(null);
  const [selectedChatId, setSelectedChatId] = useState(null);

  const [messages, setMessages] = useState([]);
  const [messagesLoading, setMessagesLoading] = useState(false);
  const [messagesError, setMessagesError] = useState(null);
  const [selectedChatMeta, setSelectedChatMeta] = useState(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const [sendError, setSendError] = useState('');
  const [sendUnknown, setSendUnknown] = useState(false);
  const retryKeyRef = useRef(null);

  const selectedChatIdRef = useRef(null);
  const messagesEndRef = useRef(null);
  const pollRef = useRef(null);
  const sessionExpiredRef = useRef(false);
  const pollPauseUntilRef = useRef(0);

  useEffect(() => { selectedChatIdRef.current = selectedChatId; }, [selectedChatId]);

  const notifySessionExpired = useCallback(() => {
    if (sessionExpiredRef.current) return;
    sessionExpiredRef.current = true;
    onSessionExpired?.();
  }, [onSessionExpired]);

  const selectedChat = useMemo(
    () => chats.find((c) => c.id === selectedChatId) || selectedChatMeta || null,
    [chats, selectedChatId, selectedChatMeta]
  );

  const loadChats = useCallback(async ({ silent = false, force = false } = {}) => {
    if (!silent) setChatsLoading(true);
    setChatsError(null);
    try {
      const data = await getChats(session.sessionId, { limit: 50, force, userInitiated: !silent, onSessionExpired: notifySessionExpired });
      const activeChatId = selectedChatIdRef.current;
      setChats(Array.isArray(data.chats) ? data.chats.map((chat) =>
        activeChatId && chat.id === activeChatId ? { ...chat, unreadCount: 0 } : chat
      ) : []);
      setWarnings(Array.isArray(data.warnings) ? data.warnings : []);
      setSyncedAt(data.syncedAt || null);
      // keep selected chat meta in sync
      if (selectedChatIdRef.current) {
        const found = (data.chats || []).find((c) => c.id === selectedChatIdRef.current);
        if (found) setSelectedChatMeta(found);
      }
      return data;
    } catch (err) {
      if (err?.status === 429) {
        const retrySeconds = Number.parseInt(err.retryAfter, 10);
        pollPauseUntilRef.current = Date.now() + (Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds : POLL_INTERVAL_MS / 1000) * 1000;
      }
      setChatsError(err);
      return null;
    } finally {
      if (!silent) setChatsLoading(false);
    }
  }, [session.sessionId, notifySessionExpired]);

  const loadMessages = useCallback(async (chatId, { silent = false } = {}) => {
    if (!chatId || sessionExpiredRef.current) return;
    if (!silent) setMessagesLoading(true);
    setMessagesError(null);
    try {
      const data = await getChatMessages(session.sessionId, chatId, { limit: 50, userInitiated: !silent, onSessionExpired: notifySessionExpired });
      setMessages(sortMessagesChronologically(data.messages));
      if (data.chat) setSelectedChatMeta(data.chat);
    } catch (err) {
      if (err?.status === 429) {
        const retrySeconds = Number.parseInt(err.retryAfter, 10);
        pollPauseUntilRef.current = Date.now() + (Number.isFinite(retrySeconds) && retrySeconds > 0 ? retrySeconds : POLL_INTERVAL_MS / 1000) * 1000;
      }
      setMessagesError(err);
    } finally {
      if (!silent) setMessagesLoading(false);
    }
  }, [session.sessionId, notifySessionExpired]);

  useEffect(() => {
    let mounted = true;
    (async () => {
      await loadChats({ silent: false });
      if (!mounted) return;
    })();
    return () => { mounted = false; };
  }, [loadChats]);

  useEffect(() => {
    if (!selectedChatId) return;
    loadMessages(selectedChatId, { silent: false });
  }, [selectedChatId, loadMessages]);

  useEffect(() => {
    // Run one poll cycle at a time. Force the mailbox check so provider-side
    // changes are not hidden by a short-lived server cache; schedule the next
    // cycle only after the current IMAP work has settled.
    let stopped = false;
    let timer = null;
    let pollInFlight = false;

    const scheduleNext = (delay = POLL_INTERVAL_MS) => {
      if (stopped || sessionExpiredRef.current) return;
      timer = setTimeout(runPoll, Math.max(delay, 1000));
      pollRef.current = timer;
    };

    const runPoll = async () => {
      if (stopped || sessionExpiredRef.current) return;
      if (pollInFlight) return;
      pollInFlight = true;
      const pause = pollPauseUntilRef.current - Date.now();
      if (pause > 0) {
        pollInFlight = false;
        scheduleNext(Math.max(POLL_INTERVAL_MS, pause));
        return;
      }

      try {
        const result = await loadChats({ silent: true, force: true });
        if (!stopped && !sessionExpiredRef.current && result && selectedChatIdRef.current) {
          await loadMessages(selectedChatIdRef.current, { silent: true });
        }
      } finally {
        pollInFlight = false;
        scheduleNext();
      }
    };

    const refreshWhenActive = () => {
      if (document.visibilityState !== 'visible' || stopped || sessionExpiredRef.current) return;
      if (timer) clearTimeout(timer);
      runPoll();
    };
    scheduleNext();
    document.addEventListener('visibilitychange', refreshWhenActive);
    window.addEventListener('focus', refreshWhenActive);
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', refreshWhenActive);
      window.removeEventListener('focus', refreshWhenActive);
      pollRef.current = null;
    };
  }, [loadChats, loadMessages]);

  useEffect(() => {
    // Wait until React has committed the sorted message list before scrolling.
    // The marker is inside the scrollable messages area, so only that pane moves.
    const frame = requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ block: 'end', behavior: 'auto' });
    });
    return () => cancelAnimationFrame(frame);
  }, [selectedChatId, messages.length, messages[messages.length - 1]?.id]);

  async function handleDisconnect() {
    try {
      if (session?.sessionId) {
        await disconnectMailbox(session.sessionId);
      }
    } catch {
      // Even if the server session is already gone, clear local state.
    } finally {
      onDisconnect();
    }
  }

  function handleSelectChat(chatId) {
    setSelectedChatId(chatId);
    setMessages([]);
    setMessagesError(null);
    // Optimistically clear the badge; server \Seen marking is non-blocking.
    setChats((prev) => prev.map((c) => (c.id === chatId ? { ...c, unreadCount: 0 } : c)));
    markChatRead(session.sessionId, chatId, { userInitiated: false, onSessionExpired: notifySessionExpired })
      .then((data) => {
        const readWarnings = Array.isArray(data?.warnings) ? data.warnings : [];
        if (readWarnings.length > 0) {
          console.warn('[read] warnings:', readWarnings);
          setWarnings((prev) => [...prev.filter((item) => item.code !== 'SEEN_MARK_FAILED'), ...readWarnings]);
        } else {
          setWarnings((prev) => prev.filter((item) => item.code !== 'SEEN_MARK_FAILED'));
        }
        setChats((prev) => prev.map((c) => (
          c.id === chatId ? { ...c, unreadCount: 0 } : c
        )));
      })
      .catch((err) => {
        console.warn('[read] failed:', err?.message || err);
        setWarnings((prev) => [...prev, {
          code: 'SEEN_MARK_FAILED',
          message: 'Не удалось подтвердить прочтение на почтовом сервере. Попробуйте обновить список чатов.',
        }]);
      });
  }

  async function handleSend(event) {
    event?.preventDefault?.();
    const text = draft.replace(/\r\n?/g, '\n').trim();
    if (!selectedChatId || !text || sending || sendUnknown) return;
    if (text.length > 10000) {
      setSendError('Сообщение не должно превышать 10 000 символов.');
      return;
    }

    const localId = `local:${Date.now()}:${Math.random().toString(36).slice(2)}`;
    const idempotencyKey = retryKeyRef.current || (globalThis.crypto?.randomUUID?.() || `send-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    retryKeyRef.current = idempotencyKey;
    const optimistic = {
      id: localId, conversationId: selectedChatId, uid: null, mailbox: 'Sent',
      from: { email: session.email, name: 'Вы' }, to: [{ email: selectedChatId, name: '' }],
      subject: selectedChat?.lastSubject || '', bodyText: text, preview: text.slice(0, 120),
      sentAt: new Date().toISOString(), direction: 'out', isRead: true,
      hasAttachments: false, isTruncated: false, status: 'sending',
    };

    setSending(true);
    setSendError('');
    setDraft('');
    setMessages((prev) => sortMessagesChronologically([...prev, optimistic]));
    try {
      const result = await sendChatMessage(session.sessionId, selectedChatId, text, idempotencyKey, {
        onSessionExpired: notifySessionExpired,
      });
      const sent = result.message;
      retryKeyRef.current = null;
      setSendUnknown(false);
      setMessages((prev) => sortMessagesChronologically(prev.map((item) => item.id === localId ? sent : item)));
      setChats((prev) => {
        const exists = prev.some((chat) => chat.id === selectedChatId);
        if (!exists) return [{
          id: selectedChatId, participantEmail: selectedChatId, displayName: selectedChatId,
          lastMessageAt: sent.sentAt, preview: sent.preview, unreadCount: 0,
        }, ...prev];
        return prev.map((chat) => chat.id === selectedChatId
          ? { ...chat, lastMessageAt: sent.sentAt, preview: sent.preview }
          : chat).sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));
      });
    } catch (err) {
      const unknown = err?.code === 'SMTP_RESULT_UNKNOWN';
      setMessages((prev) => prev.map((item) => item.id === localId ? { ...item, status: unknown ? 'unknown' : 'failed' } : item));
      setDraft(text);
      setSendUnknown(unknown);
      setSendError(unknown
        ? `${err.message} Проверьте папку «Отправленные» перед повтором.`
        : (err?.message || 'Не удалось отправить сообщение.'));
    } finally {
      setSending(false);
    }
  }

  function renderMessages() {
    if (!selectedChatId) {
      return (
        <div className="chat-pane-empty">
          <h2>Выберите чат</h2>
          <p className="muted">Список чатов загружается из INBOX и Sent. Новые сообщения проверяются polling-ом каждые 7 секунд.</p>
        </div>
      );
    }

    if (messagesLoading && messages.length === 0) {
      return (
        <div className="messages-loading">
          <div className="spinner dark" aria-hidden="true" />
          <span>Загружаем сообщения...</span>
        </div>
      );
    }

    if (messagesError && messages.length === 0) {
      return (
        <div className="chat-pane-empty">
          <h2>Не удалось загрузить чат</h2>
          <p className="muted">{messagesError.message}</p>
          <button className="secondary-btn" onClick={() => loadMessages(selectedChatId)}>Повторить</button>
        </div>
      );
    }

    if (messages.length === 0) {
      return (
        <div className="chat-pane-empty">
          <h2>Нет сообщений</h2>
          <p className="muted">В этом чате пока нет сообщений в пределах загруженного окна.</p>
        </div>
      );
    }

    let lastDayKey = '';
    const items = [];
    for (const msg of sortMessagesChronologically(messages)) {
      const d = new Date(msg.sentAt);
      const dayKey = Number.isNaN(d.getTime()) ? '' : d.toDateString();
      if (dayKey && dayKey !== lastDayKey) {
        lastDayKey = dayKey;
        items.push(
          <div key={`day-${dayKey}-${msg.id}`} className="day-separator">
            <span>{formatDaySeparator(msg.sentAt)}</span>
          </div>
        );
      }
      const isOut = msg.direction === 'out';
      items.push(
        <div key={msg.id} className={`message-row ${isOut ? 'out' : 'in'}`}>
          <div className={`message-bubble ${isOut ? 'out' : 'in'}`}>
            {!isOut && (
              <div className="message-author">{msg.from?.name || msg.from?.email || selectedChat?.displayName || selectedChatId}</div>
            )}
            <div className="message-text">{msg.bodyText || msg.preview || '(без текста)'}</div>
            <div className="message-meta">
              {msg.hasAttachments ? <span className="msg-attach" title="Есть вложения">📎</span> : null}
              {msg.isTruncated ? <span className="msg-truncated" title="Сообщение обрезано (слишком большое)">Сообщение обрезано (слишком большое)</span> : null}
              {msg.status === 'sending' ? <span>Отправка…</span> : null}
              {msg.status === 'failed' ? <span className="send-failed">Не отправлено</span> : null}
              {msg.status === 'unknown' ? <span className="send-failed">Результат неизвестен</span> : null}
              {msg.status === 'sent' ? <span>Отправлено</span> : null}
              <span>{formatMessageTime(msg.sentAt)}</span>
            </div>
          </div>
        </div>
      );
    }

    return (
      <div className="messages-list">
        {items}
        <div ref={messagesEndRef} />
      </div>
    );
  }

  return (
    <div className="app-shell">
      <aside className="sidebar">
        <div className="sidebar-header">
          <div>
            <div className="sidebar-title">Чаты</div>
            <div className="sidebar-subtitle">{session?.email}</div>
          </div>
          <button className="secondary-btn" onClick={handleDisconnect}>Выйти</button>
        </div>

        <div className="sidebar-toolbar">
          <button className="secondary-btn small" onClick={() => loadChats({ silent: false, force: true })} disabled={chatsLoading}>
            {chatsLoading ? 'Обновление...' : 'Обновить'}
          </button>
          <div className="sync-status muted">
            {syncedAt ? `Синхр.: ${formatChatTime(syncedAt)}` : 'Синхронизация...'}
          </div>
        </div>

        {warnings.length > 0 && (
          <div className="inline-warning">
            {warnings.map((w, i) => <div key={i}>{w.message || String(w)}</div>)}
          </div>
        )}

        {chatsError && (
          <div className="inline-error" role="alert">
            <div className="inline-error-title">Ошибка загрузки чатов</div>
            <div className="inline-error-text">{chatsError.message}</div>
            {chatsError.retryAfter && <div className="error-code">Retry-After: {chatsError.retryAfter} сек.</div>}
            <button className="secondary-btn small" onClick={() => loadChats({ silent: false, force: true })}>Повторить</button>
          </div>
        )}

        <div className="chat-list">
          {chatsLoading && chats.length === 0 ? (
            <div className="chat-skeleton-list">
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} className="chat-skeleton-item">
                  <div className="skeleton avatar" />
                  <div className="skeleton-lines">
                    <div className="skeleton line short" />
                    <div className="skeleton line" />
                  </div>
                </div>
              ))}
            </div>
          ) : chats.length === 0 && !chatsError ? (
            <div className="chat-list-empty">
              <div className="empty-icon">💬</div>
              <p className="empty-title">Нет чатов</p>
              <p className="muted">В INBOX/Sent не найдено писем для отображения (в пределах последних 50+50).</p>
            </div>
          ) : (
            chats.map((chat) => (
              <button
                key={chat.id}
                className={`chat-list-item ${selectedChatId === chat.id ? 'active' : ''}`}
                onClick={() => handleSelectChat(chat.id)}
              >
                <div className="chat-avatar">{initials(chat.displayName || chat.participantEmail)}</div>
                <div className="chat-item-main">
                  <div className="chat-item-top">
                    <div className="chat-item-name" title={chat.displayName || chat.participantEmail}>
                      {chat.displayName || chat.participantEmail}
                    </div>
                    <div className="chat-item-time">{formatChatTime(chat.lastMessageAt)}</div>
                  </div>
                  <div className="chat-item-bottom">
                    <div className="chat-item-preview" title={chat.preview || ''}>{chat.preview || '(без текста)'}</div>
                    {chat.unreadCount > 0 && <div className="unread-badge">{chat.unreadCount}</div>}
                  </div>
                </div>
              </button>
            ))
          )}
        </div>
      </aside>

      <section className="chat-pane">
        <div className="chat-pane-inner">
          <div className="chat-header">
            {selectedChat ? (
              <>
                <div className="chat-header-avatar">{initials(selectedChat.displayName || selectedChat.participantEmail)}</div>
                <div className="chat-header-meta">
                  <div className="chat-header-title">{selectedChat.displayName || selectedChat.participantEmail}</div>
                  <div className="chat-header-subtitle">{selectedChat.participantEmail}</div>
                </div>
              </>
            ) : (
              <div className="chat-header-meta">
                <div className="chat-header-title">Окно переписки</div>
                <div className="chat-header-subtitle">Выберите чат, чтобы прочитать историю</div>
              </div>
            )}
          </div>

          <div className="messages-area">
            {renderMessages()}
          </div>

          <form className="composer" onSubmit={handleSend}>
            <textarea
              value={draft}
              onChange={(event) => { setDraft(event.target.value); setSendError(''); setSendUnknown(false); retryKeyRef.current = null; }}
              placeholder={sendUnknown ? 'Проверьте папку «Отправленные» перед повтором' : (selectedChatId ? 'Введите сообщение…' : 'Сначала выберите чат')}
              disabled={!selectedChatId || sending}
              maxLength={10000}
              rows={1}
              aria-label="Текст сообщения"
            />
            <button className="primary-btn" type="submit" disabled={!selectedChatId || !draft.trim() || sending || sendUnknown || draft.length > 10000}>
              {sending ? 'Отправка…' : 'Отправить'}
            </button>
          </form>
          {sendError ? (
            <div className="send-error" role="alert">
              <span>{sendError}</span>
              {sendUnknown ? (
                <button type="button" className="secondary-btn small" onClick={() => {
                  setSendUnknown(false);
                  retryKeyRef.current = null;
                  setSendError('После проверки папки «Отправленные» можно вручную повторить отправку.');
                }}>Я проверил «Отправленные»</button>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>
    </div>
  );
}
