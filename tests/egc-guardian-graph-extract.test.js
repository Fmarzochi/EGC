'use strict';
/**
 * The graph extractor reads JS/TS source as text and reports its symbols,
 * imports and references without running or fully parsing it.
 *
 * Run with: node tests/egc-guardian-graph-extract.test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const buildPath = path.join(__dirname, '..', 'mcp', 'servers', 'egc-guardian', 'build', 'graph-extract.js');
if (!fs.existsSync(buildPath)) {
  console.log('[SKIP] build not found. Run npm run build in mcp/servers/egc-guardian first.');
  process.exit(0);
}
const { extractFile } = require(buildPath);

let passed = 0;
let failed = 0;
function run(name, fn) {
  try {
    fn();
    console.log(`  PASS ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${err.message}`);
    failed++;
  }
}
const sym = (r, name) => r.symbols.find(s => s.name === name);

const ES = [
  "import def, { a, b as c } from './mod.js';",
  'import * as ns from "../lib/util";',
  "import './side-effect';",
  "export { x as y } from './re';",
  "export * from './all';",
  'export function foo(a) { return a + helper(c) + ns.run(); }',
  'export default class Widget { render() { return foo(1); } static make() { return new Widget(); } }',
  'const helper = (v) => v * 2;',
  'export const answer = 42;'
].join('\n');

run('ES imports and re-exports', () => {
  const r = extractFile(ES);
  // The last record, with an empty specifier, is the default alias of `export default class Widget`.
  assert.deepStrictEqual(r.imports.map(i => i.specifier), ['./mod.js', '../lib/util', './side-effect', './re', './all', '']);
  assert.deepStrictEqual(r.imports[0].bindings, [
    { local: 'def', imported: 'default' },
    { local: 'a', imported: 'a' },
    { local: 'c', imported: 'b' }
  ]);
  assert.deepStrictEqual(r.imports[1].bindings, [{ local: 'ns', imported: '*' }]);
  assert.strictEqual(r.imports[3].reexport, true);
  assert.deepStrictEqual(r.imports[3].bindings, [{ local: 'y', imported: 'x' }]);
  assert.deepStrictEqual(r.imports[4].bindings, [{ local: '*', imported: '*' }]);
});

run('ES symbols, kinds, export flags and line ranges', () => {
  const r = extractFile(ES);
  assert.deepStrictEqual(r.symbols.map(s => s.name), ['foo', 'Widget', 'Widget.render', 'Widget.make', 'helper', 'answer']);
  assert.strictEqual(sym(r, 'foo').kind, 'function');
  assert.strictEqual(sym(r, 'foo').exported, true);
  assert.strictEqual(sym(r, 'foo').startLine, 6);
  assert.strictEqual(sym(r, 'foo').endLine, 6);
  assert.strictEqual(sym(r, 'Widget').kind, 'class');
  assert.strictEqual(sym(r, 'Widget.render').kind, 'method');
  assert.strictEqual(sym(r, 'Widget.render').exported, true);
  assert.strictEqual(sym(r, 'helper').kind, 'function');
  assert.strictEqual(sym(r, 'helper').exported, false);
  assert.strictEqual(sym(r, 'answer').kind, 'variable');
});

run('references: plain, namespace member, this member', () => {
  const r = extractFile(ES + '\nexport class K { a() { return this.b(); } b() { return 1; } }');
  assert.ok(sym(r, 'foo').refs.includes('helper'));
  assert.ok(sym(r, 'foo').refs.includes('c'));
  assert.ok(sym(r, 'foo').refs.includes('ns.run'));
  assert.ok(sym(r, 'Widget.render').refs.includes('foo'));
  assert.ok(sym(r, 'K.a').refs.includes('.b'));
  assert.ok(!sym(r, 'foo').refs.includes('foo'), 'a symbol does not reference itself');
});

run('CommonJS require, destructuring, module.exports, dynamic import', () => {
  const src = [
    "const fs = require('node:fs');",
    "const { read, write: put } = require('./io');",
    'function load(p) { return read(p); }',
    'module.exports = { load, put };',
    'exports.extra = function () { return fs; };',
    "const lazy = () => import('./lazy.js');"
  ].join('\n');
  const r = extractFile(src);
  const bySpec = Object.fromEntries(r.imports.map(i => [i.specifier, i.bindings]));
  assert.deepStrictEqual(bySpec['node:fs'], [{ local: 'fs', imported: '*' }]);
  assert.deepStrictEqual(bySpec['./io'], [{ local: 'read', imported: 'read' }, { local: 'put', imported: 'write' }]);
  assert.deepStrictEqual(bySpec['./lazy.js'], []);
  assert.strictEqual(sym(r, 'load').exported, true);
  assert.strictEqual(sym(r, 'extra').exported, true);
  assert.strictEqual(sym(r, 'lazy').kind, 'function');
  assert.strictEqual(sym(r, 'fs'), undefined, 'a require binding is an import, not a symbol');
});

run('keywords inside comments, strings, templates and regex literals are ignored', () => {
  const src = [
    "// import fake from './nope';",
    '/* export function ghost() {} */',
    "const s = \"import x from './str'\";",
    'const t = `export function tpl() {} ${ fn("}") } ${`nested ${1}`}`;',
    'const r = /export function re() {}\\//g;',
    'export function real() { return s + t + r; }'
  ].join('\n');
  const r = extractFile(src);
  assert.strictEqual(r.imports.length, 0);
  assert.deepStrictEqual(r.symbols.map(s => s.name), ['s', 't', 'r', 'real']);
});

