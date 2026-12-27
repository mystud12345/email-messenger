# Матрица статуса: документ ↔ код ↔ ТЗ

**Статус:** утверждена на этапе проектирования; **дата:** 26.12.2026. Основана на **статическом чтении кода** (`node --check` для серверных JS-файлов проходил). Фактическое рантайм-поведение, стабильность IMAP на живом ящике и визуальный вид в браузере этим документом **не подтверждаются**.

**Обозначения:**
- **Реализовано (код)** — реализация подтверждена исходниками; может потребовать приведения к новым требованиям `00-tor.md`.
- **Частично** — реализована часть, остальное требует доработки.
- **Требуется / Не реализовано** — отсутствует или расходится с ТЗ.

---

## 1. Документы


### Реализация B2 — первоначальный аудит (историческая запись, 26.12.2026)

> Примечание: нижеследующая таблица фиксирует исходное состояние до выполнения B2.1–B2.10. Для актуального состояния см. разделы обновлений B2 ниже.

- **B2.1 частично выполнен:** общий lifecycle IMAP вынесен в `server/src/imapClientLifecycle.js`; `mailSync.js` и `sessions.js` используют общий модуль; `closeSession()` асинхронно удаляет сессию, закрывает IMAP-клиенты, очищает кэш и удаляет ссылку на пароль; `/api/disconnect` ожидает завершения закрытия.
- Добавлены 5 автоматических тестов на закрытие клиентов и очистку сессии (`server/test/imapClientLifecycle.test.js`).
- Проверка: `node --test` — 5/5 тестов пройдены; `node --check` для затронутых серверных файлов — без синтаксических ошибок.
- **Остаётся:** интегрировать lazy/фоновой TTL cleanup, хеширование токенов, правила touch activity и остальные требования B2.1–B2.10. Текущая работа не означает завершение B2.

| Документ | Статус | Подтверждённые факты | Зафиксированные расхождения / устаревшие решения | Действие после утверждения ТЗ |
|---|---|---|---|---|
| `README.md` | Устарел частично | Команды запуска, `.env`, пресеты, описание TLS и app password | Строки 99–101: «Ещё не реализовано: `\Seen`» — неверно (`server/src/mailSync.js:1260`, `server/server.js:367`); «учётные данные (в будущем)» — уже в памяти сессии; нет сведений о публикации и многопользовательской модели | Обновить после B0/B7, **не удалять** |
| `AGENTS.md` | Устарел | Структура `server/`, `client/`, базовые правила безопасности | «stage 1 implemented», «node_modules не установлены», нет `mailSync.js`, `/api/chats*`, `/api/chats/:id/read`; упоминает `docs/02-connect.md` вместо `02-auth.md`; таймаут 12 с описан как общий | Обновить в B7, **не удалять** |
| `server/package.json` | Устарело описание | Зависимости и скрипты верны | `description: "(skeleton)"` | Обновить описание в B7 |
| `docs/01-overview.md` | Историческая спецификация, помечена | Основные решения соблюдены (ключ чата = email, INBOX+Sent, polling, сессия в `Map`) | Раздел 5 упоминает «SSE или WebSocket, выбрать при реализации» — фактически выбран polling; границы MVP дополнены `00-tor.md` | Блок «Актуальность» добавлен 26.12.2026; точечные правки после B0, **не удалять** |
| `docs/02-auth.md` | Историческая спецификация, помечена | Форма, пресеты, валидация, `/api/connect`, `/api/status`, `/api/disconnect`, частичный сбой, `X-Session-Id` | Строка 100 допускает `rejectUnauthorized: false` — противоречит обязательному строгому TLS (`adr/0004`); §5.4 rate limit не реализован; нет общего ~30 с бюджета; ручные правки host/port перезаписываются пресетом на blur; кнопка не `disabled` при невалидной форме; §3.3 `401` → экран подключения не реализован в UI | Блок «Актуальность» добавлен 26.12.2026; точечные правки и приведение кода в B2/B5, **не удалять** |
| `docs/03-chat-list.md` | Историческая спецификация, помечена | Группировка, дедупликация, сортировка, polling 7 с, `warnings` для Sent | §1.1 требует `EXAMINE`/read-only, §1.3 — сниппет ~2 KB без полных тел; код вызывает `getMailboxLock()` без `readOnly` (`SELECT`) и скачивает полные тела для всех до 100 писем (`SNIPPET_BYTES` не используется); ошибка INBOX прерывает `/api/chats` без `warnings` | Блок «Актуальность» добавлен 26.12.2026; привести код в B3, **не удалять** |
| `docs/04-conversation.md` | Историческая спецификация, помечена | MIME-разбор, кодировки, HTML→текст, лимит 50 KB, `isTruncated`, `\Seen`, UI пузырей | §1.4 рекомендует LRU для `bodyCache` — кэш неограничен; поле `status` не формируется для синхронизированных писем | Блок «Актуальность» добавлен 26.12.2026; привести код в B3, **не удалять** |
| `docs/05-send.md` | Спецификация этапа 4, не реализована, помечена | Полное описание SMTP-отправки, тем, `Message-ID`, лимита 10 000 символов, кодов ошибок | §5 не описывает привязку ключа идемпотентности к содержимому (C4), потерю состояния при рестарте и `SMTP_RESULT_UNKNOWN` (R8); нет rate limiting для публичной среды | Блок «Актуальность» добавлен 26.12.2026; дополнить перед реализацией B4, **не удалять** |
| `docs/00-tor.md`, `00-architecture.md`, `README.md`, `adr/*` | Утверждены | Источник целевых требований | Расхождения с текущим кодом перечислены ниже | Реализовать по блокам B1–B8 |

