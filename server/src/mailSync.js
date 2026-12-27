const { ImapFlow } = require('imapflow');
const { closeImapClient } = require('./imapClientLifecycle');
const { classifyMailError } = require('./errors');
const { createUidSyncPlan, reconcileMailboxMessages, setBoundedMap, getBoundedMap } = require('./imapSyncState');

const SYNC_WINDOW = 50;
const SNIPPET_BYTES = 2048;
const MAX_BODY_TEXT_BYTES = 50 * 1024;
const SYNC_TTL_MS = 5000;

// Returns an IMAP UID range for at most the newest `limit` allocated UIDs.
// UID gaps are valid; the server returns only messages that still exist.
function getRecentUidRange(uidNext, limit = SYNC_WINDOW) {
  const next = Number(uidNext);
  const count = Number(limit);
  if (!Number.isSafeInteger(next) || next < 1 || !Number.isSafeInteger(count) || count < 1) return null;
  const lastUid = next - 1;
  if (lastUid < 1) return null;
  return `${Math.max(1, next - count)}:${lastUid}`;
}

function buildSnippetFetchQuery(hint) {
  const part = hint && typeof hint.part === 'string' && hint.part ? hint.part : 'TEXT';
  return { bodyParts: [{ key: part, start: 0, maxLength: SNIPPET_BYTES }] };
}

function buildFullBodyFetchQuery(hint) {
  const part = hint && typeof hint.part === 'string' && hint.part ? hint.part : 'TEXT';
  // Transfer-encoded data may exceed the normalized text size.
  return { bodyParts: [{ key: part, start: 0, maxLength: 70 * 1024 }] };
}

const SENT_MAILBOX_CANDIDATES = [
  'Sent',
  'Sent Mail',
  'Sent Items',
  '[Gmail]/Sent Mail',
  '[Gmail]/Sent',
  'INBOX.Sent',
  'Отправленные',
  '&BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1-',
];

function hasSentSpecialUse(value) {
  if (!value) return false;
  const values = Array.isArray(value) ? value : [value];
  return values.some((v) => String(v).replace(/^\\/, '').trim().toLowerCase() === 'sent');
}

// Modified UTF-7 (RFC 3501): &BB4EQgQ,BEAEMAQyBDsENQQ9BD0ESwQ1- -> Отправленные.
function decodeModifiedUtf7(value) {
  return String(value || '').replace(/&([^&-]*)-/g, (_, encoded) => {
    if (!encoded) return '&';
    if (encoded === 'Jjo') return '+';
    const bytes = Buffer.from(encoded.replace(/\//g, ','), 'base64');
    const units = [];
    for (let i = 0; i + 1 < bytes.length; i += 2) units.push((bytes[i] << 8) | bytes[i + 1]);
    return String.fromCharCode(...units);
  });
}

function sentNameCandidates() {
  const names = new Set();
  for (const candidate of SENT_MAILBOX_CANDIDATES) {
    names.add(candidate.toLowerCase());
    names.add(decodeModifiedUtf7(candidate).toLowerCase());
  }
  return names;
}

function matchesSentName(path, candidates) {
  const raw = String(path || '').trim();
  if (!raw) return false;
  const variants = [raw, decodeModifiedUtf7(raw)].map((v) => v.toLowerCase());
  return variants.some((v) => {
    const segments = v.split(/[./]/).filter(Boolean);
    return candidates.has(v) || segments.some((s) => candidates.has(s));
  });
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function isValidEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(value || '').trim());
}

function decodeBuffer(buf, charset) {
  const cs = String(charset || 'utf-8').trim().toLowerCase().replace(/[_]/g, '-');
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
  try {
    if (cs === 'utf-8' || cs === 'utf8' || cs === 'us-ascii' || cs === 'ascii') return buf.toString('utf8');
    if (cs === 'iso-8859-1' || cs === 'latin1' || cs === 'windows-1252' || cs === 'cp1252') return buf.toString('latin1');
    if (cs === 'windows-1251' || cs === 'win-1251' || cs === 'cp1251') return decodeSingleByte(buf, win1251Map);
    if (cs === 'koi8-r' || cs === 'koi8r' || cs === 'koi8') return decodeSingleByte(buf, koi8rMap);
    return buf.toString('utf8');
  } catch {
    return buf.toString('utf8');
  }
}

const win1251Map = (() => {
  const map = {};
  const specials = {
    0x80:0x0402,0x81:0x0403,0x82:0x201A,0x83:0x0453,0x84:0x201E,0x85:0x2026,0x86:0x2020,0x87:0x2021,
    0x88:0x20AC,0x89:0x2030,0x8A:0x0409,0x8B:0x2039,0x8C:0x040A,0x8D:0x040C,0x8E:0x040B,0x8F:0x040F,
    0x90:0x0452,0x91:0x2018,0x92:0x2019,0x93:0x201C,0x94:0x201D,0x95:0x2022,0x96:0x2013,0x97:0x2014,
    0x98:0xFFFD,0x99:0x2122,0x9A:0x0459,0x9B:0x203A,0x9C:0x045A,0x9D:0x045C,0x9E:0x045B,0x9F:0x045F,
    0xA0:0x00A0,0xA1:0x040E,0xA2:0x045E,0xA3:0x0408,0xA4:0x00A4,0xA5:0x0490,0xA6:0x00A6,0xA7:0x00A7,
    0xA8:0x0401,0xA9:0x00A9,0xAA:0x0404,0xAB:0x00AB,0xAC:0x00AC,0xAD:0x00AD,0xAE:0x00AE,0xAF:0x0407,
    0xB0:0x00B0,0xB1:0x00B1,0xB2:0x0406,0xB3:0x0456,0xB4:0x0491,0xB5:0x00B5,0xB6:0x00B6,0xB7:0x00B7,
    0xB8:0x0451,0xB9:0x2116,0xBA:0x0454,0xBB:0x00BB,0xBC:0x0458,0xBD:0x0405,0xBE:0x0455,0xBF:0x0457,
  };
  Object.assign(map, specials);
  for (let i = 0xC0; i <= 0xFF; i++) map[i] = 0x0410 + (i - 0xC0);
  return map;
})();

const koi8rMap = (() => {
  const map = {};
  const chars = [
    0x2500,0x2502,0x250C,0x2510,0x2514,0x2518,0x251C,0x2524,0x252C,0x2534,0x253C,0x2580,0x2584,0x2588,0x258C,0x2590,
    0x2591,0x2592,0x2593,0x2320,0x25A0,0x2219,0x221A,0x2248,0x2264,0x2265,0x00A0,0x2321,0x00B0,0x00B2,0x00B7,0x00F7,
    0x2550,0x2551,0x2552,0x0451,0x2553,0x2554,0x2555,0x2556,0x2557,0x2558,0x2559,0x255A,0x255B,0x255C,0x255D,0x255E,
    0x255F,0x2560,0x2561,0x0401,0x2562,0x2563,0x2564,0x2565,0x2566,0x2567,0x2568,0x2569,0x256A,0x256B,0x256C,0x00A9,
    0x044E,0x0430,0x0431,0x0446,0x0434,0x0435,0x0444,0x0433,0x0445,0x0438,0x0439,0x043A,0x043B,0x043C,0x043D,0x043E,
    0x043F,0x044F,0x0440,0x0441,0x0442,0x0443,0x0436,0x0432,0x044C,0x044B,0x0437,0x0448,0x044D,0x0449,0x0447,0x044A,
    0x042E,0x0410,0x0411,0x0426,0x0414,0x0415,0x0424,0x0413,0x0425,0x0418,0x0419,0x041A,0x041B,0x041C,0x041D,0x041E,
    0x041F,0x042F,0x0420,0x0421,0x0422,0x0423,0x0416,0x0412,0x042C,0x042B,0x0417,0x0428,0x042D,0x0429,0x0427,0x042A,
  ];
  for (let i = 0; i < chars.length; i++) map[0x80 + i] = chars[i];
  return map;
})();

function decodeSingleByte(buf, table) {
  let out = '';
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b < 0x80) out += String.fromCharCode(b);
    else out += String.fromCodePoint(table[b] || 0xFFFD);
  }
  return out;
}