run('multi-line ranges for functions and arrow constants', () => {
  const src = 'export function a() {\n  return 1;\n}\n\nexport const b = () => {\n  return 2;\n};\n';
  const r = extractFile(src);
  assert.deepStrictEqual([sym(r, 'a').startLine, sym(r, 'a').endLine], [1, 3]);
  assert.deepStrictEqual([sym(r, 'b').startLine, sym(r, 'b').endLine], [5, 7]);
});

run('TypeScript interface, type, enum, abstract class, typed arrow', () => {
  const src = [
    'export interface Opts { a: string }',
    'export type Id = string;',
    'export enum Color { Red }',
    'export abstract class Base { abstract run(): void; go(): void { return; } }',
    'export const f = (a: number): number => { return a; };'
  ].join('\n');
  const r = extractFile(src);
  assert.deepStrictEqual(r.symbols.map(s => [s.name, s.kind]), [
    ['Opts', 'type'], ['Id', 'type'], ['Color', 'type'], ['Base', 'class'], ['Base.go', 'method'], ['f', 'function']
  ]);
});

// [name, first line, last line] of every method of the class in src.
const methodsOf = src => extractFile(src).symbols.filter(s => s.kind === 'method').map(s => [s.name, s.startLine, s.endLine]);

run('a generic method is a method', () => {
  assert.deepStrictEqual(methodsOf('export class A {\n  run<T>(x: T) {\n    return x;\n  }\n}\n'), [['A.run', 2, 4]]);
  assert.deepStrictEqual(
    methodsOf('class A {\n  map<T extends () => void, U = { a: T }>(x: T): U {\n    return y;\n  }\n  next() {}\n}\n'),
    [['A.map', 2, 4], ['A.next', 5, 5]]
  );
});

run('a brace in the return type of a method does not end the method', () => {
  const returnTypes = [
    '{ a: number }', 'Promise<{ a: number }>', 'string | { a: number }', '{ a: number }[]', '() => { a: number }',
    'x is { a: number }', 'Map<string, { a: number }>', 'keyof { a: number }', 'T extends U ? { a: 1 } : { b: 2 }', 'Foo["bar"]', 'this'
  ];
  for (const type of returnTypes) {
    assert.deepStrictEqual(methodsOf(`class A {\n  run(x): ${type} {\n    return y;\n  }\n  next() {}\n}\n`), [['A.run', 2, 4], ['A.next', 5, 5]], type);
  }
});

run('a brace in the return type of a function does not end the function', () => {
  const r = extractFile('export function run(): { a: number } {\n  return helper();\n}\nexport function next() {}\n');
  assert.deepStrictEqual(r.symbols.map(s => [s.name, s.startLine, s.endLine]), [['run', 1, 3], ['next', 4, 4]]);
  assert.ok(sym(r, 'run').refs.includes('helper'));
});