---

## 2. Серверные компоненты

| Компонент | Реализовано (код, статически) | Требуется по `00-tor.md` | Блок |
|---|---|---|---|
| `server/src/sessions.js` | `Map` сессий, генерация ID, TTL 30 мин, `lastActivityAt`, `mailCache` с `bodyCache` per session, `imapClients` per session, `deleteSession` закрывает клиенты | `Map<sha256(sessionId), Session>`, CSPRNG ≥ 256 бит; TTL **по действиям пользователя** (polling/read не продлевают); фоновый cleanup с закрытием клиентов и очисткой кэша даже без запросов; лимит 10 сессий (`429 SESSION_LIMIT_REACHED`); storage для ключей идемпотентности в RAM | B2 |
| `server/src/mailCheck.js` | `ImapFlow.connect()` + `EXAMINE INBOX` (12 с), `nodemailer.verify()` (20/20/30 с), проверка без отправки, `logger:false` | Строгий TLS verify (`rejectUnauthorized: true`); `on('error')` на тестовом клиенте; общий бюджет ~30 с; аудит логов на адреса/темы; `trust proxy` и rate limit на `/api/connect` (30/10 мин IP + 5/10 мин `sha256(normalizeEmail(email))+IP`, ≤3 in flight) | B2 |
| `server/src/mailSync.js` | INBOX+Sent 50+50, `BODY.PEEK`, Sent resolution (`\Sent`, имена, UTF-7), MIME/charsets/50 KB/`isTruncated`, `MIME_PARSER_VERSION = 4`, `bodyCache`, `\Seen` через `messageFlagsAdd(['\\Seen'])`, 3 клиента на сессию, 1 retry, `client.on('error')`, таймауты 20/30 с | `EXAMINE` (read-only) вместо `SELECT`; сниппет ~2 KB (`SNIPPET_BYTES`) + полное тело по требованию; LRU `bodyCache`; строгий TLS verify; **убрать** `[mailSync] body decoded` (80 символов тела, `:923-930`) и адреса/темы в `[mailSync] skipped message` (`:833-842`) | B2, B3 |
| `server/src/errors.js` | `AppError`, `classifyMailError`, единый `{ ok:false, error:{code,message,details?} }`, коды таймаута/авторизации/IMAP/SMTP | Не раскрывать токены/email/секреты/stack; одинаковый ответ на неизвестный и истёкший токен; `429` + `Retry-After`; `409 IDEMPOTENCY_KEY_REUSED`; `SMTP_RESULT_UNKNOWN` | B2, B4 |
| `server/server.js` | Все текущие маршруты, CORS = `CLIENT_ORIGIN`, `express.json({limit:'64kb'})`, `requireSession`, process guards | `trust proxy` только для известного hop/IP; security-заголовки (HSTS, `CSP`, `Referrer-Policy`, `Cache-Control: no-store`); разделение «действие пользователя / автоматический запрос» для TTL; rate limiting; `POST /api/chats/:id/messages`; раздача статики для публикации | B1, B2, B4 |

