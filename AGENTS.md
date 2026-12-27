# AGENTS.md

## Project purpose

Coursework web messenger using existing email accounts as transport (IMAP receive, SMTP send). The current implementation is a Node.js/Express API plus React/Vite frontend. No C++ backend is used.

## Structure

- `server/server.js` — Express API, session-protected routes, optional production static hosting.
- `server/src/sessions.js` — per-process in-memory sessions, 256-bit tokens, hashed session keys, TTL cleanup.
- `server/src/mailCheck.js` — IMAP and SMTP connection validation; Nodemailer transport policy.
- `server/src/mailSync.js` — INBOX/Sent sync, UID checkpoints, MIME parsing, previews, message cache and read flags.
- `server/src/smtpSend.js` — validated SMTP send, idempotency ledger and SMTP error mapping.
- `server/src/rateLimits.js` — fixed-window API/connect/send limits.
- `client/src/` — React UI, connection form, chats, conversation, composer and API client.
- `docs/00-tor.md` and `docs/00-architecture.md` — requirements and architecture source of truth.
- `docs/status.md` — implementation status and verification caveats.
- `docs/10-send-implementation.md` — SMTP send implementation.
- `docs/11-deployment.md` — production deployment requirements and limitations.

## Local development (Windows PowerShell)

Terminal 1:
```powershell
cd server
npm.cmd ci
npm.cmd test
npm.cmd start
```

Terminal 2:
```powershell
cd client
npm.cmd ci
npm.cmd test
npm.cmd run build
npm.cmd run dev
```

Open `http://localhost:5173`. API listens on `http://localhost:3001`.

## Security and architecture rules

- Mail passwords stay only in the server process memory for the lifetime of a session. Never log or return credentials, message bodies, subjects, or full addresses.
- Never disable TLS certificate validation. Production requires TLS 1.2+ and verified certificates.
- Sessions, caches and idempotency records are in-memory and are lost on process restart.
- Do not scale multiple backend replicas until shared session/idempotency storage is designed and tested.
- Polling must not extend session TTL. Only explicit user actions may touch activity.
- SMTP success means accepted by the sender's SMTP server, not guaranteed delivery to recipient.
- `SMTP_RESULT_UNKNOWN` must not trigger an automatic retry. User checks `Sent` before manual retry.
- Send only plain text in MVP; attachments and rich HTML compose are out of scope.
- Update docs and tests with behavior changes. Separate unit-test evidence from live provider acceptance.