run('a field that holds a function is a method under the name of the field', () => {
  const values = [
    'async () => {\n    return 1;\n  }', '() => {\n    return 1;\n  }', 'x => {\n    return 1;\n  }', 'async x => {\n    return 1;\n  }',
    'function () {\n    return 1;\n  }', 'async function named() {\n    return 1;\n  }', '<T>(x: T) => {\n    return 1;\n  }', '(x): { a: number } => {\n    return 1;\n  }'
  ];
  for (const value of values) {
    for (const end of [';', '']) {
      assert.deepStrictEqual(methodsOf(`class A {\n  run = ${value}${end}\n  next() {}\n}\n`), [['A.run', 2, 4], ['A.next', 5, 5]], value + end);
    }
  }
  assert.deepStrictEqual(methodsOf('class A {\n  private run: (x: number) => void = (x) => {\n    go(x);\n  };\n}\n'), [['A.run', 2, 4]]);
});

run('a field that holds anything else declares no method and does not hide the next one', () => {
  const fields = [
    'x = make(1)', 'x = (a) ? b : c', 'x: Foo = make(1);', 'x = wrap(async () => { go(); })', 'x = { run() {} };', 'x = a\n    .b()\n    .c()', "'x' = make(1)",
    '[x] = make(1)', 'x?: string', 'x!: Map<string, number>', 'on: () => void', '@Input() x: string', 'static x = new Foo()', 'x = a +\n    b()', '#x = make(1)'
  ];
  for (const field of fields) {
    const last = 2 + field.split('\n').length;
    assert.deepStrictEqual(methodsOf(`class A {\n  ${field}\n  next() {}\n}\n`), [['A.next', last, last]], field);
  }
});

run('overloads, abstract and decorated members, accessors, generators and private names', () => {
  const src = [
    'abstract class A {',
    '  constructor(private x: number) { super(); }',
    '  run(x: string): void;',
    '  run(x: number): void',
    '  run(x: any) { go(x); }',
    '  abstract stop(): { a: number };',
    '  get size() { return 1; }',
    '  static async *each() { yield 1; }',
    '  #hidden() {}',
    '  @Log() seen() {}',
    '  static { setup(); }',
    '  maybe?(): void {}',
    '  get() {}',
    '}'
  ].join('\n');
  assert.deepStrictEqual(methodsOf(src), [
    ['A.constructor', 2, 2], ['A.run', 5, 5], ['A.size', 7, 7], ['A.each', 8, 8], ['A.hidden', 9, 9], ['A.seen', 10, 10], ['A.maybe', 12, 12], ['A.get', 13, 13]
  ]);
});

run('a line break ends a type and not a value, so the member after a field without a semicolon is kept', () => {
  const kept = [
    ['x: string', '*next() { yield 1; }'], ['x?: string', '*next() { yield 1; }'], ['x: string', 'in() {}', 'in'], ['x: string', 'as() {}', 'as'],
    ['x = a', 'is() {}', 'is'], ['x = a', 'as() {}', 'as'], ['x = a', 'satisfies() {}', 'satisfies'], ['x: A', 'extends() {}', 'extends'],
    ['x = counter++', 'next() {}'], ['x = list[0]--', 'next() {}'], ['x = value!', 'next() {}'], ['x = find()!', 'next() {}'],
    ['x: keyof Foo', 'next() {}'], ['x = y as Foo', 'next() {}']
  ];
  for (const [field, member, name = 'next'] of kept) {
    assert.deepStrictEqual(methodsOf(`class A {\n  ${field}\n  ${member}\n}\n`), [[`A.${name}`, 3, 3]], `${field} / ${member}`);
  }
  const goesOn = ['x = a\n    * b(1)', 'x = a\n    in b(1)', 'x = a\n    instanceof B', 'x = a +\n    b(1)', 'x = !\n    b(1)', 'x = a + -\n    b(1)', 'x = y as\n    Foo', 'x: keyof\n    Foo', 'x: A extends\n    B ? C : D'];
  for (const field of goesOn) {
    assert.deepStrictEqual(methodsOf(`class A {\n  ${field}\n  next() {}\n}\n`), [['A.next', 4, 4]], field);
  }
});

run('a return type that runs on to the next line keeps the body', () => {
  for (const type of ['keyof\n  Foo', 'x is\n  Foo', 'A |\n  B', 'Map<string,\n  Foo>', 'asserts x is\n  Foo']) {
    const r = extractFile(`function run(x): ${type} {\n  return helper();\n}\n`);
    assert.strictEqual(sym(r, 'run').endLine, 4, type);
    assert.ok(sym(r, 'run').refs.includes('helper'), type);
    assert.deepStrictEqual(methodsOf(`class A {\n  run(x): ${type} {\n    return 1;\n  }\n  next() {}\n}\n`), [['A.run', 2, 5], ['A.next', 6, 6]], type);
  }
});

