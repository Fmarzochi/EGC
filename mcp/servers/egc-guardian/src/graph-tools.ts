import path from 'node:path';
import { unavailable, withProjectGraph, type ContextDeps, type ProjectGraph } from './graph-context.js';
import { fileOf, importersOf, indexRelations, referencersOf, referencesOf, symbolOf, walkDependents, type NodeId, type Relations } from './graph-relations.js';

export const DEFAULT_IMPACT_HOPS = 2;
export const MAX_IMPACT_HOPS = 4;
export const DEFAULT_TOOL_TOKENS = 2000;
export const MIN_TOOL_TOKENS = 400;
export const MAX_TOOL_TOKENS = 8000;

export interface GraphToolDeps extends Omit<ContextDeps, 'transformSnippet'> {
  // Applied to every name and path of the answer: null withholds the entry.
  transformText?: (text: string) => string | null;
}
export interface TargetOptions { target: string; file?: string; line?: number; projectPath?: string; budgetTokens?: number }
export interface ImpactOptions extends TargetOptions { hops?: number }

type Item = Record<string, unknown>;
type Lists = Record<string, Array<() => Item | null>>;
type Describe = (id: NodeId) => Item | null;

const EXPLAIN_NOTE = 'References are mentions in the code, not proven calls. Lines are those of each symbol.';
const IMPACT_NOTE = 'Approximation: follows mentions and imports, so some entries may not break, and dynamic use or a method called on an instance can be missing.';

