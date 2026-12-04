/**
 * The MCP servers fall back to the portable sql.js engine when the native
 * sqlite3 binary cannot load (glibc older than the prebuilt requires). This
 * drives the built egc-memory server over stdio with the fallback forced and
 * proves the state survives a restart through the persisted file.
 * Skips with a clear message when the server has not been built yet.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { startMemoryServer, initialize, callTool } = require('../fixtures/memory-server-client');
const { loadSqliteDriver } = require('../lib/egc-memory-src');

const SERVER_ROOT = path.join(__dirname, '../../mcp/servers/egc-memory');
const SERVER = path.join(SERVER_ROOT, 'build', 'index.js');
const COMPAT = path.join(SERVER_ROOT, 'build', 'sqlite-compat.js');

if (!fs.existsSync(SERVER) || !fs.existsSync(COMPAT)) {
  console.error(`[SKIP] Missing ${SERVER} or ${COMPAT}. Run 'npm ci && npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

const startServer = (home, projectDir, engine) =>
  startMemoryServer({ home, projectDir, env: { EGC_SQLITE_ENGINE: engine, EGC_PROJECT: projectDir } });

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

async function runTests() {
  console.log('\n=== Testing egc-memory sql.js fallback ===\n');
  let passed = 0;
  let failed = 0;
  const tally = (ok) => { if (ok) passed++; else failed++; };

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-fallback-home-'));
  const projectDir = path.join(home, 'project');
  fs.mkdirSync(projectDir, { recursive: true });

  try {
    tally(await test('the server starts on the portable engine and lists its tools', async () => {
      const server = startServer(home, projectDir, 'wasm');
      try {
        await initialize(server, 'fallback-test');
        const tools = await server.request('tools/list', {});
        const names = tools.result.tools.map(t => t.name);
        assert.ok(names.includes('update_state') && names.includes('get_state'), names.join(','));
        assert.ok(fs.existsSync(path.join(home, '.egc', 'memory', 'state.db')), 'state.db must be created');
      } finally {
        await server.stop();
      }
    }));

    tally(await test('store_decision says its decisions come back through the history tools, not get_state, in the server and in glama.json (#1524)', async () => {
      const server = startServer(home, projectDir, 'wasm');
      try {
        await initialize(server, 'fallback-test');
        const tools = await server.request('tools/list', {});
        const served = tools.result.tools.find(t => t.name === 'store_decision').description;
        const listed = JSON.parse(fs.readFileSync(path.join(__dirname, '../../glama.json'), 'utf8'))
          .tools.find(t => t.name === 'store_decision').description;
        for (const [label, description] of [['server', served], ['glama.json', listed]]) {
          assert.ok(description.includes('queryable via query_history and search_history'), `${label}: ${description}`);
          assert.ok(description.includes('not part of get_state'), `${label}: ${description}`);
          assert.ok(!description.includes('surfaced in get_state'), `${label}: ${description}`);
        }
      } finally {
        await server.stop();
      }
    }));

    tally(await test('state written on the portable engine survives a restart', async () => {
      const first = startServer(home, projectDir, 'wasm');
      try {
        await initialize(first, 'fallback-test');
        await callTool(first, 'update_state', { project_path: projectDir, context: 'fallback engine roundtrip', decisions: [{ what: 'use the portable engine', why: 'native binary cannot load here' }] });
      } finally {
        await first.stop();
      }
      const second = startServer(home, projectDir, 'wasm');
      try {
        await initialize(second, 'fallback-test');
        const text = await callTool(second, 'get_state', { project_path: projectDir });
        assert.ok(text.includes('fallback engine roundtrip'), text.slice(0, 400));
        assert.ok(text.includes('use the portable engine'), text.slice(0, 400));
      } finally {
        await second.stop();
      }
    }));

    tally(await test('the native engine is still the default when it loads', async () => {
      const native = Boolean(loadSqliteDriver());
      const server = startServer(home, projectDir, '');
      try {
        await initialize(server, 'fallback-test');
        const fellBack = server.stderr().includes('using the portable sql.js engine');
        assert.strictEqual(fellBack, !native, server.stderr().slice(-400));
        const state = await server.request('tools/call', { name: 'get_project_state', arguments: {} });
        const text = (state.result.content || []).map(c => c.text || '').join('');
        assert.ok(text.includes(native ? 'sqlite-wal' : 'sqlite-wasm'), text);
      } finally {
        await server.stop();
      }
    }));

    // The previous test ran the native engine on this same state.db, so an
    // FTS5-capable engine has already written its virtual tables and sync
    // triggers into the file: exactly what a machine hits when the native
    // binary stops loading after an OS change.
    tally(await test('a file written by the native engine still accepts decisions on the portable engine, and search_history answers by substring', async () => {
      const server = startServer(home, projectDir, 'wasm');
      try {
        await initialize(server, 'fallback-test');
        await callTool(server, 'store_decision', { project_path: projectDir, context: 'database engine', decision: 'portable engine keeps search alive' });
        const text = await callTool(server, 'search_history', { query: 'portable search' });
        assert.ok(text.includes('portable engine keeps search alive'), text.slice(0, 400));
        assert.ok(text.includes('"mode": "substring"'), text.slice(0, 400));
      } finally {
        await server.stop();
      }
    }));

    tally(await test('the substring search treats wildcards as text, keeps the FTS row shape and honours min_score', async () => {
      const server = startServer(home, projectDir, 'wasm');
      try {
        await initialize(server, 'fallback-test');
        await callTool(server, 'store_decision', { project_path: projectDir, context: 'metrics', decision: 'coverage stays at 100% or the gate fails' });
        const hit = JSON.parse(await callTool(server, 'search_history', { query: '100%' }));
        assert.strictEqual(hit.results.length, 1, JSON.stringify(hit).slice(0, 300));
        assert.ok(hit.results[0].content.includes('100%'));
        assert.ok('date' in hit.results[0] && 'score' in hit.results[0], 'same row shape as the FTS path');
        const miss = JSON.parse(await callTool(server, 'search_history', { query: '1__%' }));
        assert.strictEqual(miss.results.length, 0, 'wildcards must not match');
        const filtered = JSON.parse(await callTool(server, 'search_history', { query: '100%', min_score: 1 }));
        assert.strictEqual(filtered.results.length, 1, 'every substring match scores 1, so the top of the min_score range keeps it');
        assert.strictEqual(filtered.results[0].score, 1);
      } finally {
        await server.stop();
      }
    }));

    tally(await test('lesson_recall on the portable engine finds a lesson by any of its words, the lessons holding more of them first, and nothing when no word is there', async () => {
      const server = startServer(home, projectDir, 'wasm');
      try {
        await initialize(server, 'fallback-test');
        const serverLesson = JSON.parse(await callTool(server, 'lesson_save', { content: 'Rebuild the memory server before the suite runs.', context: 'EGC tests on any machine' }));
        const indexLesson = JSON.parse(await callTool(server, 'lesson_save', { content: 'Rebuild the search index after an import.', context: 'EGC memory maintenance' }));
        const ranked = JSON.parse(await callTool(server, 'lesson_recall', { query: 'suite memory REBUILD' }));
        assert.deepStrictEqual(ranked.lessons.map(lesson => lesson.id), [serverLesson.id, indexLesson.id], `three words of the first lesson, two of the second: ${JSON.stringify(ranked).slice(0, 300)}`);
        const reversed = JSON.parse(await callTool(server, 'lesson_recall', { query: 'search index REBUILD' }));
        assert.deepStrictEqual(reversed.lessons.map(lesson => lesson.id), [indexLesson.id, serverLesson.id], 'the other way round, so the order comes from the words matched and not from the rows');
        const together = JSON.parse(await callTool(server, 'lesson_recall', { query: 'maintenance machine' }));
        assert.strictEqual(together.lessons.length, 2, 'a word from the context of each');
        const miss = JSON.parse(await callTool(server, 'lesson_recall', { query: 'postgres migrations' }));
        assert.strictEqual(miss.lessons.length, 0, 'no word of the query in any lesson');
      } finally {
        await server.stop();
      }
    }));

    tally(await test('the portable match is by whole words, reaches the tags, and scans every live lesson instead of the top rows', async () => {
      const server = startServer(home, projectDir, 'wasm');
      try {
        await initialize(server, 'fallback-test');
        const ids = async (query, limit) => JSON.parse(await callTool(server, 'lesson_recall', { query, ...(limit ? { limit } : {}) })).lessons.map(lesson => lesson.id);
        const quasar = JSON.parse(await callTool(server, 'lesson_save', { content: 'Quasar jets point along the spin axis.', context: 'astronomy notes' }));
        // The lessons that follow are strictly newer, so the scan by time puts them all above it.
        await new Promise(resolve => setTimeout(resolve, 5));
        const tagged = JSON.parse(await callTool(server, 'lesson_save', { content: 'Check the certificate chain before blaming the proxy.', context: 'EGC mesh', tags: ['nebulatag', 'tls'] }));
        const partial = JSON.parse(await callTool(server, 'lesson_save', { content: 'A partial answer is still an answer.', context: 'review habits' }));
        for (const ordinal of ['one', 'two', 'three']) {
          await callTool(server, 'lesson_save', { content: `Filler lesson ${ordinal} about nothing in particular.`, context: 'filler' });
        }
        assert.deepStrictEqual(await ids('nebulatag'), [tagged.id], 'a tag is a word of the lesson');
        assert.deepStrictEqual(await ids('art'), [], 'a word inside another word is not a match, as it is not for FTS');
        assert.deepStrictEqual(await ids('partial'), [partial.id], 'the whole word is');
        assert.deepStrictEqual(await ids('quasar', 1), [quasar.id], 'five newer lessons sit above it, and the old scan of three times the limit never reached it');
        const cafe = JSON.parse(await callTool(server, 'lesson_save', { content: 'The café on the corner closes at noon.', context: 'office routine' }));
        assert.deepStrictEqual(await ids('cafe'), [cafe.id], 'diacritics fold as the FTS5 tokenizer folds them');
        assert.deepStrictEqual(await ids('CAFÉ'), [cafe.id], 'and so does the case');
        const istanbul = JSON.parse(await callTool(server, 'lesson_save', { content: 'İstanbul gateway answers on the second port.', context: 'network' }));
        assert.deepStrictEqual(await ids('istanbul'), [istanbul.id], 'a dotted capital I lowercases to an i and a combining dot, which must not split the word');
        const resume = JSON.parse(await callTool(server, 'lesson_save', { content: 'Keep the résumé of the run in the log.', context: 'reporting' }));
        assert.deepStrictEqual(await ids('résumé'), [resume.id], 'a decomposed word in the lesson is found by its composed spelling');
        const hindi = JSON.parse(await callTool(server, 'lesson_save', { content: 'हिंदी notes stay in the same file.', context: 'languages' }));
        assert.deepStrictEqual(await ids('हिंदी'), [hindi.id], 'the vowel signs stay inside the word');
        assert.deepStrictEqual(await ids('ह'), [], 'and a bare consonant is not a word of it');
      } finally {
        await server.stop();
      }
    }));

    tally(await test('back on the native engine, the FTS5 index is rebuilt and finds the decision stored on the portable engine', async () => {
      const native = Boolean(loadSqliteDriver());
      if (!native) {
        console.log('    - native sqlite3 does not load here; the rebuild path is not exercised');
        return;
      }
      const server = startServer(home, projectDir, '');
      try {
        await initialize(server, 'fallback-test');
        const text = await callTool(server, 'search_history', { query: 'portable' });
        assert.ok(text.includes('portable engine keeps search alive'), text.slice(0, 400));
        assert.ok(!text.includes('"mode": "substring"'), 'the FTS5 path must answer, not the substring fallback');
      } finally {
        await server.stop();
      }
    }));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
