'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');

const WRITER = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'state-db-writer.js');
const { createStateStore } = require('../../scripts/lib/state-store');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ok ${name}`);
    return true;
  } catch (err) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${err.message}`);
    return false;
  }
}

function runWriter(payload, overrides) {
  const env = { ...process.env, ...overrides };
  delete env.EGC_DIR;
  return spawnSync('node', [WRITER], {
    input: JSON.stringify(payload),
    env,
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
  });
}

// The writer with its stdin fed in pieces: each part is written after a
// pause, the way a slow parent or a Windows pipe delivers a payload.
function runWriterInPieces(parts, pauseMs, overrides) {
  const env = { ...process.env, ...overrides };
  delete env.EGC_DIR;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [WRITER], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, stdout, stderr }));
    const feed = (index) => {
      if (index >= parts.length) {
        child.stdin.end();
        return;
      }
      child.stdin.write(parts[index]);
      setTimeout(() => feed(index + 1), pauseMs);
    };
    setTimeout(() => feed(0), pauseMs);
  });
}

// A lane without a native sqlite3 build says so once on stderr and goes on
// with the portable engine; that notice is not an error of the writer.
function errorLines(stderr) {
  return stderr.split('\n').filter(line => line.trim() && !line.includes('using the portable sql.js engine'));
}

async function countEvents(homeDir, sessionId) {
  const store = await createStateStore({ homeDir });
  try {
    return store.listRecentEvents({ sessionId }).length;
  } finally {
    store.close();
  }
}

async function withSeededHome(fn) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-writer-home-'));
  try {
    const seeded = await createStateStore({ homeDir });
    seeded.close();
    await fn(homeDir, { HOME: homeDir, USERPROFILE: homeDir });
  } finally {
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
}

