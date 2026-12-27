export const PROVIDER_PRESETS = [
  {
    id: 'gmail',
    label: 'Gmail',
    domains: ['gmail.com', 'googlemail.com'],
    imap: { host: 'imap.gmail.com', port: 993, secure: 'SSL/TLS' },
    smtp: { host: 'smtp.gmail.com', port: 465, secure: 'SSL/TLS' },
    note: 'Нужен Google App Password; IMAP должен быть включён.',
  },
  {
    id: 'yandex',
    label: 'Yandex',
    domains: ['yandex.ru', 'yandex.com', 'ya.ru', 'yandex.by', 'yandex.kz'],
    imap: { host: 'imap.yandex.ru', port: 993, secure: 'SSL/TLS' },
    smtp: { host: 'smtp.yandex.ru', port: 465, secure: 'SSL/TLS' },
    note: 'Нужен пароль приложения Яндекс; включите доступ по IMAP/SMTP.',
  },
  {
    id: 'mailru',
    label: 'Mail.ru',
    domains: ['mail.ru', 'inbox.ru', 'bk.ru', 'list.ru', 'internet.ru'],
    imap: { host: 'imap.mail.ru', port: 993, secure: 'SSL/TLS' },
    smtp: { host: 'smtp.mail.ru', port: 465, secure: 'SSL/TLS' },
    note: 'Нужен пароль для внешнего приложения Mail.ru.',
  },
  {
    id: 'outlook',
    label: 'Outlook',
    domains: ['outlook.com', 'hotmail.com', 'live.com', 'office365.com'],
    imap: { host: 'outlook.office365.com', port: 993, secure: 'SSL/TLS' },
    smtp: { host: 'smtp.office365.com', port: 587, secure: 'STARTTLS' },
    note: 'Используйте пароль приложения/разрешённый IMAP SMTP-доступ. Обычный пароль часто не работает.',
  },
];

export function getEmailDomain(email) {
  const value = String(email || '').trim().toLowerCase();
  const at = value.lastIndexOf('@');
  if (at === -1) return '';
  return value.slice(at + 1);
}

export function findProviderPresetByEmail(email) {
  const domain = getEmailDomain(email);
  if (!domain) return null;
  return PROVIDER_PRESETS.find((p) => p.domains.includes(domain)) || null;
}