function decodeMimeWords(value) {
  if (!value || typeof value !== 'string') return value || '';
  return value
    .replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=\s*/g, (match, charset, enc, text) => {
      try {
        if (String(enc).toUpperCase() === 'B') {
          const b64 = String(text).replace(/\s+/g, '');
          return decodeBuffer(Buffer.from(b64, 'base64'), charset);
        }
        const raw = String(text).replace(/_/g, ' ');
        const bytes = [];
        for (let i = 0; i < raw.length; i++) {
          const ch = raw[i];
          if (ch === '=' && /^[0-9A-Fa-f]{2}$/.test(raw.slice(i + 1, i + 3))) {
            bytes.push(parseInt(raw.slice(i + 1, i + 3), 16));
            i += 2;
          } else {
            bytes.push(ch.charCodeAt(i));
          }
        }
        return decodeBuffer(Buffer.from(bytes), charset);
      } catch {
        return match;
      }
    })
    .replace(/\r?\n[\t ]+/g, ' ')
    .trim();
}

function parseAddressList(input) {
  const list = [];
  if (!input) return list;
  const arr = Array.isArray(input) ? input : [input];
  for (const item of arr) {
    if (!item) continue;
    if (typeof item === 'string') {
      // Split simple comma-separated addresses
      const parts = item.split(',');
      for (const part of parts) {
        const trimmed = part.trim();
        if (!trimmed) continue;
        const m = trimmed.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
        if (m) {
          const email = normalizeEmail(m[2]);
          if (isValidEmail(email)) list.push({ email, name: decodeMimeWords((m[1] || '').trim()) });
        } else if (isValidEmail(trimmed)) {
          list.push({ email: normalizeEmail(trimmed), name: '' });
        }
      }
      continue;
    }
    if (typeof item === 'object') {
      // imapflow envelope address object: {name, address} or {mailbox, host}
      let email = '';
      if (item.address) email = normalizeEmail(item.address);
      else if (item.mailbox && item.host) email = normalizeEmail(`${item.mailbox}@${item.host}`);
      if (email && isValidEmail(email)) {
        list.push({ email, name: decodeMimeWords(item.name || '') });
      }
      // nested group
      if (Array.isArray(item.group)) {
        for (const g of item.group) {
          let ge = '';
          if (g.address) ge = normalizeEmail(g.address);
          else if (g.mailbox && g.host) ge = normalizeEmail(`${g.mailbox}@${g.host}`);
          if (ge && isValidEmail(ge)) list.push({ email: ge, name: decodeMimeWords(g.name || '') });
        }
      }
    }
  }
  // dedupe by email preserving order
  const seen = new Set();
  return list.filter((a) => {
    if (seen.has(a.email)) return false;
    seen.add(a.email);
    return true;
  });
}

function firstExternalAddress(addresses, selfEmail) {
  const self = normalizeEmail(selfEmail);
  for (const a of addresses || []) {
    if (a.email && a.email !== self) return a;
  }
  return null;
}

function countExternalRecipients(addresses, selfEmail) {
  const self = normalizeEmail(selfEmail);
  return (addresses || []).filter((a) => a.email && a.email !== self).length;
}

function decodeHtmlEntitiesOnce(value) {
  return String(value || '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&#(\d+);/g, (_, n) => {
      const codePoint = Number(n);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF
        ? String.fromCodePoint(codePoint)
        : '\uFFFD';
    })
    .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => {
      const codePoint = parseInt(h, 16);
      return Number.isInteger(codePoint) && codePoint >= 0 && codePoint <= 0x10FFFF
        ? String.fromCodePoint(codePoint)
        : '\uFFFD';
    });
}

// Some providers double-escape markup (e.g. &amp;lt;b&amp;gt;). Decode a
// bounded number of layers so the sanitizer sees tags before stripping them.
function decodeHtmlEntities(value) {
  let current = String(value || '');
  for (let i = 0; i < 3; i += 1) {
    const next = decodeHtmlEntitiesOnce(current);
    if (next === current) break;
    current = next;
  }
  return current;
}

function stripHtml(html) {
  if (!html) return '';
  let s = decodeHtmlEntities(String(html));
  s = s.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ');
  s = s.replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ');
  s = s.replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript\s*>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  // Preserve paragraph boundaries even when tags carry inline CSS attributes.
  s = s.replace(/<br\b[^>]*\/?\s*>/gi, '\n');
  s = s.replace(/<\/(p|div|li|tr|h[1-6]|table|blockquote|pre|section|article|header|footer)\s*>/gi, '\n');
  s = s.replace(/<li\b[^>]*>/gi, '- ');
  s = s.replace(/<[^>]+>/g, ' ');
  return normalizeText(decodeHtmlEntities(s));
}

