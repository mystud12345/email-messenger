# Спецификация модуля B2: безопасность и управление сессиями

**Статус:** согласована и утверждена к реализации (26.12.2026)  
**Дата:** 26.12.2026  
**Модуль:** B2 (Session Management & Security) в плане B0–B8  
**Источник требований:** [`00-tor.md`](00-tor.md) (R1–R5, R6, R7, R9, C1–C5, F2, F10, F11, F12, §9, §12), [`00-architecture.md`](00-architecture.md) (§1–§8), [`status.md`](status.md), [`adr/0001`](adr/0001-multi-user-isolation.md) – [`adr/0008`](adr/0008-docs-evolution.md)  
**Обозначения:** **[Факт]** — подтверждено статическим чтением кода; **[Требуется]** — целевое состояние, в коде отсутствует или расходится.

## 1. Описание модуля и границы

**Цель B2:** превратить текущую локальную сессионную модель в безопасную модель публичного многопользовательского сервиса на одном процессе: криптографически стойкий bearer-токен, хеш в памяти, TTL по действиям пользователя, принудительная очистка с закрытием IMAP-подключений, ограниченное число сессий, строгая изоляция, раздельный rate limiting, явный `trust proxy`, строгий TLS, security-заголовки, безопасное логирование и корректная обработка `401/403/429` на сервере и в UI.

**Входит в B2:**
- `X-Session-Id`, `Map<sha256(token), Session>`, жизненный цикл и cleanup, `disconnect`, лимит активных сессий;
- серверная классификация запросов по влиянию на TTL + передача вспомогательного сигнала `X-User-Initiated` с клиента;
- изоляция сессий и кросс-сессионные проверки;
- rate limiting, `trust proxy`, CORS/origin-guard, security-заголовки, `Access-Control-Expose-Headers: Retry-After`;
- строгий TLS verify для IMAP/SMTP (включая устранение обхода в `mailCheck.js` и `mailSync.js`);
- аудит и очистка логирования, безопасные ответы об ошибках;
- обработка истечения сессии и `429` в frontend.

**Не входит в B2 (другие блоки):**
- публикация, HTTPS reverse proxy, раздача `client/dist`, env тарифа (B1, [`ADR-0005`](adr/0005-public-hosting.md));
- `EXAMINE`, сниппет 2 KB, LRU `bodyCache`, приоритет ручных настроек формы и `disabled` кнопки, активный композер (B3/B5);
- SMTP-отправка, `Idempotency-Key`, `SMTP_RESULT_UNKNOWN` (B4, [`ADR-0006`](adr/0006-smtp-duplicate-protection.md));
- финальное обновление корневых `README.md`, `AGENTS.md`, `status.md` (B7), нагрузочное тестирование (B8).

**Не дублирует:** `02-auth.md` (протокол подключения), `03-chat-list.md`, `04-conversation.md`, `05-send.md`. Спецификация конкретизирует только сквозные механизмы B2, отсылая к ADR как к источнику решений.

## 2. Текущая реализация и её проблемы

### 2.1. Сервер

| Файл / строки | **[Факт]** текущее состояние | Проблема относительно B2 |
|---|---|---|
| `server/src/sessions.js:6-11` | `makeSessionId()` → `crypto.randomUUID()` (~122 бита), fallback `crypto.randomBytes(24).toString('hex')` (192 бита) | Меньше 256 бит энтропии (R4, `ADR-0003`) |
| `sessions.js:4, 34` | `Map<сырой sessionId, Session>` | Сырой bearer-токен хранится в памяти процесса (R4) |
| `sessions.js:43-50` | `lastActivityAt` обновляется при **каждом** `getSession()`; TTL 30 мин проверяется только лениво | Polling 7 с бесконечно продлевает сессию; нет разделения «действие пользователя / автоматический запрос» (C5, F8, F11) |
| `sessions.js:53-65` | `deleteSession()` в цикле вызывает синхронный `client.close()` для `imapClients` | Нет ожидания `logout()`, нет принудительной очистки по TTL без входящих запросов. При этом `closeImapClient()` уже существует в `mailSync.js:655-668` (с `logout()` и гонкой против 2 с), но **не экспортирован** в `module.exports` (`mailSync.js:1303-1313`) — см. §3.5 |
| `sessions.js:74-87` | `requireSession` → `401 SESSION_EXPIRED`, «Сессия истекла или не найдена. Подключитесь снова.» | Формат/текст уже корректны и одинаковы; отсутствует счётчик невалидных токенов и закрытие IMAP-клиентов при ленивом истечении |
| `server/server.js:25-36` | `CLIENT_ORIGIN` из env, CORS с `allowedHeaders: ['Content-Type', 'X-Session-Id']`, `express.json({limit:'64kb'})` | Нет `trust proxy`, security-заголовков, отдельного origin-guard, `exposedHeaders`, rate limiting; `allowedHeaders` нужно дополнить `X-User-Initiated` |
| `server.js:168-209` | `POST /api/connect`: валидация → `testConnections` → `createSession`; нет проверки лимита активных сессий и in-flight | При 10 активных сессиях 11-я создаётся без ограничения (R2); нет лимитов на подключение (R9) |
| `server.js:259-267`, `:377-382` | `[chats] sync result` логирует `email`; `[chats] mark read` логирует `chatId` (= email) | Нарушение R6 (полные адреса в логах) |
| `server.js:223-250`, `:409-434`, `:15-23` | `details.reason = err.message.slice(0,300)` в ответах API; `logRouteError`, global handler и `process` guards печатают `err.message`, `err.details`, `err.stack` | Риск утечки адресов/тем/фрагментов писем из сообщений IMAP-ошибок и стеков в ответы и логи |
| `server.js:396-405` | `POST /api/disconnect` идемпотентен (`200`), вызывает `deleteSession`; комментарий `:401` «No persistent IMAP/SMTP handles stored in MVP; nothing to close» устарел | Сам `deleteSession` закрывает клиенты; комментарий вводит в заблуждение; `disconnect` не должен продлевать TTL |
| `server/src/mailCheck.js:76` | SMTP `tls.rejectUnauthorized: false` | Отключена проверка сертификата (ADR-0004) |
| `mailCheck.js:125-134` | Лог `[smtp] verify failed` включает `host`, `err.response`, `err.message` | Возможна утечка адреса/ответа провайдера в лог |
| `server/src/mailSync.js:636, 638` | IMAP `tls.rejectUnauthorized: false` | Отключена проверка сертификата (ADR-0004) |
| `mailSync.js:833-842`, `:851-858`, `:923-930`, `:1198-1205` | Логи `from`/`to`/`subject`, `sample: m.bodyText.slice(0, 80)`, `email: session.email` | Прямое нарушение R6 (`ADR-0004`) |
| `server/src/errors.js:102-160` | `classifyMailError` уже отдаёт `401 AUTH_FAILED`, `403 PROVIDER_BLOCKED`, `504 TIMEOUT`, `400 TLS_ERROR`, `400 HOST_NOT_FOUND`, единый формат `{ok:false,error:{code,message,details?}}` | Основа корректна; нужно добавить `429`/`Retry-After` и аудит `details` на секреты; `401 AUTH_FAILED` не смешивать с `401 SESSION_EXPIRED` |

