'use strict';
/**
 * graph_explain and graph_impact answer over the stored code graph: who uses a
 * symbol or a file, and what may break when it changes. Both are read-only,
 * hold their limits whatever the caller asks for, and say what they left out.
 *
 * Run with: node tests/egc-guardian-graph-tools.test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts.js');

const buildDir = path.join(__dirname, '..', 'mcp', 'servers', 'egc-guardian', 'build');
if (!fs.existsSync(path.join(buildDir, 'index.js'))) {
  console.log('[SKIP] build not found. Run npm run build in mcp/servers/egc-guardian first.');
  process.exit(0);
}
const { explainTarget, impactOfTarget } = require(path.join(buildDir, 'graph-tools.js'));
const { graphDbPath, openGraphStore, GRAPH_SCHEMA_VERSION } = require(path.join(buildDir, 'graph-store.js'));
const { withBuildLock } = require(path.join(buildDir, 'graph-build.js'));

let passed = 0;
let failed = 0;
async function run(name, fn) {
  try {
    await fn();
    console.log(`  PASS ${name}`);
    passed++;
  } catch (err) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${err.stack || err.message}`);
    failed++;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-graph-tools-'));
const env = { ...process.env, EGC_DIR: path.join(tmp, 'egc-home') };
function project(name, files) {
  const root = path.join(tmp, name);
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  fs.mkdirSync(root, { recursive: true });
  return root;
}
const tokensOf = answer => Math.ceil(JSON.stringify(answer).length / 4);
const label = item => `${item.file}${item.symbol ? `#${item.symbol}` : ''}`;
const labels = list => list.map(label).sort();
const atHop = (answer, hop) => labels(answer.dependents.filter(d => d.hop === hop));

const app = project('app', {
  'core.ts': 'export class Svc {\n  run() { return helper(); }\n  go() { return this.run(); }\n}\nexport function helper() { return base(); }\nfunction base() { return 1; }\nexport default function main() { return new Svc(); }\n',
  'barrel.ts': "export { helper as h2 } from './core';\n",
  'use.ts': "import { helper } from './core';\nexport function useIt() {\n  return helper();\n}\n",
  'page.ts': "import { useIt } from './use';\nexport const page = () => useIt();\n",
  'top.js': "const { helper } = require('./core');\nhelper();\n",
  'renamed.ts': "import { h2 } from './barrel';\nh2();\n",
  'namespace.ts': "import * as core from './core';\ncore.helper();\n",
  'bare.ts': "import './core';\n",
  'other.ts': 'export function unrelated() { return 1; }\n'
});

const chain = {};
for (let i = 0; i < 12; i++) {
  chain[`c${i}.ts`] = i === 0
    ? 'export function f0() { return 1; }\n'
    : `import { f${i - 1} } from './c${i - 1}';\nexport function f${i}() { return f${i - 1}(); }\n`;
}
const chainRoot = project('chain', chain);

const wide = { 'hub.ts': 'export function hub() { return 1; }\n' };
for (let i = 0; i < 300; i++) wide[`users/user${i}.ts`] = `import { hub } from '../hub';\nexport function user${i}() { return hub(); }\n`;
const wideRoot = project('wide', wide);

function rpcSession() {
  const child = spawn(process.execPath, [path.join(buildDir, 'index.js')], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  const pending = new Map();
  let buf = '';
  child.stdout.on('data', chunk => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      pending.get(msg.id)?.(msg);
    }
  });
  const rpc = (id, method, params) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout on ${method}`)), CLI_TIMEOUT_MS);
    pending.set(id, msg => { clearTimeout(timer); resolve(msg); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  // On Windows a process that is still dying holds the database under the temp tree open.
  const stop = () => {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise(resolve => {
      child.once('exit', resolve);
      child.kill();
    });
  };
  return { child, rpc, stop };
}

(async () => {
  await run('explain: a symbol comes with its definition, importers, referencers and references, with lines', async () => {
    const r = await explainTarget({ target: 'helper', projectPath: app }, { env });
    assert.strictEqual(r.status, 'ok', JSON.stringify(r));
    assert.deepStrictEqual(r.definition, { file: 'core.ts', symbol: 'helper', kind: 'function', start_line: 5, end_line: 5, exported: true });
    assert.deepStrictEqual(labels(r.referencers), ['core.ts#Svc.run', 'use.ts#useIt']);
    const useIt = r.referencers.find(i => i.symbol === 'useIt');
    assert.deepStrictEqual([useIt.start_line, useIt.end_line], [2, 4]);
    assert.deepStrictEqual(labels(r.references), ['core.ts#base']);
    assert.deepStrictEqual(labels(r.importers), ['barrel.ts', 'namespace.ts', 'renamed.ts', 'top.js', 'use.ts']);
    assert.strictEqual(r.importers.find(i => i.file === 'barrel.ts').via, 'reexport');
    assert.strictEqual(r.importers.find(i => i.file === 'namespace.ts').via, 'import_all');
    assert.strictEqual(r.truncated, false);
    assert.match(r.note, /mention/i, 'a reference is not claimed to be a call');
  });

  await run('a barrel that passes a whole module on is an importer and a dependent of its names', async () => {
    const root = project('stars', {
      'base.ts': 'export function core() { return 1; }\nfunction hidden() { return 2; }\n',
      'all.ts': "export * from './base';\n",
      'named.ts': "export * as ns from './base';\n",
      'uses.ts': "import { core } from './all';\nexport function go() { return core(); }\n"
    });
    const explained = await explainTarget({ target: 'core', projectPath: root }, { env });
    assert.deepStrictEqual(explained.importers.map(i => `${i.file} ${i.via}`).sort(), ['all.ts reexport', 'named.ts reexport', 'uses.ts import']);
    const impact = await impactOfTarget({ target: 'core', projectPath: root }, { env });
    assert.deepStrictEqual(atHop(impact, 1), ['all.ts', 'named.ts', 'uses.ts#go']);
    const own = await explainTarget({ target: 'hidden', projectPath: root }, { env });
    assert.deepStrictEqual(own.importers, [], 'a name that is not exported is not passed on');
  });

  await run('the file that picks a symbol is found in any case where the file system ignores case', async () => {
    const answer = await explainTarget({ target: 'helper', file: 'CORE.ts', projectPath: app }, { env });
    const folds = process.platform === 'win32' || process.platform === 'darwin';
    assert.strictEqual(answer.status, folds ? 'ok' : 'not_found');
    if (folds) assert.strictEqual(answer.definition.file, 'core.ts');
  });

  await run('explain: a file comes with its symbols and what is linked to it from outside', async () => {
    const r = await explainTarget({ target: 'core.ts', projectPath: app }, { env });
    assert.deepStrictEqual(r.definition, { file: 'core.ts', kind: 'file' });
    assert.deepStrictEqual(labels(r.symbols), ['core.ts#Svc', 'core.ts#Svc.go', 'core.ts#Svc.run', 'core.ts#base', 'core.ts#helper', 'core.ts#main']);
    assert.deepStrictEqual(labels(r.referencers), ['use.ts#useIt'], 'its own symbols are not its referencers');
    assert.deepStrictEqual(labels(r.importers), ['bare.ts', 'barrel.ts', 'namespace.ts', 'renamed.ts', 'top.js', 'use.ts']);
    assert.deepStrictEqual(r.references, []);
    const user = await explainTarget({ target: 'use.ts', projectPath: app }, { env });
    assert.deepStrictEqual(labels(user.references), ['core.ts#helper']);
    const importer = await explainTarget({ target: 'bare.ts', projectPath: app }, { env });
    assert.deepStrictEqual(labels(importer.references), ['core.ts'], 'an import no symbol uses still shows');
  });

  await run('impact: reverse dependents by hop, use at the top of a file included, called an approximation', async () => {
    const r = await impactOfTarget({ target: 'helper', projectPath: app, hops: 3 }, { env });
    assert.strictEqual(r.status, 'ok', JSON.stringify(r));
    assert.strictEqual(r.approximate, true);
    assert.deepStrictEqual(atHop(r, 1), ['barrel.ts', 'core.ts#Svc.run', 'namespace.ts', 'renamed.ts', 'top.js', 'use.ts#useIt']);
    assert.deepStrictEqual(atHop(r, 2), ['core.ts#Svc', 'core.ts#Svc.go', 'page.ts#page']);
    assert.deepStrictEqual(atHop(r, 3), ['core.ts#main']);
    assert.ok(!JSON.stringify(r).includes('unrelated'));
    assert.strictEqual(r.dependents.find(d => d.symbol === 'page').through, 'useIt');
    assert.strictEqual(r.truncated, false);
  });

  await run('impact: a file counts the dependents of everything in it, and not itself', async () => {
    const r = await impactOfTarget({ target: './core.ts', projectPath: app, hops: 1 }, { env });
    assert.deepStrictEqual(atHop(r, 1), ['bare.ts', 'barrel.ts', 'namespace.ts', 'renamed.ts', 'top.js', 'use.ts#useIt']);
  });

  await run('impact: a cycle ends, and the target is not its own dependent', async () => {
    const root = project('cycle', {
      'a.ts': "import { b } from './b';\nexport function a() { return b(); }\n",
      'b.ts': "import { a } from './a';\nexport function b() { return a(); }\n"
    });
    const r = await impactOfTarget({ target: 'a', projectPath: root, hops: 4 }, { env });
    assert.deepStrictEqual(labels(r.dependents), ['b.ts#b']);
    assert.strictEqual(r.truncated, false);
  });

  await run('hops above the limit are held to it, and what lies beyond is announced', async () => {
    const r = await impactOfTarget({ target: 'f0', projectPath: chainRoot, hops: 99 }, { env });
    assert.strictEqual(r.limits.hops, 4);
    assert.deepStrictEqual(r.dependents.map(d => d.symbol), ['f1', 'f2', 'f3', 'f4']);
    assert.strictEqual(r.truncated, true);
    assert.deepStrictEqual(r.truncated_by, ['hops']);
    const low = await impactOfTarget({ target: 'f0', projectPath: chainRoot, hops: 0 }, { env });
    assert.strictEqual(low.limits.hops, 1);
    const end = await impactOfTarget({ target: 'f9', projectPath: chainRoot, hops: 2 }, { env });
    assert.strictEqual(end.truncated, false, 'the graph ends exactly at the limit');
  });

  await run('the whole answer stays inside the token budget, which has a floor and a ceiling', async () => {
    for (const tool of [explainTarget, impactOfTarget]) {
      for (const [asked, held] of [[1, 400], [700, 700], [1e9, 8000], [undefined, 2000]]) {
        const r = await tool({ target: 'hub', projectPath: wideRoot, budgetTokens: asked }, { env });
        assert.strictEqual(r.limits.budget_tokens, held);
        assert.ok(tokensOf(r) <= held, `${tokensOf(r)} tokens for a budget of ${held}`);
        const listed = (r.dependents ?? r.referencers).length;
        assert.ok(listed > 0 && listed < 300, `${listed} listed`);
        assert.strictEqual(r.truncated, true);
        assert.deepStrictEqual(r.truncated_by, ['tokens']);
      }
    }
    const r = await explainTarget({ target: 'hub', projectPath: wideRoot }, { env });
    assert.strictEqual(r.totals.referencers, 300, 'the totals count what was left out');
    assert.ok(r.importers.length > 0, 'one long list does not starve the other');
  });

  await run('a name that matches several symbols returns the candidates, and file and line pick one', async () => {
    const root = project('twins', {
      'x.ts': 'export function parse() { return 1; }\nexport class P {\n  parse() { return 2; }\n}\n',
      'y.ts': 'export class Q {\n  get v() { return 1; }\n  set v(n) { this.n = n; }\n}\nexport function parse() { return 3; }\n'
    });
    for (const tool of [explainTarget, impactOfTarget]) {
      const r = await tool({ target: 'parse', projectPath: root }, { env });
      assert.strictEqual(r.status, 'ambiguous');
      assert.deepStrictEqual(labels(r.candidates), ['x.ts#P.parse', 'x.ts#parse', 'y.ts#parse']);
      assert.ok(!('definition' in r));
    }
    const byFile = await explainTarget({ target: 'parse', file: 'y.ts', projectPath: root }, { env });
    assert.strictEqual(byFile.definition.start_line, 5);
    const byLine = await explainTarget({ target: 'parse', file: 'x.ts', line: 3, projectPath: root }, { env });
    assert.strictEqual(byLine.definition.symbol, 'P.parse');
    const byFullName = await explainTarget({ target: 'P.parse', projectPath: root }, { env });
    assert.strictEqual(byFullName.definition.start_line, 3);
    const accessor = await explainTarget({ target: 'Q.v', line: 3, projectPath: root }, { env });
    assert.strictEqual(accessor.definition.start_line, 3);
  });

  await run('a file is found by relative path, absolute path or a unique ending', async () => {
    const root = project('paths', { 'src/one.ts': 'export const a = () => 1;\n', 'lib/one.ts': 'export const b = () => 1;\n', 'lib/two.ts': 'export const c = () => 1;\n' });
    for (const target of ['lib/two.ts', './lib/two.ts', String.raw`lib\two.ts`, path.join(root, 'lib', 'two.ts'), 'two.ts']) {
      const r = await explainTarget({ target, projectPath: root }, { env });
      assert.strictEqual(r.definition?.file, 'lib/two.ts', `${target}: ${JSON.stringify(r)}`);
    }
    const r = await explainTarget({ target: 'one.ts', projectPath: root }, { env });
    assert.strictEqual(r.status, 'ambiguous');
    assert.deepStrictEqual(labels(r.candidates), ['lib/one.ts', 'src/one.ts']);
  });

  await run('a missing symbol, a missing file and an empty graph are not_found, not errors', async () => {
    const empty = project('empty', { 'readme.md': '# nothing to index\n' });
    for (const tool of [explainTarget, impactOfTarget]) {
      assert.strictEqual((await tool({ target: 'nope', projectPath: app }, { env })).status, 'not_found');
      assert.strictEqual((await tool({ target: 'helper', file: 'nope.ts', projectPath: app }, { env })).status, 'not_found');
      assert.strictEqual((await tool({ target: '  ', projectPath: app }, { env })).status, 'not_found');
      const r = await tool({ target: 'helper', projectPath: empty }, { env });
      assert.strictEqual(r.status, 'not_found');
      assert.match(r.reason, /no JavaScript or TypeScript/);
      assert.strictEqual(r.graph.files, 0);
    }
  });

  await run('a protected project is refused, and a protected file is neither shown nor explained', async () => {
    const refused = await explainTarget({ target: 'helper', projectPath: app }, { env, isProtectedPath: () => true });
    assert.deepStrictEqual(refused, { status: 'unavailable', reason: 'project path is protected' });
    const deps = { env, isIndexExcluded: () => false, isProtectedPath: p => path.basename(p) === 'use.ts' };
    const r = await impactOfTarget({ target: 'helper', projectPath: app, hops: 3 }, deps);
    assert.ok(!JSON.stringify(r).includes('use.ts') && !JSON.stringify(r).includes('useIt'), JSON.stringify(r));
    assert.strictEqual(r.dropped, 1);
    assert.ok(r.dependents.some(d => d.symbol === 'page' && !('through' in d)), 'a dependent behind it is still told, without naming it');
    const direct = await explainTarget({ target: 'useIt', projectPath: app }, deps);
    assert.strictEqual(direct.status, 'unavailable');
    assert.ok(!JSON.stringify(direct).includes('use.ts'));
    const missing = await explainTarget({ target: 'helper', projectPath: path.join(tmp, 'nowhere') }, { env });
    assert.strictEqual(missing.status, 'unavailable');
  });

  await run('names and paths go through the scan and the redaction, and a huge name cannot break the budget', async () => {
    const long = 'x'.repeat(50_000);
    const root = project('names', {
      'hub.ts': 'export function hub() { return 1; }\n',
      'flagged.ts': "import { hub } from './hub';\nexport function flaggedUser() { return hub(); }\n",
      'redacted.ts': "import { hub } from './hub';\nexport function tokenUser() { return hub(); }\n",
      'long.ts': `import { hub } from './hub';\nexport function ${long}() { return hub(); }\n`
    });
    const deps = { env, transformText: t => (t.includes('flagged') ? null : t.replace('tokenUser', '[REDACTED]')) };
    const r = await impactOfTarget({ target: 'hub', projectPath: root, budgetTokens: 400 }, deps);
    const text = JSON.stringify(r);
    assert.ok(!text.includes('flagged') && !text.includes('tokenUser') && text.includes('[REDACTED]'), text.slice(0, 600));
    assert.strictEqual(r.dropped, 1);
    assert.ok(tokensOf(r) <= 400);
    assert.ok(tokensOf(await explainTarget({ target: long, projectPath: root, budgetTokens: 400 }, deps)) <= 400);
  });

  await run('a build in another process is unavailable, a failing store is too, and the audit names no symbol', async () => {
    const root = project('busy', { 'a.ts': 'export function busyTarget() { return 1; }\n' });
    const dbPath = graphDbPath(fs.realpathSync(root), env);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    let release;
    const holder = withBuildLock(dbPath, () => new Promise(resolve => { release = resolve; }));
    while (!release) await new Promise(resolve => setTimeout(resolve, 10));
    try {
      const r = await explainTarget({ target: 'busyTarget', projectPath: root }, { env, lockWaitMs: 50 });
      assert.strictEqual(r.status, 'unavailable');
      assert.match(r.reason, /another process/);
    } finally {
      release();
      await holder;
    }
    const broken = await impactOfTarget({ target: 'busyTarget', projectPath: root }, { env, openStore: () => Promise.reject(new Error('disk is full')) });
    assert.deepStrictEqual(broken, { status: 'unavailable', reason: 'disk is full' });
    const audits = [];
    await explainTarget({ target: 'busyTarget', projectPath: root }, { env, audit: (action, details) => audits.push({ action, details }) });
    await impactOfTarget({ target: 'busyTarget', projectPath: root }, { env, audit: (action, details) => audits.push({ action, details }) });
    assert.deepStrictEqual(audits.map(a => a.action), ['GRAPH_BUILD', 'GRAPH_EXPLAIN', 'GRAPH_BUILD', 'GRAPH_IMPACT']);
    assert.ok(!JSON.stringify(audits).includes('busyTarget'));
  });

  await run('a build that ran out of time is partial, and a name it lacks may still exist', async () => {
    const root = project('slow', { 'a.ts': 'export function slowTarget() { return 1; }\n' });
    const realNow = Date.now;
    const openStore = async dbPath => {
      const store = await openGraphStore(dbPath);
      // The files are known by now: every later look at the clock is past the deadline.
      return { ...store, getFiles: async () => { Date.now = () => realNow() + 60_000; return store.getFiles(); } };
    };
    let r;
    try {
      r = await explainTarget({ target: 'slowTarget', projectPath: root }, { env, openStore });
    } finally {
      Date.now = realNow;
    }
    assert.strictEqual(r.status, 'not_found');
    assert.strictEqual(r.graph.build, 'partial');
    assert.match(r.reason, /incomplete/);
    assert.strictEqual((await explainTarget({ target: 'slowTarget', projectPath: root }, { env })).status, 'ok', 'the next call finds it');
  });

  await run('the store is the existing one: same version, and a second call reads no file again', async () => {
    assert.strictEqual(GRAPH_SCHEMA_VERSION, 3);
    const r = await explainTarget({ target: 'helper', projectPath: app }, { env });
    assert.strictEqual(r.graph.refreshed, 0);
  });

  await run('both tools are listed and answer over the MCP server, and bad arguments are refused', async () => {
    const s = rpcSession();
    try {
      await s.rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 't', version: '0' } });
      s.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
      const { result } = await s.rpc(2, 'tools/list', {});
      for (const name of ['graph_explain', 'graph_impact']) {
        const tool = result.tools.find(t => t.name === name);
        assert.ok(tool, `${name} listed`);
        assert.deepStrictEqual(tool.inputSchema.required, ['target']);
        assert.strictEqual(tool.annotations.readOnlyHint, true);
      }
      const call = async (id, name, args) => s.rpc(id, 'tools/call', { name, arguments: args });
      const explained = JSON.parse((await call(3, 'graph_explain', { target: 'helper', project_path: app })).result.content[0].text);
      assert.strictEqual(explained.definition.file, 'core.ts');
      const impact = JSON.parse((await call(4, 'graph_impact', { target: 'f0', project_path: chainRoot, hops: 50, budget_tokens: 1e6 })).result.content[0].text);
      assert.deepStrictEqual(impact.limits, { budget_tokens: 8000, hops: 4 });
      assert.ok((await call(5, 'graph_impact', { project_path: app })).error, 'a call with no target is refused');
      const home = JSON.parse((await call(6, 'graph_explain', { target: 'helper', project_path: os.homedir() })).result.content[0].text);
      assert.strictEqual(home.status, 'unavailable');
    } finally {
      await s.stop();
    }
  });

  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
})();
