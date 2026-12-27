import { useMemo, useState } from 'react';
import { connectMailbox } from '../api/client.js';
import { findProviderPresetByEmail } from '../api/mailPresets.js';

const INITIAL_FORM = {
  email: '',
  appPassword: '',
  imap: { host: '', port: '993', secure: 'SSL/TLS' },
  smtp: { host: '', port: '465', secure: 'SSL/TLS' },
};

const SECURE_OPTIONS = ['SSL/TLS', 'STARTTLS', 'NONE'];

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function isValidHost(value) {
  const host = String(value || '').trim();
  if (!host) return false;
  if (/\s/.test(host)) return false;
  if (host.includes('://') || host.includes('/')) return false;
  return /^[a-zA-Z0-9.-]+$/.test(host);
}

function validatePort(value) {
  const num = Number(String(value ?? '').trim());
  return Number.isInteger(num) && num >= 1 && num <= 65535;
}

function normalizeForm(form) {
  return {
    email: form.email.trim(),
    appPassword: form.appPassword,
    imap: {
      host: form.imap.host.trim(),
      port: Number(String(form.imap.port).trim()),
      secure: form.imap.secure,
    },
    smtp: {
      host: form.smtp.host.trim(),
      port: Number(String(form.smtp.port).trim()),
      secure: form.smtp.secure,
    },
  };
}

function validate(form) {
  const errors = {};

  if (!form.email.trim()) errors.email = 'Введите email.';
  else if (!isValidEmail(form.email)) errors.email = 'Некорректный формат email.';

  if (!form.appPassword) errors.appPassword = 'Введите пароль приложения.';

  if (!form.imap.host.trim()) errors['imap.host'] = 'Введите IMAP host.';
  else if (!isValidHost(form.imap.host)) errors['imap.host'] = 'Некорректный IMAP host.';

  if (!String(form.imap.port).trim()) errors['imap.port'] = 'Введите IMAP порт.';
  else if (!validatePort(form.imap.port)) errors['imap.port'] = 'Порт должен быть числом 1–65535.';

  if (!SECURE_OPTIONS.includes(form.imap.secure)) errors['imap.secure'] = 'Выберите тип шифрования.';

  if (!form.smtp.host.trim()) errors['smtp.host'] = 'Введите SMTP host.';
  else if (!isValidHost(form.smtp.host)) errors['smtp.host'] = 'Некорректный SMTP host.';

  if (!String(form.smtp.port).trim()) errors['smtp.port'] = 'Введите SMTP порт.';
  else if (!validatePort(form.smtp.port)) errors['smtp.port'] = 'Порт должен быть числом 1–65535.';

  if (!SECURE_OPTIONS.includes(form.smtp.secure)) errors['smtp.secure'] = 'Выберите тип шифрования.';

  return errors;
}

function FieldError({ message }) {
  if (!message) return null;
  return <div className="field-error">{message}</div>;
}

function statusLabel(status) {
  if (status === 'ok') return 'OK';
  if (!status || status === 'not_checked') return 'не проверялся';
  if (status === 'auth_failed') return 'ошибка авторизации';
  if (status === 'timeout') return 'таймаут';
  if (status === 'host_not_found') return 'хост не найден';
  if (status === 'tls_error') return 'ошибка TLS';
  if (status === 'provider_blocked') return 'доступ заблокирован';
  if (status === 'connection_error') return 'ошибка соединения';
  return status;
}