run('the = and the ( inside type parameters are not those of the field or the function', () => {
  assert.deepStrictEqual(methodsOf('class A {\n  run: <T = () => void>(x: T) => void;\n  next() {}\n}\n'), [['A.next', 3, 3]]);
  assert.deepStrictEqual(methodsOf('class A {\n  run: <T = string>(x: T) => T = x => x\n  next() {}\n}\n'), [['A.run', 2, 2], ['A.next', 3, 3]]);
  assert.deepStrictEqual(methodsOf('class A {\n  run: Foo<() => void> = make(1)\n  next() {}\n}\n'), [['A.next', 3, 3]]);
  for (const head of ['function run', 'export default function run', 'export async function run', 'function* run']) {
    const r = extractFile(`${head}<T extends (x: number) => void>(f: T) {\n  helper(f);\n}\n`);
    assert.strictEqual(sym(r, 'run').endLine, 3, head);
    assert.ok(sym(r, 'run').refs.includes('helper'), head);
  }
});

run('a class body made of unfinished members is read in linear time', () => {
  for (const piece of ['a<', 'a()', 'a=', 'a:', 'a():', 'a<b>', 'a=()', 'a\n', 'a\n*', 'a:b\n*', 'a:<', 'a++\n', 'a:b<', 'a!\n', 'a=():b=>c++\n', 'a=():b=>c<d++\n', 'a=<b\n', 'a=b<<c,d\n', 'a=b<<c extends\n', 'a=b<<c,(', 'a=b<<c=d>\n']) {
    const started = Date.now();
    // The same length for every piece, so that the limit means the same for each.
    extractFile(`class A {${piece.repeat(Math.ceil(200000 / piece.length))}}`);
    const ms = Date.now() - started;
    assert.ok(ms < 3000, `${JSON.stringify(piece)} took ${ms} ms`);
  }
});

run('malformed input never throws', () => {
  for (const src of ['', 'export function (( {{', '}}}}', 'import {', 'class {', '`unterminated', '/* open', 'const x = "open\nconst y = 1;', '\u0000\u0001\u0002']) {
    const r = extractFile(src);
    assert.ok(Array.isArray(r.symbols) && Array.isArray(r.imports));
  }
});

run('a regex literal after the ) of an if is a regex, so what is inside it declares nothing', () => {
  const r = extractFile('if (ok) /export function fake() {}/.test(text);\nexport function real() {}\n');
  assert.ok(sym(r, 'real'));
  assert.ok(!sym(r, 'fake'), 'a declaration inside a regex literal reached the graph');
  const loops = extractFile('while (more) /export const hidden = 1/.exec(s);\nfor (;;) /export class Ghost {}/.exec(s);\nexport const seen = 1;\n');
  assert.ok(sym(loops, 'seen') && !sym(loops, 'hidden') && !sym(loops, 'Ghost'));
});

run('a JSX closing tag is not a regex, so the rest of its line is still read', () => {
  const r = extractFile('const el = <b>x</b>; export function after() {}\n');
  assert.ok(sym(r, 'after'), 'the declaration after </b> was swallowed');
});

run('CommonJS default function and class exports become symbols', () => {
  const named = extractFile('module.exports = function build(a) { return a + 1; };\n');
  assert.ok(sym(named, 'build') && sym(named, 'build').exported);
  const anonymous = extractFile('module.exports = async function () { return 1; };\n');
  assert.ok(sym(anonymous, 'default') && sym(anonymous, 'default').exported);
  const klass = extractFile('module.exports = class Service { run() { return 1; } };\n');
  assert.ok(sym(klass, 'Service') && sym(klass, 'Service.run'));
});

run('an export alias keeps its public name as a re-export of this file', () => {
  const r = extractFile('function foo() { return 1; }\nexport { foo as bar, baz };\nconst baz = 2;\n');
  assert.ok(sym(r, 'foo').exported);
  const alias = r.imports.find(im => im.specifier === '' && im.bindings.some(b => b.local === 'bar'));
  assert.ok(alias && alias.reexport, 'no alias record for bar');
  assert.deepStrictEqual(alias.bindings, [{ local: 'bar', imported: 'foo' }]);
  assert.ok(!r.imports.some(im => im.bindings.some(b => b.local === 'baz' && im.specifier === '')), 'a name that is not renamed needs no alias');
});

