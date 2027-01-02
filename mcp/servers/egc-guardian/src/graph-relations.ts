import { resolveImports, type ImportLink } from './graph-build.js';
import type { GraphData, SymbolRow } from './graph-store.js';

// A node is `s:<symbol id>` or `f:<file path>`, as in the edges of the store.
export type NodeId = string;
export type Via = 'reference' | 'import' | 'import_all' | 'reexport' | 'member';
export interface Link { id: NodeId; via: Via }
export interface Dependent extends Link { hop: number; through: NodeId }

export interface Relations {
  symbols: Map<number, SymbolRow>;
  files: string[];
  symbolsByFile: Map<string, SymbolRow[]>;
  refsIn: Map<NodeId, NodeId[]>;
  refsOut: Map<NodeId, NodeId[]>;
  importsOf: Map<string, ImportLink[]>;
  importsFrom: Map<string, ImportLink[]>;
}

const symbolNode = (s: SymbolRow): NodeId => `s:${s.id}`;
const fileNode = (file: string): NodeId => `f:${file}`;

function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function symbolOf(rel: Relations, id: NodeId): SymbolRow | undefined {
  return id.startsWith('s:') ? rel.symbols.get(Number(id.slice(2))) : undefined;
}

export function fileOf(rel: Relations, id: NodeId): string {
  return symbolOf(rel, id)?.file ?? id.slice(2);
}

export function indexRelations(data: GraphData): Relations {
  const rel: Relations = {
    symbols: new Map(data.symbols.map(s => [s.id, s])),
    files: data.files.map(f => f.path),
    symbolsByFile: new Map(),
    refsIn: new Map(),
    refsOut: new Map(),
    importsOf: new Map(),
    importsFrom: new Map()
  };
  for (const s of data.symbols) push(rel.symbolsByFile, s.file, s);
  for (const e of data.edges) {
    if (e.kind !== 'ref') continue;
    push(rel.refsIn, e.dst, e.src);
    push(rel.refsOut, e.src, e.dst);
  }
  for (const link of resolveImports(data)) {
    push(rel.importsOf, fileOf(rel, link.target), link);
    push(rel.importsFrom, link.file, link);
  }
  return rel;
}

// The class a method belongs to, in the same file.
function classOf(rel: Relations, s: SymbolRow): SymbolRow | undefined {
  const dot = s.name.indexOf('.');
  if (dot < 0) return undefined;
  return rel.symbolsByFile.get(s.file)?.find(c => c.name === s.name.slice(0, dot) && c.startLine <= s.startLine && c.endLine >= s.endLine);
}

// The references of a class hold those of its methods: when a method is there, its class says nothing new.
function withoutEnclosingClasses(rel: Relations, ids: Iterable<NodeId>): NodeId[] {
  const unique = [...new Set(ids)];
  const enclosing = new Set<NodeId>();
  for (const id of unique) {
    const s = symbolOf(rel, id);
    const cls = s && classOf(rel, s);
    if (cls) enclosing.add(symbolNode(cls));
  }
  return unique.filter(id => !enclosing.has(id));
}

export function referencersOf(rel: Relations, id: NodeId): NodeId[] {
  if (symbolOf(rel, id)) return withoutEnclosingClasses(rel, rel.refsIn.get(id) ?? []);
  const file = id.slice(2);
  const targets = [id, ...(rel.symbolsByFile.get(file) ?? []).map(symbolNode)];
  return withoutEnclosingClasses(rel, targets.flatMap(t => rel.refsIn.get(t) ?? []).filter(src => fileOf(rel, src) !== file));
}

function viaOf(link: ImportLink): Via {
  if (link.reexport) return 'reexport';
  return link.imported === '*' ? 'import_all' : 'import';
}

// One link for each importing file, the most telling one: a file that uses the
// name itself before one that takes the whole module, before one that passes it on.
const VIA_ORDER: Via[] = ['import', 'import_all', 'reexport'];