---

## 3. Клиентские компоненты

| Компонент | Реализовано (код, статически) | Требуется по `00-tor.md` | Блок |
|---|---|---|---|
| `client/src/App.jsx` | `session` только в React `useState` | При `401` показывать понятное уведомление + форму повторного подключения (R7) | B2, B5 |
| `client/src/api/client.js` | `X-Session-Id` из памяти, обёртки над всеми текущими API | `X-User-Initiated: 1` для явного открытия чата/чтения переписки и ручных «Обновить»/«Повторить» (не для polling и технического `read`); метод отправки с `Idempotency-Key`; обработка `401`/`429`/`409`/`SMTP_RESULT_UNKNOWN` | B2, B4, B5 |
| `client/src/components/ConnectForm.jsx` | Пресеты, валидация, статусы IMAP/SMTP, тексты ошибок | Приоритет ручных правок над пресетами; `disabled` при невалидной форме; понятное уведомление при `429` / `SESSION_LIMIT_REACHED` | B5 |
| `client/src/components/ChatsPlaceholder.jsx` | Список чатов, окно истории, polling 7000 мс, `\Seen`, пузыри, даты, автоскролл, сохранение данных при ошибке, отключённый композер | Активный композер со статусами `sending`/`sent`/`failed`/`unknown`, проверка Sent перед повтором, предупреждение о возможном дубле; выставлять `X-User-Initiated` при явном открытии чата/чтении переписки, но **не** для polling и технического `read`; уведомление при TTL/рестарте | B5, B6 |
| `client/src/index.css`, `client/vite.config.js` | Стили пузырей/разделителей, dev-прокси `/api` | Сборка `client/dist` раздаётся публичным сервисом; адаптация уведомлений и композера | B1, B5 |

---

## 4. Итог по требованиям `00-tor.md`

| Статус | Требования |
|---|---|
| **Реализовано (код, статически)** | F4 (группировка/дедупликация), F5 (MIME/50 KB, кроме логов), F6 (история), F7 (`\Seen`), частично F1, F2, F3, F8, F10, F11, F12 |
| **Частично / требует доработки** | F1 (строгий TLS, ~30 с бюджет), F2 (≥256 бит + SHA-256, TTL по действиям, закрытие по TTL), F3 (`EXAMINE`, сниппет 2 KB), F8 (TTL-политика polling), F10 (формальные тесты изоляции), F11 (cleanup, 401 → форма, лимит 10), F12 (TLS, логи, rate limiting, `trust proxy`, security-заголовки) |
| **Не реализовано** | F9 (SMTP-отправка и защита от дублей), F13 (публичное размещение) |

**Оговорка:** statuses «реализовано» означают наличие кода по результатам статического аудита и не заменяют приёмочное тестирование (B8).


## Реализация B2 — обновление 26.12.2026

- B2.1: реализовано выделение жизненного цикла IMAP-клиентов; тесты закрытия и очистки сессии проходят.
- B2.2: реализованы 256-битные токены, хранение SHA-256-хеша, проверка TTL без автоматического продления, явное продление через `X-User-Initiated: 1`; клиент передаёт этот заголовок только для не-тихих действий.
- B2.3: реализован периодический cleanup просроченных сессий каждые 60 секунд с закрытием IMAP-клиентов и очисткой кэша.
- B2.4: реализованы предел 10 активных сессий на процесс и не более 3 одновременных попыток `/api/connect` на IP; добавлены ранняя и повторная проверки вместимости, `429` и `Retry-After`.
- Локальная проверка после B2.4: 14 серверных тестов пройдены; `node --check` для `server.js` и `connectGuards.js` прошёл.
- Ещё не реализовано в рамках B2: полноценные rate limits по IP/аккаунту/сессии, security headers/origin guard, безопасная очистка логов и полноценное UI-состояние истечения сессии.


