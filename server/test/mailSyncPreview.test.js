const test = require('node:test');
const assert = require('node:assert/strict');
const { getRecentUidRange, buildSnippetFetchQuery, buildFullBodyFetchQuery, chooseTextNode } = require('../src/mailSync');

test('recent mailbox window is expressed as a UID range, not a sequence range', () => {
  assert.equal(getRecentUidRange(101, 50), '51:100');
  assert.equal(getRecentUidRange(12, 50), '1:11');
  assert.equal(getRecentUidRange(1, 50), null);
  assert.equal(getRecentUidRange(undefined, 50), null);
  assert.equal(getRecentUidRange(10, 0), null);
});

test('preview fetch requests only the first 2048 bytes of the selected MIME part', () => {
  assert.deepEqual(buildSnippetFetchQuery({ part: '1.2' }), {
    bodyParts: [{ key: '1.2', start: 0, maxLength: 2048 }],
  });
  assert.deepEqual(buildSnippetFetchQuery(null), {
    bodyParts: [{ key: 'TEXT', start: 0, maxLength: 2048 }],
  });
});


test('single-part text messages are fetched using the IMAP TEXT section', () => {
  const selected = chooseTextNode({
    type: 'text',
    subtype: 'plain',
    part: '1',
    parameters: { charset: 'UTF-8' },
    encoding: '7bit',
  });

  assert.equal(selected.part, 'TEXT');
  assert.equal(selected.mime, 'text/plain');
  assert.equal(selected.charset, 'UTF-8');
});

test('multipart text leaf keeps its numeric MIME part section', () => {
  const selected = chooseTextNode({
    type: 'multipart',
    subtype: 'alternative',
    childNodes: [
      {
        type: 'text',
        subtype: 'plain',
        part: '1',
        parameters: { charset: 'UTF-8' },
      },
      {
        type: 'text',
        subtype: 'html',
        part: '2',
        parameters: { charset: 'UTF-8' },
      },
    ],
  });

  assert.equal(selected.part, '2');
  assert.equal(selected.mime, 'text/html');
});


const { decodeUnexpectedBase64Text } = require('../src/mailSync');

test('recovers Base64 UTF-8 text left by incomplete IMAP MIME metadata', () => {
  const encoded = Buffer.from('Привет! Проверка русского текста.', 'utf8').toString('base64');
  assert.equal(decodeUnexpectedBase64Text(encoded), 'Привет! Проверка русского текста.');
});

test('recovers separately encoded paragraphs without joining their Base64 blocks', () => {
  const first = Buffer.from('Первая строка', 'utf8').toString('base64');
  const second = Buffer.from('Вторая строка', 'utf8').toString('base64');
  assert.equal(decodeUnexpectedBase64Text(`${first}\n\n${second}`), 'Первая строка\n\nВторая строка');
});

test('does not alter ordinary prose or short Base64-like strings', () => {
  assert.equal(decodeUnexpectedBase64Text('Hello 123'), 'Hello 123');
  assert.equal(decodeUnexpectedBase64Text('YWJjZA=='), 'YWJjZA==');
});


const { looksLikeHtml, stripHtml, mimeTextFromBuffer } = require('../src/mailSync');

test('detects inline formatting tags even when provider labels the body as text/plain', () => {
  assert.equal(looksLikeHtml('text/plain', 'Привет! <b>HTML-проверка.</b>'), true);
  assert.equal(looksLikeHtml('text/plain', 'Hello <strong>world</strong>'), true);
  assert.equal(looksLikeHtml('text/plain', 'Обычный текст без тегов'), false);
});

test('converts common HTML formatting to readable plain text', () => {
  const html = '<div>Привет! Это <b>HTML-проверка.</b></div><p>Вторая строка</p>';
  assert.equal(stripHtml(html).replace(/\s+/g, ' ').trim(), 'Привет! Это HTML-проверка. Вторая строка');
});


test('detects HTML markup escaped as entities by the mail provider', () => {
  assert.equal(looksLikeHtml('text/plain', 'Привет! Это &lt;b&gt;HTML-проверка.&lt;/b&gt;'), true);
});

test('removes HTML tags after decoding escaped markup entities', () => {
  const escapedHtml = 'Привет! Это &lt;b&gt;HTML-проверка.&lt;/b&gt;';
  assert.equal(stripHtml(escapedHtml).replace(/\s+/g, ' ').trim(), 'Привет! Это HTML-проверка.');
});

