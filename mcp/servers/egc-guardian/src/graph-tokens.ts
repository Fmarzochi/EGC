// The tokens of a JavaScript or TypeScript source: what graph-extract.ts reads declarations from.

// ctl marks a ) that closes the head of if, for, while or with, and a } that closes a block
// (not an object literal): a regex literal may follow either. It also marks a > that no < waits for:
// that one is an operator, and closes no type arguments. at is where a punctuator stands in the source.
export interface Tok { t: 'id' | 'str' | 'lit' | 'p'; v: string; line: number; at?: number; ctl?: boolean }

export const REGEX_AFTER_KEYWORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
const CONTROL_HEAD = new Set(['if', 'for', 'while', 'with']);
// A { after one of these opens a block, not an object literal.
const BLOCK_KEYWORDS = new Set(['else', 'do', 'try', 'finally']);

const isIdStart = (c: string): boolean => /[A-Za-z_$]/.test(c) || (c.codePointAt(0) ?? 0) > 127;
const isIdPart = (c: string): boolean => /[\w$]/.test(c) || (c.codePointAt(0) ?? 0) > 127;
export const isOpen = (tk?: Tok): boolean => !!tk && tk.t === 'p' && (tk.v === '{' || tk.v === '(' || tk.v === '[');
export const isId = (tk: Tok | undefined, v?: string): boolean => !!tk && tk.t === 'id' && (v === undefined || tk.v === v);
export const isP = (tk: Tok | undefined, v: string): boolean => !!tk && tk.t === 'p' && tk.v === v;

const INTERPOLATION_START = '${';

function regexAllowed(prev: Tok | undefined): boolean {
  if (!prev) return true;
  if (prev.t === 'id') return REGEX_AFTER_KEYWORD.has(prev.v);
  if (prev.t === 'str') return false;
  // The marker left where a ${ opened an expression: what follows it starts a statement-like position.
  if (prev.t === 'lit') return prev.v === INTERPOLATION_START;
  if (prev.v === ')' || prev.v === '}') return prev.ctl === true;
  // A / right after < is a JSX closing tag, not a regex.
  return prev.v !== ']' && prev.v !== '<';
}

