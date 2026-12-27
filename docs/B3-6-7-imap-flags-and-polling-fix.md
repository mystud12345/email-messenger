# B3.6.7 — IMAP flags, unread state, and refresh reliability

**Date:** 26.12.2026

## Symptoms

- Unread badges could reappear after opening a chat.
- Newly arrived messages could remain invisible until a manual refresh or reconnect.
- Some HTML email bodies displayed both a readable rendering and raw markup.

## Root cause confirmed in source

ImapFlow exposes message `flags` as a JavaScript `Set<string>`. The previous implementation checked `Array.isArray(flags)` in three places: when parsing a newly fetched message, when collecting flags for the reconciliation window, and when verifying `\Seen`. A `Set` therefore became an empty list, causing incoming messages to be treated as unread even when the IMAP server had marked them as seen.

## Changes

- Added `normalizeImapFlags()` to accept ImapFlow Sets and array-shaped test fixtures.
- Applied flag normalization to newly fetched messages and reconciliation results.
- `markChatRead()` now uses UID STORE and verifies the resulting `\Seen` flags by fetching the message flags again. It updates both the global message cache and the chat's message collection, and returns a warning if the server does not confirm all flags.
- The client keeps the currently open chat's badge cleared, surfaces read-state warnings, and refreshes immediately when the browser tab becomes visible or regains focus.
- Polling cycles are guarded against overlap and continue after rate-limit pauses.
- HTML cleanup now handles styled `<br>` elements and the appended plain-text/HTML duplicate regression fixture. MIME cache version increased to 11.

## Verification

- Server tests: 74/74 passed in the preparation environment.
- Client tests: 9/9 passed.
- JSX syntax parse: passed.
- Production Vite build was not run successfully in this Linux environment because the available copied `node_modules` contains Windows Rollup binaries and lacks the Linux optional package. Run `npm ci` and `npm run build` in the target Windows environment.
- Real Yandex/Gmail IMAP behavior still requires live acceptance testing; unit tests do not prove provider-side flag persistence or delivery latency.