test('decodes HTML entities without leaving escaped tags or corrupting ampersands', () => {
  const html = '&lt;p&gt;A &amp; B&lt;/p&gt;';
  assert.equal(stripHtml(html).replace(/\s+/g, ' ').trim(), 'A & B');
});


test('MIME pipeline converts escaped HTML markup to plain text', () => {
  const raw = Buffer.from('Привет! Это &lt;b&gt;HTML-проверка.&lt;/b&gt;', 'utf8');
  const result = mimeTextFromBuffer(raw, { mime: 'text/plain', charset: 'utf-8' });
  assert.equal(result.isHtml, true);
  assert.equal(result.text, 'Привет! Это HTML-проверка.');
});


test('decodes double-escaped HTML markup before sanitizing it', () => {
  const doublyEscaped = 'Привет! &amp;lt;b&amp;gt;проверка&amp;lt;/b&amp;gt;';
  assert.equal(stripHtml(doublyEscaped).replace(/\s+/g, ' ').trim(), 'Привет! проверка');
});

test('multipart/alternative selects the HTML representation instead of combining alternatives', () => {
  const { chooseTextNode } = require('../src/mailSync');
  const structure = {
    type: 'multipart',
    subtype: 'alternative',
    childNodes: [
      { type: 'text', subtype: 'plain', part: '1', encoding: '7bit', parameters: { charset: 'utf-8' } },
      { type: 'text', subtype: 'html', part: '2', encoding: 'quoted-printable', parameters: { charset: 'utf-8' } },
    ],
  };
  const selected = chooseTextNode(structure);
  assert.equal(selected.part, '2');
  assert.equal(selected.isHtml, true);
});

test('multipart/alternative MIME parser returns one readable representation only', () => {
  const boundary = 'alt-boundary';
  const raw = [
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 7bit',
    '',
    'Привет! Это *проверка*.',
    `--${boundary}`,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: 7bit',
    '',
    '<html><body><p>Привет! Это <b>проверка</b>.</p><p>Вторая строка.</p></body></html>',
    `--${boundary}--`,
    '',
  ].join('\r\n');
  const result = mimeTextFromBuffer(Buffer.from(raw, 'utf8'));
  assert.equal(result.text.replace(/\s+/g, ' ').trim(), 'Привет! Это проверка. Вторая строка.');
  assert.equal(result.text.includes('<b>'), false);
  assert.equal(result.text.includes('*проверка*'), false);
});


test('full body fetch uses the selected MIME section with a bounded encoded-byte allowance', () => {
  assert.deepEqual(buildFullBodyFetchQuery({ part: '2.1' }), {
    bodyParts: [{ key: '2.1', start: 0, maxLength: 70 * 1024 }],
  });
});


test('chat timeline uses IMAP INTERNALDATE instead of an incorrect sender Date header', () => {
  const { normalizeFetchedMessage } = require('../src/mailSync');
  const message = normalizeFetchedMessage({
    uid: 42,
    envelope: {
      messageId: '<timeline-test@example.com>',
      date: new Date('2026-12-27T05:41:00.000Z'),
      from: [{ address: 'sender@gmail.com', name: 'Solo' }],
      to: [{ address: 'vit199.s@yandex.ru', name: '' }],
      subject: 'Timeline test',
    },
    internalDate: new Date('2026-12-26T20:59:00.000Z'),
    flags: [],
    bodyStructure: { type: 'text', subtype: 'plain', part: '1', parameters: { charset: 'utf-8' } },
  }, 'INBOX', { email: 'vit199.s@yandex.ru' }, false);

  assert.equal(message.sentAt, '2026-12-26T20:59:00.000Z');
  assert.equal(message.direction, 'in');
});

test('decoded IMAP body keeps paragraphs before the first blank line when no MIME headers exist', () => {
  const { mimeTextFromBuffer } = require('../src/mailSync');
  const body = [
    'Первый абзац.',
    'Второй абзац.',
    '',
    'Третий абзац.',
  ].join('\n');
  const result = mimeTextFromBuffer(Buffer.from(body, 'utf8'), { mime: 'text/plain', charset: 'utf-8' });
  assert.equal(result.text, body);
});

