/**
 * Tests for scripts/lib/session-adapters/egc-history.js: the targets the
 * adapter parses and opens (the latest session, a session by its id, an
 * alias, a session file by its path), the ones it refuses, and what it hands
 * to the persistence of the snapshot. The sessions and the aliases live in
 * an EGC directory of the suite's own, named by EGC_DIR.
 *
 * Run with: node tests/lib/egc-history-adapter.test.js
 */

'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  createGeminiHistoryAdapter,
  createClaudeHistoryAdapter,
  isSessionFileTarget,
  parseGeminiTarget,
  parseClaudeTarget,
} = require('../../scripts/lib/session-adapters/egc-history');

let passed = 0;
let failed = 0;

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

console.log('\n=== Testing the egc-history session adapter ===\n');

const egcDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-history-adapter-'));
const sessionsDir = path.join(egcDir, 'session-data');
fs.mkdirSync(sessionsDir, { recursive: true });
const previousEgcDir = process.env.EGC_DIR;
process.env.EGC_DIR = egcDir;

function writeSession(filename, branch) {
  const file = path.join(sessionsDir, filename);
  fs.writeFileSync(file, `# Session\n\n**Branch:** ${branch}\n`);
  return file;
}

function writeAliases(aliases) {
  fs.writeFileSync(path.join(egcDir, 'session-aliases.json'), JSON.stringify({ version: '1.0', aliases }));
}

// An adapter whose persistence is a spy: nothing is written, the calls are kept.
function adapterWithSpy(options = {}) {
  const calls = [];
  const adapter = createGeminiHistoryAdapter({
    ...options,
    persistCanonicalSnapshotImpl: (snapshot, persistOptions) => { calls.push({ snapshot, persistOptions }); },
  });
  return { adapter, calls };
}