function normalizeText(text) {
  return String(text || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s+([,.;!?])/g, '$1')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function canonicalBodyForComparison(value) {
  return normalizeText(String(value || ''))
    .toLowerCase()
    .replace(/[*_~`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/[\s\u00a0]+/g, ' ')
    .trim();
}

// Some providers append a second HTML rendering after the plain-text body in
// one IMAP part. Keep one readable rendering, never both.
function removeDuplicatedPlainHtmlAlternative(value) {
  const source = decodeHtmlEntities(String(value || ''));
  const tagMatch = /<\s*(?:html|body|div|p|br|b|strong|i|em|u|span|table|tr|td|h[1-6]|blockquote|section|article)\b/i.exec(source);
  if (!tagMatch) return source;

  const prefix = normalizeText(source.slice(0, tagMatch.index));
  const htmlPart = normalizeText(stripHtml(source.slice(tagMatch.index)));
  if (!htmlPart) return prefix || source;
  if (!prefix) return htmlPart;

  const plainCanonical = canonicalBodyForComparison(prefix);
  const htmlCanonical = canonicalBodyForComparison(htmlPart);
  if (plainCanonical && htmlCanonical && (
    plainCanonical === htmlCanonical ||
    htmlCanonical.includes(plainCanonical) ||
    plainCanonical.includes(htmlCanonical)
  )) {
    return htmlCanonical.length >= plainCanonical.length ? htmlPart : prefix;
  }
  // Inline formatting such as 'Hello <b>world</b>' is not a duplicated
  // alternative: preserve the prefix and let the normal HTML sanitizer handle it.
  return source;
}

function makePreview(text, maxLen = 120) {
  // Even if a body slips through with MIME fragments, never show them in previews.
  const clean = cleanMimeArtifacts(text)
    .replace(/boundary\s*=\s*"?[^\s;"]+"?/gi, ' ')
    .replace(/=Part_[^\s]+/gi, ' ')
    .replace(/\n+/g, ' ')
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
  if (clean.length <= maxLen) return clean;
  return clean.slice(0, maxLen - 1).trimEnd() + '…';
}

// Bump this when text decoding changes so cached (mis-decoded) bodies are rebuilt.
const MIME_PARSER_VERSION = 13;

const IMAP_CONNECT_TIMEOUT_MS = 20000;
const IMAP_SOCKET_TIMEOUT_MS = 30000;

// Transient network/connection errors are worth one retry on a fresh client.
// Auth/configuration errors are not.
function isTransientImapError(err) {
  const code = String(err?.code || '').trim().toUpperCase();
  const reason = String(err?.message || err || '').toLowerCase();
  if (['AUTH_FAILED', 'AUTHENTICATIONFAILURE', 'LOGIN_FAILED'].includes(code)) return false;
  if (code.includes('AUTH')) return false;
  return (
    ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ESOCKET', 'EPIPE', 'EAI_AGAIN', 'ENOTFOUND', 'NOCONNECTION', 'NO_CONNECTION', 'CONNECTION_CLOSED', 'TIMEOUT'].includes(code) ||
    /no ?connection|socket timeout|connection closed|already logged out|timeout/.test(reason)
  );
}

function looksLikeHtml(contentType, text) {
  const ct = String(contentType || '').toLowerCase();
  if (ct.includes('text/html')) return true;
  // Some providers expose an HTML body through a text/plain BODYSTRUCTURE
  // hint. Detect common formatting/structure tags as well, not only document
  // wrapper tags, so literal <b>/<strong>/<a> markup is not shown to users.
  const sample = decodeHtmlEntities(String(text || '').slice(0, 4096));
  return /<\s*(?:html|head|body|div|p|br|b|strong|i|em|u|s|strike|a|span|font|ul|ol|li|table|thead|tbody|tr|td|th|h[1-6]|blockquote|pre)\b/i
    .test(sample);
}

function truncateUtf8(text, maxBytes) {
  const str = String(text || '');
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return { text: str, truncated: false };
  let bytes = 0;
  let out = '';
  for (const ch of str) {
    const size = Buffer.byteLength(ch, 'utf8');
    if (bytes + size > maxBytes) break;
    bytes += size;
    out += ch;
  }
  return { text: out, truncated: true };
}

function parseHeaderWithParams(value) {
  const raw = String(value || '').trim();
  const semi = raw.indexOf(';');
  const main = (semi === -1 ? raw : raw.slice(0, semi)).trim().toLowerCase();
  const params = {};
  const re = /;\s*([^=;]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^;\s]+))/g;
  let match;
  while ((match = re.exec(raw))) {
    params[match[1].trim().toLowerCase()] = (match[2] ?? match[3] ?? match[4] ?? '').trim();
  }
  return { value: main, params };
}

function parseMimeHeaderLines(headerText) {
  const unfolded = String(headerText || '').replace(/\r?\n[ \t]+/g, ' ');
  const headers = {};
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (headers[key] === undefined) headers[key] = value;
    else headers[key] += ' ' + value;
  }
  return headers;
}

function splitMimeEntity(buf) {
  const raw = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || '');
  const separators = [
    { marker: Buffer.from('\r\n\r\n'), bodyOffset: 4 },
    { marker: Buffer.from('\n\n'), bodyOffset: 2 },
  ];

  for (const separator of separators) {
    const index = raw.indexOf(separator.marker);
    if (index === -1) continue;
    const candidateHeaders = parseMimeHeaderLines(raw.subarray(0, index).toString('utf8'));
    // IMAP BODY[TEXT] is commonly returned without the MIME part headers.
    // A normal message body may contain blank paragraphs, so a blank line
    // alone is NOT evidence that the bytes start with a MIME entity header.
    // Only split when an actual MIME header is present; otherwise preserve
    // the entire decoded body (including paragraphs before the first blank).
    const hasMimeHeaders = Object.keys(candidateHeaders).some((name) =>
      name === 'mime-version' || name === 'content-type' || name === 'content-transfer-encoding' ||
      name === 'content-disposition' || name === 'content-id' || name === 'content-description'
    );
    if (!hasMimeHeaders) continue;
    return {
      headers: candidateHeaders,
      body: raw.subarray(index + separator.bodyOffset),
    };
  }
  return { headers: {}, body: raw };
}

// `declared` means the CTE came from MIME headers or bodyStructure, so it can
// be trusted even for short payloads. When auto-detecting (no declared CTE)
// the checks are stricter to avoid mistaking plain prose for base64.
function looksEncodedFor(buf, encoding, declared = false) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
  const enc = String(encoding || '').toLowerCase();
  const sample = buf.subarray(0, Math.min(buf.length, 4096)).toString('latin1');
  if (enc === 'base64') {
    const compact = sample.replace(/\s+/g, '');
    if (!compact || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return false;
    // Plain ASCII prose can also consist of letters+spaces, so require a low
    // INTERNAL whitespace ratio (base64 wraps are ~2.6% CRLF). Ignore trailing
    // CRLF: for a short base64 block it would otherwise exceed the threshold.
    // This also avoids re-decoding text that imapflow already decoded.
    const withoutTail = sample.replace(/\s+$/, '');
    const whitespaceRatio = withoutTail.length ? (withoutTail.length - compact.length) / withoutTail.length : 0;
    if (whitespaceRatio >= 0.05) return false;
    return declared ? true : compact.length > 40;
  }
  if (enc === 'quoted-printable') {
    return declared || (sample.match(/=[0-9A-Fa-f]{2}/g) || []).length >= 2;
  }
  return false;
}

function decodeTransferEncoding(buf, encoding) {
  const enc = String(encoding || '').trim().toLowerCase().replace(/\(.*\)/, '');
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
  if (enc === 'base64') {
    const clean = buf.toString('latin1').replace(/[^A-Za-z0-9+/=]/g, '');
    return Buffer.from(clean, 'base64');
  }
  if (enc === 'quoted-printable') {
    const clean = buf
      .toString('latin1')
      // RFC 2045 soft line breaks, optionally with trailing whitespace.
      .replace(/=[ \t]*\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      // A bounded BODY.PEEK<0.N> slice can end in the middle of an escape.
      .replace(/=?[0-9A-Fa-f]?$/, (match) => (match.startsWith('=') ? '' : match));
    return Buffer.from(clean, 'latin1');
  }
  return buf;
}

// Conservative detection for providers whose BODYSTRUCTURE reports 7BIT/8BIT
// although the returned leaf payload is Quoted-Printable. Avoids misclassifying
// ordinary prose such as "A=12 B=34" by requiring UTF-8/escape markers or a
// soft line break.
function looksQuotedPrintable(buf) {
  if (!Buffer.isBuffer(buf) || !buf.length) return false;
  const sample = buf.subarray(0, Math.min(buf.length, 8192)).toString('latin1');
  if (/=[ \t]*\r?\n/.test(sample)) return true;
  const escapes = sample.match(/=[0-9A-Fa-f]{2}/g) || [];
  return escapes.length >= 2 && escapes.some((e) => /^=(?:[89ABCDEF][0-9A-Fa-f]|3D)$/i.test(e));
}

function looksLikeUtf8(buf) {
  if (!Buffer.isBuffer(buf)) buf = Buffer.from(buf || '');
  if (!buf.length) return true;
  return !buf.toString('utf8').includes('\uFFFD');
}

function looksLikeBase64Text(text) {
  const s = String(text || '').trim();
  if (s.length < 24) return false;
  const compact = s.replace(/\s+/g, '');
  if (compact.length < 24) return false;
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return false;
  const withoutTail = s.replace(/\s+$/, '');
  const wsRatio = withoutTail.length ? (withoutTail.length - compact.length) / withoutTail.length : 0;
  return wsRatio < 0.1;
}

function cleanMimeArtifacts(text) {
  return normalizeText(
    String(text || '')
      .split(/\r?\n/)
      .filter((line) => {
        const trimmed = line.trim();
        if (!trimmed) return true;
        if (/^--[^\s]{1,200}(--)?$/.test(trimmed)) return false;
        if (/^(MIME-Version|Content-(Type|Transfer-Encoding|Disposition|Description|ID))\s*:/i.test(trimmed)) return false;
        return true;
      })
      .join('\n')
  );
}

// Handles both already-decoded leaf parts from imapflow.download() and raw
// multipart/encoded entities: strips part headers and boundaries, decodes
// base64/quoted-printable and charset, converts HTML to plain text.
function mimeTextFromBuffer(buf, hint = {}, depth = 0) {
  if (!buf || !buf.length || depth > 8) return { text: '', isHtml: false };
  const { headers, body } = splitMimeEntity(buf);
  const contentType = parseHeaderWithParams(headers['content-type'] || hint.mime || 'text/plain');
  const ctValue = contentType.value || 'text/plain';
  const disposition = String(headers['content-disposition'] || hint.disposition || '').toLowerCase();

  if (ctValue.startsWith('multipart/')) {
    const boundary = contentType.params.boundary;
    if (boundary) {
      const escaped = boundary.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      // Boundary can appear at line start or after a blank line; accept CRLF/LF and final --.
      const splitRe = new RegExp(`(?:^|\\r?\\n)--${escaped}(?:--)?[ \\t]*(?:\\r?\\n|$)`, 'g');
      const rawBody = body.toString('latin1');
      const chunks = rawBody.split(splitRe).slice(1).filter((chunk) => chunk.trim() && chunk.trim() !== '--');
      const candidates = chunks
        .map((chunk) => {
          // Some split results include the closing marker suffix; trim trailing boundary terminators.
          const cleaned = chunk.replace(new RegExp(`\\r?\\n?--${escaped}--[\\s\\S]*$`), '').trimEnd();
          if (!cleaned.trim()) return { text: '', isHtml: false };
          return mimeTextFromBuffer(Buffer.from(cleaned, 'latin1'), {}, depth + 1);
        })
        .filter((candidate) => candidate.text);
      const plain = candidates.find((candidate) => !candidate.isHtml);
      const html = candidates.find((candidate) => candidate.isHtml);
      // multipart/alternative contains equivalent representations of one
      // message, not separate content to concatenate. Prefer HTML when present:
      // its conversion to plain text preserves paragraphs and avoids provider-
      // generated markdown artifacts in the text/plain alternative.
      const chosen = contentType.value === 'multipart/alternative'
        ? (html || plain || candidates[0])
        : (plain || html || candidates[0]);
      if (chosen) return chosen;
    }
    // Fallback: scan for nested part headers inside malformed multipart bodies.
    const text = cleanMimeArtifacts(body.toString('latin1'));
    if (text && !/boundary\s*=|--=|=Part_/i.test(text)) return { text, isHtml: false };
    return { text: '', isHtml: false };
  }

  // Skip obvious non-body attachments unless explicitly hinted as selected text part.
  if (!hint.mime && disposition.includes('attachment') && !ctValue.startsWith('text/')) {
    return { text: '', isHtml: false };
  }

  // imapflow.download() of a single leaf returns the decoded part body WITHOUT
  // its MIME headers. The transfer encoding must therefore also come from the
  // bodyStructure hint; otherwise base64 text is passed through verbatim.
  let payload = body;
  const declaredEncoding = headers['content-transfer-encoding'] || hint.encoding || '';
  let transferEncoding = declaredEncoding;
  let encodingDeclared = Boolean(declaredEncoding);
  if (!declaredEncoding && looksEncodedFor(body, 'base64')) transferEncoding = 'base64';
  else if (!declaredEncoding && looksEncodedFor(body, 'quoted-printable')) transferEncoding = 'quoted-printable';
  else if ((!declaredEncoding || /^(?:7bit|8bit|binary)$/i.test(declaredEncoding)) && looksQuotedPrintable(body)) {
    // Some providers mislabel Quoted-Printable leaves as 7bit/8bit.
    transferEncoding = 'quoted-printable';
    encodingDeclared = true;
  }
  if (transferEncoding && looksEncodedFor(body, transferEncoding, encodingDeclared)) {
    payload = decodeTransferEncoding(body, transferEncoding);
  }
  // imapflow already converts non-UTF-8 inline text to UTF-8. If the bytes are
  // still not valid UTF-8, fall back to the declared charset from bodyStructure.
  let charset = looksLikeUtf8(payload) ? 'utf-8' : (contentType.params.charset || hint.charset || 'utf-8');
  let text = decodeBuffer(payload, charset);

  // Last-resort recovery: some messages arrive as undecoded base64 text even when
  // headers are missing/misdetected. Decode before HTML stripping/truncation.
  if (looksLikeBase64Text(text)) {
    try {
      const decoded = decodeTransferEncoding(Buffer.from(text, 'utf8'), 'base64');
      const recoveredCharset = looksLikeUtf8(decoded) ? 'utf-8' : (contentType.params.charset || hint.charset || charset || 'utf-8');
      const recovered = decodeBuffer(decoded, recoveredCharset);
      if (recovered && !looksLikeBase64Text(recovered)) {
        text = recovered;
        charset = recoveredCharset;
      }
    } catch (_) {
      // keep original text
    }
  }

  const isHtml = ctValue === 'text/html' || looksLikeHtml(ctValue, text);
  if (isHtml) {
    text = removeDuplicatedPlainHtmlAlternative(text);
    text = stripHtml(text);
  }
  text = cleanMimeArtifacts(text);

  // Never surface raw boundary markers to the UI.
  if (/boundary\s*=|--={2,}|^=Part_/im.test(text) && !/[А-Яа-яA-Za-z]{6,}/.test(text.replace(/boundary\s*=.*$/gim, '').replace(/--[^\s]+/g, ''))) {
    return { text: '', isHtml: false };
  }
  return { text, isHtml };
}


// Some IMAP servers or message formats can leave a Base64 text payload in the
// preview even when BODYSTRUCTURE metadata is incomplete. Recover only blocks
// that are strictly Base64 and decode to valid, printable UTF-8 text.
function decodeUnexpectedBase64Text(value) {
  const source = String(value || '');
  if (!source.trim()) return source;

  return source.split(/(\n\s*\n)/).map((block) => {
    if (/^\n\s*\n$/.test(block)) return block;
    const compact = block.replace(/\s+/g, '');
    if (compact.length < 24 || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return block;

    try {
      const bytes = Buffer.from(compact, 'base64');
      if (!bytes.length || !looksLikeUtf8(bytes)) return block;
      const decoded = bytes.toString('utf8');
      if (!decoded.trim() || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(decoded)) return block;
      // Avoid changing ordinary text that merely resembles Base64.
      if (!/[A-Za-zА-Яа-яЁё0-9]/.test(decoded)) return block;
      return decoded;
    } catch {
      return block;
    }
  }).join('');
}

function bodyTextFromSnippet(buf, contentType, hint = {}) {
  const parsed = parseHeaderWithParams(contentType || 'text/plain');
  const merged = {
    ...hint,
    mime: parsed.value || hint.mime || 'text/plain',
    charset: parsed.params.charset || hint.charset || 'utf-8',
  };
  return mimeTextFromBuffer(buf, merged).text;
}

function getHeaderValue(headersObj, name) {
  if (!headersObj) return '';
  const key = String(name).toLowerCase();
  // imapflow may give Map-like or plain object or array of entries
  if (typeof headersObj.get === 'function') {
    const v = headersObj.get(key);
    if (Array.isArray(v)) return v[0] || '';
    return v || '';
  }
  if (Array.isArray(headersObj)) {
    const found = headersObj.find((h) => String(h.key || h.name || '').toLowerCase() === key);
    return found ? (found.value || '') : '';
  }
  const v = headersObj[key] ?? headersObj[name] ?? headersObj[name.toUpperCase()];
  if (Array.isArray(v)) return v[0] || '';
  return v || '';
}

function parseHeadersBuffer(buf) {
  if (!buf) return {};
  // imapflow returns already-parsed headers as a Map/object when `headers` is requested.
  if (typeof buf.get === 'function' || (!Buffer.isBuffer(buf) && typeof buf === 'object')) {
    const headers = {};
    const entries = typeof buf.get === 'function'
      ? Array.from(buf.entries ? buf.entries() : [])
      : Object.entries(buf);
    for (const [key, value] of entries) {
      const k = String(key || '').toLowerCase();
      if (!k) continue;
      headers[k] = Array.isArray(value) ? value[0] : value;
    }
    return headers;
  }
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf || '');
  // Unfold
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ');
  const lines = unfolded.split(/\r?\n/);
  const headers = {};
  for (const line of lines) {
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const key = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (!key) continue;
    if (headers[key] === undefined) headers[key] = value;
    else if (Array.isArray(headers[key])) headers[key].push(value);
    else headers[key] = [headers[key], value];
  }
  return headers;
}

function nodeDisposition(node) {
  if (!node || !node.disposition) return '';
  return String(node.disposition.type || node.disposition).toLowerCase();
}

// ImapFlow's parseBodystructure() returns a combined MIME type ("text/html",
// "multipart/alternative") and has no `subtype` field. Other clients may expose
// { type: 'text', subtype: 'html' }. Support both shapes so the selected part
// always comes from the real BODYSTRUCTURE instead of the raw BODY[TEXT] fallback.
function splitMimeType(node) {
  const raw = String(node && node.type || '').trim().toLowerCase().split(';')[0];
  const slash = raw.indexOf('/');
  const type = slash === -1 ? raw : raw.slice(0, slash);
  let subtype = slash === -1 ? '' : raw.slice(slash + 1);
  const explicitSubtype = String(node && node.subtype || '').trim().toLowerCase().split(';')[0];
  if (explicitSubtype) subtype = explicitSubtype;
  return { type, subtype };
}

// Returns a leaf text part number. Multipart containers are skipped: fetching
// BODY[1] of a multipart/alternative returns raw boundaries and encoded parts.
function chooseTextNode(node, isRoot = true) {
  if (!node) return null;
  const { type, subtype } = splitMimeType(node);
  if (nodeDisposition(node) === 'attachment') return null;
  if (type === 'text' && (subtype === 'plain' || subtype === 'html')) {
    const params = node.parameters || {};
    // IMAP BODYSTRUCTURE numbers a single-part message as part "1", but
    // RFC 3501 addresses its body as BODY[TEXT]. ImapFlow applies the same
    // special case in download(); mirror it for our bounded BODY.PEEK fetch.
    const part = isRoot && !Array.isArray(node.childNodes) ? 'TEXT' : (node.part || 'TEXT');
    return {
      part,
      mime: `text/${subtype}`,
      charset: params.charset || params.CHARSET || 'utf-8',
      encoding: String(node.encoding || '').trim().toLowerCase(),
      isHtml: subtype === 'html',
      size: node.size || 0,
    };
  }
  if (type === 'multipart' && Array.isArray(node.childNodes)) {
    const children = node.childNodes.map((child) => chooseTextNode(child, false)).filter(Boolean);
    if (!children.length) return null;
    // multipart/alternative contains equivalent representations. Prefer HTML
    // and convert it to safe plain text later; this avoids duplicate/markdown
    // artifacts some providers place in their text/plain alternative.
    if (subtype === 'alternative') {
      return children.find((child) => child.isHtml)
        || children.find((child) => !child.isHtml)
        || children[0];
    }
    // multipart/mixed and related: take the main (first non-attachment) text part.
    return children.find((child) => !child.isHtml) || children.find((child) => child.isHtml) || children[0];
  }
  // message/rfc822 and other non-text leaves are ignored in MVP.
  return null;
}

function hasAttachments(node) {
  if (!node) return false;
  if (nodeDisposition(node) === 'attachment') return true;
  if (Array.isArray(node.childNodes)) return node.childNodes.some(hasAttachments);
  const { type } = splitMimeType(node);
  return Boolean(type) && type !== 'text' && type !== 'multipart';
}

function formatAddressForMessage(addr) {
  if (!addr) return null;
  return { email: addr.email, name: addr.name || '' };
}

function toIsoDate(value) {
  const d = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(d.getTime())) return new Date().toISOString();
  return d.toISOString();
}

function buildImapOptions(session) {
  const { imapConfig, credentials } = session;
  const secureMode = imapConfig.secure;
  const options = {
    host: imapConfig.host,
    port: imapConfig.port,
    secure: secureMode === 'SSL/TLS',
    auth: { user: session.email, pass: credentials.appPassword },
    logger: false,
    greetingTimeout: IMAP_CONNECT_TIMEOUT_MS,
    socketTimeout: IMAP_SOCKET_TIMEOUT_MS,
    // Polling makes many short operations; keep idling off and use explicit fetches.
    disableAutoIdle: true,
    // Do not let the library emit surprise reconnect behavior for this short-lived client.
    emitLogs: false,
  };
  if (secureMode === 'STARTTLS') {
    options.secure = false;
    options.tls = { servername: imapConfig.host, minVersion: 'TLSv1.2', rejectUnauthorized: true };
  } else if (secureMode === 'SSL/TLS') {
    options.tls = { servername: imapConfig.host, minVersion: 'TLSv1.2', rejectUnauthorized: true };
  }
  if (secureMode === 'NONE') {
    options.secure = false;
    options.disableAutoIdle = true;
  }
  return options;
}

function attachClientErrorGuard(client) {
  // imapflow emits 'error' for async socket/auth failures. Without a listener
  // Node would terminate the whole server process.
  client.on('error', (err) => {
    console.warn('[mailSync] imap client error:', err?.code || err?.name || 'IMAP_ERROR');
  });
}


async function getOrCreateImapClient(session, purpose = 'sync') {
  if (!session.imapClients) session.imapClients = {};
  const slot = session.imapClients[purpose];
  if (slot?.client?.usable && !slot.client?.closed) {
    return slot.client;
  }
  if (slot?.client) await closeImapClient(slot.client);

  const client = new ImapFlow(buildImapOptions(session));
  attachClientErrorGuard(client);
  await withTimeout(client.connect(), IMAP_CONNECT_TIMEOUT_MS, 'IMAP connect');
  session.imapClients[purpose] = { client, createdAt: Date.now() };
  return client;
}

async function invalidateImapClient(session, purpose, client) {
  const slot = session?.imapClients?.[purpose];
  if (slot?.client && client && slot.client !== client) return;
  if (session?.imapClients) delete session.imapClients[purpose];
  await closeImapClient(client);
}

async function withImapClient(session, fn, { purpose = 'sync', retries = 1 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    let client = null;
    try {
      client = await getOrCreateImapClient(session, purpose);
      return await fn(client);
    } catch (err) {
      lastErr = err;
      const transient = isTransientImapError(err);
      console.warn('[mailSync] imap operation failed:', {
        purpose,
        attempt: attempt + 1,
        code: err?.code || null,
        transient,
      });
      await invalidateImapClient(session, purpose, client);
      if (!transient || attempt === retries) break;
      await new Promise((resolve) => setTimeout(resolve, 400 * (attempt + 1)));
    }
  }
  throw lastErr;
}

async function withTimeout(promise, ms, label) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const err = new Error(`${label} timeout`);
          err.code = 'ETIMEDOUT';
          reject(err);
        }, ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function resolveSentMailbox(client) {
  let listError = null;
  try {
    const list = await client.list();
    console.log('[mailSync] IMAP LIST completed:', { folderCount: (list || []).length });

    // Authoritative: SPECIAL-USE flag \Sent on the mailbox itself.
    const sentByFlag = (list || []).find((mb) => hasSentSpecialUse(mb.specialUse) || (mb.flags && hasSentSpecialUse(Array.from(mb.flags))));
    if (sentByFlag && sentByFlag.path) {
      console.log('[mailSync] Sent mailbox resolved by special-use flag');
      return sentByFlag.path;
    }

    // Name fallback: Sent / Sent Mail / Отправленные / modified UTF-7 variants.
    const candidates = sentNameCandidates();
    const byName = (list || []).find((mb) => matchesSentName(mb.path, candidates) || matchesSentName(mb.name, candidates));
    if (byName && byName.path) {
      console.log('[mailSync] Sent mailbox resolved by configured name fallback');
      return byName.path;
    }
  } catch (err) {
    listError = err;
    console.warn('[mailSync] IMAP LIST failed, fallback to probing:', err?.code || err?.name || 'IMAP_ERROR');
  }

  // Last resort: probe known paths, including decoded UTF-7 names.
  const probeNames = [];
  for (const name of SENT_MAILBOX_CANDIDATES) {
    const decoded = decodeModifiedUtf7(name);
    if (!probeNames.includes(name)) probeNames.push(name);
    if (decoded !== name && !probeNames.includes(decoded)) probeNames.push(decoded);
  }
  for (const name of probeNames) {
    try {
      const lock = await client.getMailboxLock(name, { readOnly: true });
      lock.release();
      console.log('[mailSync] Sent mailbox resolved by probe');
      return name;
    } catch (_) {
      // try next
    }
  }
  if (listError) {
    // A dropped connection is different from "no Sent folder": let caller retry.
    const e = new Error('IMAP LIST failed while resolving Sent mailbox');
    e.code = 'SENT_RESOLUTION_FAILED';
    e.details = { reason: listError?.code || listError?.message || 'list_error' };
    throw e;
  }
  console.warn('[mailSync] Sent mailbox not found');
  return null;
}

async function fetchMailboxMessages(client, mailbox, session, limit = SYNC_WINDOW, isSent = false, mailboxKey = (isSent ? 'sent' : 'inbox')) {
  const lock = await client.getMailboxLock(mailbox, { readOnly: true });
  try {
    const mailboxObj = client.mailbox || {};
    let uidState = mailboxObj;
    if (typeof client.status === 'function') {
      // A reused ImapFlow connection keeps client.mailbox.uidNext from the last
      // SELECT; untagged EXISTS updates only exists. STATUS is allowed for the
      // selected mailbox and does not acquire a mailbox lock, so refreshing
      // UIDNEXT/UIDVALIDITY here is safe while the lock is held.
      const status = await client.status(mailbox, { uidNext: true, uidValidity: true });
      if (!status || status.uidNext == null || status.uidValidity == null) {
        const error = new Error('IMAP mailbox UID state is unavailable');
        error.code = 'IMAP_UID_STATE_INVALID';
        throw error;
      }
      uidState = { ...mailboxObj, ...status };
    }
    const plan = createUidSyncPlan(session.mailCache.mailboxSync?.[mailboxKey], { ...uidState, path: mailbox }, limit);
    if (plan.mode === 'invalid') {
      const error = new Error('IMAP mailbox UID state is unavailable');
      error.code = 'IMAP_UID_STATE_INVALID';
      throw error;
    }

    let existingUids = [];
    const flagsByUid = new Map();
    if (plan.reconcileRange && typeof client.search === 'function') {
      existingUids = await client.search({ uid: plan.reconcileRange }, { uid: true });
      for await (const item of client.fetch(plan.reconcileRange, { uid: true, flags: true }, { uid: true })) {
        if (item && Number.isSafeInteger(Number(item.uid))) flagsByUid.set(Number(item.uid), normalizeImapFlags(item.flags));
      }
    }
    const existingUidSet = new Set((existingUids || []).map(Number).filter(Number.isSafeInteger));
    const messages = [];
    const dropReasons = {};
    let fetchedCount = 0;
    let parseErrorCount = 0;

    if (plan.range) {
      for await (const msg of client.fetch(plan.range, {
        uid: true,
        envelope: true,
        flags: true,
        internalDate: true,
        bodyStructure: true,
        headers: ['message-id', 'from', 'to', 'subject', 'date'],
      }, { uid: true })) {
        fetchedCount += 1;
        try {
          const normalized = normalizeFetchedMessage(msg, mailbox, session, isSent, { dropReasons });
          if (normalized) {
            normalized.mailboxKey = mailboxKey;
            messages.push(normalized);
          }
        } catch (error) {
          parseErrorCount += 1;
          dropReasons.parseError = (dropReasons.parseError || 0) + 1;
          console.warn('[mailSync] message metadata parse failed:', error?.code || error?.name || 'PARSE_ERROR');
        }
      }
    }

    // Only newly fetched messages need a body preview. Existing previews remain
    // in the bounded per-session cache; no full RFC822 body is requested here.
    for (const message of messages) {
      const hint = message._textPart || { part: 'TEXT', mime: 'text/plain', charset: 'utf-8', encoding: '', isHtml: false };
      try {
        const cached = getBoundedMap(session.mailCache.bodyCache, message.cacheKey);
        if (cached && cached.parserVersion === MIME_PARSER_VERSION && typeof cached.bodyText === 'string') {
          message.bodyText = decodeUnexpectedBase64Text(cached.bodyText);
          message.isTruncated = Boolean(cached.isTruncated);
          message.hasAttachments = Boolean(cached.hasAttachments);
        } else {
          let partBuffer = null;
          try {
            const snippet = await client.fetchOne(String(message.uid), buildSnippetFetchQuery(hint), { uid: true });
            const bodyParts = snippet?.bodyParts;
            partBuffer = bodyParts?.get(hint.part)
              || bodyParts?.get(String(hint.part).toLowerCase())
              || null;
          } catch (error) {
            console.warn('[mailSync] preview fetch failed:', error?.code || error?.name || 'IMAP_ERROR');
          }
          const decoded = partBuffer && partBuffer.length ? decodeUnexpectedBase64Text(bodyTextFromSnippet(partBuffer, hint.mime, hint)) : '';
          const bounded = truncateUtf8(decoded, SNIPPET_BYTES);
          message.bodyText = bounded.text;
          message.isTruncated = bounded.truncated || Boolean(hint.size && hint.size > SNIPPET_BYTES);
          message.preview = makePreview(message.bodyText || message.subject || '');
          setBoundedMap(session.mailCache.bodyCache, message.cacheKey, {
            bodyText: message.bodyText,
            isTruncated: message.isTruncated,
            hasAttachments: message.hasAttachments,
            fullBodyLoaded: false,
            parserVersion: MIME_PARSER_VERSION,
          }, 500);
        }
        message.preview = makePreview(message.bodyText || message.subject || '');
      } catch (error) {
        console.warn('[mailSync] preview normalization failed:', error?.code || error?.name || 'PARSE_ERROR');
        message.bodyText = message.bodyText || '';
        if (!message.preview) message.preview = makePreview(message.subject || '');
      }
      // Keep the selected MIME section in the private session cache so the
      // history endpoint can fetch a full body on demand when the preview was truncated.
    }

    // Commit the checkpoint only after UID search and metadata fetch completed.
    const checkpoint = {
      uidValidity: plan.uidValidity,
      mailboxPath: mailbox,
      highestUid: plan.highestUid,
      syncedAt: new Date().toISOString(),
      windowStart: plan.windowStart || null,
      lastUid: plan.lastUid || 0,
    };
    console.info('[mailSync] mailbox sync completed:', {
      mailboxType: mailboxKey,
      mode: plan.mode,
      fetched: fetchedCount,
      existing: existingUidSet.size,
      parsed: messages.length,
      parseErrors: parseErrorCount,
    });
    return { messages, plan, existingUids: existingUidSet, flagsByUid, checkpoint };
  } finally {
    lock.release();
  }
}

function recordDrop(stats, reason) {
  if (!stats || !stats.dropReasons) return;
  stats.dropReasons[reason] = (stats.dropReasons[reason] || 0) + 1;
  stats.dropReason = reason;
}


function normalizeImapFlags(flags) {
  if (flags instanceof Set) return [...flags].map((flag) => String(flag));
  if (Array.isArray(flags)) return flags.map((flag) => String(flag));
  if (flags && typeof flags[Symbol.iterator] === 'function') return [...flags].map((flag) => String(flag));
  return [];
}

function normalizeFetchedMessage(msg, mailbox, session, isSent = false, stats = null) {
  const envelope = msg.envelope || {};
  const headersBuf = msg.headers;
  const parsedHeaders = headersBuf ? parseHeadersBuffer(headersBuf) : {};

  const fromList = parseAddressList((envelope.from && envelope.from.length ? envelope.from : null) || parsedHeaders['from']);
  const toList = parseAddressList((envelope.to && envelope.to.length ? envelope.to : null) || parsedHeaders['to']);
  const from = fromList[0] || null;
  const to = toList;

  const self = normalizeEmail(session.email);
  const direction = isSent || (from && from.email === self) ? 'out' : 'in';

  // Determine participant for 1-to-1 chat
  let participant = null;
  if (direction === 'in') {
    participant = from;
  } else {
    const externalCount = countExternalRecipients(to, self);
    if (externalCount > 1) {
      recordDrop(stats, 'multipleExternalTo');
      return null; // group mail excluded in MVP
    }
    participant = firstExternalAddress(to, self);
  }

  if (!participant || !participant.email) {
    recordDrop(stats, 'noParticipant');
    return null;
  }
  if (!isValidEmail(participant.email)) {
    recordDrop(stats, 'invalidEmail');
    return null;
  }
  // Ignore self-to-self
  if (participant.email === self && from && from.email === self) {
    recordDrop(stats, 'selfMail');
    return null;
  }

  const rawMessageId = (envelope.messageId || getHeaderValue(parsedHeaders, 'message-id') || '').toString().trim();
  const normalizedMessageId = rawMessageId ? rawMessageId : null;
  const fallbackId = `imap:${mailbox}:${msg.uid}`;
  const id = normalizedMessageId || fallbackId;

  const subjectRaw = envelope.subject || getHeaderValue(parsedHeaders, 'subject') || '';
  const subject = decodeMimeWords(subjectRaw) || '';
  // IMAP INTERNALDATE is the mailbox's authoritative arrival/storage timestamp.
  // RFC 5322 Date can be wrong, missing, or timezone-shifted by the sender and
  // otherwise makes freshly sent/replied messages appear out of chronological order.
  const sentAt = toIsoDate(msg.internalDate || envelope.date || new Date());
  const isRead = normalizeImapFlags(msg.flags).includes('\\Seen');

  // Body text is filled in after fetch by downloading the selected leaf part.
  const textPart = chooseTextNode(msg.bodyStructure) || { part: 'TEXT', mime: 'text/plain', charset: 'utf-8', isHtml: false };
  const attachments = hasAttachments(msg.bodyStructure);
  const cacheKey = normalizedMessageId || fallbackId;
  const preview = makePreview(subject || '');

  return {
    id,
    conversationId: participant.email,
    uid: msg.uid,
    mailbox,
    from: formatAddressForMessage(from) || { email: '', name: '' },
    to: to.map(formatAddressForMessage).filter(Boolean),
    subject,
    bodyText: '',
    preview,
    sentAt,
    direction,
    isRead: direction === 'out' ? true : isRead,
    hasAttachments: attachments,
    isTruncated: false,
    _textPart: textPart,
    cacheKey,
  };
}

function dedupeMessages(messages) {
  const byKey = new Map();
  for (const msg of messages) {
    const key = msg.id || `imap:${msg.mailbox}:${msg.uid}`;
    if (!byKey.has(key)) {
      byKey.set(key, msg);
    } else {
      // Prefer message that already has bodyText / richer info
      const existing = byKey.get(key);
      const score = (m) => (m.bodyText ? 2 : 0) + (m.preview ? 1 : 0) + (m.mailbox === 'INBOX' ? 0 : 0);
      if (score(msg) > score(existing)) byKey.set(key, msg);
    }
  }
  return Array.from(byKey.values());
}

function buildChats(messages) {
  const map = new Map();
  for (const msg of messages) {
    const key = msg.conversationId;
    if (!key) continue;
    if (!map.has(key)) {
      map.set(key, {
        id: key,
        participantEmail: key,
        displayName: '',
        lastMessageAt: msg.sentAt,
        preview: msg.preview || '',
        unreadCount: 0,
        lastSubject: msg.subject || '',
        messages: [],
      });
    }
    const chat = map.get(key);
    chat.messages.push(msg);
    if (!chat.displayName) {
      const candidate = msg.direction === 'in' ? (msg.from && msg.from.name) : (msg.to && msg.to[0] && msg.to[0].name);
      if (candidate) chat.displayName = candidate;
    } else {
      // prefer latest non-empty name
      const candidate = msg.direction === 'in' ? (msg.from && msg.from.name) : (msg.to && msg.to[0] && msg.to[0].name);
      if (candidate) chat.displayName = candidate;
    }
    if (new Date(msg.sentAt).getTime() >= new Date(chat.lastMessageAt).getTime()) {
      chat.lastMessageAt = msg.sentAt;
      chat.preview = msg.preview || chat.preview || '';
      chat.lastSubject = msg.subject || chat.lastSubject || '';
    }
    if (msg.direction === 'in' && !msg.isRead) chat.unreadCount += 1;
  }

  const chats = Array.from(map.values()).map((chat) => {
    chat.messages.sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt));
    if (!chat.displayName) chat.displayName = chat.participantEmail;
    // keep messages in cache; API can shape them
    return chat;
  });

  chats.sort((a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt));
  return chats;
}

async function syncMailbox(session, { force = false } = {}) {
  const cache = session.mailCache;
  if (!cache.mailboxSync) cache.mailboxSync = Object.create(null);
  const now = Date.now();
  if (!force && cache.syncedAt && (now - new Date(cache.syncedAt).getTime()) < SYNC_TTL_MS && cache.chats) {
    return { chats: cache.chats, messages: cache.messages, warnings: cache.warnings || [], syncedAt: cache.syncedAt, fromCache: true };
  }
  if (cache.syncInFlight) return cache.syncInFlight;

  cache.syncInFlight = (async () => {
    if (!cache.mailboxSync) cache.mailboxSync = Object.create(null);
    const warnings = [];
    let inboxMessages = [];
    let sentMessages = [];

    // INBOX is required; reuse one session-bound IMAP client with retry on transient errors.
    try {
      const inboxResult = await withImapClient(session, async (client) => {
        try {
          return await fetchMailboxMessages(client, 'INBOX', session, SYNC_WINDOW, false, 'inbox');
        } catch (err) {
          const mapped = classifyMailError(err, 'imap');
          const e = new Error(mapped.message);
          e.status = mapped.status || 503;
          e.code = mapped.code === 'AUTH_FAILED' ? 'AUTH_FAILED' : 'IMAP_UNAVAILABLE';
          e.details = { mailbox: 'INBOX', operation: 'fetch', reason: err?.code || err?.name || 'fetch_failed' };
          throw e;
        }
      }, { purpose: 'inbox', retries: 1 });
      inboxMessages = inboxResult.messages;
      session.mailCache.mailboxSync.inbox = inboxResult.checkpoint;
      session.mailCache.messages = reconcileMailboxMessages(
        session.mailCache.messages, 'inbox', inboxResult.existingUids, inboxResult.plan, SYNC_WINDOW
      );
      for (const message of session.mailCache.messages) {
        if (message.mailboxKey === 'inbox' && inboxResult.flagsByUid.has(Number(message.uid))) {
          const flags = inboxResult.flagsByUid.get(Number(message.uid));
          message.isRead = message.direction === 'out' || flags.includes('\\Seen');
        }
      }
    } catch (err) {
      if (err && (err.code === 'IMAP_UNAVAILABLE' || err.code === 'IMAP_ERROR' || err.code === 'AUTH_FAILED')) throw err;
      const mapped = classifyMailError(err, 'imap');
      const e = new Error(mapped.message || 'Не удалось получить письма через IMAP.');
      e.code = mapped.code === 'AUTH_FAILED' ? 'AUTH_FAILED' : 'IMAP_UNAVAILABLE';
      e.status = mapped.status || 503;
      e.details = { operation: 'sync', reason: err?.code || err?.message || 'sync_failed' };
      throw e;
    }

    // Sent is optional. Use a separate reusable client so Sent issues do not break INBOX.
    let sentResolved = false;
    for (let attempt = 0; attempt < 2 && !sentResolved; attempt += 1) {
      try {
        const sentResult = await withImapClient(session, async (client) => {
          const sentMailbox = await resolveSentMailbox(client);
          if (!sentMailbox) return { mailbox: null, messages: [] };
          try {
            const result = await fetchMailboxMessages(client, sentMailbox, session, SYNC_WINDOW, true, 'sent');
            return { mailbox: sentMailbox, ...result };
          } catch (err) {
            console.warn('[mailSync] Sent fetch failed:', err?.code || err?.name || 'IMAP_ERROR');
            return { mailbox: sentMailbox, messages: [], fetchError: true };
          }
        }, { purpose: 'sent', retries: 1 });

        sentResolved = true;
        if (!sentResult.mailbox) {
          warnings.push({
            code: 'SENT_MAILBOX_NOT_FOUND',
            message: 'Папка Sent не найдена. Показаны входящие сообщения; исходящие из Sent могут отсутствовать.',
          });
        } else if (sentResult.fetchError) {
          warnings.push({
            code: 'SENT_UNAVAILABLE',
            message: `Не удалось прочитать папку Sent (${sentResult.mailbox}). Показаны входящие сообщения.`,
          });
        } else {
          sentMessages = sentResult.messages;
          session.mailCache.mailboxSync.sent = sentResult.checkpoint;
          session.mailCache.messages = reconcileMailboxMessages(
            session.mailCache.messages, 'sent', sentResult.existingUids, sentResult.plan, SYNC_WINDOW
          );
          for (const message of session.mailCache.messages) {
            if (message.mailboxKey === 'sent' && sentResult.flagsByUid.has(Number(message.uid))) {
              const flags = sentResult.flagsByUid.get(Number(message.uid));
              message.isRead = message.direction === 'out' || flags.includes('\\Seen');
            }
          }
        }
      } catch (err) {
        console.warn('[mailSync] Sent resolution attempt failed:', {
          attempt: attempt + 1,
          code: err?.code || null,
          reason: err?.code || err?.name || 'IMAP_ERROR',
        });
        if (attempt === 1) {
          sentResolved = true;
          warnings.push({
            code: 'SENT_UNAVAILABLE',
            message: 'Не удалось проверить папку Sent. Показаны входящие сообщения.',
          });
        }
      }
    }

    const allMessages = [...(cache.messages || []), ...inboxMessages, ...sentMessages];
    const merged = dedupeMessages(allMessages);
    const chats = buildChats(merged);
    const syncedAt = new Date().toISOString();

    console.info('[mailSync] sync completed:', {
      inboxFetched: inboxMessages.length,
      sentFetched: sentMessages.length,
      cachedMessages: merged.length,
      chats: chats.length,
      warnings: warnings.length,
    });

    cache.messages = merged;
    cache.chats = chats;
    cache.warnings = warnings;
    cache.syncedAt = syncedAt;

    return { chats, messages: merged, warnings, syncedAt, fromCache: false };
  })();

  try {
    return await cache.syncInFlight;
  } finally {
    cache.syncInFlight = null;
  }
}

const MAX_BODY_BYTES = 50 * 1024;

async function loadFullBodiesForChat(session, chatId) {
  const id = normalizeEmail(chatId);
  const chat = (session.mailCache.chats || []).find((item) => item.id === id);
  if (!chat) return;
  const candidates = (chat.messages || []).filter((message) => {
    const cached = getBoundedMap(session.mailCache.bodyCache, message.cacheKey || message.id);
    const body = message.bodyText || cached?.bodyText || '';
    return Boolean(message.uid && message.mailbox && message._textPart)
      && !cached?.fullBodyLoaded
      && (Boolean(message.isTruncated || cached?.isTruncated) || Buffer.byteLength(body, 'utf8') >= SNIPPET_BYTES);
  });
  for (const message of candidates) {
    const hint = message._textPart;
    try {
      const partBuffer = await withImapClient(session, async (client) => {
        const lock = await client.getMailboxLock(message.mailbox, { readOnly: true });
        try {
          const result = await client.fetchOne(String(message.uid), buildFullBodyFetchQuery(hint), { uid: true });
          const parts = result?.bodyParts;
          return parts?.get(hint.part)
            || parts?.get(String(hint.part).toLowerCase())
            || null;
        } finally {
          lock.release();
        }
      }, { purpose: 'body', retries: 1 });
      if (!partBuffer?.length) continue;
      const decoded = decodeUnexpectedBase64Text(bodyTextFromSnippet(partBuffer, hint.mime, hint));
      const bounded = truncateUtf8(decoded, MAX_BODY_BYTES);
      message.bodyText = bounded.text;
      message.isTruncated = bounded.truncated;
      message.preview = makePreview(message.bodyText || message.subject || '');
      setBoundedMap(session.mailCache.bodyCache, message.cacheKey || message.id, {
        bodyText: message.bodyText,
        isTruncated: message.isTruncated,
        hasAttachments: Boolean(message.hasAttachments),
        fullBodyLoaded: true,
        parserVersion: MIME_PARSER_VERSION,
      }, 500);
    } catch (error) {
      console.warn('[mailSync] full body fetch failed:', error?.code || error?.name || 'IMAP_ERROR');
    }
  }
}

function getCachedChats(session) {
  return {
    chats: (session.mailCache.chats || []).map(({ messages, lastSubject, ...chat }) => ({
      ...chat,
      preview: makePreview(chat.preview || ''),
      displayName: chat.displayName || chat.participantEmail,
    })),
    syncedAt: session.mailCache.syncedAt,
    warnings: session.mailCache.warnings || [],
  };
}

function getCachedChatMessages(session, chatId) {
  const id = normalizeEmail(chatId);
  const chat = (session.mailCache.chats || []).find((c) => c.id === id);
  if (!chat) {
    return { chat: null, messages: [] };
  }
  const messages = [...(chat.messages || [])]
    .sort((a, b) => new Date(a.sentAt) - new Date(b.sentAt))
    .map(({ _textPart, cacheKey, mailboxKey, ...m }) => {
      const cached = getBoundedMap(session.mailCache.bodyCache, m.id) || getBoundedMap(session.mailCache.bodyCache, cacheKey);
      const bodyText = decodeUnexpectedBase64Text(m.bodyText || (cached && cached.bodyText) || '');
      return {
        ...m,
        bodyText,
        preview: makePreview(bodyText || m.subject || ''),
        isTruncated: typeof m.isTruncated === 'boolean' ? m.isTruncated : Boolean(cached && cached.isTruncated),
        hasAttachments: typeof m.hasAttachments === 'boolean' ? m.hasAttachments : Boolean(cached && cached.hasAttachments),
      };
    });
  const { messages: _msgs, lastSubject, ...chatDto } = chat;
  chatDto.displayName = chatDto.displayName || chatDto.participantEmail;
  return { chat: chatDto, messages };
}

// Marks unread incoming messages of a chat as \Seen using UID STORE +FLAGS.SILENT.
// Non-fatal: on IMAP failure the local cache is still updated and a warning is returned.
async function markChatRead(session, chatId) {
  const id = normalizeEmail(chatId);
  const warnings = [];
  const chat = (session.mailCache.chats || []).find((c) => c.id === id);
  if (!chat) return { chatId: id, unreadCount: 0, warnings, serverMarked: true };

  const unread = (chat.messages || []).filter(
    (m) => m.direction === 'in' && m.mailbox === 'INBOX' && !m.isRead && m.uid != null
  );
  if (!unread.length) return { chatId: id, unreadCount: chat.unreadCount || 0, warnings, serverMarked: true };

  const uids = [...new Set(unread.map((m) => Number(m.uid)).filter(Number.isSafeInteger))];
  const uidSet = new Set(uids);
  const verifiedUids = new Set();
  let serverMarked = false;
  try {
    await withImapClient(session, async (client) => {
      const lock = await client.getMailboxLock('INBOX');
      try {
        // ImapFlow's STORE resolves without a useful boolean return value.
        // Verify the actual server flags instead of treating Promise<void> as false.
        await client.messageFlagsAdd(uids, ['\\Seen'], { uid: true });
        for (const uid of uids) {
          const item = await client.fetchOne(String(uid), { uid: true, flags: true }, { uid: true });
          if (item && normalizeImapFlags(item.flags).includes('\\Seen')) verifiedUids.add(uid);
        }
        serverMarked = verifiedUids.size === uids.length;
      } finally {
        lock.release();
      }
    }, { purpose: 'mark', retries: 1 });
  } catch (err) {
    console.warn('[mailSync] mark as seen failed:', {
      count: uids.length, code: err?.code || err?.name || 'IMAP_ERROR',
    });
  }

  // Update both cache collections; chat messages and the global cache may not
  // share object references after reconciliation.
  for (const message of [...(session.mailCache.messages || []), ...(chat.messages || [])]) {
    if (message.conversationId === id && message.direction === 'in' && message.mailbox === 'INBOX' && uidSet.has(Number(message.uid)) && verifiedUids.has(Number(message.uid))) {
      message.isRead = true;
    }
  }

  const remaining = (chat.messages || []).filter((m) => m.direction === 'in' && !m.isRead).length;
  chat.unreadCount = remaining;
  if (!serverMarked) {
    warnings.push({
      code: 'SEEN_MARK_FAILED',
      message: 'Почтовый сервер не подтвердил прочтение всех писем. Значок непрочитанных может остаться до успешной синхронизации.',
    });
  }
  console.log('[mailSync] mark as seen verified:', { requested: uids.length, verified: verifiedUids.size });
  return { chatId: id, unreadCount: remaining, warnings, serverMarked };
}

module.exports = {
  syncMailbox,
  getCachedChats,
  getCachedChatMessages,
  markChatRead,
  normalizeEmail,
  // Exposed for diagnostics/tests of the MIME pipeline.
  mimeTextFromBuffer,
  decodeUnexpectedBase64Text,
  looksLikeHtml,
  stripHtml,
  splitMimeEntity,
  removeDuplicatedPlainHtmlAlternative,
  chooseTextNode,
  truncateUtf8,
  getRecentUidRange,
  buildSnippetFetchQuery,
  buildFullBodyFetchQuery,
  loadFullBodiesForChat,
  fetchMailboxMessages,
  normalizeFetchedMessage,
  normalizeImapFlags,
};




