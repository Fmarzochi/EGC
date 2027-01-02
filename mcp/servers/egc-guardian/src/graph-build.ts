import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { extractFile, type ExtractResult } from './graph-extract.js';
import type { EdgeRow, GraphData, GraphStore, SymbolRow } from './graph-store.js';

export interface BuildOptions {
  maxFiles?: number;
  maxMs?: number;
  maxFileBytes?: number;
  isProtectedPath?: (absPath: string) => boolean;
  // Reads the symbols of one file; extractFile unless a caller needs another.
  extract?: (text: string) => ExtractResult;
}
// buildGraph's own default deadline; a caller waiting on another process's
// build (withBuildLock's waitMs) must wait at least this long, or it gives up
// on builds that are simply still running within their own budget.
export const DEFAULT_BUILD_MAX_MS = 20000;
// failed counts the files the extractor threw on. They are left out of the
// graph, so a build with any is partial, not ok.
export interface BuildResult { status: 'ok' | 'partial'; files: number; refreshed: number; removed: number; failed: number; buildMs: number }

const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
export const TEXT_EXT = /\.(?:[cm]?[jt]sx?|md|json|ya?ml|sh|txt|toml)$/i;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'out', 'coverage', '.next', '.nuxt', '.turbo', '.cache', '.svn', '.hg', '.idea', '.vscode']);
const TS_SWAP: Record<string, string[]> = { '.js': ['.ts', '.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'], '.jsx': ['.tsx'] };
const TRY_EXT = ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.mts', '.cts'];

type IgnoreFn = (rel: string, isDir: boolean) => boolean;
// Like IgnoreFn, but null when no rule of the file spoke about the path, so a
// deeper .gitignore can override a shallower one the way Git applies them.
type IgnoreDecision = (rel: string, isDir: boolean) => boolean | null;

// Rules with more wildcards than this are matched without backtracking: a regex
// built from many `*` or `**/` groups can take longer than the age of the
// project to judge one path, and a .gitignore comes from the repository.
const REGEX_WILDCARD_LIMIT = 2;
const MAX_PATTERN_LENGTH = 1024;
export const MAX_GITIGNORE_BYTES = 1024 * 1024;

interface RuleShape { body: string; rooted: boolean; dirOnly: boolean }

function shapeOf(raw: string): RuleShape {
  let pat = raw;
  const dirOnly = pat.endsWith('/');
  if (dirOnly) pat = pat.slice(0, -1);
  const rooted = pat.startsWith('/') || pat.includes('/');
  if (pat.startsWith('/')) pat = pat.slice(1);
  return { body: pat, rooted, dirOnly };
}

// The rule as one regular expression. Fine for a rule with few wildcards.
// (Exported for tests, which check it agrees with the matcher below.)
export function compileRuleRegex(raw: string): IgnoreFn {
  const { body: pat, rooted, dirOnly } = shapeOf(raw);
  // `**/` is any number of directories, none included; a bare `**` is anything.
  const body = pat
    .replaceAll(/[.+^${}()|[\]\\]/g, String.raw`\$&`)
    .replaceAll('**/', '\u0001')
    .replaceAll('**', '\u0002')
    .replaceAll('*', '[^/]*')
    .replaceAll('?', '[^/]')
    .replaceAll('\u0001', '(?:.*/)?')
    .replaceAll('\u0002', '.*');
  const re = new RegExp(`${rooted ? '^' : '(?:^|/)'}${body}${dirOnly ? '/' : '(?:/|$)'}`);
  return (rel, isDir) => re.test(dirOnly && isDir ? rel + '/' : rel);
}

type GlobToken =
  | { k: 'lit'; c: string }
  | { k: 'one' }
  | { k: 'star' }
  | { k: 'glob' }
  | { k: 'dirs' }
  | { k: 'dirsBody' };