try {
  test('parseGeminiTarget strips the three prefixes, trims the rest, and refuses anything else', () => {
    assert.strictEqual(parseGeminiTarget('egc-history:abc12345'), 'abc12345');
    assert.strictEqual(parseGeminiTarget('egc: latest '), 'latest');
    assert.strictEqual(parseGeminiTarget('history:release'), 'release');
    assert.strictEqual(parseGeminiTarget('workflow.json'), null);
    assert.strictEqual(parseGeminiTarget(42), null);
    assert.strictEqual(parseGeminiTarget(undefined), null);
    assert.strictEqual(parseClaudeTarget, parseGeminiTarget, 'the old name is the same function');
    assert.strictEqual(createClaudeHistoryAdapter, createGeminiHistoryAdapter, 'the old factory name is the same function');
  });

  test('isSessionFileTarget accepts a .tmp file relative to the cwd and refuses a directory, another extension, a missing path and a non-string', () => {
    const session = writeSession('2026-12-01-aaaa1111-session.tmp', 'feat/one');
    assert.strictEqual(isSessionFileTarget(path.basename(session), sessionsDir), true);
    assert.strictEqual(isSessionFileTarget(session, os.tmpdir()), true, 'an absolute path ignores the cwd');
    const tmpDir = path.join(egcDir, 'folder.tmp');
    fs.mkdirSync(tmpDir);
    assert.strictEqual(isSessionFileTarget(tmpDir, egcDir), false, 'a directory is not a session file');
    fs.writeFileSync(path.join(egcDir, 'notes.md'), '# notes\n');
    assert.strictEqual(isSessionFileTarget('notes.md', egcDir), false);
    assert.strictEqual(isSessionFileTarget('missing-session.tmp', egcDir), false);
    assert.strictEqual(isSessionFileTarget('', egcDir), false);
    assert.strictEqual(isSessionFileTarget(null, egcDir), false);
  });

  test('canOpen answers for another adapter, for itself, and by the target when no adapter is named', () => {
    const { adapter } = adapterWithSpy();
    assert.strictEqual(adapter.id, 'egc-history');
    assert.deepStrictEqual(adapter.targetTypes, ['egc-history', 'egc-alias', 'session-file']);
    assert.strictEqual(adapter.canOpen('egc:latest', { adapterId: 'dmux-tmux' }), false);
    assert.strictEqual(adapter.canOpen('anything', { adapterId: 'egc-history' }), true);
    assert.strictEqual(adapter.canOpen('egc:latest'), true);
    const session = writeSession('2026-12-02-bbbb2222-session.tmp', 'feat/two');
    assert.strictEqual(adapter.canOpen(path.basename(session), { cwd: sessionsDir }), true);
    assert.strictEqual(adapter.canOpen('workflow.json', { cwd: egcDir }), false);
  });

  test('a session is opened by its id, the snapshot names the file, and the persistence receives the switches of the context and of the options', () => {
    const session = writeSession('2026-12-03-cccc3333-session.tmp', 'feat/by-id');
    const stateStore = { marker: 'store' };
    const loadStateStoreImpl = () => null;
    const { adapter, calls } = adapterWithSpy({ stateStore, loadStateStoreImpl, recordingDir: '/option/recordings' });
    const snapshot = adapter.open('egc:cccc3333', { recordingDir: '/context/recordings' }).getSnapshot();
    assert.strictEqual(snapshot.adapterId, 'egc-history');
    assert.deepStrictEqual(snapshot.session.sourceTarget, { type: 'egc-history', value: 'cccc3333' });
    assert.strictEqual(snapshot.workers[0].branch, 'feat/by-id');
    assert.strictEqual(snapshot.workers[0].artifacts.sessionFile, session);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].snapshot, snapshot);
    assert.strictEqual(calls[0].persistOptions.persist, true);
    assert.strictEqual(calls[0].persistOptions.recordingDir, '/context/recordings', 'the context wins over the options');
    assert.strictEqual(calls[0].persistOptions.stateStore, stateStore);
    assert.strictEqual(calls[0].persistOptions.loadStateStoreImpl, loadStateStoreImpl);
  });

  test('the persistence is skipped when the context or the options say so, and the recording directory of the options is the fallback', () => {
    writeSession('2026-12-04-dddd4444-session.tmp', 'feat/skip');
    const byContext = adapterWithSpy({ recordingDir: '/option/recordings' });
    byContext.adapter.open('egc:dddd4444', { persistSnapshots: false }).getSnapshot();
    assert.strictEqual(byContext.calls[0].persistOptions.persist, false);
    assert.strictEqual(byContext.calls[0].persistOptions.recordingDir, '/option/recordings');
    const byOptions = adapterWithSpy({ persistSnapshots: false });
    byOptions.adapter.open('history:dddd4444').getSnapshot();
    assert.strictEqual(byOptions.calls[0].persistOptions.persist, false);
  });

  test('an alias is resolved before the session ids, and its snapshot says it came from the alias', () => {
    const session = writeSession('2026-12-05-eeee5555-session.tmp', 'feat/alias');
    writeAliases({ release: { sessionPath: session, createdAt: '2026-12-05T10:00:00.000Z', title: 'Release prep' } });
    const { adapter } = adapterWithSpy({ persistSnapshots: false });
    const snapshot = adapter.open('egc:release').getSnapshot();
    assert.deepStrictEqual(snapshot.session.sourceTarget, { type: 'egc-alias', value: 'release' });
    assert.strictEqual(snapshot.workers[0].branch, 'feat/alias');
    assert.strictEqual(snapshot.workers[0].artifacts.sessionFile, session);
  });

  test('an alias whose file is not a session file is refused with the path', () => {
    const stray = path.join(egcDir, 'stray.tmp');
    fs.writeFileSync(stray, '# stray\n');
    writeAliases({ stray: { sessionPath: stray, createdAt: '2026-12-05T10:00:00.000Z', title: null } });
    const { adapter } = adapterWithSpy({ persistSnapshots: false });
    assert.throws(() => adapter.open('egc:stray').getSnapshot(), /Unsupported session file: .*stray\.tmp/);
  });

  test('a session file given by its path, relative to the cwd, is opened as a session-file target with the absolute path', () => {
    const session = writeSession('2026-12-06-ffff6666-session.tmp', 'feat/file');
    const { adapter } = adapterWithSpy({ persistSnapshots: false });
    const snapshot = adapter.open(path.basename(session), { cwd: sessionsDir }).getSnapshot();
    assert.deepStrictEqual(snapshot.session.sourceTarget, { type: 'session-file', value: session });
    assert.strictEqual(snapshot.workers[0].branch, 'feat/file');
    assert.strictEqual(snapshot.workers[0].artifacts.sessionFile, session);
  });

  test('an unknown id, a target of no kind, and the latest of an empty history are refused with the reason', () => {
    const { adapter } = adapterWithSpy({ persistSnapshots: false });
    assert.throws(() => adapter.open('egc:nope9999').getSnapshot(), /Gemini session not found: nope9999/);
    assert.throws(() => adapter.open('workflow.json', { cwd: egcDir }).getSnapshot(), /Unsupported Gemini session target: workflow\.json/);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-history-empty-'));
    process.env.EGC_DIR = empty;
    try {
      assert.throws(() => adapter.open('egc:latest').getSnapshot(), /No Gemini session history found/);
    } finally {
      process.env.EGC_DIR = egcDir;
      fs.rmSync(empty, { recursive: true, force: true });
    }
  });
} finally {
  if (previousEgcDir === undefined) {
    delete process.env.EGC_DIR;
  } else {
    process.env.EGC_DIR = previousEgcDir;
  }
  fs.rmSync(egcDir, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
