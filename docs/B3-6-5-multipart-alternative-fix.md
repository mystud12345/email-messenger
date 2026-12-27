# B3.6.5 — multipart/alternative rendering fix

## Problem

Some providers produce a `multipart/alternative` message whose `text/plain` part contains formatting artifacts while the HTML alternative contains the intended formatted content. Treating the alternatives as independent content can surface duplicated or raw markup.

## Changes

- Select one representation for `multipart/alternative`; prefer `text/html` and convert it to safe plain text.
- Keep the existing plain-first behavior for `multipart/mixed` and other multipart containers.
- Decode up to three layers of HTML entities before markup sanitization.
- Normalize whitespace before punctuation.
- Bump the MIME parser cache version to 9 so cached previews are rebuilt.
- Add regression tests for HTML alternative selection, single-representation output, and double-escaped markup.

## Validation

Server test suite: run `npm test` in `server`. Live IMAP verification with Yandex is still required; automated fixtures do not prove provider-specific behavior.