// Adds a run of stars: `**/` is two tokens, `dirs` (take it or skip it) and
// `dirsBody` (any text up to a slash); a longer run or a star next to a `**`
// is one `glob`; a single star is a `star`. Neighbours are merged so the
// token list stays short.
function pushStars(tokens: GlobToken[], run: number, dirs: boolean): void {
  const prev = tokens.at(-1)?.k;
  if (dirs) {
    if (prev !== 'dirsBody') tokens.push({ k: 'dirs' }, { k: 'dirsBody' });
  } else if (run >= 2 || prev === 'glob') {
    if (prev === 'star') tokens.pop();
    if (tokens.at(-1)?.k !== 'glob') tokens.push({ k: 'glob' });
  } else if (prev !== 'star') {
    tokens.push({ k: 'star' });
  }
}

// Reads the run of stars that starts at `start` and returns where the next token starts.
function pushStarRun(tokens: GlobToken[], pat: string, start: number): number {
  let run = 1;
  while (pat[start + run] === '*') run++;
  const after = start + run;
  if (run >= 2 && pat[after] === '/') {
    // The last two stars and the slash are the directories; any stars before them are a plain wildcard.
    if (run > 2) pushStars(tokens, run - 2, false);
    pushStars(tokens, 2, true);
    return after + 1;
  }
  pushStars(tokens, run, false);
  return after;
}

function globTokens(pat: string, dirOnly: boolean): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let i = 0; i < pat.length; ) {
    const c = pat[i];
    if (c === '*') {
      i = pushStarRun(tokens, pat, i);
    } else {
      tokens.push(c === '?' ? { k: 'one' } : { k: 'lit', c });
      i++;
    }
  }
  if (dirOnly) tokens.push({ k: 'lit', c: '/' });
  return tokens;
}

// What one pattern position does at one character: marks the positions alive
// in this column (cur, for moves that eat nothing) and in the next (next).
function step(t: GlobToken, i: number, ch: string, cur: Uint8Array, next: Uint8Array): void {
  const eatsAny = ch !== '';
  const eatsInSegment = eatsAny && ch !== '/';
  switch (t.k) {
    case 'lit':
      if (ch === t.c) next[i + 1] = 1;
      break;
    case 'one':
      if (eatsInSegment) next[i + 1] = 1;
      break;
    case 'star':
      cur[i + 1] = 1;
      if (eatsInSegment) next[i] = 1;
      break;
    case 'glob':
      cur[i + 1] = 1;
      if (eatsAny) next[i] = 1;
      break;
    case 'dirs':
      cur[i + 1] = 1;
      cur[i + 2] = 1;
      break;
    case 'dirsBody':
      if (!eatsAny) break;
      next[i] = 1;
      if (ch === '/') next[i + 1] = 1;
      break;
  }
}

// The same rule matched without backtracking: every position of the path is
// visited once with the set of pattern positions still alive, so the cost is
// the pattern length times the path length, whatever the wildcards are.
// (Exported for tests, which check it agrees with the regex above.)
const startsHere = (s: string, j: number, rooted: boolean): boolean => j === 0 || (!rooted && s[j - 1] === '/');
const endsHere = (s: string, j: number, dirOnly: boolean): boolean => dirOnly || j === s.length || s[j] === '/';

export function compileRuleGlob(raw: string): IgnoreFn {
  const { body: pat, rooted, dirOnly } = shapeOf(raw);
  const tokens = globTokens(pat, dirOnly);
  const p = tokens.length;
  if (p === 0) return () => false;
  return (rel, isDir) => {
    const s = dirOnly && isDir ? rel + '/' : rel;
    const n = s.length;
    let cur = new Uint8Array(p + 2);
    let next = new Uint8Array(p + 2);
    for (let j = 0; j <= n; j++) {
      if (startsHere(s, j, rooted)) cur[0] = 1;
      next.fill(0);
      const ch = j < n ? s[j] : '';
      for (let i = 0; i < p; i++) if (cur[i]) step(tokens[i], i, ch, cur, next);
      if (cur[p] && endsHere(s, j, dirOnly)) return true;
      [cur, next] = [next, cur];
    }
    return false;
  };
}