### 2.2. Frontend

| Файл / строки | **[Факт]** текущее состояние | Проблема относительно B2 |
|---|---|---|
| `client/src/App.jsx:7, 13` | `session` только в React `useState`; `onDisconnect` → `setSession(null)` | Нет обработки истечения: на `401` нет уведомления и возврата на форму (R7), нет `onSessionExpired` |
| `client/src/api/client.js:22-65` | `apiRequest` проставляет `X-Session-Id`, выбрасывает `ApiError` со `status`/`code`/`details` | Нет поддержки `X-User-Initiated`, выделения `SESSION_EXPIRED` и чтения `Retry-After` из ответа `429` |
| `client/src/components/ChatsPlaceholder.jsx:72-132` | `loadChats`/`loadMessages` и polling 7000 мс; при ошибке сохраняют предыдущие данные | Polling не помечен как автоматический; на `401` продолжает опрашивать сервер и не уведомляет пользователя |
| `ChatsPlaceholder.jsx:153-172` | `handleSelectChat` вызывает `markChatRead` и `loadChats({silent:true})` | Явное открытие чата не помечено сигналом пользовательской активности (C5) |
| `client/src/components/ConnectForm.jsx:300-316` | Отображает `submitError.message`, `code`, `details.imap/smtp` | Нет отдельного баннера «сессия истекла» и понятного текста для `429 SESSION_LIMIT_REACHED` |

## 3. Целевая архитектура управления сессиями

### 3.1. Модель и состояние

- **Одна сессия = один подключённый почтовый аккаунт** ([`ADR-0001`](adr/0001-multi-user-isolation.md)). Нет `userId`, регистрации, логина приложения. Несколько независимых сессий одного email допустимы (R5) и **не** делят кэш, `imapClients` и креды.
- Единственный селектор данных — `req.session`, полученный по `SHA-256(X-Session-Id)`.
- Хранилище: `Map<sessionHashHex, Session>` в памяти **одного** процесса; без БД, Redis, диска. Рестарт = потеря всех сессий + уведомление в UI (R7).
- Состояния: `создана` → `активна` (`lastActivityAt` обновляется только действиями пользователя) → `завершена` (`disconnect` / TTL-cleanup / рестарт) → `401 SESSION_EXPIRED`.

```text
Запрос /api/*
  ├─ securityHeaders + CORS (exposedHeaders: Retry-After) + originGuard(403) + express.json(64kb)
  ├─ attachSession: X-Session-Id → SHA-256 → Map → проверка TTL (без продления)
  ├─ rateLimit: IP / emailKey+IP / сессия / невалидные токены / in-flight
  ├─ requireSession: 401 SESSION_EXPIRED (одинаковый для всех невалидных)
  ├─ touchActivity: только для разрешённых действий с X-User-Initiated: 1
  └─ handler: только req.session (изоляция по построению)

Фон (каждые 60 с): cleanup → для каждой просроченной сессии
  closeSession(hash) → closeImapClient(inbox/sent/mark) → очистка mailCache/bodyCache
  → удаление ссылки на пароль из Session → sessions.delete(hash)
```

### 3.2. Структура сессии (целевая)

| Поле | Назначение |
|---|---|
| `sessionHash` | `SHA-256(токен)`, hex; ключ `Map`; сырой токен **не** хранится |
| `email`, `imapConfig`, `smtpConfig`, `credentials.appPassword` | Только в RAM живой сессии; не логируются и не возвращаются API |
| `createdAt`, `lastActivityAt` | Внутренне — epoch ms (`number`); `/api/status` возвращает ISO-строки для совместимости |
| `mailCache`, `imapClients` | Строго per-session; `imapClients[purpose]` = `{ client, createdAt }`, слоты `inbox`/`sent`/`mark` |

### 3.3. Конфигурация окружения (B2)

| Переменная | Значение по умолчанию | Назначение |
|---|---|---|
| `PORT` | `3001` | Уже существует |
| `CLIENT_ORIGIN` | `http://localhost:5173` | Уже существует; в публичной среде — точный HTTPS origin |
| `TRUST_PROXY_HOPS` | `0` | **[Требуется]** число доверенных переходов proxy (C3); `0` в dev, `1` за одним reverse proxy |
| `MAX_ACTIVE_SESSIONS` | `10` | **[Требуется]** предварительный лимит (R2), не подтверждённая производительность |
| `CLEANUP_INTERVAL_MS` | `60000` | **[Требуется]** интервал фоновой очистки (открытый вопрос §13 ТЗ) |
| `ALLOW_INSECURE_MAIL_DEV` | `0` | **[Требуется]** явный dev-флаг для локальных фикстур; в публичной среде запрещён (ADR-0004) |

Некорректные значения `TRUST_PROXY_HOPS` / `MAX_ACTIVE_SESSIONS` / `CLEANUP_INTERVAL_MS` приводят к отказу запуска с сообщением без секретов. Секреты пользователей в env не хранятся.

### 3.4. API-контракт (изменения B2)

| Маршрут | Изменение |
|---|---|
| `GET /api/health` | Без сессии; `{ ok: true }`; `Cache-Control: no-store`, security-заголовки |
| `POST /api/connect` | Те же вход/выход (`{ ok:true, sessionId, email, imap:'ok', smtp:'ok' }`); добавляются лимиты и проверка `MAX_ACTIVE_SESSIONS`; `X-Session-Id` возвращается **один раз** в ответе; `Access-Control-Allow-Headers` дополняется `X-User-Initiated`, `Access-Control-Expose-Headers: Retry-After` |
| `GET /api/status` | Без продления TTL; возвращает `email`, `createdAt`, `lastActivityAt` (ISO) |
| `POST /api/disconnect` | Идемпотентный `200` при любом исходе; закрывает IMAP-клиенты и очищает кэш; TTL не продлевает; не засчитывается как перебор токена |
| `GET /api/chats`, `GET /api/chats/:id/messages`, `POST /api/chats/:id/read`, `POST /api/chats/:id/messages` (B4) | Продление TTL по правилам §5; `X-User-Initiated: 1` в `Access-Control-Allow-Headers`; ответы `429` expose `Retry-After` |

### 3.5. Переиспользование `closeImapClient()`: проверка и архитектура

