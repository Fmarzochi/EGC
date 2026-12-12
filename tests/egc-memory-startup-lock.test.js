'use strict';
/**
 * The memory server opens its store before it accepts MCP requests. When
 * another process holds the store's lock at that moment (a second tool
 * starting at the same time, a migration in flight), the server waits for
 * the lock the way every later query does instead of exiting at startup.
 * Drives the built server over stdio; skips when the build or the native
 * driver is absent.
 *
 * Run with: node tests/egc-memory-startup-lock.test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

const serverDir = path.join(__dirname, '..', 'mcp', 'servers', 'egc-memory');
const SERVER = path.join(serverDir, 'build', 'index.js');
if (!fs.existsSync(SERVER)) {
  console.log('[SKIP] build not found. Run npm run build in mcp/servers/egc-memory first.');
  process.exit(0);
}

const { loadSqliteDriver, describeSqliteCandidates } = require('./lib/egc-memory-src');

// The holder needs a driver that actually loads, from the root or from the
// server's own node_modules, not merely one that resolves: a root sqlite3
// whose native build was skipped resolves and then throws on require.
const driver = loadSqliteDriver();
if (!driver) {
  console.log(`[SKIP] no loadable sqlite driver to hold the store lock: ${describeSqliteCandidates()}`);
  process.exit(0);
}
const sqlite3 = driver.sqlite3;

// The native driver already waits 1000 ms for a lock on its own, so the
// lock is held longer than that once the server is at the store, and well
// inside the server's 5000 ms busy timeout. Where /proc exists the hold
// starts when the server's process holds the store open; elsewhere a fixed
// hold from spawn stands in for that proof.
const HAS_PROC_FDS = fs.existsSync('/proc/self/fd');
const HOLD_AFTER_OPEN_MS = 2000;
const FIXED_HOLD_MS = 3000;
const POLL_MS = 50;
// The probe gives up well before the answer budget, so the probe, the hold
// and the answer never overlap: at worst 10 s of probing and a fixed hold.
const PROBE_BUDGET_MS = 10000;

function exec(db, sql) {
  return new Promise((resolve, reject) => db.exec(sql, err => (err ? reject(err) : resolve())));
}

function get(db, sql) {
  return new Promise((resolve, reject) => db.get(sql, (err, row) => (err ? reject(err) : resolve(row))));
}

function close(db) {
  return new Promise(resolve => db.close(() => resolve()));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function holdsStoreOpen(pid) {
  const fdDir = `/proc/${pid}/fd`;
  try {
    return fs.readdirSync(fdDir).some(fd => {
      try { return fs.readlinkSync(path.join(fdDir, fd)).endsWith(`${path.sep}state.db`); } catch { return false; }
    });
  } catch {
    return false;
  }
}

// Starts the server on the given home. `answered` resolves with whether it
// answered the MCP initialize request, and only once the process is gone,
// so the cleanup that follows never races a process holding the store.
function startServer(home) {
  const child = spawn(process.execPath, [SERVER], {
    cwd: home,
    env: { ...process.env, HOME: home, USERPROFILE: home, EGC_SQLITE_ENGINE: 'native' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const server = { child, settled: false };
  let out = '';
  let err = '';
  server.answered = new Promise(resolve => {
    const done = result => {
      if (server.settled) return;
      server.settled = true;
      clearTimeout(timer);
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(result);
        return;
      }
      child.once('exit', () => resolve(result));
      child.kill();
    };
    const timer = setTimeout(() => done({ ok: false, why: `no answer in ${CLI_TIMEOUT_MS}ms: ${err.slice(-200)}` }), CLI_TIMEOUT_MS);
    child.stdout.on('data', chunk => {
      out += chunk;
      if (out.includes('"result"')) done({ ok: true });
    });
    child.stderr.on('data', chunk => { err += chunk; });
    // The reason names the first SQLite error and carries the tail of what
    // the server logged, so a failure on a runner says at which step it died.
    child.on('exit', code => {
      const first = (err.match(/SQLITE_\w+[^"\n]*/) || [err.slice(-200)])[0];
      const tail = err.trim().split('\n').slice(-6).map(line => '      ' + line).join('\n');
      done({ ok: false, why: `exited with ${code}: ${first}\n    server log tail:\n${tail}` });
    });
  });
  server.stderr = () => err;
  child.stdin.write(JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'startup-lock-test', version: '0' } },
  }) + '\n');
  return server;
}