test('decoded plain and appended HTML alternatives are de-duplicated without losing paragraphs', () => {
  const { mimeTextFromBuffer } = require('../src/mailSync');
  const body = [
    'Проверка HTML-писем',
    'Это обычный текст.',
    '*Это жирный текст.*',
    'Это ещё один абзац.',
    '',
    'С уважением,',
    'Тестовый отправитель.',
    '',
    '<div style="font-size:inherit">Проверка HTML-писем<br style="font-size:inherit"><br style="font-size:inherit">Это обычный текст.<br style="font-size:inherit"><br style="font-size:inherit"><b>Это жирный текст.</b><br style="font-size:inherit"><br style="font-size:inherit">Это ещё один абзац.<br style="font-size:inherit"><br style="font-size:inherit">С уважением,<br style="font-size:inherit">Тестовый отправитель.</div>',
  ].join('\n');
  const result = mimeTextFromBuffer(Buffer.from(body, 'utf8'), { mime: 'text/plain', charset: 'utf-8' });
  assert.equal(result.text, [
    'Проверка HTML-писем',
    '',
    'Это обычный текст.',
    '',
    'Это жирный текст.',
    '',
    'Это ещё один абзац.',
    '',
    'С уважением,',
    'Тестовый отправитель.',
  ].join('\n'));
  assert.equal(result.text.includes('<div'), false);
  assert.equal(result.text.includes('font-size'), false);
});

test('MIME entity headers are still separated from the body', () => {
  const { mimeTextFromBuffer } = require('../src/mailSync');
  const raw = Buffer.from('Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: 7bit\r\n\r\nПервая строка.\r\n\r\nВторая строка.', 'utf8');
  const result = mimeTextFromBuffer(raw);
  assert.equal(result.text, 'Первая строка.\n\nВторая строка.');
});

const { removeDuplicatedPlainHtmlAlternative } = require('../src/mailSync');

test('removes appended HTML rendering with inline styles instead of showing the message twice', () => {
  const body = [
    'Проверка HTML-писем',
    'Это обычный текст.',
    '*Это жирный текст.*',
    'Это ещё один абзац.',
    'С уважением,',
    'Тестовый отправитель.',
    '<div style="font-size:inherit">Проверка HTML-писем<br style="font-size:inherit">',
    'Это обычный текст.<br style="font-size:inherit"><b>Это жирный текст.</b><br style="font-size:inherit">',
    'Это ещё один абзац.<br style="font-size:inherit">С уважением,<br style="font-size:inherit">',
    'Тестовый отправитель.</div>',
  ].join(' ');
  const result = removeDuplicatedPlainHtmlAlternative(body);
  assert.equal(result.includes('<div'), false);
  assert.equal(result.includes('<br'), false);
  assert.equal((result.match(/Проверка HTML-писем/g) || []).length, 1);
  assert.equal((result.match(/Это обычный текст/g) || []).length, 1);
  assert.equal((result.match(/Это жирный текст/g) || []).length, 1);
  assert.equal((result.match(/Тестовый отправитель/g) || []).length, 1);
});

test('IMAP flags are normalized from ImapFlow Sets as well as arrays', () => {
  const { normalizeImapFlags } = require('../src/mailSync');
  assert.deepEqual(normalizeImapFlags(new Set(['\\Seen', '\\Answered'])), ['\\Seen', '\\Answered']);
  assert.deepEqual(normalizeImapFlags(['\\Seen']), ['\\Seen']);
  assert.deepEqual(normalizeImapFlags(undefined), []);
});

// Real IMAP BODYSTRUCTURE shapes produced by the installed imapflow 1.7.8
// parseBodystructure(): `type` is the full MIME type ("text/html",
// "multipart/alternative") and there is NO `subtype` field. Earlier fixtures
// used `{ type: 'text', subtype: 'plain' }`, so they never exercised this path.
const imapTools = require('imapflow/lib/tools.js');
const imapAtom = (value) => ({ type: 'ATOM', value });

function realBodystructure(raw) {
  return imapTools.parseBodystructure(raw);
}

function toQuotedPrintable(value) {
  return Buffer.from(value, 'utf8')
    .toString('latin1')
    .replace(/[^\x20-\x7E]/g, (ch) => `=${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`)
    .replace(/([^\r\n]{72})/g, '$1=\r\n');
}