**[Факт]** `closeImapClient(client)` определён в `server/src/mailSync.js:655-668` и уже реализует корректное закрытие: `logout()` с гонкой против 2 с, затем `close()`, с подавлением ошибок; вызывается внутри `getOrCreateImapClient()` (`:676`) и `invalidateImapClient()` (`:689`). Однако функция **не входит в `module.exports`** (`mailSync.js:1303-1313`), поэтому прямой импорт в `sessions.js` невозможен. `mailSync.js` импортирует только `imapflow` и `./errors`, не импортирует `sessions.js` — циклического `require` при прямом экспорте не возникло бы, но появились бы две архитектурные проблемы: инверсия слоёв (`sessions.js` → `mailSync.js`) и принудительная загрузка `imapflow` при юнит-тестировании сессий.

**[Требуется]** вынести функцию в отдельный локальный модуль **`server/src/imapClientLifecycle.js`** (без новых npm-зависимостей):

- `imapClientLifecycle.js` экспортирует `closeImapClient(client)` с прежней логикой (`logout()` / 2 с / `close()` / error guard), а также `closeSessionImapClients(imapClients)` для итерации по слотам `{ client, createdAt }`;
- `mailSync.js` импортирует `closeImapClient` оттуда (удалив локальную копию; при необходимости сохраняет ре-экспорт для существующих диагностических вызовов) и продолжает использовать её в `getOrCreateImapClient` и `invalidateImapClient`;
- `sessions.js` импортирует `closeSessionImapClients` и реализует `async closeSession(sessionHash)`: закрытие всех слотов → очистка `mailCache`/`bodyCache` → удаление ссылки на `credentials.appPassword` → `sessions.delete(sessionHash)`.

Поскольку `closeImapClient` асинхронна, `closeSession` тоже асинхронна: `POST /api/disconnect` **ожидает** `closeSession` перед ответом `200`; фоновый cleanup ожидает её в цикле; ленивое закрытие в `attachSession` запускает её без блокировки ответа `401` с перехватом ошибок (`.catch()`).

Отклонённые альтернативы: (а) экспорт `closeImapClient` напрямую из `mailSync.js` и импорт в `sessions.js` — инверсия слоёв и жёсткая зависимость сессий от `imapflow`; (б) передача функции-колбэка из `server.js` в `sessions.js` (`setClientCloser`) — дополнительная косвенность и риск забыть инициализацию в юнит-тестах. Копирование логики закрытия в `sessions.js` запрещено: это привело бы к расхождению с `mailSync.js`.

## 4. Токен `X-Session-Id`: генерация, хеш и передача

**[Требуется, R4, ADR-0003]**

1. **Генерация:** `crypto.randomBytes(32).toString('base64url')` → 43 символа, **256 бит** криптографической энтропии. Никаких UUID и `Date`-зависимых генераторов.
2. **Хеширование:** `sessionHash = crypto.createHash('sha256').update(token, 'utf8').digest('hex')`. Ключ `Map` = `sessionHash`. Сырой токен не хранится ни в `Session`, ни в логах, ни на диске; в `/api/connect` он возвращается клиенту один раз.
3. **Приём:** заголовок `X-Session-Id` (первое значение, если массив); проверка формата `^[A-Za-z0-9_-]{43}$` до хеширования для быстрого отсева мусора; при несовпадении — тот же `401 SESSION_EXPIRED`. Заголовок не принимается из URL, query, тела, cookie.
4. **Хранение на клиенте:** только React `useState` (`client/src/App.jsx`); запрещены `localStorage`, `sessionStorage`, cookie, URL.
5. **Передача:** только HTTPS; `Referrer-Policy: no-referrer`, `Cache-Control: no-store` для `/api/*`, CSP; CORS на один `CLIENT_ORIGIN` без `*` и без `Access-Control-Allow-Credentials`, с `Access-Control-Expose-Headers: Retry-After`.
6. **Перебор:** CSPRNG 256 бит + счётчик невалидных токенов на IP (§7) + одинаковый `401` на «неизвестный» и «истёкший».

## 5. Жизненный цикл, TTL и очистка

### 5.1. TTL 30 минут и политика активности

**R3:** TTL = 30 минут бездействия (`SESSION_TTL_MS = 30 * 60 * 1000`), абсолютного TTL нет. «Бездействие» = отсутствие действий из закрытого перечня (C5), а не отсутствие HTTP-запросов.

**Продлевают TTL (только после успешной проверки сессии и rate limit):**

| Действие | Запрос | Условие продления |
|---|---|---|
| Успешное подключение | `POST /api/connect` | Устанавливает начальное `lastActivityAt` |
| Явное открытие чата и чтение переписки | `GET /api/chats/:id/messages` и/или `POST /api/chats/:id/read` по клику пользователя | `X-User-Initiated: 1` |
| Ручное «Обновить» / «Повторить» | `GET /api/chats`, `GET /api/chats/:id/messages` | `X-User-Initiated: 1` |
| Явная отправка (B4) | `POST /api/chats/:id/messages` по нажатию «Отправить» | Без показателя автоматического запроса; технические повторы не продлевают |

**Не продлевают TTL:** автоматический polling (`setInterval`, 7 с) `GET /api/chats` и `GET /api/chats/:id/messages`; `GET /api/status`; `GET /api/health`; `POST /api/disconnect`; автоматическое открытие чата и технический/фоновый вызов `POST /api/chats/:id/read` без `X-User-Initiated: 1`; фоновые синхронизации и технические повторы.

**C1:** `X-User-Initiated` — вспомогательный сигнал клиента для учёта активности, **не** доказательство действия и **не** механизм авторизации/безопасности. Сервер не верифицирует наличие человека; при отсутствии абсолютного TTL владелец валидного токена технически может удерживать сессию. Это осознанное ограничение MVP.

**Порядок обработки:** `attachSession` проверяет TTL **без** обновления `lastActivityAt` → `rateLimit` → `requireSession` → `touchActivity` (только для разрешённых маршрутов/заголовка) → бизнес-обработчик. Запрос с истёкшей сессией получает `401`, даже если он помечен `X-User-Initiated: 1`; запрос, отклонённый `429`/`400`, TTL не продлевает.

### 5.2. Фоновая очистка (принудительное завершение по TTL)

**[Требуется, ADR-0002]** Таймер `setInterval(CLEANUP_INTERVAL_MS)` (предварительно 60 с, `unref()`, защита от перекрытия `cleanupInFlight`):