// Resolves once the lock has been held long enough, or the server has
// finished. When the probe cannot see the store open in time, the fixed
// hold takes over. On a fresh store the first read is the point where the
// lock is needed, so the hold itself is the proof and nothing is answered.
async function waitUntilAtStore(server) {
  if (HAS_PROC_FDS) {
    const deadline = Date.now() + PROBE_BUDGET_MS;
    while (!server.settled && Date.now() < deadline) {
      if (holdsStoreOpen(server.child.pid)) {
        await sleep(HOLD_AFTER_OPEN_MS);
        return;
      }
      await sleep(POLL_MS);
    }
    if (server.settled) return;
  }
  await sleep(FIXED_HOLD_MS);
}

// On a store already in WAL the reads go through and the server first asks
// for the write lock at its migrations, so the hold is released only once the
// server has logged their start, on every platform alike. Resolves with
// whether that line was seen; a server that finished before it is reported
// by the caller.
const MIGRATION_LOG = /Running SQLite migrations/;
async function waitUntilAtMigration(server) {
  const deadline = Date.now() + PROBE_BUDGET_MS;
  while (!server.settled && Date.now() < deadline) {
    if (MIGRATION_LOG.test(server.stderr())) {
      await sleep(HOLD_AFTER_OPEN_MS);
      return true;
    }
    await sleep(POLL_MS);
  }
  return MIGRATION_LOG.test(server.stderr());
}

// Holds the store of `home` from a second connection with the statements of
// `hold`, starts a server, releases the hold once `waitUntil` says the server
// is at the point where it needs the lock, and expects the server to have
// waited and then answered. `before` checks the store before the hold.
// Returns the count of failures, 0 or 1.
async function heldStartup({ name, home, hold, waitUntil, before = async () => undefined }) {
  const holder = new sqlite3.Database(path.join(home, '.egc', 'memory', 'state.db'));
  // A connection of a server that just stopped may still be checkpointing.
  holder.configure('busyTimeout', 5000);
  let server = null;
  try {
    await before(holder);
    await exec(holder, hold);
    server = startServer(home);
    // A wait that answers nothing vouches for the point by the hold alone.
    const reached = (await waitUntil(server)) !== false;
    const waitingAtRelease = !server.settled;
    await exec(holder, 'COMMIT');
    const result = await server.answered;
    assert.ok(reached, `the server did not reach the point where it needs the lock while the lock was held: ${result.why || 'answered'}`);
    assert.ok(waitingAtRelease, `the server had already finished before the lock was released: ${result.why || 'answered'}`);
    assert.ok(result.ok, result.why);
    console.log(`  PASS ${name}`);
    return 0;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    return 1;
  } finally {
    // The hold goes first, so a server still waiting on it can finish, and
    // the case ends only once that process is gone.
    await close(holder);
    if (server) await server.answered.catch(() => undefined);
  }
}

async function main() {
  console.log('\n=== Testing egc-memory startup against a held store lock ===\n');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-startup-lock-'));
  const dbDir = path.join(home, '.egc', 'memory');
  fs.mkdirSync(dbDir, { recursive: true });
  let failed = 0;
  let ran = 0;
  let skipped = 0;
  try {
    // A store with no tables yet, held exclusively under the rollback
    // journal: the first start waits at its first read of the schema.
    ran += 1;
    failed += await heldStartup({
      name: 'the server waits for a store lock held at startup and then answers',
      home,
      hold: 'CREATE TABLE IF NOT EXISTS held (x INTEGER); BEGIN EXCLUSIVE; INSERT INTO held VALUES (1);',
      waitUntil: waitUntilAtStore,
    });
    // The store the first case made, in WAL and with its tables, whose write
    // lock another connection holds: the reads go through and the migration
    // asks to write. A deferred transaction got SQLITE_BUSY at once there,
    // since SQLite does not call the busy handler for a reader that asks to
    // write (two servers of one machine starting together, main c6a0a440).
    if (failed === 0) {
      ran += 1;
      failed += await heldStartup({
        name: 'the server waits for the write lock of a store already in WAL, held by another connection, instead of failing at its migration',
        home,
        hold: "BEGIN IMMEDIATE; INSERT OR REPLACE INTO operational_state (id, value) VALUES ('held-by-test', 'yes');",
        waitUntil: waitUntilAtMigration,
        before: async holder => {
          const mode = await get(holder, 'PRAGMA journal_mode');
          assert.strictEqual(String(Object.values(mode)[0]).toLowerCase(), 'wal', 'the store the first case made is in WAL');
        },
      });
    } else {
      skipped += 1;
      console.log('  SKIP the WAL case: it needs the store the first case makes');
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  const skippedNote = skipped > 0 ? `, ${skipped} skipped` : '';
  console.log(`\n${ran - failed} passed, ${failed} failed${skippedNote}\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(err => {
  console.error('[FAIL]', err);
  process.exit(1);
});