// Stub of the FETCH BODY.PEEK<0.2048> response: for numeric MIME parts the
// server returns only the leaf payload (raw, still transfer-encoded); for
// BODY[TEXT] on a multipart message it returns the concatenated raw MIME parts.
async function fetchWithRealStructure(structure, buffersByPart) {
  const { fetchMailboxMessages } = require('../src/mailSync');
  const client = {
    mailbox: { path: 'INBOX', uidNext: 12n, uidValidity: 77n, exists: 1 },
    async getMailboxLock() { return { release() {} }; },
    async status() { return { uidNext: 12n, uidValidity: 77n }; },
    async search() { return [11]; },
    async *fetch() {
      yield {
        uid: 11,
        envelope: {
          messageId: '<real-imapflow@example.test>',
          from: [{ address: 'phone@example.test', name: 'Phone' }],
          to: [{ address: 'owner@example.test', name: 'Owner' }],
          subject: 'Проверка письма с телефона',
          date: new Date('2026-12-27T10:00:00Z'),
        },
        flags: [],
        internalDate: new Date('2026-12-27T10:00:00Z'),
        bodyStructure: structure,
      };
    },
    async fetchOne(uid, query) {
      const key = query.bodyParts[0].key;
      return { bodyParts: new Map([[key, buffersByPart[key] || null]]) };
    },
  };
  const session = {
    email: 'owner@example.test',
    mailCache: { mailboxSync: {}, bodyCache: new Map() },
  };
  const result = await fetchMailboxMessages(client, 'INBOX', session, 50, false, 'inbox');
  assert.equal(result.messages.length, 1);
  return result.messages[0];
}

const screenshotPlain = [
  'Привет!',
  '',
  'Это письмо с телефона.',
  'Первый абзац.',
  '',
  'Второй абзац.',
  'С уважением, Отправитель',
].join('\r\n');
const screenshotHtml = '<div dir="auto"><div dir="auto"><span style="font-size:12pt">Привет!&nbsp;<br></span>'
  + '<div>Это письмо с телефона.</div><div><b>Первый абзац.</b></div><div><br></div>'
  + '<div>Второй абзац.<br>С уважением, Отправитель</div></div></div>';
const screenshotExpected = [
  'Привет!',
  'Это письмо с телефона.',
  'Первый абзац.',
  '',
  'Второй абзац.',
  'С уважением, Отправитель',
].join('\n');

function assertNoMimeArtifacts(text) {
  assert.equal(/=D[0-9A-F]=|=C2=A0|=3D/i.test(text), false, `QP escape leaked: ${text}`);
  assert.equal(/<\/?(?:div|br|b|span)\b/i.test(text), false, `HTML tag leaked: ${text}`);
  assert.equal(text.includes('font-size'), false, `inline style leaked: ${text}`);
  assert.equal(text.includes('----=_Part_'), false, `MIME boundary leaked: ${text}`);
}

