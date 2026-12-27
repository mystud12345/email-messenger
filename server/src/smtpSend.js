const crypto = require('crypto');
const nodemailer = require('nodemailer');
const { buildSmtpTransportOptions } = require('./mailCheck');
const { AppError } = require('./errors');

const MAX_BODY_CHARS = 10_000;
const SEND_TIMEOUT_MS = 20_000;

function safeMessageId(host) {
  const domain = String(host || 'localhost').replace(/[^a-zA-Z0-9.-]/g, '') || 'localhost';
  return `<${crypto.randomUUID()}@${domain}>`;
}

function validateSendInput(chatId, bodyText) {
  const recipient = String(chatId || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recipient)) {
    throw new AppError({ status: 400, code: 'VALIDATION_ERROR', message: 'Некорректный адрес получателя.' });
  }
  if (typeof bodyText !== 'string') {
    throw new AppError({ status: 400, code: 'VALIDATION_ERROR', message: 'Текст сообщения обязателен.' });
  }
  const normalized = bodyText.replace(/\r\n?/g, '\n').trim();
  if (!normalized) {
    throw new AppError({ status: 400, code: 'VALIDATION_ERROR', message: 'Нельзя отправить пустое сообщение.' });
  }
  if (normalized.length > MAX_BODY_CHARS) {
    throw new AppError({ status: 400, code: 'VALIDATION_ERROR', message: `Сообщение не должно превышать ${MAX_BODY_CHARS} символов.` });
  }
  return { recipient, bodyText: normalized };
}

function fingerprint(recipient, bodyText, subject) {
  return crypto.createHash('sha256')
    .update(`${recipient}\0${subject}\0${bodyText}`, 'utf8')
    .digest('hex');
}