function wildcardCount(raw: string): number {
  return (raw.match(/\*+|\?/g) ?? []).length;
}

function compileRule(raw: string): IgnoreFn | null {
  if (raw.length > MAX_PATTERN_LENGTH) return null;
  return wildcardCount(raw) <= REGEX_WILDCARD_LIMIT ? compileRuleRegex(raw) : compileRuleGlob(raw);
}

export function makeIgnoreDecision(gitignoreText: string): IgnoreDecision {
  const rules = gitignoreText
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .map(l => ({ negate: l.startsWith('!'), pattern: l.startsWith('!') ? l.slice(1) : l }))
    .filter(r => r.pattern !== '')
    .map(r => ({ negate: r.negate, match: compileRule(r.pattern) }))
    .filter((r): r is { negate: boolean; match: IgnoreFn } => r.match !== null);
  return (rel, isDir) => {
    let ignored: boolean | null = null;
    for (const rule of rules) if (rule.match(rel, isDir)) ignored = !rule.negate;
    return ignored;
  };
}

export function makeIgnore(gitignoreText: string): IgnoreFn {
  const decide = makeIgnoreDecision(gitignoreText);
  return (rel, isDir) => decide(rel, isDir) === true;
}

// The rules Git applies to the whole project before any per-directory file:
// .git/info/exclude (lowest precedence), then the root .gitignore. Each is
// read like any project file: a link or a named pipe is not followed, an
// oversized file is dropped, a missing one contributes nothing. In a linked
// worktree .git is a pointer file to a directory outside the project, and
// that exclude list is not read: the walk never reads outside the root,
// and an exclude list only trims the index, it never guards it.
export async function loadRootIgnore(root: string): Promise<IgnoreFn> {
  const sources = ['.git/info/exclude', '.gitignore'];
  const texts = await Promise.all(sources.map(rel => readFileWithin(root, rel, MAX_GITIGNORE_BYTES)));
  const decisions = texts.filter((text): text is string => text !== null).map(makeIgnoreDecision);
  return (rel, isDir) => ignoredBy(() => false, decisions, rel, isDir);
}

// The verdict of the root rules overridden, shallowest first, by every
// nested .gitignore that speaks about the path.
function ignoredBy(ignore: IgnoreFn, chain: IgnoreDecision[], rel: string, isDir: boolean): boolean {
  let ignored = ignore(rel, isDir);
  for (const decide of chain) {
    const d = decide(rel, isDir);
    if (d !== null) ignored = d;
  }
  return ignored;
}

// What the walk does with one directory entry: descend into it, index it, or
// pass it by (a link, a skipped or ignored directory, a file the caller does
// not accept, an ignored file).
type EntryKind = 'dir' | 'file' | 'skip';

function classifyEntry(
  entry: fs.Dirent,
  childRel: string,
  ignore: IgnoreFn,
  chain: IgnoreDecision[],
  accept: (name: string) => boolean
): EntryKind {
  if (entry.isSymbolicLink()) return 'skip';
  if (entry.isDirectory()) {
    return !SKIP_DIRS.has(entry.name) && !ignoredBy(ignore, chain, childRel, true) ? 'dir' : 'skip';
  }
  return entry.isFile() && accept(entry.name) && !ignoredBy(ignore, chain, childRel, false) ? 'file' : 'skip';
}

