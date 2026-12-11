/**
 * A memory server that starts while another connection holds the write lock
 * of the store (mcp/servers/egc-memory/src/memory-db.ts): its migrations wait
 * for the lock through the busy timeout instead of failing the start, so two
 * servers of one machine starting together, or a server starting while a hook
 * writes, both come up. Runs against the built memory server and the native
 * sqlite3 driver the server itself loads.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { MEMORY_SERVER, startMemoryServer, initialize, callTool } = require('./fixtures/memory-server-client');
const { suiteEnv } = require('./fixtures/suite-env');

if (!fs.existsSync(MEMORY_SERVER)) {
  console.log(`[SKIP] memory server build not found under ${path.dirname(MEMORY_SERVER)}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

const SERVER_DIR = path.join(__dirname, '..', 'mcp', 'servers', 'egc-memory');
let sqlite3;
try {
  sqlite3 = require(require.resolve('sqlite3', { paths: [SERVER_DIR] }));
} catch {
  console.log('[SKIP] the native sqlite3 driver of the memory server is not available here, so no second connection can hold the store.');
  process.exit(0);
}

// The lock is held for this long: a server that gives up at once instead of
// waiting is seen well before it is released.
const HELD_MS = 1500;
// The fixture applies this environment last, so the home of the test is
// named here, over the one of the suite, or the server would open the real
// store of the machine.
const serverEnv = home => ({ ...suiteEnv(process.env), HOME: home, USERPROFILE: home });

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

function openNative(file) {
  return new Promise((resolve, reject) => {
    const db = new sqlite3.Database(file, error => (error ? reject(error) : resolve(db)));
  });
}

function run(db, sql) {
  return new Promise((resolve, reject) => db.run(sql, error => (error ? reject(error) : resolve())));
}

function close(db) {
  return new Promise(resolve => db.close(() => resolve()));
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function runTests() {
  console.log('\n=== Testing a memory server that starts while the store is held ===\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-start-busy-'));
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  fs.mkdirSync(home);
  fs.mkdirSync(project);
  let holder = null;
  let second = null;

  try {
    await test('a server that starts while another connection holds the write lock of the store waits for it instead of failing its start', async () => {
      // A first start makes the store and runs the migrations, as the first
      // server of a machine does.
      const first = startMemoryServer({ home, projectDir: project, env: serverEnv(home) });
      await initialize(first, 'first');
      await first.stop();
      const store = path.join(home, '.egc', 'memory', 'state.db');
      assert.ok(fs.existsSync(store), 'the first start made the store');

      // Another connection takes the write lock, as a hook writer or another
      // server in the middle of a write would, and keeps it for a while.
      holder = await openNative(store);
      await run(holder, 'PRAGMA busy_timeout = 0');
      await run(holder, 'BEGIN IMMEDIATE');
      await run(holder, "INSERT OR REPLACE INTO operational_state (id, value) VALUES ('held-by-test', 'yes')");

      const started = Date.now();
      second = startMemoryServer({ home, projectDir: project, env: serverEnv(home) });
      await sleep(HELD_MS);
      assert.ok(!/Fatal startup error/.test(second.stderr()), `the server did not give up while the store was held:\n${second.stderr()}`);
      await run(holder, 'COMMIT');
      await close(holder);
      holder = null;

      await initialize(second, 'second');
      assert.ok(Date.now() - started >= HELD_MS, 'the start waited for the lock to be released');
      assert.ok(!/SQLITE_BUSY|database is locked/.test(second.stderr()), `no busy error reached the log:\n${second.stderr()}`);
      const state = await callTool(second, 'get_state', { project_path: project });
      assert.ok(typeof state === 'string' && state.length > 0, 'the server answers after the wait');
    });
  } finally {
    if (second) await second.stop();
    if (holder) await close(holder);
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