export function importersOf(rel: Relations, id: NodeId): Link[] {
  const target = symbolOf(rel, id);
  // A method is reached through its class, and a symbol that is not exported through its file only.
  const symbol = target && (classOf(rel, target) ?? target);
  if (symbol && !symbol.exported) return [];
  const best = new Map<string, Via>();
  for (const link of rel.importsOf.get(fileOf(rel, id)) ?? []) {
    // A whole-module import may use the symbol, and `export * from` passes it on; so may a default
    // import that did not resolve to one.
    const unresolved = link.target.startsWith('f:') && (link.imported === 'default' || link.imported === '*');
    if (symbol && link.target !== symbolNode(symbol) && !unresolved) continue;
    const via = viaOf(link);
    const known = best.get(link.file);
    if (!known || VIA_ORDER.indexOf(via) < VIA_ORDER.indexOf(known)) best.set(link.file, via);
  }
  return [...best].map(([file, via]) => ({ id: fileNode(file), via }));
}

export function referencesOf(rel: Relations, id: NodeId): NodeId[] {
  if (symbolOf(rel, id)) return [...new Set(rel.refsOut.get(id) ?? [])];
  const file = id.slice(2);
  const out = new Set((rel.symbolsByFile.get(file) ?? []).flatMap(s => rel.refsOut.get(symbolNode(s)) ?? []));
  for (const link of rel.importsFrom.get(file) ?? []) out.add(link.target);
  const targets = [...out].filter(t => fileOf(rel, t) !== file);
  const named = new Set(targets.filter(t => t.startsWith('s:')).map(t => fileOf(rel, t)));
  return targets.filter(t => t.startsWith('s:') || !named.has(t.slice(2)));
}

// What may break when the node changes: who mentions it, the class that holds
// it, and the files that import it where no symbol of theirs is known to use it
// (the use is then at the top of the file).
function dependentsOf(rel: Relations, id: NodeId): Link[] {
  const referencers = referencersOf(rel, id);
  const accounted = new Set(referencers.map(r => fileOf(rel, r)));
  const links: Link[] = referencers.map(r => ({ id: r, via: 'reference' }));
  const symbol = symbolOf(rel, id);
  const cls = symbol && classOf(rel, symbol);
  if (cls) return [...links, { id: symbolNode(cls), via: 'member' }];
  for (const link of importersOf(rel, id)) {
    const file = fileOf(rel, link.id);
    if (!accounted.has(file) && file !== fileOf(rel, id)) links.push(link);
  }
  return links;
}

// Breadth first, so each dependent is told at its shortest distance. A file that
// only passes a name on is listed and not followed: the imports of the name
// through it are already resolved to the symbol itself.
export function walkDependents(rel: Relations, start: NodeId, hops: number): { dependents: Dependent[]; cut: boolean } {
  // The symbols of a file that was asked for are the target itself, not its dependents.
  const own = symbolOf(rel, start) ? [] : (rel.symbolsByFile.get(start.slice(2)) ?? []).map(symbolNode);
  const ownNodes = new Set(own);
  const seen = new Set<NodeId>([start, ...own]);
  const followed = new Set<NodeId>([start]);
  const dependents: Dependent[] = [];
  let frontier: NodeId[] = [start];
  // Lists a dependent the first time, and tells whether the walk goes on from it.
  const take = (link: Link, hop: number, through: NodeId): boolean => {
    if (ownNodes.has(link.id)) return false;
    if (!seen.has(link.id)) {
      seen.add(link.id);
      dependents.push({ ...link, hop, through });
    }
    return link.via !== 'reexport' && !followed.has(link.id);
  };
  for (let hop = 1; hop <= hops; hop++) {
    const next: NodeId[] = [];
    for (const through of frontier) {
      for (const link of dependentsOf(rel, through)) {
        if (!take(link, hop, through)) continue;
        followed.add(link.id);
        next.push(link.id);
      }
    }
    frontier = next;
  }
  const cut = frontier.some(id => dependentsOf(rel, id).some(link => !seen.has(link.id)));
  return { dependents, cut };
}