function compareNames(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

// A directory's entries in a stable order, or null when it cannot be read
// (removed meanwhile, unreadable): the walk goes on with the rest.
async function readEntries(root: string, rel: string): Promise<fs.Dirent[] | null> {
  try {
    const entries = await fs.promises.readdir(path.join(root, rel), { withFileTypes: true });
    return entries.sort((x, y) => compareNames(x.name, y.name));
  } catch {
    return null;
  }
}

// A .gitignore inside a directory speaks about paths relative to that
// directory and overrides the files above it for the paths it names.
function scopedDecision(dirRel: string, decide: IgnoreDecision): IgnoreDecision {
  const prefix = dirRel + '/';
  return (rel, isDir) => (rel.startsWith(prefix) ? decide(rel.slice(prefix.length), isDir) : null);
}

async function nestedIgnore(root: string, dirRel: string): Promise<IgnoreDecision | null> {
  const text = await readFileWithin(root, `${dirRel}/.gitignore`, MAX_GITIGNORE_BYTES);
  return text === null ? null : scopedDecision(dirRel, makeIgnoreDecision(text));
}

export function resolveSpecifier(fromFile: string, specifier: string, fileSet: Set<string>): string | null {
  if (!specifier.startsWith('./') && !specifier.startsWith('../') && specifier !== '.' && specifier !== '..') return null;
  let base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), specifier));
  if (base === '..' || base.startsWith('../')) return null;
  if (base === '.') base = '';
  const prefix = base ? base + '/' : '';
  const candidates: string[] = base ? [base] : [];
  const ext = path.posix.extname(base);
  if (base && TS_SWAP[ext]) for (const e of TS_SWAP[ext]) candidates.push(base.slice(0, -ext.length) + e);
  if (base) for (const e of TRY_EXT) candidates.push(base + e);
  for (const e of TRY_EXT) candidates.push(`${prefix}index${e}`);
  return candidates.find(c => fileSet.has(c)) ?? null;
}

function groupByFile<T extends { file: string }>(rows: T[]): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const list = out.get(row.file);
    if (list) list.push(row);
    else out.set(row.file, [row]);
  }
  return out;
}

type BindingTarget = { target: string; imported: string };
type AddEdge = (src: string, dst: string, kind: EdgeRow['kind']) => void;

interface EdgeContext {
  fileSet: Set<string>;
  byFile: Map<string, SymbolRow[]>;
  importsByFile: Map<string, GraphData['imports']>;
}

function findExport(ctx: EdgeContext, file: string, name: string, depth: number): string | null {
  const sym = (ctx.byFile.get(file) ?? []).find(s => s.exported && s.name === name);
  if (sym) return `s:${sym.id}`;
  return depth >= 3 ? null : findReexport(ctx, file, name, depth);
}

function findReexport(ctx: EdgeContext, file: string, name: string, depth: number): string | null {
  for (const im of ctx.importsByFile.get(file) ?? []) {
    if (!im.reexport) continue;
    // An empty specifier is an alias of a symbol in this very file (export { a as b }).
    const target = im.specifier === '' ? file : resolveSpecifier(file, im.specifier, ctx.fileSet);
    if (!target) continue;
    const hit = findThroughBindings(ctx, target, im.bindings, name, depth);
    if (hit) return hit;
  }
  return null;
}

function findThroughBindings(
  ctx: EdgeContext,
  target: string,
  bindings: GraphData['imports'][number]['bindings'],
  name: string,
  depth: number
): string | null {
  for (const b of bindings) {
    let hit: string | null = null;
    if (b.local === name && b.imported !== '*') hit = findExport(ctx, target, b.imported, depth + 1);
    else if (b.local === '*' && b.imported === '*') hit = findExport(ctx, target, name, depth + 1);
    if (hit) return hit;
  }
  return null;
}