1. Для каждой записи в `sessions`: если `now - lastActivityAt > SESSION_TTL_MS`, вызвать `closeSession(hash)` (§3.5):
   - для всех слотов `imapClients` (`inbox`, `sent`, `mark`) — `closeSessionImapClients()` / `closeImapClient()` (`logout()` с таймаутом 2 с, затем `close()`), с перехватом ошибок;
   - очистить `session.imapClients = {}`, `session.mailCache.messages = []`, `.chats = []`, `.warnings = []`, `.bodyCache.clear()`, обнулить `.syncInFlight`;
   - **удалить ссылку на строку пароля из объекта сессии** (`session.credentials.appPassword = ''` или `delete session.credentials.appPassword`) и удалить запись из `Map`. Это освобождает ссылку из структуры сессии и позволяет сборщику мусора удалить строку, но **не гарантирует физическое стирание секрета из памяти JavaScript**: строки в JS неизменяемы, их копии могут оставаться в стеке, буферах, закрываемых клиентах IMAP/SMTP и у сборщика мусора. Гарантированный zeroization в рамках MVP не утверждается;
   - **не** логировать факт удаления с адресом, токеном или хешем.
2. Ленивый путь в `attachSession`: при обнаружении TTL-истечения запускает `closeSession(hash)` без блокировки ответа (с `.catch()`), затем `requireSession` отдаёт `401`.
3. В том же таймере — удаление просроченных корзин rate limiting и счётчиков in-flight (§7), чтобы `Map` не росли бесконечно.
4. Очистка работает **даже без входящих запросов** (закрытая вкладка): IMAP-сокеты закрываются через `TTL + интервал cleanup`.

### 5.3. Корректное завершение через `disconnect`

**[Факт]** маршрут уже идемпотентен (`200`); **[Требуется]** приведение к целевой политике:

- `POST /api/disconnect` с валидным `X-Session-Id`: `attachSession` (без продления TTL) → `await closeSession(sessionHash)` (закрытие всех IMAP-клиентов, очистка `mailCache`/`bodyCache`, удаление ссылки на `credentials.appPassword` **без гарантии физического стирания из памяти JS**, удаление из `Map`) → `{ ok: true }`.
- Отсутствующий/невалидный/истёкший токен: `{ ok: true }` без раскрытия существования сессии и без засчитывания в счётчик перебора токенов; счётчик общего IP-потолка применяется.
- Повторный `disconnect` с тем же токеном: `{ ok: true }`; последующие защищённые запросы: `401 SESSION_EXPIRED`.
- Устаревший комментарий `server.js:401` удаляется при реализации.

### 5.4. Ограничение активных сессий

**[Требуется, R2, ADR-0002]** `MAX_ACTIVE_SESSIONS = 10` (предварительная цель нагрузочного теста, не подтверждённая производительность):

- Ранняя проверка до `testConnections`: если `sessions.size >= MAX_ACTIVE_SESSIONS`, вернуть `429 SESSION_LIMIT_REACHED` с `Retry-After` (предварительно 60 с или время до ближайшего cleanup), не тратя IMAP/SMTP-подключения.
- **Атомарное резервирование:** после успешной проверки IMAP+SMTP и **до** `sessions.set()` повторно синхронно проверить `sessions.size < MAX_ACTIVE_SESSIONS` (в Node.js между проверкой и `set` нет `await`, поэтому гонки параллельных `/api/connect` невозможны); при превышении — закрыть тестовые соединения и вернуть ту же `429`.
- Существующие сессии не затрагиваются; после `disconnect`/TTL освобождается место для нового подключения.
- Повторное подключение того же email создаёт новую сессию и **не** инвалидирует предыдущую (R5), пока не достигнут общий лимит.

## 6. Изоляция сессий и защита от доступа к чужим данным

**[Факт]** per-session `Map`, `imapClients`, `mailCache` уже подтверждены; **[Требуется]** формальная гарантия ([`ADR-0001`](adr/0001-multi-user-isolation.md), F10):

1. Все обработчики читают данные **исключительно** из `req.session`; параметры `email`, `chatId`, `uid`, `mailbox`, `limit`, `before` не могут выбрать другую сессию и применяются только внутри кэша текущей сессии.
2. Никаких общих между сессиями кэшей, IMAP-пулов, SMTP-транспортов и ключей идемпотентности; единственная общая структура — `sessions` Map с хеш-ключами и rate-limit корзины, не содержащие писем.
3. Две сессии одного email не делят состояние: `disconnect`/TTL одной не влияет на другую; выставление `\Seen` в одной не меняет кэш другой.
4. Чужой/неизвестный токен → одинаковый `401 SESSION_EXPIRED` без указания, существовала ли сессия; попытка передать чужой `email` в `/api/chats/:id/messages` или `/api/chats/:id/read` — это обращение к чату **внутри текущей сессии**, а не переключение сессии.
5. Проверяется кросс-сессионными тестами (§14, T10–T12).

## 7. Rate limiting и доверенная настройка `trust proxy`

### 7.1. Предварительные лимиты (R9, [`ADR-0007`](adr/0007-rate-limiting.md))

| Ограничение | Ключ | Значение | Где проверяется |
|---|---|---|---|
| `POST /api/connect` | `ip` | 30 / 10 мин | До валидации тела |
| `POST /api/connect` | `connect:${sha256(normalizeEmail(email))}:${ip}` | 5 / 10 мин | После базовой проверки email |
| Одновременные `connect` | `inflight:${ip}` | ≤ 3 | До `testConnections`; `finally` уменьшает счётчик |
| Невалидный `X-Session-Id` | `invalid-session:${ip}` | 60 / 1 мин | В `requireSession` (истёкшие считаются отдельно от неизвестных внутренне) |
| Общий API | `api-session:${sessionHash}` | 60 / 1 мин | Для валидной сессии (polling ≈ 17/мин + запас) |
| Общий API (потолок) | `api-ip:${ip}` | 600 / 1 мин | Для всех `/api/*` (10 сессий за NAT ≈ 170/мин + запас) |
| Отправка (B4) | `api-session:${sessionHash}` | 20 / 1 мин; 60 / 10 мин | При внедрении B4 |
| Отправка (B4) | `send:${sha256(normalizeEmail(email))}:${ip}` | 40 / 10 мин | При внедрении B4 |
| Активные сессии | процесс | 10 | `connect` (§5.4) |

Все значения **предварительные**, корректируются после нагрузочного теста (B8, открытый вопрос §13 ТЗ).

### 7.2. Алгоритм и ключи

- In-memory корзины с фиксированным/скользящим окном в `Map` одного процесса, без новых зависимостей; просроченные корзины удаляются таймером cleanup (§5.2).
- Порядок middleware: `securityHeaders` → `cors` + `originGuard` → `express.json` → `attachSession` (без продления TTL) → общий IP-потолок → счётчик невалидных сессий (для защищённых маршрутов) / лимиты `connect` → `requireSession` (`401`) → `touchActivity` → обработчик.
- `429` всегда содержит `Retry-After` (секунды) и **не** раскрывает IP, email, хеш сессии или внутренние счётчики. При работе frontend и backend на **разных origin** `Retry-After` дополнительно раскрывается через `Access-Control-Expose-Headers: Retry-After` (§8.2), иначе браузер скрывает этот не-safelisted заголовок от `fetch`.
- **[Факт]** `normalizeEmail` в `server.js:53-55` уже делает `trim().toLowerCase()`, но используется для валидации/авторизации; **[Требуется]** отдельная функция только для account-level ключей rate limiting (C2): `trim()` (ведущие/ведомые пробелы и табуляции) → нижний регистр **всей строки** (локальная часть + домен); **точки и `+tag` не удаляются и не изменяются**; не выполняются punycode, алиасы, Unicode-нормализация и изменение внутренних значимых символов. Принятое допущение о регистре локальной части (RFC 5321 → регистрозависима, но основные провайдеры регистронезависимы) зафиксировано в `00-tor.md` §9 и `ADR-0007`; на аутентификацию и идентификацию чата не распространяется.

