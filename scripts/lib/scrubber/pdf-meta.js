'use strict';

// Scrubber PDF metadata: redact the Document Information Dictionary metadata
// (Title, Author, Subject, Keywords, Creator, Producer, CreationDate, ModDate)
// by blanking each value in place with same-length spaces. Same-length editing
// keeps every byte offset intact, so the cross-reference table stays valid and
// the PDF can never be corrupted or truncated by a clean.
//
// Honest about being partial: metadata carried inside compressed object streams
// (/ObjStm) or a compressed XMP packet is not reachable without decompressing
// and rebuilding the xref, which is out of scope here. Encrypted PDFs are left
// untouched. The result always reports `partial: true` so a caller never treats
// a PDF clean as exhaustive.

const PDF_META_KEYS = ['Title', 'Author', 'Subject', 'Keywords', 'Creator', 'Producer', 'CreationDate', 'ModDate'];

const SPACE = 0x20;
const BACKSLASH = 0x5c;
const LPAREN = 0x28;
const RPAREN = 0x29;
const LANGLE = 0x3c;
const RANGLE = 0x3e;

function detectPdf(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 5 && buf.toString('latin1', 0, 5) === '%PDF-';
}

function isWhitespace(byte) {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09 || byte === 0x0c || byte === 0x00;
}

// Overwrite [from, to) with spaces in place. Returns true only when at least
// one non-space byte was changed so already-cleaned or empty strings stay
// idempotent under repeated cleanPdf()/inspectPdf() calls.
function blankRange(bytes, from, to) {
  let changed = false;
  for (let j = from; j < to; j += 1) {
    if (bytes[j] !== SPACE) {
      bytes[j] = SPACE;
      changed = true;
    }
  }
  return changed;
}

// Blank a PDF literal string `( ... )` starting at `open`, staying strictly
// within `end`. Returns true if at least one non-space byte was blanked.
function blankLiteralString(bytes, open, end) {
  let depth = 1;
  let i = open + 1;
  while (i < end && depth > 0) {
    const byte = bytes[i];
    if (byte === BACKSLASH) { i += 2; continue; } // skip the escaped byte
    if (byte === LPAREN) depth += 1;
    else if (byte === RPAREN) { depth -= 1; if (depth === 0) break; }
    i += 1;
  }
  if (i >= end || bytes[i] !== RPAREN) return false;
  return blankRange(bytes, open + 1, i);
}

// Blank a PDF hex string `< ... >` starting at `open`, staying strictly within
// `end`. Returns true if at least one non-space byte was blanked.
function blankHexString(bytes, open, end) {
  let i = open + 1;
  while (i < end && bytes[i] !== RANGLE) i += 1;
  if (i >= end) return false;
  return blankRange(bytes, open + 1, i);
}

// From `after` (just past a key name), skip whitespace within `end` and blank
// the string value if one follows. Returns true if any non-space byte changed.
function blankValueAfter(bytes, after, end) {
  let i = after;
  while (i < end && isWhitespace(bytes[i])) i += 1;
  if (i >= end) return false;
  if (bytes[i] === LPAREN) return blankLiteralString(bytes, i, end);
  // A single `<` opens a hex string; `<<` opens a dictionary and is not a value.
  if (bytes[i] === LANGLE && i + 1 < end && bytes[i + 1] !== LANGLE) return blankHexString(bytes, i, end);
  return false;
}

// True only when /Encrypt appears as the trailer's indirect reference
// (`/Encrypt N G R`), not when the literal shows up in page text or a stream.
function isEncrypted(buf) {
  return /\/Encrypt\s+\d+\s+\d+\s+R/.test(buf.toString('latin1'));
}

// The (num, gen) targets of every `/Info N G R` trailer reference. Incremental
// updates can carry more than one trailer, so all are collected.
function infoTargets(buf) {
  const targets = [];
  const re = /\/Info\s+(\d+)\s+(\d+)\s+R/g;
  const text = buf.toString('latin1');
  let m = re.exec(text);
  while (m !== null) {
    targets.push([Number.parseInt(m[1], 10), Number.parseInt(m[2], 10)]);
    m = re.exec(text);
  }
  return targets;
}