function refTarget(
  ctx: EdgeContext,
  s: SymbolRow,
  ref: string,
  sameFile: Map<string, SymbolRow>,
  bindingTarget: Map<string, BindingTarget>
): string | null {
  if (ref.startsWith('.')) {
    const cls = s.name.includes('.') ? s.name.split('.')[0] : null;
    const hit = cls ? sameFile.get(`${cls}.${ref.slice(1)}`) : undefined;
    return hit ? `s:${hit.id}` : null;
  }
  const dot = ref.indexOf('.');
  if (dot > 0) {
    const bt = bindingTarget.get(ref.slice(0, dot));
    return bt?.imported === '*' ? findExport(ctx, bt.target, ref.slice(dot + 1), 0) : null;
  }
  const bt = bindingTarget.get(ref);
  if (bt) return bt.imported === '*' ? `f:${bt.target}` : (findExport(ctx, bt.target, bt.imported, 0) ?? `f:${bt.target}`);
  const local = sameFile.get(ref);
  return local ? `s:${local.id}` : null;
}

function bindImports(ctx: EdgeContext, file: string, add: AddEdge): Map<string, BindingTarget> {
  const bindingTarget = new Map<string, BindingTarget>();
  for (const im of ctx.importsByFile.get(file) ?? []) {
    const target = resolveSpecifier(file, im.specifier, ctx.fileSet);
    if (!target) continue;
    add(`f:${file}`, `f:${target}`, 'import');
    if (im.reexport) continue;
    for (const b of im.bindings) bindingTarget.set(b.local, { target, imported: b.imported });
  }
  return bindingTarget;
}

function addRefEdges(ctx: EdgeContext, file: string, bindingTarget: Map<string, BindingTarget>, add: AddEdge): void {
  const syms = ctx.byFile.get(file) ?? [];
  const sameFile = new Map<string, SymbolRow>();
  for (const s of syms) if (!sameFile.has(s.name)) sameFile.set(s.name, s);
  for (const s of syms) {
    for (const ref of s.refs) {
      const hit = refTarget(ctx, s, ref, sameFile, bindingTarget);
      if (hit) add(`s:${s.id}`, hit, 'ref');
    }
  }
}

function edgeContext(data: Pick<GraphData, 'files' | 'symbols' | 'imports'>): EdgeContext {
  return {
    fileSet: new Set(data.files.map(f => f.path)),
    byFile: groupByFile(data.symbols),
    importsByFile: groupByFile(data.imports)
  };
}

export function computeEdges(data: Pick<GraphData, 'files' | 'symbols' | 'imports'>): EdgeRow[] {
  const ctx = edgeContext(data);
  const edges = new Map<string, EdgeRow>();
  const add: AddEdge = (src, dst, kind) => {
    if (src !== dst) edges.set(`${kind}|${src}|${dst}`, { src, dst, kind });
  };
  for (const file of data.files) {
    addRefEdges(ctx, file.path, bindImports(ctx, file.path, add), add);
  }
  return [...edges.values()];
}

// What an import names: the symbol when it is known (through re-exports too), the file when it is not.
// `imported` is null for an import that binds nothing (import './x').
export interface ImportLink { file: string; target: string; imported: string | null; reexport: boolean }

export function resolveImports(data: Pick<GraphData, 'files' | 'symbols' | 'imports'>): ImportLink[] {
  const ctx = edgeContext(data);
  const links: ImportLink[] = [];
  for (const im of data.imports) {
    const target = resolveSpecifier(im.file, im.specifier, ctx.fileSet);
    if (!target || target === im.file) continue;
    const link = (imported: string | null, symbol: string | null): void => {
      links.push({ file: im.file, target: symbol ?? `f:${target}`, imported, reexport: im.reexport });
    };
    if (im.bindings.length === 0) link(null, null);
    for (const b of im.bindings) link(b.imported, b.imported === '*' ? null : findExport(ctx, target, b.imported, 0));
  }
  return links;
}

