# B3 — IMAP synchronization

**Status:** implementation prepared in B3.1–B3.6; automated server tests pass in the preparation environment. A live provider smoke test is still required before public release.

## Scope

B3 improves the existing INBOX/Sent read path. It does not implement sending, attachment downloads, a full mailbox archive, or durable checkpoints across server restarts. Session and UID checkpoints remain in memory and are discarded when a session closes or the process restarts.

## B3.1 — bounded read-only fetch

- INBOX and Sent are selected with `getMailboxLock(mailbox, { readOnly: true })`.
- Message identifiers are UIDs, not sequence numbers.
- The first sync is limited to the newest 50 allocated UIDs per mailbox.
- Metadata and a maximum 2048-byte text preview are fetched separately.
- Preview requests use ImapFlow `bodyParts` partial fetches; no full RFC822 body or attachment is requested for the chat list.
- Sent-folder discovery uses `\Sent`, known names, then read-only probes.

## B3.2 — incremental UID checkpoints

Each session keeps independent `inbox` and `sent` checkpoints:

- `uidValidity` — mailbox UID namespace version;
- `mailboxPath` — resolved mailbox identity;
- `highestUid` — last UID allocation observed after a successful sync;
- `syncedAt` — checkpoint timestamp.

A normal sync fetches only `highestUid + 1 : UIDNEXT - 1`. An unchanged mailbox does not issue a new-message metadata fetch. The checkpoint is committed only after the UID reconciliation and metadata operation complete.

If the gap exceeds the configured 50-message window, the sync performs a bounded catch-up of the newest 50 UIDs instead of an unbounded request.

## B3.3 — UIDVALIDITY and mailbox identity

A missing checkpoint, changed `UIDVALIDITY`, changed resolved mailbox path, or checkpoint ahead of `UIDNEXT - 1` invalidates that mailbox's old UID state. The newest bounded window is fetched again. INBOX and Sent checkpoints are independent.

If the server does not expose a valid `UIDVALIDITY`/`UIDNEXT`, synchronization fails closed with a temporary IMAP error; it does not create an unsafe checkpoint.

## B3.4 — deletions and flags

For the newest bounded UID window, the client runs a UID SEARCH and a lightweight UID FETCH of flags. Cached messages whose UIDs were expunged are removed. `\Seen` is refreshed from server flags. Other mailboxes and sessions are not modified. Mark-as-read remains the only read-write mailbox operation.

## B3.5 — bounded preview cache

- Preview cache uses an LRU-like Map policy, refreshed on read and capped at 500 entries per session.
- Only bounded preview text and parser metadata are stored; full message bodies and attachments are not cached by this stage.
- Cache state and checkpoints are cleared on session cleanup.
- Message grouping and Message-ID deduplication are applied after mailbox reconciliation.

## MIME body-part correction (B3.6.1 hotfix)

A live Yandex test exposed a single-part message edge case: IMAP BODYSTRUCTURE may describe a root `text/plain` message as part `1`, while the IMAP body section for a single-part message is `TEXT`. The preview fetch now selects `TEXT` for a root single-part text message and retains numeric section identifiers for text parts nested inside multipart messages. The ImapFlow response map is read case-insensitively (`TEXT`/`text`). `MIME_PARSER_VERSION` is incremented so stale empty previews are rebuilt.

Regression tests cover both root single-part and multipart text messages. This fix does not download the full RFC822 message or attachments.

## B3.6 — automated acceptance checks

Automated tests cover initial bounded fetch, incremental UID ranges, unchanged mailboxes, UIDVALIDITY reset, mailbox-path reset, large-gap catch-up, expunged UID reconciliation, read-only lock options, preview byte limits, single-part `TEXT` section selection, multipart numeric part selection, and cache eviction/recency. The full server suite is run with `node --test`.

### Manual release checks still required

1. Connect a dedicated test mailbox using an app password and valid TLS.
2. Verify the initial sync shows up to 50 recent INBOX and Sent messages.
3. Run `/api/chats` again without new mail; confirm the new-message FETCH range is absent in safe diagnostic counts.
4. Send a new test message to the mailbox; confirm only the new UID is fetched.
5. Delete a message inside the visible UID window; confirm it disappears after sync.
6. Mark a message read from the provider's webmail; confirm the unread count refreshes.
7. Repeat with the provider's Sent folder; verify the detected Sent folder works.

Do not use a personal primary mailbox for destructive test steps. Do not log email addresses, subjects, message bodies, authentication values, or raw provider responses.


## B3.6.6 — decoded-body and HTML alternative normalization

A live Yandex HTML test showed that some IMAP body payloads can contain a readable plain-text rendering followed by an HTML rendering, while the returned body is already a decoded leaf and has no MIME part headers. The previous parser treated the first blank paragraph as a header/body separator, which could discard leading text and leave markup artifacts.

The parser now: 
- separates a body from headers only when recognized MIME headers (`Content-Type`, `Content-Transfer-Encoding`, etc.) are actually present;
- preserves paragraphs in decoded `BODY[TEXT]` payloads without MIME headers;
- converts `<br>` tags with attributes and common block elements into line breaks;
- detects equivalent plain-text and HTML renderings and keeps one normalized rendering instead of duplicating the message;
- increments `MIME_PARSER_VERSION` to 10 so stale body-cache entries are rebuilt.

Regression coverage includes the observed Gmail-style body shape, paragraph preservation, MIME header separation, and HTML tags with attributes. Automated server tests: 72/72. A fresh live Yandex test is still required; do not treat unit fixtures as proof for every provider-specific MIME variant.