run('a named default declaration is reachable as the default export', () => {
  const fn = extractFile('export default function make() { return 1; }\n');
  assert.ok(sym(fn, 'make'));
  assert.ok(fn.imports.some(im => im.specifier === '' && im.bindings.some(b => b.local === 'default' && b.imported === 'make')));
  const klass = extractFile('export default class Widget {}\n');
  assert.ok(klass.imports.some(im => im.specifier === '' && im.bindings.some(b => b.local === 'default' && b.imported === 'Widget')));
  const named = extractFile('class Thing {}\nexport default Thing;\n');
  assert.ok(named.imports.some(im => im.specifier === '' && im.bindings.some(b => b.local === 'default' && b.imported === 'Thing')));
});

run('every declarator of one variable statement is a symbol', () => {
  const r = extractFile('export const first = 1, second = (a, b) => a + b, third = [1, 2], fourth = require("./t");\n');
  for (const name of ['first', 'second', 'third']) assert.ok(sym(r, name) && sym(r, name).exported, name);
  assert.strictEqual(sym(r, 'second').kind, 'function');
  assert.ok(!sym(r, 'fourth'), 'a require is an import, not a symbol');
  assert.ok(r.imports.some(im => im.specifier === './t' && im.bindings[0].local === 'fourth'));
  assert.ok(!sym(r, 'b'), 'a comma inside parentheses is not a declarator');
  const typed = extractFile('const typed: Map<string, number> = make(), plain = 1;\n');
  assert.ok(sym(typed, 'typed') && sym(typed, 'plain'));
  assert.ok(!sym(typed, 'number'), 'a comma inside a type argument is not a declarator');
});

run('calls inside a template literal interpolation are references, nested templates included, and lines stay right', () => {
  const src = 'function f(x) {\n  return `a ${g(x)} b ${`nested ${h(x)}`} c ${ { k: 1 }.k }`;\n}\nexport function after() {}\n';
  const r = extractFile(src);
  const f = sym(r, 'f');
  assert.ok(f.refs.includes('g') && f.refs.includes('h'), `refs: ${f.refs.join(', ')}`);
  assert.strictEqual(f.startLine, 1);
  assert.strictEqual(f.endLine, 3, 'the interpolations did not shift the end of f');
  assert.strictEqual(sym(r, 'after').startLine, 4);
  const multiline = extractFile('function m() {\n  return `one\n  ${call()}\n  two`;\n}\nexport const z = 1;\n');
  assert.ok(sym(multiline, 'm').refs.includes('call'));
  assert.strictEqual(sym(multiline, 'z').startLine, 6, 'lines inside the template are counted');
  assert.strictEqual(extractFile('const s = `a ${x} b`; export function ok() {}\n').symbols.at(-1).name, 'ok');
});

run('a regex after a block is a regex, and a slash after an object literal is a division', () => {
  const afterBlock = extractFile('if (ok) {\n  go();\n}\n/export function ghost() {}/.test(text);\nexport function after() {}\n');
  assert.deepStrictEqual(afterBlock.symbols.map(s => s.name), ['after']);
  const afterElse = extractFile('if (a) {\n  b();\n} else {\n  c();\n}\n/export const ghost = 1/.exec(t);\nexport const real = 1;\n');
  assert.deepStrictEqual(afterElse.symbols.map(s => s.name), ['real']);
  const division = extractFile('const half = { n: 4 }.n / 2; export function later() { return half / 2; }\n');
  assert.ok(sym(division, 'later'), 'a division after an object literal must not start a regex');
  const arrow = extractFile('const f = () => {};\nconst g = 8 / 2; export const z = 1;\n');
  assert.ok(sym(arrow, 'z'));
});