## Обновление B2 — rate limiting (26.12.2026)

- Реализован модуль `server/src/rateLimits.js` с in-memory fixed-window корзинами без новых npm-зависимостей.
- Добавлены лимиты: connect IP 30/10 мин; email+IP 5/10 мин; invalid session IP 60/мин; API session 60/мин; общий API IP 600/мин.
- Ключи IP пока берутся из `req.socket.remoteAddress`; `X-Forwarded-For` намеренно не доверяется до отдельной настройки `TRUST_PROXY_HOPS` (следующий этап).
- Добавлены `Retry-After`, безопасные ответы 429 и периодическая очистка истёкших корзин.
- Проверка: `node --test` — 18/18 тестов пройдены в среде разработки; требуется повторный запуск на компьютере пользователя.
- Лимиты предварительные и подлежат проверке нагрузочным тестированием (B8).

## Обновление B2 — proxy/origin/security headers (26.12.2026)

- Добавлен `TRUST_PROXY_HOPS`: по умолчанию `0`, принимает только целое число от 0 до 10; `app.set('trust proxy', false|N)` без доверия всем прокси.
- IP-ключи rate limiting теперь используют `req.ip`, поэтому при явно настроенном числе доверенных proxy hops учитывается адрес клиента, а при `0` остаётся socket IP.
- Добавлен `originGuard`: при наличии `Origin` разрешает только `CLIENT_ORIGIN`, блокирует чужой origin с `403 ORIGIN_NOT_ALLOWED`; запросы без Origin и CORS preflight пропускаются.
- Добавлены API security headers: `nosniff`, `DENY`, `no-referrer`, `Permissions-Policy`, `Cache-Control: no-store`; HSTS выдаётся только в production при HTTPS.
- CSP намеренно не добавлялась к API-ответам: согласно спецификации её должен выставлять хост, отдающий `client/index.html`/production HTML.
- Проверка: `node --test` — 24/24 теста; `node --check server/server.js` прошёл в среде разработки. Требуется повторный запуск на компьютере пользователя.

## B2.7 — строгая проверка TLS (реализовано в коде, ожидает локальной проверки)

- В SMTP transport включена проверка сертификата (`rejectUnauthorized: true`) и минимальная версия TLS 1.2.
- В IMAP-подключениях SSL/TLS и STARTTLS включена проверка сертификата и минимальная версия TLS 1.2.
- Нешифрованный режим `NONE` отклоняется по умолчанию; разрешение возможно только при `NODE_ENV !== production` и явном `ALLOW_INSECURE_MAIL_DEV=1`.
- Добавлены unit-тесты политики plaintext и параметров SMTP TLS.
- Поиск по серверному коду не обнаружил оставшихся `rejectUnauthorized: false`.
- Требуется локальная проверка `npm.cmd test` и интеграционная проверка подключения к реальным почтовым провайдерам. Сертификаты с ошибками/самоподписанные сертификаты должны приводить к отказу подключения.


## B2.9 — обработка истечения сессии и 429 в frontend (реализовано в коде, ожидает локальной проверки)

- `apiRequest` распознаёт именно `401 SESSION_EXPIRED`, вызывает callback приложения и формирует понятную ошибку; `401 AUTH_FAILED` при подключении почты не трактуется как истечение пользовательской сессии.
- `App.jsx` показывает форму повторного подключения с отдельным уведомлением о завершении сессии/перезапуске сервера.
- `ChatsPlaceholder.jsx` передаёт обработчик истечения во все защищённые запросы; повторное уведомление подавляется, polling прекращается после истечения сессии, а уже загруженные данные не очищаются до перехода на экран подключения.
- Ответы `429` отображаются с учётом `Retry-After`; автоматический polling приостанавливается на указанный интервал. При отсутствии корректного заголовка используется интервал polling как резервная пауза.
- Ошибки сети отображаются без очистки уже загруженного списка/переписки; polling продолжает периодические попытки восстановления.
- Добавлены 3 клиентских теста: `401 SESSION_EXPIRED`, `429 Retry-After`, сетевой сбой.
- Проверка в рабочей среде: клиентские тесты — 3/3; серверные тесты — 27/27. `npm run build` пока не подтверждён: в среде сборки отсутствует `client/node_modules/.bin/vite`, а установка зависимостей (`npm ci`) завершилась по таймауту. Требуется локально выполнить `npm.cmd ci`, затем `npm.cmd test` и `npm.cmd run build` в папке `client`.