export async function walkFiles(
  root: string,
  ignore: IgnoreFn,
  accept: (name: string) => boolean,
  maxFiles: number,
  deadline: number
): Promise<{ files: string[]; truncated: boolean }> {
  const walk: Walk = { root, ignore, accept, maxFiles, files: [], stack: [{ rel: '', chain: [] }] };
  while (walk.stack.length > 0) {
    if (Date.now() > deadline) return { files: walk.files, truncated: true };
    const frame = walk.stack.pop() as Frame;
    const entered = await enterDirectory(root, frame.rel, frame.chain);
    if (entered !== null && collectEntries(walk, frame.rel, entered)) return { files: walk.files, truncated: true };
  }
  return { files: walk.files, truncated: false };
}

// Each directory carries the chain of nested .gitignore decisions above it,
// shallowest first; the root rules (`ignore`) sit below all of them.
type Frame = { rel: string; chain: IgnoreDecision[] };
type Walk = {
  root: string;
  ignore: IgnoreFn;
  accept: (name: string) => boolean;
  maxFiles: number;
  files: string[];
  stack: Frame[];
};

// A directory's entries and the chain its children inherit: the directory's
// own .gitignore is read once, when it is entered, in the same step as the
// entries. Null when the directory cannot be read.
async function enterDirectory(
  root: string,
  rel: string,
  inherited: IgnoreDecision[]
): Promise<{ entries: fs.Dirent[]; chain: IgnoreDecision[] } | null> {
  const [entries, own] = await Promise.all([readEntries(root, rel), rel ? nestedIgnore(root, rel) : null]);
  if (entries === null) return null;
  return { entries, chain: own ? [...inherited, own] : inherited };
}

// Files of one directory into the walk, its subdirectories onto the stack.
// True when the file budget is spent.
function collectEntries(walk: Walk, rel: string, entered: { entries: fs.Dirent[]; chain: IgnoreDecision[] }): boolean {
  for (const e of entered.entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    const kind = classifyEntry(e, childRel, walk.ignore, entered.chain, walk.accept);
    if (kind === 'dir') walk.stack.push({ rel: childRel, chain: entered.chain });
    if (kind !== 'file') continue;
    if (walk.files.length >= walk.maxFiles) return true;
    walk.files.push(childRel);
  }
  return false;
}

// Reads a regular file that lies inside root, or null. Null for: a path that
// leaves the root, a symbolic link as the file or as any directory on the way
// (also a Windows junction), a file that is swapped for another between the
// checks and the open, and a file larger than maxBytes, including one that
// grows while it is read. The graph reads project files at index time and again
// when it returns a snippet, and both must stay inside the project.
export async function readFileWithin(root: string, rel: string, maxBytes: number): Promise<string | null> {
  const abs = path.resolve(root, rel);
  const inside = path.relative(root, abs);
  if (inside === '' || inside.startsWith('..') || path.isAbsolute(inside)) return null;
  let handle: fs.promises.FileHandle | undefined;
  try {
    const before = await fs.promises.lstat(abs);
    if (!before.isFile()) return null;
    // Both sides go through the same call. fs.realpathSync (the JS one) leaves a
    // Windows 8.3 short name such as RUNNER~1 as it is, fs.promises.realpath
    // expands it, so a root from the first never matches a path from the second.
    const [realRoot, realAbs] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(abs)]);
    if (path.relative(realRoot, realAbs) !== inside) return null;
    handle = await fs.promises.open(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
    const st = await handle.stat();
    if (!st.isFile() || st.size > maxBytes) return null;
    if (st.ino !== 0 && before.ino !== 0 && (st.ino !== before.ino || st.dev !== before.dev)) return null;
    const buffer = Buffer.alloc(st.size + 1);
    let filled = 0;
    while (filled < buffer.length) {
      const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled); // NOSONAR: reads must follow each other, each starts where the last ended
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    // Exactly the size seen at open: more means it grew, fewer means it shrank, and a part of a file must not be indexed as the whole.
    return filled === st.size ? buffer.toString('utf8', 0, filled) : null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

type IndexOutcome = 'skipped' | 'kept' | 'refreshed' | 'failed';

// One file of the walk: skipped (protected, unreadable, too large), kept as it
// was, re-extracted into the store, or failed (the extractor threw on it).
async function indexFile(
  root: string,
  rel: string,
  prev: { mtimeMs: number; ctimeMs: number; size: number; hash: string } | undefined,
  store: GraphStore,
  opts: BuildOptions,
  maxFileBytes: number,
  markEdgesDirty: () => Promise<void>
): Promise<IndexOutcome> {
  const abs = path.join(root, rel);
  if (opts.isProtectedPath?.(abs)) return 'skipped';
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(abs);
  } catch {
    return 'skipped';
  }
  if (!st.isFile() || st.size > maxFileBytes) return 'skipped';
  // Same size and modification time are not enough: a replacement can keep both. The change time cannot be set back.
  if (prev && prev.mtimeMs === st.mtimeMs && prev.size === st.size && prev.ctimeMs === st.ctimeMs) return 'kept';

  const text = await readFileWithin(root, rel, maxFileBytes);
  if (text === null) return 'skipped';
  const row = { path: rel, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, hash: crypto.createHash('sha256').update(text).digest('hex') };
  if (prev && prev.hash === row.hash) {
    await store.touchFile(row);
    return 'kept';
  }
  // A file the extractor cannot read is left out and counted. Left to throw, it
  // would stop the whole build, and the same file would stop every later build,
  // so the project would never get its context.
  let extracted: ExtractResult;
  try {
    extracted = (opts.extract ?? extractFile)(text);
  } catch {
    return 'failed';
  }
  await markEdgesDirty();
  await store.replaceFile(row, extracted);
  return 'refreshed';
}