export default function ConnectForm({ onConnected, sessionNotice = '' }) {
  const [form, setForm] = useState(INITIAL_FORM);
  const [fieldErrors, setFieldErrors] = useState({});
  const [submitError, setSubmitError] = useState(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [presetNote, setPresetNote] = useState('');
  const [touched, setTouched] = useState(false);

  const canSubmit = useMemo(() => !isSubmitting, [isSubmitting]);

  function updateField(path, value) {
    setForm((prev) => {
      if (!path.includes('.')) return { ...prev, [path]: value };
      const [section, key] = path.split('.');
      return { ...prev, [section]: { ...prev[section], [key]: value } };
    });
    setFieldErrors((prev) => {
      if (!prev[path]) return prev;
      const next = { ...prev };
      delete next[path];
      return next;
    });
  }

  function applyPreset(emailValue) {
    const preset = findProviderPresetByEmail(emailValue);
    if (!preset) {
      setPresetNote('Для этого домена пресет не найден. Укажите IMAP/SMTP параметры вручную.');
      return;
    }
    setForm((prev) => ({
      ...prev,
      imap: { ...preset.imap },
      smtp: { ...preset.smtp },
    }));
    setPresetNote(`${preset.label}: ${preset.note}`);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setTouched(true);
    setSubmitError(null);

    const errors = validate(form);
    setFieldErrors(errors);
    if (Object.keys(errors).length > 0) {
      setSubmitError({ message: 'Проверьте поля формы.' });
      return;
    }

    setIsSubmitting(true);
    try {
      const result = await connectMailbox(normalizeForm(form));
      onConnected({
        sessionId: result.sessionId,
        email: result.email,
        imap: result.imap,
        smtp: result.smtp,
      });
    } catch (err) {
      setSubmitError({
        message: err.message || 'Не удалось подключиться.',
        code: err.code,
        details: err.details,
        retryAfter: err.retryAfter,
      });
    } finally {
      setIsSubmitting(false);
    }
  }

  return (
    <div className="page-wrap">
      <div className="connect-card">
        <div className="brand-header">
          <div className="brand-badge">M</div>
          <div>
            <h1>Подключение почты</h1>
            <p className="muted">Веб-мессенджер (IMAP/SMTP) — этап 1: подключение аккаунта</p>
          </div>
        </div>

        {sessionNotice && <div className="inline-warning session-notice" role="status">{sessionNotice}</div>}

        <form className="connect-form" onSubmit={handleSubmit} noValidate>
          <section className="form-section">
            <h2>Аккаунт</h2>
            <label className="field">
              <span>Email</span>
              <input
                type="email"
                name="email"
                placeholder="name@example.com"
                value={form.email}
                onChange={(e) => updateField('email', e.target.value)}
                onBlur={(e) => applyPreset(e.target.value)}
                autoComplete="username"
                disabled={isSubmitting}
              />
              <FieldError message={touched ? fieldErrors.email : ''} />
            </label>

            <label className="field">
              <span>Пароль приложения (app password)</span>
              <input
                type="password"
                name="appPassword"
                placeholder="Введите пароль приложения"
                value={form.appPassword}
                onChange={(e) => updateField('appPassword', e.target.value)}
                autoComplete="new-password"
                disabled={isSubmitting}
              />
              <FieldError message={touched ? fieldErrors.appPassword : ''} />
            </label>

            <p className="hint">
              Используйте пароль приложения, не обычный пароль от почты. Обычный пароль для IMAP/SMTP часто блокируется
              провайдером.
            </p>
            {presetNote && <p className="preset-note">{presetNote}</p>}
          </section>

          <div className="servers-grid">
            <section className="form-section">
              <h2>IMAP (входящие)</h2>
              <label className="field">
                <span>Host</span>
                <input
                  type="text"
                  value={form.imap.host}
                  onChange={(e) => updateField('imap.host', e.target.value)}
                  placeholder="imap.example.com"
                  disabled={isSubmitting}
                />
                <FieldError message={touched ? fieldErrors['imap.host'] : ''} />
              </label>

              <div className="row-2">
                <label className="field">
                  <span>Port</span>
                  <input
                    type="number"
                    min="1"
                    max="65535"
                    value={form.imap.port}
                    onChange={(e) => updateField('imap.port', e.target.value)}
                    disabled={isSubmitting}
                  />
                  <FieldError message={touched ? fieldErrors['imap.port'] : ''} />
                </label>

                <label className="field">
                  <span>Шифрование</span>
                  <select
                    value={form.imap.secure}
                    onChange={(e) => updateField('imap.secure', e.target.value)}
                    disabled={isSubmitting}
                  >
                    {SECURE_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </select>
                </label>
              </div>
            </section>

            <section className="form-section">
              <h2>SMTP (отправка)</h2>
              <label className="field">
                <span>Host</span>
                <input
                  type="text"
                  value={form.smtp.host}
                  onChange={(e) => updateField('smtp.host', e.target.value)}
                  placeholder="smtp.example.com"
                  disabled={isSubmitting}
                />
                <FieldError message={touched ? fieldErrors['smtp.host'] : ''} />
              </label>

              <div className="row-2">
                <label className="field">
                  <span>Port</span>
                  <input
                    type="number"
                    min="1"
                    max="65535"
                    value={form.smtp.port}
                    onChange={(e) => updateField('smtp.port', e.target.value)}
                    disabled={isSubmitting}
                  />
                  <FieldError message={touched ? fieldErrors['smtp.port'] : ''} />
                </label>

                <label className="field">
                  <span>Шифрование</span>
                  <select
                    value={form.smtp.secure}
                    onChange={(e) => updateField('smtp.secure', e.target.value)}
                    disabled={isSubmitting}
                  >
                    {SECURE_OPTIONS.map((opt) => (
                      <option key={opt} value={opt}>{opt}</option>
                    ))}
                  </select>
                </label>
              </div>
            </section>
          </div>

          {submitError && (
            <div className="error-box" role="alert">
              <div className="error-title">Не удалось подключиться</div>
              <div className="error-message">{submitError.message}</div>
              {submitError.details && (submitError.details.imap || submitError.details.smtp) && (
                <div className="error-details">
                  <span className={`status-pill ${submitError.details.imap === 'ok' ? 'ok' : 'bad'}`}>
                    IMAP: {statusLabel(submitError.details.imap)}
                  </span>
                  <span className={`status-pill ${submitError.details.smtp === 'ok' ? 'ok' : 'bad'}`}>
                    SMTP: {statusLabel(submitError.details.smtp)}
                  </span>
                </div>
              )}
              {submitError.retryAfter && <div className="error-code">Сервер просит подождать {submitError.retryAfter} сек. перед повторной попыткой.</div>}
              {submitError.code && <div className="error-code">Код: {submitError.code}</div>}
            </div>
          )}

          <div className="actions">
            <button type="submit" className="primary-btn" disabled={!canSubmit}>
              {isSubmitting ? (
                <>
                  <span className="spinner" aria-hidden="true" />
                  Проверяем подключение...
                </>
              ) : (
                'Подключиться'
              )}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