## B2.10 — integration-oriented regression checks (partial)

Implemented in this increment:

- Added `server/test/sessionIsolation.test.js`:
  - two different accounts resolve to different session objects and independent chat caches;
  - two simultaneous sessions for the same normalized email remain independent; closing one does not remove or clear the other;
  - missing, unknown and expired tokens produce the same public `401 SESSION_EXPIRED` response contract.
- Added a client API test confirming that explicitly user-initiated requests send both `X-Session-Id` and `X-User-Initiated: 1`.

Checks run in the preparation environment:

- Server regression subset: **27/27 passed** (`sessions`, `sessionIsolation`, `connectGuards`, `imapClientLifecycle`, `rateLimits`, `securityMiddleware`).
- Client API tests: **4/4 passed**.
- Full server suite and production build were **not verified here** because installing server dependencies (`npm ci`) exceeded the available execution time. Re-run them locally before treating this increment as fully accepted.

Not yet covered by automated end-to-end tests: real IMAP/SMTP provider connections, HTTP route-level isolation through a live Express app, proxy-chain behavior behind a real hosting proxy, CSP in a deployed browser, log redaction across all failure paths, and cross-origin browser visibility of `Retry-After`. These remain manual/integration acceptance items; the current tests must not be interpreted as completion of all T1–T20 criteria.


## B2.11 — конфигурация, зависимости и закрытие документации (подготовлено)

- В `server/package.json` зафиксирована актуальная зависимость `nodemailer: ^11.4.0`; `server/package-lock.json` фиксирует `11.4.0`. Обновление выполнено после `npm audit`, который указывал на уязвимости Nodemailer 6.x.
- Добавлен `server/.env.example` только с реально поддерживаемыми параметрами: `PORT`, `CLIENT_ORIGIN`, `NODE_ENV`, `TRUST_PROXY_HOPS`, `MAX_ACTIVE_SESSIONS`, `CLEANUP_INTERVAL_MS`, `ALLOW_INSECURE_MAIL_DEV`. Секреты и реальные почтовые пароли в файл не включаются.
- `MAX_ACTIVE_SESSIONS` теперь настраивается через окружение (по умолчанию 10; допустимо 1–100).
- `CLEANUP_INTERVAL_MS` теперь настраивается через окружение (по умолчанию 60000; допустимо 10000–3600000 мс).
- Описание сервера в `package.json` исправлено: проект больше не обозначается как skeleton.
- Проверка B2.11 на компьютере пользователя ещё требуется: `npm ci`, `npm audit`, `npm test`; затем клиентские тесты и production build.
- Полная интеграционная приёмка T1–T20, живые IMAP/SMTP-подключения и проверка публичного deployment остаются отдельными задачами B8/B1, а не объявляются завершёнными этим этапом.


## B3.1 — безопасная выборка метаданных и ограниченного превью (подготовлено)

- INBOX и Sent открываются через `getMailboxLock(..., { readOnly: true })`; проверка папки Sent через probe также read-only. Операция выставления `\Seen` остаётся отдельной и открывает INBOX в read-write режиме.
- Окно последних писем формируется по UID (`uidNext - N` … `uidNext - 1`) и передаётся в `fetch` с `{ uid: true }`, а не по sequence number. UID gaps допустимы.
- Превью запрашивается через `bodyParts` с `start: 0` и `maxLength: 2048`; скачивание полного RFC822 сообщения как fallback из списка чатов удалено.
- Диагностические логи синхронизации больше не выводят адреса отправителей/получателей, темы, идентификаторы чатов, содержимое превью или полный email аккаунта.
- Добавлены unit-тесты для UID-диапазона и ограничения запроса превью.
- Ограничение: этот этап по-прежнему формирует окно последних 50 UID при каждой синхронизации; инкрементальный UID checkpoint/UIDVALIDITY и обработка исчезнувших UID относятся к B3.2. Полная история сообщения в conversation endpoint также требует отдельной реализации B3.3.
- Требуется локальная проверка `npm ci`, `npm test` и ручной IMAP smoke-test на тестовом почтовом ящике.