run('CommonJS aliases: exports.name = local and { publicName: local } answer to the public name', () => {
  const prop = extractFile('function foo() { return 1; }\nexports.bar = foo;\nmodule.exports.baz = foo;\n');
  assert.ok(!sym(prop, 'bar') && !sym(prop, 'baz'), 'an alias is not a symbol of its own');
  assert.ok(sym(prop, 'foo').exported);
  const aliases = prop.imports.filter(im => im.specifier === '').flatMap(im => im.bindings);
  assert.deepStrictEqual(aliases, [{ local: 'bar', imported: 'foo' }, { local: 'baz', imported: 'foo' }]);
  const notAlias = extractFile('exports.count = 5;\nexports.handler = function () { return 1; };\nexports.nothing = null;\n');
  assert.ok(sym(notAlias, 'count') && sym(notAlias, 'handler') && sym(notAlias, 'nothing'), 'a value that is not a name stays a symbol');
  assert.ok(!notAlias.imports.some(im => im.specifier === ''));
  const obj = extractFile('function baz() {}\nfunction qux() {}\nmodule.exports = { bar: baz, qux };\n');
  assert.ok(sym(obj, 'baz').exported && sym(obj, 'qux').exported);
  assert.deepStrictEqual(obj.imports.filter(im => im.specifier === '').flatMap(im => im.bindings), [{ local: 'bar', imported: 'baz' }]);
});

run('destructuring declarations bind symbols: objects, arrays, renames, defaults, rest and nesting', () => {
  const obj = extractFile('export const { alpha, beta: renamed, gamma = 3, ...others } = source;\n');
  assert.deepStrictEqual(obj.symbols.map(s => s.name), ['alpha', 'renamed', 'gamma', 'others']);
  assert.ok(obj.symbols.every(s => s.exported));
  const arr = extractFile('const [first, , third = 3, ...tail] = list;\n');
  assert.deepStrictEqual(arr.symbols.map(s => s.name), ['first', 'third', 'tail']);
  const nested = extractFile('const { a: { b, c: [d] }, e } = deep;\n');
  assert.deepStrictEqual(nested.symbols.map(s => s.name), ['b', 'd', 'e']);
  const mixed = extractFile('const { one } = x, plain = 2;\n');
  assert.deepStrictEqual(mixed.symbols.map(s => s.name), ['one', 'plain']);
  const required = extractFile("const { join, resolve: res } = require('node:path');\n");
  assert.deepStrictEqual(required.symbols, [], 'a destructured require is an import, not symbols');
  assert.strictEqual(required.imports.length, 1);
});

run('names taken from require() or import() are imports, whatever the path looks like, and never symbols of the file', () => {
  const importsOf = r => r.imports.map(im => `${im.specifier}:${im.bindings.map(b => `${b.local}=${b.imported}`).join(',')}`);

  // A path computed at run time: nothing to resolve, but nothing the file defines either.
  const computed = extractFile("const { validateCommand, isProtectedPath } = require(path.join(buildDir, 'validator.js'));\nconst [first] = require(computed());\nconst { viaImport } = await import(pathToFileURL(file).href);\nconst validate = require(path.join(dir, 'validator.js'));\nconst lazy = await import(moduleUrl);\nlet a = require(x), b = 2;\n");
  assert.deepStrictEqual(computed.symbols.map(s => s.name), ['b'], `symbols: ${computed.symbols.map(s => s.name).join(', ')}`);
  assert.deepStrictEqual(computed.imports, [], 'a computed path records no import to resolve');

  // A plain string path: an import with the bound names, for require and for a literal dynamic import alike.
  const literal = extractFile("const { plain, renamed: local } = require('./literal.js');\nconst { fromImport, other: alias } = await import('./mod.js');\nconst whole = require('./whole.js');\nconst ns = await import('./ns.js');\n");
  assert.deepStrictEqual(literal.symbols, [], 'a literal load is an import too');
  assert.deepStrictEqual(importsOf(literal), [
    './literal.js:plain=plain,local=renamed',
    './mod.js:fromImport=fromImport,alias=other',
    './whole.js:whole=*',
    './ns.js:ns=*'
  ]);

  // Not a module load: still symbols.
  const computedValue = extractFile('const { alpha, beta } = compute();\nconst { gamma } = await load();\nconst delta = build();\n');
  assert.deepStrictEqual(computedValue.symbols.map(s => s.name), ['alpha', 'beta', 'gamma', 'delta']);
});