function classifySmtpSendError(err) {
  const code = String(err?.code || '').toUpperCase();
  const message = String(err?.message || '').toLowerCase();
  const responseCode = Number(err?.responseCode || 0);
  if (code === 'EAUTH' || responseCode === 535 || /auth|authentication/.test(message)) {
    return { status: 401, code: 'SMTP_AUTH_FAILED', message: 'Не удалось отправить: ошибка авторизации SMTP. Проверьте пароль приложения.' };
  }
  if (code.startsWith('ERR_TLS') || /certificate|tls|ssl/.test(message)) {
    return { status: 502, code: 'TLS_ERROR', message: 'Ошибка защищённого SMTP-соединения (TLS/сертификат).' };
  }
  if (code === 'ETIMEDOUT' || code === 'ETIMEOUT' || /timeout|timed out/.test(message)) {
    return { status: 504, code: 'SMTP_RESULT_UNKNOWN', message: 'Время ожидания SMTP истекло. Результат отправки неизвестен; не повторяйте отправку автоматически.' };
  }
  if (responseCode >= 500 && (err?.command === 'RCPT TO' || /recipient|mailbox unavailable|user unknown/.test(message))) {
    return { status: 400, code: 'SMTP_RECIPIENT_REJECTED', message: 'SMTP-сервер отклонил адрес получателя. Проверьте email.' };
  }
  if (['ECONNECTION', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN', 'ESOCKET'].includes(code)) {
    return { status: 502, code: 'SMTP_CONNECTION_ERROR', message: 'Не удалось подключиться к SMTP-серверу. Проверьте сеть и настройки почты.' };
  }
  return { status: 502, code: 'SMTP_ERROR', message: 'Не удалось отправить сообщение. Проверьте подключение и повторите попытку.' };
}

async function sendMailForSession(session, { recipient, bodyText, subject, idempotencyKey, inReplyTo, references }, { createTransport = nodemailer.createTransport } = {}) {
  const { appPassword } = session.credentials || {};
  if (!appPassword) {
    throw new AppError({ status: 401, code: 'SESSION_EXPIRED', message: 'Сессия истекла. Подключите почту снова.' });
  }

  const safeSubject = subject ? String(subject).replace(/[\r\n\0-\x1f\x7f]+/g, ' ').slice(0, 200).trim() : '';
  const contentFingerprint = fingerprint(recipient, bodyText, safeSubject);
  if (!session.mailCache.sendIdempotency) session.mailCache.sendIdempotency = new Map();

  // Keep the RAM-only idempotency ledger bounded for long-lived sessions.
  while (session.mailCache.sendIdempotency.size > 500) {
    const oldestKey = session.mailCache.sendIdempotency.keys().next().value;
    session.mailCache.sendIdempotency.delete(oldestKey);
  }
  const prior = session.mailCache.sendIdempotency.get(idempotencyKey);
  if (prior) {
    if (prior.fingerprint !== contentFingerprint) {
      throw new AppError({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED', message: 'Ключ отправки уже использован для другого содержимого.' });
    }
    if (prior.status === 'sent') return prior.result;
    if (prior.status === 'sending') return prior.promise;
    if (prior.status === 'unknown') {
      throw new AppError({ status: 409, code: 'SMTP_RESULT_UNKNOWN', message: 'Результат предыдущей отправки неизвестен. Проверьте папку «Отправленные» перед повтором.' });
    }
    // A definite SMTP rejection did not accept the message; permit a deliberate retry.
    session.mailCache.sendIdempotency.delete(idempotencyKey);
  }

  const messageId = safeMessageId(session.smtpConfig.host);
  const sentAt = new Date().toISOString();
  const record = { fingerprint: contentFingerprint, status: 'sending', messageId, createdAt: Date.now() };
  session.mailCache.sendIdempotency.set(idempotencyKey, record);

  const transporter = createTransport(buildSmtpTransportOptions({
    email: session.email,
    appPassword,
    smtp: session.smtpConfig,
  }));

  record.promise = (async () => {
    try {
      const sendPromise = transporter.sendMail({
        from: session.email,
        to: recipient,
        ...(safeSubject ? { subject: safeSubject } : {}),
        text: bodyText,
        messageId,
        ...(inReplyTo ? { inReplyTo } : {}),
        ...(references ? { references } : {}),
        headers: { 'X-Coursework-Idempotency-Key': idempotencyKey },
        disableFileAccess: true,
        disableUrlAccess: true,
      });
      let timeout;
      const timeoutPromise = new Promise((_, reject) => {
        timeout = setTimeout(() => {
          const error = new Error('SMTP send timeout');
          error.code = 'ETIMEDOUT';
          reject(error);
        }, SEND_TIMEOUT_MS);
        timeout.unref?.();
      });
      let info;
      try {
        info = await Promise.race([sendPromise, timeoutPromise]);
      } finally {
        clearTimeout(timeout);
      }
      const result = {
        id: info.messageId || messageId,
        conversationId: recipient,
        uid: null,
        mailbox: 'Sent',
        from: { email: session.email, name: '' },
        to: [{ email: recipient, name: '' }],
        subject: safeSubject,
        bodyText,
        preview: bodyText.slice(0, 120),
        sentAt,
        direction: 'out',
        isRead: true,
        hasAttachments: false,
        isTruncated: false,
        status: 'sent',
      };
      record.status = 'sent';
      record.result = result;
      delete record.promise;
      return result;
    } catch (err) {
      const mapped = classifySmtpSendError(err);
      record.status = mapped.code === 'SMTP_RESULT_UNKNOWN' ? 'unknown' : 'failed';
      record.error = { status: mapped.status, code: mapped.code, message: mapped.message };
      delete record.promise;
      throw new AppError({ status: mapped.status, code: mapped.code, message: mapped.message });
    } finally {
      try { transporter.close(); } catch (_) {}
    }
  })();

  return record.promise;
}

module.exports = { MAX_BODY_CHARS, validateSendInput, sendMailForSession, classifySmtpSendError };