// What one file's outcome adds to the build: kept and refreshed files are in the
// graph, skipped and failed ones are not, and refreshed and failed are counted apart.
function tally(outcome: IndexOutcome, rel: string, wanted: Set<string>, counts: { refreshed: number; failed: number }): void {
  if (outcome === 'kept' || outcome === 'refreshed') wanted.add(rel);
  if (outcome === 'refreshed') counts.refreshed++;
  if (outcome === 'failed') counts.failed++;
}

export async function buildGraph(projectRoot: string, store: GraphStore, opts: BuildOptions = {}): Promise<BuildResult> {
  const started = Date.now();
  const maxFiles = opts.maxFiles ?? 5000;
  const maxMs = opts.maxMs ?? DEFAULT_BUILD_MAX_MS;
  const maxFileBytes = opts.maxFileBytes ?? 1024 * 1024;
  const deadline = started + maxMs;
  // .native: the JS realpathSync keeps a Windows 8.3 short name (RUNNER~1) in the path.
  const root = fs.realpathSync.native(projectRoot);

  // The root rules (.git/info/exclude, then .gitignore); the walk reads the
  // nested .gitignore files itself.
  const ignore = await loadRootIgnore(root);

  const walked = await walkFiles(root, ignore, name => SOURCE_EXT.test(name), maxFiles, deadline);
  const known = await store.getFiles();
  const wanted = new Set<string>();
  const counts = { refreshed: 0, failed: 0 };
  let truncated = walked.truncated;
  // File rows commit one by one and the edges last. The flag is set before the
  // first write and cleared by the same commit that replaces the edges, so a
  // build that dies in between leaves it set and the next build re-links.
  let edgesDirty = await store.edgesDirty();
  const markEdgesDirty = async (): Promise<void> => {
    if (edgesDirty) return;
    await store.markEdgesDirty();
    edgesDirty = true;
  };

  for (let k = 0; k < walked.files.length; k++) {
    const rel = walked.files[k];
    if (Date.now() > deadline) {
      truncated = true;
      for (const rest of walked.files.slice(k)) if (known.has(rest)) wanted.add(rest);
      break;
    }
    const outcome = await indexFile( // NOSONAR: files are indexed one at a time, in walk order, on purpose (S9382)
      root, rel, known.get(rel), store, opts, maxFileBytes, markEdgesDirty);
    tally(outcome, rel, wanted, counts);
  }

  const walkedSet = new Set(walked.files);
  const removable = [...known.keys()].filter(p => !wanted.has(p) && (!walked.truncated || walkedSet.has(p)));
  if (removable.length > 0) {
    await markEdgesDirty();
    await store.removeFiles(removable);
  }

  if (edgesDirty) {
    const data = await store.load();
    await store.replaceEdges(computeEdges(data));
  }

  return {
    status: truncated || counts.failed > 0 ? 'partial' : 'ok',
    files: wanted.size,
    refreshed: counts.refreshed,
    removed: removable.length,
    failed: counts.failed,
    buildMs: Date.now() - started
  };
}