export function tokenize(src: string): Tok[] {
  const toks: Tok[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;

  function skipString(q: string): string {
    i++;
    let v = '';
    while (i < n && src[i] !== q && src[i] !== '\n') {
      if (src[i] === '\\') {
        if (src[i + 1] === '\n') line++;
        v += src[i + 1] ?? '';
        i += 2;
        continue;
      }
      v += src[i];
      i++;
    }
    if (src[i] === q) i++;
    return v;
  }
  // Reads template text up to the closing backtick or the next ${. True when it
  // stopped at a ${, whose code follows as ordinary tokens.
  function scanTemplateText(): boolean {
    while (i < n && src[i] !== '`') {
      if (src[i] === '\\') {
        if (src[i + 1] === '\n') line++;
        i += 2;
        continue;
      }
      if (src[i] === '\n') line++;
      if (src[i] === '$' && src[i + 1] === '{') {
        i += 2;
        return true;
      }
      i++;
    }
    i++;
    return false;
  }

  function skipBlockComment(): void {
    i += 2;
    while (i < n && !(src[i] === '*' && src[i + 1] === '/')) {
      if (src[i] === '\n') line++;
      i++;
    }
    i += 2;
  }
  // Consumes whitespace and comments; true when it consumed something.
  function skipTrivia(c: string): boolean {
    if (c === '\n') { line++; i++; return true; }
    if (c === ' ' || c === '\t' || c === '\r') { i++; return true; }
    if (c === '/' && src[i + 1] === '/') {
      while (i < n && src[i] !== '\n') i++;
      return true;
    }
    if (c === '/' && src[i + 1] === '*') {
      skipBlockComment();
      return true;
    }
    return false;
  }
  function skipRegex(): void {
    let inClass = false;
    i++;
    while (i < n && src[i] !== '\n') {
      if (src[i] === '\\') { i += 2; continue; }
      if (src[i] === '[') inClass = true;
      else if (src[i] === ']') inClass = false;
      else if (src[i] === '/' && !inClass) { i++; break; }
      i++;
    }
    while (i < n && /[a-z]/.test(src[i])) i++;
  }
  function readWhile(from: number, test: (ch: string) => boolean): number {
    let j = from;
    while (j < n && test(src[j])) j++;
    return j;
  }

  const parens: boolean[] = [];
  const blocks: boolean[] = [];
  // The brace depth at each ${ still open: the } that brings the depth back is its end.
  const interpolations: number[] = [];
  let braces = 0;

  function openBrace(): void {
    const prev = toks.at(-1);
    const block = prev === undefined
      || (prev.t === 'p' && (prev.v === ')' || prev.v === ';' || prev.v === '{' || prev.v === '}'))
      || (prev.t === 'id' && BLOCK_KEYWORDS.has(prev.v));
    blocks.push(block);
    braces++;
  }
  // The } that ends a ${ is not a token: the template text goes on from it.
  function closesInterpolation(): boolean {
    if (interpolations.length === 0 || interpolations.at(-1) !== braces) return false;
    interpolations.pop();
    i++;
    if (scanTemplateText()) openInterpolation();
    else toks.push({ t: 'lit', v: '', line });
    return true;
  }
  // A ${ opens an expression: a / right after it starts a regex, which the marker token tells regexAllowed.
  function openInterpolation(): void {
    interpolations.push(braces);
    toks.push({ t: 'lit', v: INTERPOLATION_START, line });
  }
  function pushPunct(c: string): void {
    const tk: Tok = { t: 'p', v: c, line, at: i };
    if (c === '(') {
      const prev = toks.at(-1);
      parens.push(prev?.t === 'id' && CONTROL_HEAD.has(prev.v));
    } else if (c === ')') {
      tk.ctl = parens.pop() === true;
    } else if (c === '{') {
      openBrace();
    } else if (c === '}') {
      if (closesInterpolation()) return;
      braces = Math.max(0, braces - 1);
      tk.ctl = blocks.pop() === true;
    }
    toks.push(tk);
    i++;
  }

  while (i < n) {
    const c = src[i];
    if (skipTrivia(c)) continue;
    const at = line;
    if (c === '"' || c === "'") {
      toks.push({ t: 'str', v: skipString(c), line: at });
    } else if (c === '`') {
      i++;
      toks.push({ t: 'lit', v: '', line: at });
      if (scanTemplateText()) openInterpolation();
    } else if (c === '/' && regexAllowed(toks.at(-1))) {
      skipRegex();
      toks.push({ t: 'lit', v: '', line: at });
    } else if (isIdStart(c)) {
      const j = readWhile(i + 1, isIdPart);
      toks.push({ t: 'id', v: src.slice(i, j), line });
      i = j;
    } else if (c >= '0' && c <= '9') {
      const j = readWhile(i + 1, ch => /[\w.]/.test(ch));
      toks.push({ t: 'lit', v: '', line });
      i = j;
    } else {
      pushPunct(c);
    }
  }
  markOperators(src, toks);
  return toks;
}

export function pairBrackets(toks: Tok[]): number[] {
  const match = new Array<number>(toks.length).fill(-1);
  const stack: number[] = [];
  toks.forEach((tk, k) => {
    if (tk.t !== 'p') return;
    if (tk.v === '{' || tk.v === '(' || tk.v === '[') {
      stack.push(k);
    } else if (tk.v === '}' || tk.v === ')' || tk.v === ']') {
      const open = stack.pop();
      if (open !== undefined) {
        match[open] = k;
        match[k] = open;
      }
    }
  });
  return match;
}

// Marks each > that closes no type arguments. It reads tokens and not text, so no comment or string is in its way.
function markOperators(src: string, toks: Tok[]): void {
  const match = pairBrackets(toks);
  const charBy = (k: number, offset: number): string | undefined => src[(toks[k].at ?? 0) + offset];
  const closesList = (k: number): boolean => isP(toks[k], '>') && charBy(k, -1) !== '=';

  // The > that closes each <, -1 for none. One search answers for every < it passes, so no token is read twice.
  const closers = new Map<number, number>();
  function findClosers(open: number): void {
    const waiting: number[] = [];
    let k = open;
    while (k < toks.length && !isP(toks[k], ';') && !(match[k] >= 0 && match[k] < k)) {
      if (isP(toks[k], '<')) waiting.push(k);
      else if (closesList(k)) {
        closers.set(waiting.pop() ?? open, k);
        if (waiting.length === 0) return;
      }
      if (isOpen(toks[k]) && match[k] < 0) break;
      k = isOpen(toks[k]) ? match[k] + 1 : k + 1;
    }
    for (const at of waiting) closers.set(at, -1);
  }

  // True when the < at k starts the type parameters of a function type, as the second < of Foo<<T>() => T>:
  // a name, then what may follow one in such a list, and a ( after the > that closes it.
  function opensGenericType(k: number): boolean {
    const name = isId(toks[k + 1], 'const') && isId(toks[k + 2]) ? k + 2 : k + 1;
    const next = name + 1;
    if (!isId(toks[name]) || next >= toks.length) return false;
    const isDefault = isP(toks[next], '=') && charBy(next, 1) !== '=' && charBy(next, 1) !== '>';
    if (!isDefault && !isP(toks[next], ',') && !isP(toks[next], '>') && !isId(toks[next], 'extends')) return false;
    if (!closers.has(k)) findClosers(k);
    const end = closers.get(k) ?? -1;
    return end >= 0 && isP(toks[end + 1], '(');
  }

  // True when the < at k is one of a << and no generic function type starts at the second.
  function inShift(k: number): boolean {
    if (charBy(k, -1) === '<') return !opensGenericType(k);
    return charBy(k, 1) === '<' && !opensGenericType(k + 1);
  }

  // The bracket depth of each < that may still be closed by a >.
  const angles: number[] = [];
  let depth = 0;
  function dropAngles(from: number): void {
    while (angles.length > 0 && (angles.at(-1) ?? 0) >= from) angles.pop();
  }
  // A < or > of a shift or of <= opens and closes nothing, and neither does the > of =>. No type holds
  // && or ||, so a < before one of them was a comparison.
  toks.forEach((tk, k) => {
    if (tk.t !== 'p') return;
    const c = tk.v;
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') dropAngles(depth--);
    else if (c === '<') {
      if (charBy(k, 1) !== '=' && !inShift(k)) angles.push(depth);
    } else if (closesList(k)) {
      if (angles.at(-1) === depth) angles.pop();
      else tk.ctl = true;
    } else if (c === ';' || ((c === '&' || c === '|') && charBy(k, -1) === c)) dropAngles(depth);
  });
}