## B3.1–B3.6 — IMAP synchronization (готово в коде; требуется live smoke-test)

- **B3.1:** INBOX/Sent открываются read-only; выборка ограничена последними 50 UID; превью загружается частично, максимум 2048 байт; список чатов не скачивает полное RFC822-сообщение.
- **B3.2:** добавлены независимые для INBOX/Sent UID checkpoints; обычная синхронизация запрашивает только UID выше `highestUid`; неизменившаяся папка не выполняет новый metadata FETCH.
- **B3.3:** смена `UIDVALIDITY`, разрешённого пути папки или некорректный checkpoint запускает безопасную повторную выборку ограниченного окна; слишком большой UID gap обрабатывается bounded catch-up.
- **B3.4:** UID SEARCH в текущем окне обнаруживает expunge; lightweight UID FETCH обновляет `\Seen`; INBOX/Sent и сессии изолированы.
- **B3.5:** preview cache ограничен 500 элементами и использует обновление recency при чтении; очистка сессии сбрасывает mailbox checkpoints.
- **B3.6:** добавлены unit и mocked-client tests для read-only lock, bounded preview, first sync, incremental sync, unchanged mailbox, UIDVALIDITY/path reset, catch-up, deletion reconciliation и cache eviction.

Проверка в среде подготовки: `node --test` в `server` — **46/46 passed**. Внешние реальные IMAP-серверы здесь не подключались. Перед признанием B3 полностью принятым пользователь должен выполнить `npm.cmd ci`, `npm.cmd audit`, `npm.cmd test` и ручной smoke-test на отдельном тестовом почтовом ящике по чек-листу `docs/09-imap-sync.md`. Контрольные точки хранятся только в памяти: после перезапуска процесса или закрытия сессии выполняется новая ограниченная начальная синхронизация; это ожидаемое ограничение текущей архитектуры.


## B3.6.1 — live MIME preview defect correction

A manual Yandex IMAP test showed that newly received single-part text messages appeared as `(без текста)` although their subjects and metadata were present. Inspection of the bundled ImapFlow implementation confirmed that a root single-part message body is addressed as `TEXT`; numeric part identifiers are for parts inside multipart messages. `mailSync.js` now requests `TEXT` for a root single-part text message, reads the ImapFlow `bodyParts` map case-insensitively, and increments `MIME_PARSER_VERSION` to invalidate stale empty previews. Regression tests cover single-part and multipart selection. Local verification: server tests 49/49; server `npm audit --offline` 0 vulnerabilities; client tests 4/4. Client production build was not verified in this environment because Vite was not installed in the extracted client directory. A repeat live Yandex test is still required.


## B3.6.3

HTML-to-text detection and sequential forced mailbox polling are implemented; live provider verification remains pending.


## B3.6.5 — multipart/alternative rendering fix

Prepared: HTML alternative is selected as one representation and converted to safe plain text; cache version bumped to 9. Live Yandex verification remains pending.


## Обновление проекта по загруженному архиву и реализация B4

**Исходный архив, полученный в этой сессии:** `messenger-coursework-B3-6.3-HTML-Polling-fix(1).zip`. Имя архива указывает B3.6.3; это не подтверждает наличие более позднего B3.6.5 на компьютере пользователя.

### Что добавлено в код
- Реализован `POST /api/chats/:id/messages` с серверной валидацией получателя и plain-text тела (до 10 000 символов).
- Добавлена отправка через Nodemailer с SMTP-параметрами текущей изолированной сессии и строгой TLS-политикой.
- Добавлен RAM-only idempotency ledger: одинаковый ключ + одинаковое содержимое не отправляются повторно; повтор ключа с другим содержимым отклоняется; timeout помечается `SMTP_RESULT_UNKNOWN`.
- Добавлены лимиты отправки 20/мин и 60/10 мин на сессию, 40/10 мин на аккаунт+IP.
- Добавлено немедленное добавление принятого SMTP-сообщения в локальный кэш переписки.
- В frontend включён композер, optimistic state, статусы `sending`/`sent`/`failed`/`unknown`, сохранение текста при ошибке и предупреждение при неопределённом SMTP-результате.
- Добавлен production fallback: Express раздаёт `client/dist` с того же origin и выставляет CSP для HTML.
- Добавлены `docs/10-send-implementation.md`, `docs/11-deployment.md` и `server/.env.example`.