const LOCK_STALE_MS = 120_000;

function acquireLock(lock: string, token: string): number | null {
  try {
    const fd = fs.openSync(lock, 'wx');
    fs.writeSync(fd, token);
    return fd;
  } catch (err) {
    // Only a lock that already exists means another process holds it; any
    // other failure (no directory, no permission) must not pass for "busy".
    // Windows also refuses a create while a delete of the old lock is pending.
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' || (process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY'))) return null;
    throw err;
  }
}

// Moves the lock aside and checks what was moved: only a lock whose owner
// token is the stale one we read is removed. A fresh lock moved by mistake
// is put back, so a racing breaker cannot take a live lock.
function breakStaleLock(lock: string): boolean {
  let staleToken: string;
  try {
    if (Date.now() - fs.statSync(lock).mtimeMs <= LOCK_STALE_MS) return false;
    staleToken = fs.readFileSync(lock, 'utf8');
  } catch {
    return false;
  }
  const moved = `${lock}.break-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.renameSync(lock, moved);
  } catch {
    return false;
  }
  let movedToken: string | null;
  try {
    movedToken = fs.readFileSync(moved, 'utf8');
  } catch {
    movedToken = null;
  }
  if (movedToken === staleToken) {
    fs.rmSync(moved, { force: true });
    return true;
  }
  restoreLock(moved, lock);
  fs.rmSync(moved, { force: true });
  return false;
}

// Puts a lock that was moved aside by mistake back, never over a lock another
// process has created since. A hard link keeps the original file; a file
// system without links (FAT, exFAT) gets an exclusive copy instead.
function restoreLock(moved: string, lock: string): void {
  try {
    fs.linkSync(moved, lock);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return;
  }
  try {
    fs.copyFileSync(moved, lock, fs.constants.COPYFILE_EXCL);
  } catch {
    // another process holds the path
  }
}

const LOCK_POLL_MS = 50;

// Runs fn while holding the lock beside the database. With waitMs the caller
// waits for its turn that long before giving up with { ran: false }.
export async function withBuildLock<T>(
  dbPath: string,
  fn: () => Promise<T>,
  opts: { waitMs?: number } = {}
): Promise<{ ran: true; value: T } | { ran: false }> {
  const lock = `${dbPath}.lock`;
  const token = `${process.pid}-${crypto.randomBytes(8).toString('hex')}`;
  const giveUpAt = Date.now() + (opts.waitMs ?? 0);
  let fd = acquireLock(lock, token);
  if (fd === null && breakStaleLock(lock)) fd = acquireLock(lock, token);
  while (fd === null && Date.now() < giveUpAt) {
    await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS)); // NOSONAR: polling for the lock, one attempt per interval
    fd = acquireLock(lock, token);
    if (fd === null && breakStaleLock(lock)) fd = acquireLock(lock, token);
  }
  if (fd === null) return { ran: false };
  try {
    return { ran: true, value: await fn() };
  } finally {
    try { fs.closeSync(fd); } catch { /* already closed */ }
    try {
      if (fs.readFileSync(lock, 'utf8') === token) fs.unlinkSync(lock);
    } catch { /* already removed */ }
  }
}