const END_OBJ = Buffer.from('endobj', 'latin1');
const XREF_KW = Buffer.from('xref', 'latin1');
const TRAILER_KW = Buffer.from('trailer', 'latin1');
const EOF_KW = Buffer.from('%%EOF', 'latin1');
const OBJ_KW = Buffer.from('obj', 'latin1');

// PDF delimiter bytes (ISO 32000-1 section 7.2.2): ()<>[]{}/%
const PDF_DELIMITERS = new Set([0x28, 0x29, 0x3c, 0x3e, 0x5b, 0x5d, 0x7b, 0x7d, 0x2f, 0x25]);

function isDigit(byte) {
  return byte >= 0x30 && byte <= 0x39;
}

function isPdfBoundary(byte) {
  return byte === undefined || isWhitespace(byte) || PDF_DELIMITERS.has(byte);
}

function matchesTokenAt(bytes, pos, token) {
  if (pos + token.length > bytes.length) return false;
  for (let i = 0; i < token.length; i += 1) {
    if (bytes[pos + i] !== token[i]) return false;
  }
  return isPdfBoundary(bytes[pos + token.length]);
}

function skipDigits(bytes, start) {
  let i = start;
  while (i < bytes.length && isDigit(bytes[i])) i += 1;
  return i;
}

function skipWhitespace(bytes, start) {
  let i = start;
  while (i < bytes.length && isWhitespace(bytes[i])) i += 1;
  return i;
}

// True when `pos` begins an indirect object header (`N G obj`) with any PDF
// whitespace runs separating the tokens.
function isObjectHeaderAt(bytes, pos) {
  const afterNum = skipDigits(bytes, pos);
  if (afterNum === pos) return false;
  const genStart = skipWhitespace(bytes, afterNum);
  if (genStart === afterNum) return false;
  const afterGen = skipDigits(bytes, genStart);
  if (afterGen === genStart) return false;
  const objStart = skipWhitespace(bytes, afterGen);
  if (objStart === afterGen) return false;
  return matchesTokenAt(bytes, objStart, OBJ_KW);
}

// True when `pos` starts a top-level PDF section after a line break (`N G obj`,
// `xref`, `trailer`, or `%%EOF`), used to stop string scanning on unclosed
// strings before they can consume subsequent objects or streams.
function isTopLevelBoundary(bytes, pos) {
  if (pos <= 0 || (bytes[pos - 1] !== 0x0a && bytes[pos - 1] !== 0x0d)) return false;
  return isObjectHeaderAt(bytes, pos)
    || matchesTokenAt(bytes, pos, XREF_KW)
    || matchesTokenAt(bytes, pos, TRAILER_KW)
    || matchesTokenAt(bytes, pos, EOF_KW);
}

// Advance past a closed PDF literal string `( ... )`, returning the offset
// after `)`, or -1 if the string is unclosed before a top-level boundary/EOF.
function skipClosedLiteral(bytes, open) {
  let depth = 1;
  let i = open + 1;
  while (i < bytes.length && depth > 0) {
    if (i > open + 1 && isTopLevelBoundary(bytes, i)) return -1;
    const byte = bytes[i];
    if (byte === BACKSLASH) { i += 2; continue; }
    if (byte === LPAREN) depth += 1;
    else if (byte === RPAREN) { depth -= 1; if (depth === 0) return i + 1; }
    i += 1;
  }
  return -1;
}

// Advance past a closed PDF hex string `< ... >`, returning the offset after
// `>`, or -1 if unclosed before a top-level boundary/EOF.
function skipClosedHex(bytes, open) {
  let i = open + 1;
  while (i < bytes.length) {
    if (i > open + 1 && isTopLevelBoundary(bytes, i)) return -1;
    if (bytes[i] === RANGLE) return i + 1;
    i += 1;
  }
  return -1;
}