### Проверки в подготовительной среде
- Server tests: **68/68 passed**.
- Client API tests: **6/6 passed**.
- `node --check server/server.js`: passed.
- Babel JSX parse для ключевых React-компонентов: passed.
- `npm audit --offline`: 0 vulnerabilities в server и client lockfiles.
- Production build клиента **не подтверждён** в этой среде: архив содержит платформо-зависимые `node_modules` для Windows, а Linux optional dependency Rollup отсутствует. Повторить `npm ci` и `npm run build` в целевой Windows-среде.

### Не подтверждено и требует реального теста
- Реальная SMTP-отправка через Яндекс/другого провайдера.
- Получение отправленного письма на втором контролируемом ящике.
- Сопоставление исходящего `Message-ID` с папкой `Sent` после polling.
- Реальное отображение сложных MIME-писем Яндекса (особенно multipart/alternative с provider-specific BODYSTRUCTURE).
- Публичное развёртывание: хостинг не выбран, доступы и домен не предоставлены.
- Рантайм CSP в реальном production-домене.

Эти пункты нельзя объявлять завершёнными только по unit-тестам.

- Дополнительно реализована догрузка полного тела при открытии истории для сообщений, чей сниппет был обрезан: отдельный bounded `BODY.PEEK` fetch до 70 KiB сырого содержимого, нормализация и обрезка до 50 KiB UTF-8; полное тело помечается в кэше, чтобы не загружать повторно.
- Тестовый результат после этой правки: server **68/68**, client **6/6**.


## B3.6.6 — MIME body regression fix (26.12.2026)

На реальном Gmail HTML-письме, полученном через Яндекс IMAP, интерфейс показывал plain-text версию и затем HTML-версию с видимыми тегами. Причина в parser boundary detection: decoded IMAP body без MIME headers ошибочно воспринимался как MIME entity, если внутри текста встречался первый пустой абзац. Дополнительно `<br style="...">` не распознавался старым регулярным выражением.

Исправлено:
- `splitMimeEntity()` разделяет headers/body только при наличии распознанных MIME-заголовков;
- HTML `<br>` с атрибутами конвертируется в переносы строк;
- эквивалентная plain-text часть сравнивается с HTML rendering, дубликат удаляется;
- MIME cache version повышена до 10, старый закэшированный body будет пересобран;
- добавлены три регрессионных теста.

Текущая проверка после правки: server 72/72; client 9/9; `npm audit --offline` — 0 vulnerabilities в обеих папках. Production build в Linux-подготовительной среде не подтверждён из-за отсутствующей Linux optional dependency Rollup; frontend не изменялся. Повторный live Yandex HTML smoke-test обязателен.

## B3.6.7 — IMAP flags / unread badge / active refresh (26.12.2026)

- Root cause of unread badge regression found: ImapFlow returns `flags` as `Set<string>`, while the previous implementation only accepted arrays. This made `\\Seen` invisible to the parser and reconciliation logic.
- Added a shared flag normalizer, verified `\\Seen` after UID STORE, and updated both message-cache collections.
- Client now refreshes after tab focus/visibility changes, prevents overlapping poll cycles, and avoids showing an unread badge for the chat currently open.
- HTML cleanup handles styled `<br>` tags and a regression fixture where a provider appends an HTML rendering after plain text. MIME cache version is 11.
- Verification in preparation environment: server tests **74/74**, client tests **9/9**, JSX syntax parse passed. Production build was not verified on Linux because the copied client dependencies contain Windows Rollup binaries without the Linux optional package. Re-run `npm ci`, tests, and `npm run build` on Windows.
- Live mail-server verification remains required. In particular, verify that the Yandex server persists `\\Seen`, and that newly arrived messages appear without reconnecting.