// A name or a path comes from the project and can be of any length.
const MAX_LABEL_CHARS = 300;
const shorten = (text: string): string => (text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS)}...` : text);
const estimateTokens = (value: unknown): number => Math.ceil(JSON.stringify(value).length / 4);

function clamp(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || Number.isNaN(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

// What the caller may see of a node, or null when its file is protected or its
// name does not pass the scan. The full check runs once per file shown.
function describer(rel: Relations, root: string, deps: GraphToolDeps): Describe {
  const hidden = new Map<string, boolean>();
  const transform = deps.transformText ?? ((text: string) => text);
  return id => {
    const file = fileOf(rel, id);
    if (!hidden.has(file)) hidden.set(file, deps.isProtectedPath?.(path.join(root, file)) ?? false);
    if (hidden.get(file)) return null;
    const shownFile = transform(file);
    if (shownFile === null) return null;
    const s = symbolOf(rel, id);
    if (!s) return { file: shorten(shownFile), kind: 'file' };
    const name = transform(s.name);
    if (name === null) return null;
    return { file: shorten(shownFile), symbol: shorten(name), kind: s.kind, start_line: s.startLine, end_line: s.endLine };
  };
}

// Fills the lists in turns, so that a long one does not starve the others, and
// stops each at the first entry that no longer fits.
function fitLists(base: Item, lists: Lists, budget: number): { filled: Record<string, Item[]>; dropped: number; cut: boolean } {
  const names = Object.keys(lists);
  const filled: Record<string, Item[]> = Object.fromEntries(names.map(name => [name, []]));
  let left = budget - estimateTokens({ ...base, ...filled });
  let dropped = 0;
  let cut = false;
  let open = names.filter(name => lists[name].length > 0);
  for (let i = 0; open.length > 0; i++) {
    open = open.filter(name => {
      const item = lists[name][i]();
      if (item === null) {
        dropped++;
      } else {
        // The comma that joins it to the previous one counts too.
        const tokens = Math.ceil((JSON.stringify(item).length + 1) / 4);
        if (tokens > left) {
          cut = true;
          return false;
        }
        left -= tokens;
        filled[name].push(item);
      }
      return i + 1 < lists[name].length;
    });
  }
  return { filled, dropped, cut };
}

interface Asked { rel: Relations; describe: Describe; graph: Item; budget: number; limits: Item; partial: boolean }

function answerWithLists(asked: Asked, head: Item, lists: Lists, reasons: string[] = []): Item {
  const totals = Object.fromEntries(Object.entries(lists).map(([name, list]) => [name, list.length]));
  const tail = { totals, limits: asked.limits, graph: asked.graph };
  // Sized with every field the answer can carry, at its longest.
  const base = { ...head, ...tail, dropped: 999_999, truncated: false, truncated_by: ['hops', 'tokens'] };
  const { filled, dropped, cut } = fitLists(base, lists, asked.budget);
  const by = cut ? [...reasons, 'tokens'] : reasons;
  return { ...head, ...filled, ...tail, dropped, truncated: by.length > 0, ...(by.length > 0 ? { truncated_by: by } : {}) };
}

// Windows and macOS do not tell two spellings of a path apart by case.
const IGNORES_CASE = process.platform === 'win32' || process.platform === 'darwin';
const foldCase = (file: string): string => (IGNORES_CASE ? file.toLowerCase() : file);

function matchFiles(rel: Relations, asked: string, roots: string[]): string[] {
  let wanted = asked;
  if (path.isAbsolute(asked)) {
    const inside = roots.map(r => path.relative(r, asked)).find(r => r !== '' && !r.startsWith('..') && !path.isAbsolute(r));
    if (inside === undefined) return [];
    wanted = inside;
  }
  wanted = path.posix.normalize(wanted.replaceAll('\\', '/'));
  // The spelling that was asked for comes first, so it wins where two differ in case only.
  for (const spell of [(f: string) => f, foldCase]) {
    const name = spell(wanted);
    const exact = rel.files.filter(f => spell(f) === name);
    if (exact.length > 0) return exact;
    const ending = rel.files.filter(f => spell(f).endsWith(`/${name}`));
    if (ending.length > 0) return ending;
  }
  return [];
}

// A full name (Class.method) or the last part of one. Every match is returned:
// the caller decides which one it meant.
function matchTarget(rel: Relations, opts: TargetOptions, roots: string[]): NodeId[] {
  const target = opts.target.trim();
  if (target === '') return [];
  const inFiles = opts.file === undefined ? null : new Set(matchFiles(rel, opts.file.trim(), roots));
  const symbols = [...rel.symbols.values()].filter(s =>
    (s.name === target || s.name.slice(s.name.lastIndexOf('.') + 1) === target)
    && (inFiles === null || inFiles.has(s.file))
    && (opts.line === undefined || s.startLine === opts.line));
  if (symbols.length > 0) return symbols.map(s => `s:${s.id}`);
  return inFiles === null && opts.line === undefined ? matchFiles(rel, target, roots).map(f => `f:${f}`) : [];
}

function notFoundReason(rel: Relations, partial: boolean): string {
  // A large project is indexed over several calls, so a missing name proves nothing yet.
  if (partial) return 'nothing matches the target yet, but the graph is incomplete: call again to index more, or search the files';
  if (rel.files.length === 0) return 'the project has no JavaScript or TypeScript file in the graph';
  return 'no symbol or file of the graph matches the target';
}

// Finds the one node that was asked for and hands it on, or answers in its place.
async function onTarget(
  action: string,
  opts: TargetOptions,
  deps: GraphToolDeps,
  limits: Item,
  answer: (asked: Asked, id: NodeId, definition: Item) => Item
): Promise<Item> {
  const budget = clamp(opts.budgetTokens, DEFAULT_TOOL_TOKENS, MIN_TOOL_TOKENS, MAX_TOOL_TOKENS);
  const respond = ({ root, build, data }: ProjectGraph): Item => {
    const rel = indexRelations(data);
    const describe = describer(rel, root, deps);
    const graph = { files: data.files.length, refreshed: build.refreshed, build: build.status };
    const asked: Asked = { rel, describe, graph, budget, limits: { budget_tokens: budget, ...limits }, partial: build.status === 'partial' };
    const matches = matchTarget(rel, opts, [root, path.resolve(opts.projectPath ?? process.cwd())]);
    if (matches.length === 0) return { status: 'not_found', reason: notFoundReason(rel, asked.partial), graph };
    if (matches.length > 1) {
      const head = { status: 'ambiguous', reason: 'several matches; pass file, and line (start_line) if needed, to pick one' };
      return answerWithLists(asked, head, { candidates: matches.map(id => () => describe(id)) });
    }
    const definition = describe(matches[0]);
    if (definition === null) return unavailable('the target is in a protected file or did not pass the safety scan');
    const exported = symbolOf(rel, matches[0])?.exported;
    return answer(asked, matches[0], exported === undefined ? { file: definition.file, kind: 'file' } : { ...definition, exported });
  };
  return withProjectGraph(opts.projectPath, deps, graph => {
    const result = respond(graph);
    graph.audit(action, { status: result.status, truncated: result.truncated ?? false, dropped: result.dropped ?? 0, totals: result.totals ?? {} });
    return result;
  });
}

export async function explainTarget(opts: TargetOptions, deps: GraphToolDeps = {}): Promise<Item> {
  return onTarget('GRAPH_EXPLAIN', opts, deps, {}, (asked, id, definition) => {
    const { rel, describe } = asked;
    const show = (ids: NodeId[]): Lists[string] => ids.map(other => () => describe(other));
    const own = symbolOf(rel, id) ? null : (rel.symbolsByFile.get(fileOf(rel, id)) ?? []).map(s => `s:${s.id}`);
    return answerWithLists(asked, { status: asked.partial ? 'partial' : 'ok', definition, note: EXPLAIN_NOTE }, {
      ...(own ? { symbols: show(own) } : {}),
      importers: importersOf(rel, id).map(link => () => {
        const item = describe(link.id);
        return item && { file: item.file, via: link.via };
      }),
      referencers: show(referencersOf(rel, id)),
      references: show(referencesOf(rel, id))
    });
  });
}

export async function impactOfTarget(opts: ImpactOptions, deps: GraphToolDeps = {}): Promise<Item> {
  const hops = clamp(opts.hops, DEFAULT_IMPACT_HOPS, 1, MAX_IMPACT_HOPS);
  return onTarget('GRAPH_IMPACT', opts, deps, { hops }, (asked, id, target) => {
    const { dependents, cut } = walkDependents(asked.rel, id, hops);
    const head = { status: asked.partial ? 'partial' : 'ok', target, approximate: true, note: IMPACT_NOTE };
    return answerWithLists(asked, head, {
      dependents: dependents.map(d => () => {
        const item = asked.describe(d.id);
        if (item === null) return null;
        const from = d.through === id ? null : asked.describe(d.through);
        return { hop: d.hop, ...item, via: d.via, ...(from ? { through: from.symbol ?? from.file } : {}) };
      })
    }, cut ? ['hops'] : []);
  });
}