run('a regex that opens an interpolation is a regex, in the first one and in a later one', () => {
  // Read as a division, a regex holding a brace, a class with a slash or a comment opener makes the rest of the file vanish.
  const tail = '\nexport function real() { return 1; }\nexport const z = 2;\n';
  const shapes = ['/{/', '/[/]/', '/\\/*/', '/}/', '/`/'];
  for (const re of shapes) {
    for (const head of ['const s = `a ${', 'const s = `a ${x} b ${']) {
      const r = extractFile(`${head}${re}.test(y)}\`;${tail}`);
      assert.deepStrictEqual(r.symbols.map(s => s.name), ['s', 'real', 'z'], `${head}${re}: ${r.symbols.map(s => s.name).join(', ')}`);
    }
  }
  // A division after a value inside an interpolation stays a division.
  const division = extractFile('const s = `a ${total / 2} b ${count / 4}`;\nexport function real() {}\n');
  assert.ok(sym(division, 'real'));
});

run('an object export aliases a name only when the value is that name alone', () => {
  const src = 'const handlers = {};\nfunction fn() {}\nfunction make() {}\nmodule.exports = { run: handlers.run, ok: fn, call: make(), n: 5 };\n';
  const r = extractFile(src);
  const aliases = r.imports.filter(im => im.specifier === '').flatMap(im => im.bindings);
  assert.deepStrictEqual(aliases, [{ local: 'ok', imported: 'fn' }], `aliases: ${JSON.stringify(aliases)}`);
  assert.ok(sym(r, 'fn').exported, 'the alone name is exported');
  assert.ok(!sym(r, 'handlers').exported, 'a member access does not export its object');
  assert.ok(!sym(r, 'make').exported, 'a call does not export the function it calls');
});

run('a computed key in a destructuring pattern selects, and the value is what binds', () => {
  const obj = extractFile('const { [key]: value, other, [a.b]: { inner } } = source;\n');
  assert.deepStrictEqual(obj.symbols.map(s => s.name), ['value', 'other', 'inner']);
  const arr = extractFile('const [first, [second]] = list;\n');
  assert.deepStrictEqual(arr.symbols.map(s => s.name), ['first', 'second']);
});

run('a pattern nested very deep, or opened and never closed, does not throw', () => {
  const depth = 30000;
  const matched = extractFile(`const ${'['.repeat(depth)}a${']'.repeat(depth)} = x;\nexport function after() {}\n`);
  assert.ok(sym(matched, 'after'), 'the code after a deep pattern is still read');
  assert.doesNotThrow(() => extractFile(`const ${'{'.repeat(depth)}a\nexport function after() {}\n`));
  assert.doesNotThrow(() => extractFile(`const ${'['.repeat(depth)}a\nexport function after() {}\n`));
  // Ordinary nesting is untouched.
  const shallow = extractFile(`const ${'['.repeat(10)}deep${']'.repeat(10)} = x;\n`);
  assert.deepStrictEqual(shallow.symbols.map(s => s.name), ['deep']);
});

run('a nested pattern that binds a hundred thousand names does not overflow the stack', () => {
  // A 1 MiB file holds that many short names; handing them to push() as arguments overflows the call stack.
  const names = Array.from({ length: 200000 }, (_, i) => `n${i}`).join(', ');
  let r;
  assert.doesNotThrow(() => { r = extractFile(`const [[${names}]] = source;\nexport function after() {}\n`); });
  assert.ok(r.symbols.length > 0, 'the names are still bound');
});

const member = (field) => extractFile(`class A {\n  ${field}\n  next() {}\n}\n`);
const methods = (r) => r.symbols.filter(s => s.kind === 'method').map(s => `${s.name} ${s.startLine}-${s.endLine}`);

run('a > or >> that ends a line of a field value carries it on, and one that closes type arguments does not', () => {
  for (const op of ['>', '>>', '>>>']) {
    const r = member(`run = () => count ${op}\n    threshold;`);
    assert.deepStrictEqual(methods(r), ['A.run 2-3', 'A.next 4-4'], op);
    assert.ok(sym(r, 'A.run').refs.includes('threshold'), op);
  }
  for (const value of ['y as Foo<T>', 'y as Foo<Bar<T>>', '<div></div>']) {
    assert.deepStrictEqual(methods(member(`run = () => ${value}\n  other() {}`)), ['A.run 2-2', 'A.other 3-3', 'A.next 4-4'], value);
  }
});

