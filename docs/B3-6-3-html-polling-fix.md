# B3.6.3 — HTML and mailbox polling fix

## Scope
- Bump MIME parser cache version to 7 so previews parsed by the previous HTML detector are rebuilt.
- Detect common inline HTML tags even when the IMAP BODYSTRUCTURE hint says `text/plain`.
- Convert detected HTML to readable plain text using the existing conservative `stripHtml` routine.
- Add a forced mailbox refresh option to the client API.
- Poll sequentially (one cycle at a time) and request a fresh mailbox sync every 7 seconds; the open chat is then read from the just-refreshed server cache.
- Keep background polling from sending `X-User-Initiated`, so polling does not extend the session TTL.

## Validation
- Server tests cover inline HTML detection and HTML-to-text conversion.
- Client API test covers `force=1` and verifies that background refresh does not mark user activity.
- Live IMAP behavior still requires confirmation with the user's Yandex mailbox.


## B3.6.4 — escaped HTML fix
- HTML entities are decoded before tag removal and HTML detection, covering providers that expose markup as escaped text/plain (`&lt;b&gt;`).
- Numeric HTML entities are range-checked before Unicode conversion.
- MIME parser cache version increased to 8 so cached bodies are rebuilt.
- Added regression tests for escaped inline tags, escaped paragraphs, and ampersands.
- Live-provider verification is still required.
