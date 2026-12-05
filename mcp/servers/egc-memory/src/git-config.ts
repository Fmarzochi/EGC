// The text of a git config, read as git reads it: its lines, their sections
// and assignments, and the urls of the remotes that name a project. Pure
// functions over the text; the repository itself is read by branch-state.

export interface RemoteUrls {
  origin: string | null;
  upstream: string | null;
}

const CONFIG_ESCAPES: Record<string, string> = { n: '\n', t: '\t', b: '\b' };

// The value of a config assignment as git reads it: quotes may open and
// close anywhere and are dropped, a backslash escapes the next character
// (\n, \t and \b as git does, anything else literally), and # or ; outside
// quotes starts a comment. A scan rather than a pattern, so a hostile line
// cannot make the parser backtrack.
function configValue(raw: string): string {
  let out = '';
  let quoted = false;
  for (let index = 0; index < raw.length; index += 1) {
    const char = raw[index];
    if (char === '\\') {
      index += 1;
      if (index < raw.length) out += CONFIG_ESCAPES[raw[index]] ?? raw[index];
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && (char === '#' || char === ';')) break;
    out += char;
  }
  return out.trim();
}

// The index of the bracket that closes a section header, outside quotes
// and escapes; -1 when the line has none.
function closingBracket(line: string): number {
  let quoted = false;
  for (let index = 1; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (char === ']' && !quoted) {
      return index;
    }
  }
  return -1;
}

// The index of the quote that closes the one at `open`, a backslash escaping
// the character after it; -1 when none does.
function closingQuote(text: string, open: number): number {
  for (let index = open + 1; index < text.length; index += 1) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === '"') return index;
  }
  return -1;
}

// The name of a section, of the characters git allows, followed by the
// whitespace git accepts between it and a quoted subsection: space, tab and
// carriage return, nothing wider.
const SECTION_HEAD = /^[A-Za-z0-9.-]+[ \t\r]+$/;

// A subsection name between quotes: a backslash escapes the next character
// and is dropped, as git reads it.
function unescapeSubsection(text: string): string {
  let out = '';
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === '\\' && index + 1 < text.length) index += 1;
    out += text[index];
  }
  return out;
}

interface ConfigSection {
  name: string;
  subsection: string | null;
  rest: string;
}

// The section a config header line opens: [name], [name "subsection"] or
// the deprecated [name.subsection], whose subsection compares
// case-insensitively; the name is lower-cased as git compares it. `rest` is
// what follows the closing bracket on the same line, which git reads as an
// assignment or a comment. Null for any other line.
function configSection(line: string): ConfigSection | null {
  if (!line.startsWith('[')) return null;
  const close = closingBracket(line);
  if (close < 0) return null;
  const inner = line.slice(1, close);
  const rest = line.slice(close + 1).trim();
  const quote = inner.indexOf('"');
  if (quote >= 0) {
    const closing = closingQuote(inner, quote);
    const head = inner.slice(0, quote);
    // One name, whitespace, then one quoted subsection whose closing quote
    // ends the header, as git requires: [remote "origin" junk], [remote
    // "origin" "extra"], [remote x "origin"] and [remote"origin"] open no
    // section.
    if (closing !== inner.length - 1 || !SECTION_HEAD.test(head)) return null;
    return { name: head.trim().toLowerCase(), subsection: unescapeSubsection(inner.slice(quote + 1, closing)), rest };
  }
  const dot = inner.indexOf('.');
  if (dot >= 0) return { name: inner.slice(0, dot).trim().toLowerCase(), subsection: inner.slice(dot + 1).trim().toLowerCase(), rest };
  return { name: inner.trim().toLowerCase(), subsection: null, rest };
}

// The value a config line gives to `key`, or null when the line sets
// another key or is not an assignment.
function configEntry(line: string, key: string): string | null {
  if (line.slice(0, key.length).toLowerCase() !== key) return null;
  const rest = line.slice(key.length).trimStart();
  return rest.startsWith('=') ? configValue(rest.slice(1)) : null;
}

// Whether a comment starts on the line, outside quotes and escapes: git
// reads a comment to the end of its line, a trailing backslash included.
function hasComment(line: string): boolean {
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (char === '\\') {
      index += 1;
    } else if (char === '"') {
      quoted = !quoted;
    } else if (!quoted && (char === '#' || char === ';')) {
      return true;
    }
  }
  return false;
}

// The lines of a config as git reads them: a line that ends with an odd
// number of backslashes continues on the next one, unless a comment started
// on it.
function configLines(config: string): string[] {
  const lines: string[] = [];
  let pending = '';
  for (const line of config.split(/\r?\n/)) {
    let backslashes = 0;
    while (backslashes < line.length && line[line.length - 1 - backslashes] === '\\') backslashes += 1;
    if (backslashes % 2 === 1 && !hasComment(pending + line)) {
      pending += line.slice(0, -1);
      continue;
    }
    lines.push(pending + line);
    pending = '';
  }
  if (pending) lines.push(pending);
  return lines;
}

function isConfigComment(line: string): boolean {
  return !line || line.startsWith('#') || line.startsWith(';');
}

// The first url of [remote "origin"] and of [remote "upstream"] in the text
// of a git config, read as git reads it; include directives are not
// followed, so a remote declared only in an included file is not seen.
export function remoteUrlsFromConfig(config: string): RemoteUrls {
  const urls: RemoteUrls = { origin: null, upstream: null };
  let remote: keyof RemoteUrls | null = null;
  for (const rawLine of configLines(config)) {
    let line = rawLine.trim();
    if (isConfigComment(line)) continue;
    // Git reads any number of headers on one line, then an assignment.
    for (let section = configSection(line); section; section = configSection(line)) {
      remote = section.name === 'remote' && (section.subsection === 'origin' || section.subsection === 'upstream') ? section.subsection : null;
      line = section.rest;
    }
    // A header git rejects closes the section open before it: the
    // assignments after it name no remote (git reads none of such a file).
    if (line.startsWith('[')) {
      remote = null;
      continue;
    }
    if (isConfigComment(line) || remote === null || urls[remote]) continue;
    const url = configEntry(line, 'url');
    if (url) urls[remote] = url;
  }
  return urls;
}

// The url that names the project: the one of [remote "upstream"] when the
// checkout is a fork (a fork and the repository it was forked from share one
// memory), else the one of [remote "origin"]; null when the config names
// neither, and the project then keeps its path slug.
export function originUrlFromConfig(config: string): string | null {
  const urls = remoteUrlsFromConfig(config);
  return urls.upstream ?? urls.origin;
}