### 7.3. `trust proxy` (C3)

- `TRUST_PROXY_HOPS` — неотрицательное целое, по умолчанию `0`. При `0` `app.set('trust proxy', false)` (или не задаётся); при `1` — `app.set('trust proxy', 1)` для одного известного reverse proxy.
- **Запрещены** `app.set('trust proxy', true)` и доверие произвольному `X-Forwarded-For` от клиента.
- При `TRUST_PROXY_HOPS=0` заголовок `X-Forwarded-For` игнорируется: подмена не влияет на лимиты, все запросы считаются с `req.socket.remoteAddress`.
- В публичной среде (B1) при выборе платформы явно фиксируется число доверенных переходов (`ADR-0005`).
- `req.ip` нигде не логируется в открытом виде; при необходимости диагностики — только хеш с процесс-локальным случайным salt, не привязываемый к email/токену.

## 8. TLS и security-заголовки

### 8.1. Строгий TLS verify для почты ([`ADR-0004`](adr/0004-tls-and-logging.md))

| Файл | **[Требуется]** |
|---|---|
| `server/src/mailCheck.js:76` | Убрать `rejectUnauthorized: false`; задать `tls: { servername: smtp.host, minVersion: 'TLSv1.2', rejectUnauthorized: true }` для SSL и STARTTLS (`requireTLS: true`) |
| `server/src/mailSync.js:636, 638` | Заменить `rejectUnauthorized: false` на `true`, сохранить `minVersion: 'TLSv1.2'` |
| `server/server.js` валидация | Режим `secure: 'NONE'` (plaintext) в публичной среде отклонять `400 VALIDATION_ERROR` («Нешифрованное подключение не поддерживается»); локальные фикстуры — только при явном `ALLOW_INSECURE_MAIL_DEV=1` и `NODE_ENV !== 'production'`. Публичный bypass запрещён |
| `server/src/errors.js` | Уже есть `400 TLS_ERROR` / `detail: 'tls_error'` при ошибках сертификата — сохранить; отказ подключения к невалидному сертификату ожидаем |

### 8.2. HTTP-уровень (Express, за HTTPS reverse proxy из B1)

| Заголовок | Значение / условие |
|---|---|
| `Strict-Transport-Security` | `max-age=31536000; includeSubDomains` в публичной среде (`CLIENT_ORIGIN` начинается с `https://`) |
| `Content-Security-Policy` | В публичной среде (документ `client/dist/index.html`): `default-src 'self'; base-uri 'self'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'`. Для раздельных origin добавить backend origin в `connect-src`: `connect-src 'self' <API_ORIGIN>`. В dev (Vite HMR) CSP не применяется к HTML Vite или ослабляется только для dev; в публичной сборке послабления запрещены |
| `Referrer-Policy` | `no-referrer` |
| `Cache-Control` | `no-store` для `/api/*` |
| `X-Content-Type-Options` | `nosniff` |
| `X-Frame-Options` | `DENY` (дополнение к `frame-ancestors`) |
| CORS | `origin: CLIENT_ORIGIN` (без `*`), `methods: ['GET','POST','OPTIONS']`, `allowedHeaders: ['Content-Type', 'X-Session-Id', 'X-User-Initiated']`, `exposedHeaders: ['Retry-After']`, без `credentials`; плюс `originGuard`: при presence `Origin`, отличном от `CLIENT_ORIGIN`, и не-preflight → `403 ORIGIN_NOT_ALLOWED` |

**Обоснование совместимости CSP с реальным интерфейсом и сборкой Vite (без ослабления):**
- **[Факт]** `client/index.html:10` содержит только `<script type="module" src="/src/main.jsx">`, без inline-скриптов и inline-стилей.
- **[Факт]** `client/dist/index.html:7-8` содержит только внешние same-origin ресурсы: `<script type="module" crossorigin src="/assets/index-B_HzkwgZ.js">` и `<link rel="stylesheet" crossorigin href="/assets/index-BSoLUElQ.css">`; в собранном CSS нет `@import`, `@font-face` и `url(...)`; шрифты системные (`client/src/index.css:14, 29`).
- **[Факт]** в `client/src` нет `style=`-атрибутов, `innerHTML`, `dangerouslySetInnerHTML`, внешних `<script>`/`<link>` и внешних URL; text и `bodyText` выводятся как обычный текст React.
- Следовательно, `script-src 'self'`, `style-src 'self'`, `img-src 'self' data:` и `default-src 'self'` не блокируют production-интерфейс и не требуют `'unsafe-inline'` или `'unsafe-eval'`. `connect-src 'self'` покрывает `fetch('/api/*')` в целевой.topology с одним origin (`ADR-0005`); при раздельных origin в `connect-src` явно добавляется `<API_ORIGIN>`.
- **Важно:** CSP — политика **HTML-документа**, а не ответов `/api/*`. Директивы `default-src`, `script-src`, `style-src`, `frame-ancestors`, `form-action` применяются к ответу, который отдал `index.html`. Если в B1 статику раздаёт отдельный хост, CSP с `connect-src 'self' <API_ORIGIN>` должна выставляться на этом хосте; Express при этом выставляет `Cache-Control: no-store`, `Referrer-Policy`, `X-Content-Type-Options`, `X-Frame-Options` на `/api/*` и CORS с `exposedHeaders: ['Retry-After']`. Если будущие правки UI добавят inline-стили или динамические `<style>`, CSP подлежит повторному аудиту до ослабления.

**Новые npm-зависимости (**helmet**, **express-rate-limit**) не вводятся:** все заголовки и in-memory корзины реализуются на встроенных средствах Node/Express, что достаточно для одного процесса MVP. Если позже понадобится распределённый rate limiting, это потребует отдельного ADR (поскольку сессии и так in-memory, масштабирование вне MVP).

## 9. Безопасное логирование

**[Требуется, R6, ADR-0004]**

**Белый список полей:** имя события/маршрута, HTTP-код, код ошибки, длительность, счётчики, размеры в байтах, имя папки, технический `uid`, номер шага/состояние, агрегированные метрики.