test('chooseTextNode parses imapflow combined MIME types with no subtype field', () => {
  const structure = realBodystructure([
    [imapAtom('TEXT'), imapAtom('PLAIN'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('8BIT'), imapAtom('120'), imapAtom('6')],
    [imapAtom('TEXT'), imapAtom('HTML'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('QUOTED-PRINTABLE'), imapAtom('300'), imapAtom('8')],
    imapAtom('ALTERNATIVE'),
  ]);
  assert.equal(structure.subtype, undefined);
  assert.equal(structure.type, 'multipart/alternative');
  const selected = chooseTextNode(structure);
  assert.equal(selected.part, '2');
  assert.equal(selected.mime, 'text/html');
  assert.equal(selected.encoding, 'quoted-printable');
  assert.equal(selected.isHtml, true);
});

test('real imapflow multipart/alternative with 8bit plain and QP HTML yields one readable letter', async () => {
  const qpHtml = Buffer.from(toQuotedPrintable(screenshotHtml), 'latin1');
  const structure = realBodystructure([
    [imapAtom('TEXT'), imapAtom('PLAIN'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('8BIT'), imapAtom('120'), imapAtom('6')],
    [imapAtom('TEXT'), imapAtom('HTML'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('QUOTED-PRINTABLE'), imapAtom(String(qpHtml.length)), imapAtom('8')],
    imapAtom('ALTERNATIVE'),
  ]);
  const message = await fetchWithRealStructure(structure, { '2': qpHtml });
  assert.equal(message._textPart.part, '2');
  assert.equal(message.hasAttachments, false);
  assert.equal(message.bodyText, screenshotExpected);
  assert.equal(message.preview, 'Привет! Это письмо с телефона. Первый абзац. Второй абзац. С уважением, Отправитель');
  assertNoMimeArtifacts(message.bodyText);
  assertNoMimeArtifacts(message.preview);
});

test('single-part text/html quoted-printable body is decoded before HTML stripping', async () => {
  const qpHtml = Buffer.from(toQuotedPrintable(screenshotHtml), 'latin1');
  const structure = realBodystructure([
    imapAtom('TEXT'), imapAtom('HTML'), [imapAtom('CHARSET'), imapAtom('UTF-8')],
    imapAtom('NIL'), imapAtom('NIL'), imapAtom('QUOTED-PRINTABLE'),
    imapAtom(String(qpHtml.length)), imapAtom('8'),
  ]);
  const message = await fetchWithRealStructure(structure, { TEXT: qpHtml });
  assert.equal(message._textPart.part, 'TEXT');
  assert.equal(message._textPart.mime, 'text/html');
  assert.equal(message.bodyText, screenshotExpected);
  assertNoMimeArtifacts(message.bodyText);
  assertNoMimeArtifacts(message.preview);
});

test('single-part text/plain quoted-printable UTF-8 decodes soft breaks, =3D and =C2=A0 once', async () => {
  const plain = 'Привет!=C2=A0 Это тест.\r\nУсловие =3D выполнено.\r\nВторая строка.';
  const qpBody = Buffer.from(toQuotedPrintable(plain), 'latin1');
  const structure = realBodystructure([
    imapAtom('TEXT'), imapAtom('PLAIN'), [imapAtom('CHARSET'), imapAtom('UTF-8')],
    imapAtom('NIL'), imapAtom('NIL'), imapAtom('QUOTED-PRINTABLE'),
    imapAtom(String(qpBody.length)), imapAtom('6'),
  ]);
  const message = await fetchWithRealStructure(structure, { TEXT: qpBody });
  assert.equal(message.bodyText, 'Привет! Это тест.\nУсловие = выполнено.\nВторая строка.');
  assert.equal(message.bodyText.includes('=C2=A0'), false);
  assert.equal(message.bodyText.includes('=3D'), false);
});

test('nested multipart/mixed with multipart/alternative selects the HTML leaf part', async () => {
  const qpHtml = Buffer.from(toQuotedPrintable(screenshotHtml), 'latin1');
  const structure = realBodystructure([
    [
      [imapAtom('TEXT'), imapAtom('PLAIN'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('8BIT'), imapAtom('120'), imapAtom('6')],
      [imapAtom('TEXT'), imapAtom('HTML'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('QUOTED-PRINTABLE'), imapAtom(String(qpHtml.length)), imapAtom('8')],
      imapAtom('ALTERNATIVE'),
    ],
    [imapAtom('APPLICATION'), imapAtom('PDF'), imapAtom('NIL'), imapAtom('NIL'), imapAtom('BASE64'), imapAtom('1000'),
      [imapAtom('ATTACHMENT'), [imapAtom('FILENAME'), imapAtom('doc.pdf')]]],
    imapAtom('MIXED'),
  ]);
  const message = await fetchWithRealStructure(structure, { '1.2': qpHtml });
  assert.equal(message._textPart.part, '1.2');
  assert.equal(message.hasAttachments, true);
  assert.equal(message.bodyText, screenshotExpected);
  assertNoMimeArtifacts(message.bodyText);
});

test('provider-mislabeled 7bit leaf containing quoted-printable HTML is still decoded', async () => {
  const qpHtml = Buffer.from(toQuotedPrintable(screenshotHtml), 'latin1');
  const structure = realBodystructure([
    [imapAtom('TEXT'), imapAtom('PLAIN'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('7BIT'), imapAtom('120'), imapAtom('6')],
    [imapAtom('TEXT'), imapAtom('HTML'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('7BIT'), imapAtom(String(qpHtml.length)), imapAtom('8')],
    imapAtom('ALTERNATIVE'),
  ]);
  const message = await fetchWithRealStructure(structure, { '2': qpHtml });
  assert.equal(message.bodyText, screenshotExpected);
  assertNoMimeArtifacts(message.bodyText);
});

test('bounded QP snippet ending mid-escape never leaks =XX or tag fragments', async () => {
  const longText = ('Привет! Проверка письма с телефона. '.repeat(30)) + screenshotHtml;
  const qpBody = Buffer.from(toQuotedPrintable(longText), 'latin1').subarray(0, 2048);
  const structure = realBodystructure([
    [imapAtom('TEXT'), imapAtom('PLAIN'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('8BIT'), imapAtom('120'), imapAtom('6')],
    [imapAtom('TEXT'), imapAtom('HTML'), [imapAtom('CHARSET'), imapAtom('UTF-8')], imapAtom('NIL'), imapAtom('NIL'), imapAtom('QUOTED-PRINTABLE'), imapAtom('3000'), imapAtom('40')],
    imapAtom('ALTERNATIVE'),
  ]);
  const message = await fetchWithRealStructure(structure, { '2': qpBody });
  assertNoMimeArtifacts(message.bodyText);
  assertNoMimeArtifacts(message.preview);
  assert.equal(message.bodyText.includes('Привет! Проверка письма с телефона.'), true);
  assert.equal(/=\s*$/.test(message.bodyText), false);
});
