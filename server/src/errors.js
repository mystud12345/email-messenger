class AppError extends Error {
  constructor({ status = 500, code = 'INTERNAL_ERROR', message, details }) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function errorBody(code, message, details) {
  const error = { code, message };
  if (details && Object.keys(details).length > 0) error.details = details;
  return { ok: false, error };
}

function sendAppError(res, err) {
  const status = err.status || 500;
  const code = err.code || 'INTERNAL_ERROR';
  const message =
    err.publicMessage || err.message || 'Внутренняя ошибка сервера. Попробуйте позже.';
  return res.status(status).json(errorBody(code, message, err.details));
}

function isTimeoutError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  // Node/TLS also uses ESOCKET when the socket is reset during a TLS handshake;
  // that is not a timeout. Only treat ESOCKET as a timeout when the message says so.
  return (
    code === 'ETIMEDOUT' ||
    code === 'ETIMEOUT' ||
    err?.name === 'TimeoutError' ||
    msg.includes('timeout') ||
    msg.includes('timed out') ||
    (code === 'ESOCKET' && msg.includes('timeout'))
  );
}

function isDnsError(err) {
  const code = String(err?.code || '').toUpperCase();
  return code === 'ENOTFOUND' || code === 'EAI_AGAIN';
}

function isTlsError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  const reason = String(err?.reason || '').toLowerCase();
  return (
    code.startsWith('ERR_TLS') ||
    code === 'DEPTH_ZERO_SELF_SIGNED_CERT' ||
    code === 'CERT_HAS_EXPIRED' ||
    code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' ||
    code === 'ERR_SSL_WRONG_VERSION_NUMBER' ||
    msg.includes('certificate') ||
    msg.includes('self signed') ||
    msg.includes('tls') ||
    reason.includes('certificate')
  );
}

function isAuthError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  const resp = String(err?.response || '').toLowerCase();
  return (
    code === 'EAUTH' ||
    err?.authenticationFailed === true ||
    err?.responseCode === 535 ||
    msg.includes('auth') ||
    msg.includes('invalid login') ||
    msg.includes('invalid credentials') ||
    msg.includes('authentication failed') ||
    resp.includes('auth')
  );
}

function isProviderBlockedError(err) {
  const msg = String(err?.message || '').toLowerCase();
  const resp = String(err?.response || '').toLowerCase();
  return (
    msg.includes('application-specific password') ||
    msg.includes('app password') ||
    msg.includes('less secure') ||
    msg.includes('web login required') ||
    msg.includes('blocked') ||
    resp.includes('web login required')
  );
}

function isConnectionError(err) {
  const code = String(err?.code || '').toUpperCase();
  return (
    code === 'ECONNREFUSED' ||
    code === 'ECONNRESET' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'EPIPE'
  );
}

function classifyMailError(err, service) {
  const side = service === 'imap' ? 'IMAP' : 'SMTP';

  if (isTimeoutError(err)) {
    return {
      status: 504,
      code: 'TIMEOUT',
      message: `${side}: превышено время ожидания подключения. Проверьте host, port и интернет-соединение.`,
      detail: 'timeout',
    };
  }
  if (isDnsError(err)) {
    return {
      status: 400,
      code: 'HOST_NOT_FOUND',
      message: `${side}: сервер не найден. Проверьте host.`,
      detail: 'host_not_found',
    };
  }
  if (isTlsError(err)) {
    return {
      status: 400,
      code: 'TLS_ERROR',
      message: `${side}: ошибка защищённого соединения (TLS/сертификат). Проверьте тип шифрования и порт.`,
      detail: 'tls_error',
    };
  }
  if (isProviderBlockedError(err)) {
    return {
      status: 403,
      code: 'PROVIDER_BLOCKED',
      message: `${side}: провайдер отклонил подключение. Включите IMAP/SMTP и используйте пароль приложения.`,
      detail: 'provider_blocked',
    };
  }
  if (isAuthError(err)) {
    return {
      status: 401,
      code: 'AUTH_FAILED',
      message: `${side}: не удалось войти. Проверьте email и пароль приложения (не обычный пароль).`,
      detail: 'auth_failed',
    };
  }
  if (isConnectionError(err)) {
    return {
      status: 502,
      code: service === 'imap' ? 'IMAP_ERROR' : 'SMTP_ERROR',
      message: `${side}: не удалось подключиться к серверу. Проверьте host/port/тип шифрования.`,
      detail: 'connection_error',
    };
  }

  return {
    status: 502,
    code: service === 'imap' ? 'IMAP_ERROR' : 'SMTP_ERROR',
    message: `${side}: не удалось выполнить проверку подключения. Проверьте параметры.`,
    detail: service === 'imap' ? 'imap_error' : 'smtp_error',
  };
}

module.exports = {
  AppError,
  errorBody,
  sendAppError,
  classifyMailError,
};