**Запрещено без исключений:** пароли, `sessionId` и его хеш, любые токены, содержимое писем и его фрагменты, темы, полные email-адреса пользователей и собеседников, IP в открытом виде (при необходимости — только хеш), stack trace в публичной среде.

**Конкретные точки для очистки в B2:**

| Файл / строки | Действие |
|---|---|
| `server/src/mailSync.js:833-842` | Убрать `from`, `to`, `subject` из `[mailSync] skipped message`; оставить `mailbox`, `uid`, `reason` |
| `mailSync.js:851-858` | Убрать `from`, `to` из `[mailSync] normalized samples` (или удалить лог) |
| `mailSync.js:923-930` | Убрать `sample: m.bodyText.slice(0, 80)`; оставить `mailbox`, `uid`, `rawBytes`, `textBytes`, `truncated` |
| `mailSync.js:1198-1205` | Убрать `email: session.email` из `[mailSync] sync summary` |
| `mailSync.js:650-652`, `:702`, `:896`, `:909`, `:1285` | Аудит сообщений об ошибках: только `code`/`name`/счётчики, без `err.message` с адресами |
| `server/server.js:259-267` | Убрать `email: req.session.email` из `[chats] sync result` |
| `server/server.js:377-382` | Убрать `chatId` из `[chats] mark read`; оставить `unreadCount`, `serverMarked`, `warningsCount` |
| `server.js:223-239`, `:277`, `:290`, `:422`, `:423-424`, `:15-23` | Не помещать сырой `err.message`/`err.details`/`err.stack` в `details.reason` и ответы API; в логи — только `code`/`name`/`status`, stack только в непубличном dev-режиме |
| `server/src/mailCheck.js:125-134` | Убрать `host`, `err.response`, `err.message`; оставить `name`/`code`/`responseCode`/`reason` после аудита на адреса |

**Аудит ответов:** единый формат `{ ok:false, error:{ code, message, details? } }`; `details` проходит тот же белый список, что и логи. Для `401`/`429` `details` не содержит ничего, кроме безопасно форматируемых полей.

## 10. Обработка ошибок `401`, `403`, `429` и истечения сессии

| Ситуация | HTTP | `error.code` | Заголовки | Поведение сервера | Поведение frontend |
|---|---|---|---|---|---|
| Отсутствует / невалиден / неизвестен / истёк `X-Session-Id` на защищённом маршруте | `401` | `SESSION_EXPIRED` | `Cache-Control: no-store` | Одинаковый ответ «Сессия истекла или не найдена. Подключитесь снова.»; при истечении — `closeSession` с закрытием IMAP; не раскрывать существование сессии; учесть в `invalid-session` лимите | Прекратить polling, показать баннер «Сессия истекла (30 минут бездействия) или сервер перезапустился. Подключитесь снова.» и форму подключения, не очищая данные молча |
| `Origin` не совпадает с `CLIENT_ORIGIN` (не preflight) | `403` | `ORIGIN_NOT_ALLOWED` | `Cache-Control: no-store` | Отклонить до бизнес-логики; без раскрытия origin/адреса в теле | Показать понятное сообщение, данные не очищать |
| Провайдер отклонил вход/доступ (`classifyMailError`, `/api/connect`) | `403` | `PROVIDER_BLOCKED` | — | Сохранить существующий код; `details.imap`/`details.smtp` без секретов; сессия не создаётся | Показать статусы IMAP/SMTP на форме подключения (как сейчас) |
| Достигнут лимит 10 активных сессий | `429` | `SESSION_LIMIT_REACHED` | `Retry-After` + `Access-Control-Expose-Headers: Retry-After` | Не создавать сессию, не инвалидировать существующие | Показать «Достигнут лимит одновременных сессий. Повторите позже или завершите другую сессию.» |
| Превышен любой лимит `connect` / невалидных сессий / общий API / отправки | `429` | `RATE_LIMITED` (или уточняющий `CONNECT_RATE_LIMITED`, `TOO_MANY_INVALID_SESSIONS`, `SEND_RATE_LIMITED`) | `Retry-After` + `Access-Control-Expose-Headers: Retry-After` | Не выполнять действие; не логировать IP/email | Показать сообщение с предложением повторить позже; для polling — не очищать последние данные, `401` не возникает |
| `401 AUTH_FAILED` от `/api/connect` | `401` | `AUTH_FAILED` | — | Код относится к почтовому провайдеру, **не** к сессии приложения; `details.imap`/`details.smtp` | Обрабатываться формой подключения как ошибка проверки IMAP/SMTP, **не** как истечение сессии |

**Важно:** `401` на защищённых маршрутах и `401 AUTH_FAILED` на `/api/connect` различаются по маршруту и коду; клиентский обработчик истечения срабатывает **только** на `SESSION_EXPIRED` защищённых маршрутов.

## 11. Изменения frontend для обработки истечения сессии

| Файл | **[Требуется]** в B2 |
|---|---|
| `client/src/api/client.js` | Добавить опцию `userInitiated` → заголовок `X-User-Initiated: 1`; выделить `ApiError` с `status === 401 && code === 'SESSION_EXPIRED'` как сигнал истечения; при `429` читать `response.headers.get('Retry-After')` (доступно при разных origin благодаря `Access-Control-Expose-Headers`) и сохранять в `ApiError.retryAfter`; сохранить `X-Session-Id` только из аргумента (из React-памяти) |
| `client/src/App.jsx` | Добавить состояние `sessionNotice` и обработчик `onSessionExpired`: по сигналу от `apiRequest`/компонента установить понятное уведомление и `setSession(null)` → `ConnectForm` с баннером; уведомление показывается **до/вместе с** формой, без молчаливого перехода на пустой экран (R7, ADR-0002) |
| `client/src/components/ChatsPlaceholder.jsx` | При `SESSION_EXPIRED` в `loadChats`/`loadMessages`/`handleSelectChat`: остановить `setInterval` polling, вызвать `onSessionExpired()`, не перезаписывать загруженные `chats`/`messages` пустыми значениями; при `429` показать inline-уведомление с учётом `retryAfter` без очистки данных; выставлять `X-User-Initiated: 1` только для ручного «Обновить»/«Повторить» и явного открытия чата/чтения, **никогда** для polling и технического `read` |
| `client/src/components/ConnectForm.jsx` | Принять `notice` и отобразить баннер истечения; добавить понятный текст для `429`/`SESSION_LIMIT_REACHED` (в остальном доработка формы — B5) |

Токен не записывается в DOM-хранилище; `X-User-Initiated` не используется клиентом для авторизации и не считается доказательством действия (C1).

## 12. Зависимости