// Locate the end of an object starting after `num gen obj`, skipping closed
// literal/hex strings so `endobj` inside a string value does not truncate the
// object prematurely. Never crosses into a following top-level PDF section
// (`N G obj`, `xref`, `trailer`, `%%EOF`) so an object missing `endobj` cannot
// expand into subsequent objects or streams.
function findObjectEnd(bytes, bodyStart) {
  let i = bodyStart;
  while (i < bytes.length) {
    if (i > bodyStart && isTopLevelBoundary(bytes, i)) return -1;
    const byte = bytes[i];
    if (byte === LPAREN) {
      const closed = skipClosedLiteral(bytes, i);
      i = closed > 0 ? closed : i + 1;
      continue;
    }
    if (byte === LANGLE && bytes[i + 1] !== LANGLE) {
      const closed = skipClosedHex(bytes, i);
      i = closed > 0 ? closed : i + 1;
      continue;
    }
    if ((i === bodyStart || isPdfBoundary(bytes[i - 1])) && matchesTokenAt(bytes, i, END_OBJ)) {
      return i + END_OBJ.length;
    }
    i += 1;
  }
  return -1;
}

// The byte range [start, end) of `num gen obj ... endobj`, requiring a real
// delimiter before the header so `1 0 obj` never matches inside `11 0 obj`.
function findObject(bytes, num, gen) {
  const header = Buffer.from(`${num} ${gen} obj`, 'latin1');
  let from = 0;
  for (;;) {
    const start = bytes.indexOf(header, from);
    if (start < 0) return null;
    if (start === 0 || isWhitespace(bytes[start - 1])) {
      const end = findObjectEnd(bytes, start + header.length);
      if (end < 0) return null;
      return [start, end];
    }
    from = start + header.length;
  }
}

// Blank metadata string values found strictly inside [start, end). The Info
// object is a plain dictionary object, never a stream, so this can never touch
// stream bytes.
function blankKeysInRegion(bytes, start, end, removedSet) {
  for (const key of PDF_META_KEYS) {
    const token = Buffer.from(`/${key}`, 'latin1');
    let from = start;
    for (;;) {
      const at = bytes.indexOf(token, from);
      if (at < 0 || at >= end) break;
      const after = at + token.length;
      // The next byte must delimit the key, so `/Creator` never matches inside
      // `/CreatorTool`.
      const next = bytes[after];
      const delimited = next === undefined || isWhitespace(next) || next === LPAREN || next === LANGLE;
      if (delimited && blankValueAfter(bytes, after, end)) removedSet.add(`pdf:${key}`);
      from = after;
    }
  }
}

function cleanPdf(buf) {
  if (!detectPdf(buf)) return { cleaned: buf, removed: [], partial: true, encrypted: false };
  // An encrypted PDF stores its strings as ciphertext; blanking them would not
  // reliably erase the plaintext and could confuse a reader. Leave it untouched.
  if (isEncrypted(buf)) {
    return { cleaned: buf, removed: [], partial: true, encrypted: true };
  }

  // Redact only inside the Document Info object(s) named by the trailer. If the
  // Info dictionary lives in a compressed object stream it is not reachable in
  // the raw bytes, and nothing is blanked (honestly partial).
  const targets = infoTargets(buf);
  if (targets.length === 0) return { cleaned: buf, removed: [], partial: true, encrypted: false };

  const bytes = Buffer.from(buf); // never mutate the caller's buffer
  const removedSet = new Set();
  for (const [num, gen] of targets) {
    const region = findObject(bytes, num, gen);
    if (region) blankKeysInRegion(bytes, region[0], region[1], removedSet);
  }
  const removed = [...removedSet];
  return { cleaned: removed.length > 0 ? bytes : buf, removed, partial: true, encrypted: false };
}

function inspectPdf(buf) {
  const { removed, partial, encrypted } = cleanPdf(buf);
  return { format: 'pdf', partial, encrypted, findings: removed, suspicious: removed.length > 0 };
}

module.exports = {
  detectPdf,
  cleanPdf,
  inspectPdf,
  PDF_META_KEYS,
};