run('the name of a function or class expression on the next line stays in the field', () => {
  const fn = member('run = function\n    named() {\n      helper();\n    };');
  assert.deepStrictEqual(methods(fn), ['A.run 2-5', 'A.next 6-6']);
  assert.ok(sym(fn, 'A.run').refs.includes('helper'));
  const cls = member('run = () => class\n    Named {};');
  assert.deepStrictEqual(methods(cls), ['A.run 2-3', 'A.next 4-4']);
});

run('a field that is an arrow with a block body ends at the brace of the body', () => {
  for (const follower of ['*gen() { yield work(); }', 'in() {}', '[Symbol.iterator]() {}']) {
    for (const head of ['() => {', 'async x => {', '(x): void => {']) {
      const r = member(`run = ${head}\n    helper();\n  }\n  ${follower}`);
      assert.strictEqual(sym(r, 'A.run').endLine, 4, `${head} ${follower}`);
      assert.ok(!sym(r, 'A.run').refs.includes('work'), `${head} ${follower}`);
    }
  }
  assert.ok(sym(member('run = () => {\n  }\n  *gen() {}'), 'A.gen'), 'the generator is a member');
  // A value that is no block still runs on, and a property named class or function is a value.
  assert.deepStrictEqual(methods(member('run = () => Token.class\n  other() {}')), ['A.run 2-2', 'A.other 3-3', 'A.next 4-4']);
  const product = member('run = () => a\n    * b(1);');
  assert.ok(sym(product, 'A.run').refs.includes('b'));
});

run('a > is an operator when no < waits for it, whatever the spacing', () => {
  for (const value of ['count>', 'count >', 'i < n && count >', 'i <= n && count >', '(i < n) + count >', 'i << 2 && count >', 'i << n >', 'i << n + m >', 'i << sizes[n] >', 'i << nextends >']) {
    const r = member(`run = () => ${value}\n    threshold;`);
    assert.deepStrictEqual(methods(r), ['A.run 2-3', 'A.next 4-4'], value);
  }
  for (const value of ['y as Foo<T >', 'y as Record<\n    string,\n    Foo\n  >', '<div ></div >', 'y as Foo<() => T >', 'y as Foo<<T>() => T>', 'y as Foo<<T, U>(x: T) => U>',
    'y as Foo<<T = X>() => T>', 'y as Foo<<T extends Array<X>>() => T>', 'y as Foo<<T,\n    U>() => T>', 'y as Foo<<T extends () => void>\n    () => T>', "y as Foo<<T extends { a: '>'; b: X }>() => T>", 'y as Foo<<const T>(x: T) => T>',
    'y as Foo<<T /* a > b */ = X>() => T>', 'y as Foo<<T = X> /* it\'s */ () => T>', `y as Foo<<T = '${'x'.repeat(600)}'>() => T>`, `y as Foo<<${'T, '.repeat(300)}U>() => T>`]) {
    const r = member(`run = () => ${value}\n  other() {}`);
    assert.ok(sym(r, 'A.other'), value);
    assert.ok(!sym(r, 'A.run').refs.includes('other'), value);
  }
});

run('a private name spelled like a keyword ends its line', () => {
  for (const name of ['#class', '#function']) {
    const r = member(`run = () => this.${name}\n  other() {}`);
    assert.deepStrictEqual(methods(r), ['A.run 2-2', 'A.other 3-3', 'A.next 4-4'], name);
  }
});

run('only the body of the arrow that is the whole value ends a field', () => {
  for (const value of ['(): () => { value: string } => {\n    work();\n  }', '(): { a: 1 } | null => {\n    work();\n  }', '(): () => { a: 1 } | null => {\n    work();\n  }', '(): T extends () => { a: 1 } ? B : C => {\n    work();\n  }', '(): () => { a: 1 } extends X ? B : C => {\n    work();\n  }']) {
    const r = member(`run = ${value}\n  *gen() {}`);
    assert.ok(sym(r, 'A.run').refs.includes('work'), value);
    assert.ok(sym(r, 'A.gen'), value);
  }
  for (const value of ['() => flag ? () => { work(); } : fallback', '() => cond ? item => { work(); } : fallback', 'flag ? () => {\n  } : fallback']) {
    const r = member(`run = ${value};`);
    assert.deepStrictEqual(methods(r).at(-1), `A.next ${3 + value.split('\n').length - 1}-${3 + value.split('\n').length - 1}`, value);
    if (value.startsWith('()')) assert.ok(sym(r, 'A.run').refs.includes('fallback'), value);
  }
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