**Новые npm-зависимости не добавляются.** Rate limiting, `trust proxy`, security-заголовки, sanitization логов и очистка сессий реализуются на встроенных модулях Node.js (`crypto`, `setInterval`) и middleware Express. Общий модуль `server/src/imapClientLifecycle.js` — локальный файл проекта, не внешняя зависимость. Тесты — на встроенном `node:test` + `node:assert/strict` (Node LTS 20+) с локальными TCP/TLS-фикстурами. Если в будущем потребуется внешний типовой пакет, это оформляется отдельным обоснованием и согласованием.

## 13. Критерии приёмки B2

1. `X-Session-Id` генерируется через `crypto.randomBytes(32)` (256 бит, base64url, 43 символа); в `Map` ключ = `SHA-256(токен)`, сырой токен отсутствует в `Session`, логах, URL, DOM-хранилище.
2. Polling 7 с, `GET /api/status`, `GET /api/health`, технический `POST /api/chats/:id/read` **не** продлевают TTL; сессия отдаёт `401 SESSION_EXPIRED` через 30 мин после последнего действия пользователя.
3. Явное открытие чата/чтение переписки с `X-User-Initiated: 1`, ручное «Обновить»/«Повторить» и явная отправка продлевают TTL на 30 мин от момента действия.
4. При истечении TTL **без входящих запросов** фоновый cleanup (≤ 60 с после TTL) вызывает `closeSession`, закрывает все IMAP-клиенты (`inbox`, `sent`, `mark`) через общий `closeImapClient`, очищает `mailCache`/`bodyCache`, удаляет ссылку на пароль из объекта сессии (без утверждения о физическом стирании из памяти JS) и удаляет сессию из `Map`.
5. `POST /api/disconnect` идемпотентен (`200` при любом исходе), дожидается закрытия IMAP-клиентов, очищает кэш; повторный запрос со старым токеном → `401 SESSION_EXPIRED`.
6. При 10 активных сессиях 11-я получает `429 SESSION_LIMIT_REACHED` с `Retry-After` и не создаёт сессию; после `disconnect`/TTL подключение снова возможно; параллельные `/api/connect` не обходят лимит.
7. Повторное подключение того же email создаёт новую сессию и не инвалидирует предыдущую (R5).
8. Данные и креды сессии A недоступны сессии B, включая две сессии одного адреса; попытка передать чужой `email`/`chatId` не переключает сессию; на неизвестном и истёкшем токене ответы `401` побайтово одинаковы.
9. Исходящие IMAP/SMTP требуют валидного TLS-сертификата (`rejectUnauthorized: true`, TLS 1.2+); `secure: 'NONE'` в публичной среде отклоняется; подключение к серверу с самоподписанным сертификатом завершается `400 TLS_ERROR`.
10. В публичной конфигурации выставлены HSTS, CSP, `Referrer-Policy: no-referrer`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Cache-Control: no-store` для `/api/*`; CORS ограничен `CLIENT_ORIGIN` без `*` и `credentials`, содержит `Access-Control-Allow-Headers: ..., X-User-Initiated` и `Access-Control-Expose-Headers: Retry-After`; запрос с чужим `Origin` → `403 ORIGIN_NOT_ALLOWED`; CSP не блокирует production-сборку `client/dist` без `'unsafe-inline'`/`'unsafe-eval'`.
11. `TRUST_PROXY_HOPS=0` игнорирует подмену `X-Forwarded-For`; при `TRUST_PROXY_HOPS=1` IP берётся из доверенного прокси; `app.set('trust proxy', true)` отсутствует.
12. Все preliminary-лимиты §7 работают раздельно; 10 сессий за одним NAT (polling + действия) не получают ложных `429`; ответы `429` содержат `Retry-After`, читаемый клиентом при разных origin, и не раскрывают IP/email/сессию.
13. Статический аудит всех `console.*`, `process.*` и ответов API: отсутствуют пароли, токены, хеши токенов, фрагменты тел, темы, полные адреса, IP и stack trace.
14. При `401 SESSION_EXPIRED` frontend прекращает polling, показывает понятное уведомление и форму повторного подключения; данные не очищаются молча; при `429` показывается понятное сообщение.
15. Функциональность B1/B3/B4/B5 не затронута регрессионно: `/api/health`, `/api/connect`, `/api/status`, `/api/chats`, `/api/chats/:id/messages`, `/api/chats/:id/read`, `/api/disconnect` сохраняют контракты ответов; `docs/01–05` не удалены и не переписаны.

## 14. Тестовые сценарии

**Инфраструктура тестов (без новых зависимостей):** `node:test` + `node:assert/strict`; инъекция часов `now()` в модуле сессий для проверки 30 мин без реального ожидания; локальные in-process фикстуры IMAP/SMTP на `net`/`tls` с самоподписанным сертификатом для проверки TLS verify; запуск Express на `server.listen(0)` и запросы через `fetch`; для клиента — тест `client/src/api/client.js` с подменой `globalThis.fetch`.

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| T1 | Два последовательных `/api/connect` (разные аккаунты) | Два разных токена по 43 символа base64url; в `Map` два ключа-хеша; сырых токенов в `Session` нет |
| T2 | Проверка энтропии/формата, дамп `sessions` | Длина 256 бит, `SHA-256(token)` совпадает с ключом, сырой токен отсутствует |
| T3 | Подключение, затем 30 мин polling 7 с + `/api/status` без действий | На 31-й мин polling → `401 SESSION_EXPIRED`; `lastActivityAt` не менялся |
| T4 | Явное открытие чата (`X-User-Initiated: 1`) на 29-й мин, затем polling | TTL сдвинут на +30 мин; polling после этого не сдвигает TTL |
| T5 | Ручное «Обновить» / «Повторить» с заголовком; технический `read` без заголовка | Первые продлевают TTL, последний — нет |
| T6 | Истечение TTL при закрытой вкладке (без запросов), итерация cleanup | `closeSession` вызывает общий `closeImapClient` для всех слотов; сокеты закрыты (`logout`/`close`), `mailCache`/`bodyCache` очищены, запись удалена из `Map`, ссылка на пароль удалена из объекта сессии |
| T7 | `POST /api/disconnect`, затем повторный `disconnect` и защищённый запрос | Оба `disconnect` → `{ok:true}`; клиенты закрыты до ответа; защищённый запрос → `401 SESSION_EXPIRED` |
| T8 | 10 активных сессий → 11-й `/api/connect`; затем `disconnect` одной → подключение | `429 SESSION_LIMIT_REACHED` + `Retry-After`; после освобождения места — `200` |
| T9 | 12 параллельных `/api/connect` при свободных 10 местах | Создано не более 10 сессий, остальные `429`, гонки нет |
| **T10** | **Две независимые сессии двух разных аккаунтов A и B одновременно** | A видит только чаты/сообщения A, B — только B; запрос с токеном A к `chatId` из B не возвращает данные B; `imapClients`/кэши/креды раздельны |
| **T11** | **Две независимые сессии одного и того же email** | Обе работают одновременно (R5); `disconnect`/TTL одной не затрагивает другую; состояние `\Seen` и кэши не смешиваются |
| T12 | Неизвестный токен, истёкший токен, отсутствующий заголовок | Побайтово одинаковый `401 SESSION_EXPIRED`; ни один не раскрывает существование сессии |
| T13 | Перебор невалидных токенов > 60/1 мин с одного IP | `429 TOO_MANY_INVALID_SESSIONS` (или `RATE_LIMITED`) + `Retry-After`; в теле нет IP/токена |
| T14 | 10 сессий за одним NAT-IP с polling 7 с + ручные действия + подключения | Нет ложных `429`; потолок 600/1 мин не достигнут; account-level лимит не блокирует разные аккаунты |
| T15 | `/api/connect` > 30/10 мин IP; > 5/10 мин для `email+IP`; 4-й одновременный in-flight | `429` с `Retry-After`; email с регистром/пробелами (`" User+tag@Example.COM "`) попадает в ту же account-корзину, точки и `+tag` **не** удаляются |
| T16 | При `TRUST_PROXY_HOPS=0` отправка `X-Forwarded-For: <другой IP>`; при `=1` — через прокси | При `0` подмена не меняет ключ лимита; при `1` ключ берётся из первого доверенного перехода |
| T17 | IMAP/SMTP-фикстура с самоподписанным сертификатом; `secure: 'NONE'` в публичном режиме | Отказ `400 TLS_ERROR` / `400 VALIDATION_ERROR`; сессия не создаётся |
| T18 | Чужой `Origin` на `/api/connect` и `/api/chats`; проверка заголовков безопасности и CORS | `403 ORIGIN_NOT_ALLOWED`; присутствуют HSTS (публичный режим), CSP, `Referrer-Policy`, `nosniff`, `DENY`, `Cache-Control: no-store`; `Access-Control-Expose-Headers: Retry-After`; кросс-origin `fetch` читает `Retry-After` из `429`; production `client/dist` загружается без CSP-ошибок |
| T19 | Аудит логов и ответов на всех маршрутах (включая IMAP-ошибки с адресами/темами) | В логах/ответах нет паролей, токенов, хешей, тел, тем, полных адресов, IP, stack |
| T20 | Клиентский тест: `apiRequest` получает `401 SESSION_EXPIRED`, затем `429` с `Retry-After` | Вызывается `onSessionExpired`, polling остановлен, баннер показан; при `429` данные не очищаются, `retryAfter` доступен и отображается сообщение повтора |

## 15. Открытые вопросы (не блокируют реализацию B2)

- Подтверждение интервала cleanup 60 с и лимита 10 сессий по результатам нагрузочного теста (B8).
- Точные тексты уведомлений `401`/`429` и нужен ли клиентский таймер предупреждения до истечения TTL (§13 ТЗ).
- Выбор платформы, точное число `TRUST_PROXY_HOPS` и схема раздачи статики (один origin или раздельные) (B1/`ADR-0005`).

---

## Краткий план реализации B2 (по небольшим проверяемым задачам)

| Задача | Содержание | Проверка |
|---|---|---|
| **B2.1** | Вынести `closeImapClient` в `server/src/imapClientLifecycle.js` (+ `closeSessionImapClients`), подключить в `mailSync.js` и `sessions.js` | T6, T7; отсутствие дублирования логики закрытия |
| **B2.2** | `sessions.js`: CSPRNG 256 бит, `Map<sha256(token), Session>`, инъекция `now()`, `sessionHash` вместо сырого `sessionId`, `async closeSession(hash)` с освобождением ссылки на пароль (без утверждения о физическом стирании), `touchActivity`, `attachSession` без продления TTL | T1, T2, T3–T5, T6 |
| **B2.3** | Cleanup: `setInterval(CLEANUP_INTERVAL_MS)` с `unref()` и защитой от перекрытия; закрытие всех IMAP-клиентов, очистка `mailCache`/`bodyCache`, удаление просроченных корзин rate limit; ленивый cleanup в `attachSession` | T6 |
| **B2.4** | `server.js`: `MAX_ACTIVE_SESSIONS` с ранней проверкой и атомарным резервированием; `disconnect` с `await closeSession`; классификация маршрутов и `X-User-Initiated` (C1/C5) | T4, T5, T7–T9 |
| **B2.5** | `trust proxy` (`TRUST_PROXY_HOPS`), `originGuard` (403), security-заголовки и CSP документа, CORS с `X-User-Initiated` и `exposedHeaders: ['Retry-After']` | T16, T18 |
| **B2.6** | In-memory rate limiting без новых зависимостей: корзины `connect` (IP/emailKey/in-flight), невалидных сессий, общий API (сессия/IP), `429` + `Retry-After`, отдельная нормализация email (C2) | T13–T15 |
| **B2.7** | Строгий TLS verify в `mailCheck.js` и `mailSync.js`, запрет `NONE` в публичном режиме, dev-флаг для фикстур | T17 |
| **B2.8** | Очистка логирования и ответов API по белому списку (указанные строки), безопасный `AppError`/`sendAppError`, единый `401 SESSION_EXPIRED` | T12, T19 |
| **B2.9** | Frontend: `apiRequest` (`X-User-Initiated`, `SESSION_EXPIRED`, чтение `Retry-After`), `App.jsx` (`sessionNotice`, `onSessionExpired`), `ChatsPlaceholder.jsx` (остановка polling, сохранение данных, баннер), `ConnectForm.jsx` (баннер/429) | T20 |
| **B2.10** | Тесты `node:test` + фикстуры (T1–T20), включая два независимых пользователя и две сессии одного email; аудит логов и CSP на production-сборке | Все T1–T20 |
| **B2.11** | Точечная фиксация статусов в `docs/status.md`, `.env.example` (`TRUST_PROXY_HOPS`, `MAX_ACTIVE_SESSIONS`, `CLEANUP_INTERVAL_MS`, `ALLOW_INSECURE_MAIL_DEV`), сверка с `00-tor.md`/ADR без удаления документов | Критерии §13 |


## Реализация B2.9 — frontend 401/429

- Клиент распознаёт `401 SESSION_EXPIRED` по HTTP-статусу и коду, вызывает `onSessionExpired` и переводит приложение на форму повторного подключения с уведомлением.
- Polling прекращается после первого уведомления об истёкшей сессии; повторные параллельные ответы 401 не создают повторных переходов.
- Для 429 читается `Retry-After`, сообщение показывает время ожидания, автоматический polling ставится на паузу на этот срок.
- При сетевой ошибке ранее загруженные данные остаются на экране, периодические попытки восстановления продолжаются.
- Клиентские unit-тесты покрывают 401, 429 и сетевой сбой; приёмочная проверка в браузере и production build остаются обязательными.