async function main() {
  let passed = 0;
  let failed = 0;

  console.log('\n=== state-db-writer hook ===\n');

  // A Windows persist is several times slower, and a queue of writers there
  // outlasted the 4 s budget: the hook gave up and the event was lost. The
  // budget is per platform, the lock's own default on Windows.
  const budget = await test('a hook write waits 15 s for the store on Windows and 4 s elsewhere', async () => {
    const { hookLockTimeoutMs } = require(WRITER);
    assert.strictEqual(hookLockTimeoutMs('win32'), 15000);
    assert.strictEqual(hookLockTimeoutMs('linux'), 4000);
    assert.strictEqual(hookLockTimeoutMs('darwin'), 4000);
  });
  passed += Number(budget);
  failed += Number(!budget);

  if (await test('a payload that arrives in pieces, with pauses, is recorded whole', async () => {
    await withSeededHome(async (homeDir, env) => {
      const payload = JSON.stringify({ event_type: 'tool_use', session_id: 'pieces-session', tool: 'Edit' });
      const middle = Math.floor(payload.length / 2);
      const result = await runWriterInPieces([payload.slice(0, middle), payload.slice(middle)], 200, env);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(errorLines(result.stderr), [], `the writer reported an error: ${result.stderr}`);
      assert.strictEqual(await countEvents(homeDir, 'pieces-session'), 1, 'the event lands once the whole payload is in');
    });
  })) passed++; else failed++;

  if (await test('a payload over the input cap is refused aloud instead of lost in silence', async () => {
    await withSeededHome(async (homeDir, env) => {
      const oversized = JSON.stringify({ event_type: 'tool_use', session_id: 'oversized-session', filler: 'x'.repeat(1024 * 1024) });
      const result = await runWriterInPieces([oversized], 20, env);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, /cut off/, 'the writer must say the input was cut off');
      assert.strictEqual(await countEvents(homeDir, 'oversized-session'), 0, 'a partial payload is never recorded');
    });
  })) passed++; else failed++;

  if (await test('input that is not JSON is refused aloud instead of lost in silence', async () => {
    await withSeededHome(async (homeDir, env) => {
      const result = await runWriterInPieces(['{"event_type": "tool_use", "session_id": "broken-session"'], 20, env);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stderr, /not JSON/, 'the writer must say the input is not JSON');
      assert.strictEqual(await countEvents(homeDir, 'broken-session'), 0);
    });
  })) passed++; else failed++;

  if (await test('writes the event to the shared store when a harness variable points elsewhere', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-writer-home-'));
    try {
      const seeded = await createStateStore({ homeDir });
      seeded.close();
      fs.mkdirSync(path.join(homeDir, '.gemini', 'egc'), { recursive: true });

      const result = runWriter(
        { event_type: 'tool_use', session_id: 'writer-session', tool: 'Bash' },
        { HOME: homeDir, USERPROFILE: homeDir, GEMINI_PROJECT_DIR: homeDir }
      );
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(!fs.existsSync(path.join(homeDir, '.gemini', 'egc', 'state.db')), 'no store may appear in the harness directory');

      const store = await createStateStore({ homeDir });
      try {
        const events = store.listRecentEvents({ sessionId: 'writer-session' });
        assert.strictEqual(events.length, 1, 'the event lands in the shared store');
        assert.strictEqual(events[0].eventType, 'tool_use');
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (await test('a session_end event records the session with its tokens, its snapshot and its end, and the event itself', async () => {
    await withSeededHome(async (homeDir, env) => {
      const result = runWriter({
        event_type: 'session_end',
        session_id: 'ended-session',
        ide: 'cursor',
        harness: 'cursor-cli',
        repo_root: '/work/app',
        started_at: '2026-12-22T20:00:00.000Z',
        model: 'gemini-2.5-pro',
        workers: [{ id: 'w1' }],
        usage: { input_tokens: 120, output_tokens: 30 },
      }, env);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(errorLines(result.stderr), [], `the writer reported an error: ${result.stderr}`);
      const store = await createStateStore({ homeDir });
      try {
        const session = store.getSessionById('ended-session');
        assert.ok(session, 'the session row lands');
        assert.strictEqual(session.adapterId, 'cursor');
        assert.strictEqual(session.harness, 'cursor-cli');
        assert.strictEqual(session.state, 'ended');
        assert.strictEqual(session.repoRoot, '/work/app');
        assert.strictEqual(session.startedAt, '2026-12-22T20:00:00.000Z');
        assert.match(session.endedAt, /^\d{4}-\d{2}-\d{2}T/, 'the end is the moment of the write');
        assert.strictEqual(session.inputTokens, 120);
        assert.strictEqual(session.outputTokens, 30);
        assert.strictEqual(session.totalTokens, 150);
        assert.strictEqual(session.tokenCost, null);
        const snapshot = typeof session.snapshot === 'string' ? JSON.parse(session.snapshot) : session.snapshot;
        assert.deepStrictEqual(snapshot, { ide: 'cursor', model: 'gemini-2.5-pro', workers: [{ id: 'w1' }] });
        const events = store.listRecentEvents({ sessionId: 'ended-session' });
        assert.strictEqual(events.length, 1, 'the event itself is recorded too');
        assert.strictEqual(events[0].eventType, 'session_end');
      } finally {
        store.close();
      }
    });
  })) passed++; else failed++;

  if (await test('an event whose body says session_end ends the session too, as unknown adapter and harness, with no tokens when the usage is not numeric', async () => {
    await withSeededHome(async (homeDir, env) => {
      const result = runWriter({ event: 'session_end', session_id: 'bodily-ended', usage: { input_tokens: 'many', output_tokens: null } }, env);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(errorLines(result.stderr), [], `the writer reported an error: ${result.stderr}`);
      const store = await createStateStore({ homeDir });
      try {
        const session = store.getSessionById('bodily-ended');
        assert.ok(session, 'the session row lands');
        assert.strictEqual(session.adapterId, 'unknown');
        assert.strictEqual(session.harness, 'unknown');
        assert.strictEqual(session.repoRoot, null);
        assert.strictEqual(session.startedAt, null);
        assert.strictEqual(session.inputTokens, null);
        assert.strictEqual(session.outputTokens, null);
        assert.strictEqual(session.totalTokens, null);
        assert.strictEqual(store.listRecentEvents({ sessionId: 'bodily-ended' })[0].eventType, 'observe', 'with no event type the event is an observation');
      } finally {
        store.close();
      }
    });
  })) passed++; else failed++;

  if (await test('a session_end without a session id records the event under the session of the environment and ends no session', async () => {
    await withSeededHome(async (homeDir, env) => {
      const result = runWriter({ event_type: 'session_end', usage: { input_tokens: 1, output_tokens: 1 } }, { ...env, EGC_SESSION_ID: 'from-environment' });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.deepStrictEqual(errorLines(result.stderr), [], `the writer reported an error: ${result.stderr}`);
      const store = await createStateStore({ homeDir });
      try {
        assert.strictEqual(store.listRecentEvents({ sessionId: 'from-environment' }).length, 1);
        assert.ok(!store.getSessionById('from-environment'), 'no session is ended without an id in the payload');
      } finally {
        store.close();
      }
    });
  })) passed++; else failed++;

  if (await test('a session that does not fit the schema is said and not recorded, and the event still is', async () => {
    await withSeededHome(async (homeDir, env) => {
      const result = runWriter({ event_type: 'session_end', session_id: 'misshapen-session', repo_root: 42 }, env);
      assert.strictEqual(result.status, 0);
      assert.match(result.stderr, /\[state-db-writer\] Invalid session entity: .*\/repoRoot/);
      const store = await createStateStore({ homeDir });
      try {
        assert.ok(!store.getSessionById('misshapen-session'), 'the misshapen session is not recorded');
        assert.strictEqual(store.listRecentEvents({ sessionId: 'misshapen-session' }).length, 1, 'the event is recorded before the session');
      } finally {
        store.close();
      }
    });
  })) passed++; else failed++;

  if (await test('an event whose type is not a word is said and not recorded', async () => {
    await withSeededHome(async (homeDir, env) => {
      const result = runWriter({ event_type: 7, session_id: 'typeless-session' }, env);
      assert.strictEqual(result.status, 0);
      assert.match(result.stderr, /\[state-db-writer\] Invalid runtimeEvent entity: .*\/eventType/);
      assert.strictEqual(await countEvents(homeDir, 'typeless-session'), 0);
    });
  })) passed++; else failed++;

  if (await test('a store that cannot be opened is said, and the hook still exits 0', async () => {
    const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-writer-home-'));
    try {
      // A directory where the store should be: it exists, and opening it fails.
      fs.mkdirSync(path.join(homeDir, '.egc', 'egc', 'state.db'), { recursive: true });
      const result = runWriter({ event_type: 'tool_use', session_id: 'no-store-session' }, { HOME: homeDir, USERPROFILE: homeDir });
      assert.strictEqual(result.status, 0);
      assert.ok(errorLines(result.stderr).length > 0, 'the failure to open the store is said');
    } finally {
      fs.rmSync(homeDir, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
