// The tokens of a JavaScript or TypeScript source: what graph-extract.ts reads declarations from.

// ctl marks a ) that closes the head of if, for, while or with, and a } that closes a block
// (not an object literal): a regex literal may follow either. It also marks a > that no < waits for:
// that one is an operator, and closes no type arguments.
export interface Tok { t: 'id' | 'str' | 'lit' | 'p'; v: string; line: number; ctl?: boolean }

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

// How the type parameters of a generic function type start, as in Foo<<T>() => T>, where two < open two lists.
const GENERIC_HEAD = /<\s*(?:const\s+)?[A-Za-z_$\u0080-\uffff][\w$\u0080-\uffff]*\s*(?:[,>]|=(?![=>])|\bextends\b)/y;
// A longer list is taken for a shift, so that a file of bare << is not searched to its end for each one.
const MAX_GENERIC_HEAD = 400;

// The index after the string that opens at from, or end when it does not close before it.
function afterQuoted(src: string, from: number, end: number): number {
  let at = from + 1;
  while (at < end && src[at] !== src[from]) at += src[at] === '\\' ? 2 : 1;
  return at + 1;
}

// True when the < at open starts the type parameters of a function type: a list that closes before a (.
function opensGenericType(src: string, open: number): boolean {
  GENERIC_HEAD.lastIndex = open;
  if (!GENERIC_HEAD.test(src)) return false;
  const end = Math.min(src.length, open + MAX_GENERIC_HEAD);
  let lists = 0;
  let brackets = 0;
  for (let at = open; at < end; ) {
    const c = src[at];
    if (c === '"' || c === "'" || c === '`') {
      at = afterQuoted(src, at, end);
      continue;
    }
    if (c === '<') lists++;
    else if (c === '>' && src[at - 1] !== '=') lists--;
    else if ('([{'.includes(c)) brackets++;
    else if (')]}'.includes(c)) brackets--;
    if (brackets < 0 || (c === ';' && brackets === 0)) return false;
    at++;
    if (lists === 0) return /^\s*\(/.test(src.slice(at, end));
  }
  return false;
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

  // The bracket depth of each < that may still be closed by a >.
  const angles: number[] = [];
  let depth = 0;
  function dropAngles(from: number): void {
    while (angles.length > 0 && (angles.at(-1) ?? 0) >= from) angles.pop();
  }
  // The second < of the last << that was looked at, and whether it was a shift: both of its < ask.
  let shiftAt = -1;
  let isShift = false;
  // True when the < here is one of a << and no generic function type starts at the second.
  function inShift(): boolean {
    const second = src[i - 1] === '<' ? i : i + 1;
    if (src[second - 1] !== '<' || src[second] !== '<') return false;
    if (second !== shiftAt) {
      shiftAt = second;
      isShift = !opensGenericType(src, second);
    }
    return isShift;
  }
  // A < or > of a shift or of <= opens and closes nothing, and neither does the > of =>. No type holds
  // && or ||, so a < before one of them was a comparison.
  function trackAngles(tk: Tok): void {
    const c = tk.v;
    const before = src[i - 1];
    if (c === '(' || c === '[' || c === '{') depth++;
    else if (c === ')' || c === ']' || c === '}') dropAngles(depth--);
    else if (c === '<') {
      if (src[i + 1] !== '=' && !inShift()) angles.push(depth);
    } else if (c === '>' && before !== '=') {
      if (angles.at(-1) === depth) angles.pop();
      else tk.ctl = true;
    } else if (c === ';' || ((c === '&' || c === '|') && before === c)) dropAngles(depth);
  }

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
    const tk: Tok = { t: 'p', v: c, line };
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
    trackAngles(tk);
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
