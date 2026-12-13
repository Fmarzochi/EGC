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
// A start that dies prints a stack and, before it, up to twenty retries it
// logged; the tail keeps enough lines for the step named above them to survive.
const LOG_TAIL_LINES = 60;

function exec(db, sql) {
  return new Promise((resolve, reject) => db.exec(sql, err => (err ? reject(err) : resolve())));
}

function get(db, sql) {
  return new Promise((resolve, reject) => db.get(sql, (err, row) => (err ? reject(err) : resolve(row))));
}

function all(db, sql) {
  return new Promise((resolve, reject) => db.all(sql, (err, rows) => (err ? reject(err) : resolve(rows))));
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
    // It is read at close, once stderr has been drained: at exit the last
    // lines, the ones that name the step, may not have arrived yet.
    child.on('close', (code, signal) => {
      const first = (err.match(/SQLITE_\w+[^"\r\n]*/) || [err.trim().slice(-200)])[0];
      const tail = err.trim().split(/\r?\n/).slice(-LOG_TAIL_LINES).map(line => '      ' + line).join('\n');
      done({ ok: false, why: `exited with ${code ?? signal}: ${first}\n    server log tail:\n${tail}` });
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

// The wait at the migrations on its own, with the migration and the clock
// stood in for: the held-store cases below never reach it, since the busy
// timeout of the driver absorbs a lock held for a moment, so what it does
// with a busy answer is proven here. Returns the count of failures, 0 or 1.
async function migrationWaitCase() {
  const name = 'the wait at the migrations tries a busy store again until its wait is spent, from the clock, and lets any other error through at once';
  try {
    const { runMigrationsWaiting } = require(path.join(serverDir, 'build', 'memory-db.js'));
    const busy = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
    // The clock moves only when a stand-in run or the stand-in sleep says so.
    let clock = 0;
    const options = { now: () => clock, retryMs: 250, waitMs: 5000, sleep: async ms => { clock += ms; } };
    // Each stand-in migration spends part of the wait on the clock.
    const spending = (ms, fail) => async () => { clock += ms; calls += 1; if (fail(calls)) throw busy; };
    let calls = 0;
    await runMigrationsWaiting(null, '', { ...options, run: spending(100, n => n < 3) });
    assert.strictEqual(calls, 3, 'two busy answers are tried again and the third run lands');
    clock = 0;
    calls = 0;
    await assert.rejects(() => runMigrationsWaiting(null, '', { ...options, run: spending(2000, () => true) }), /SQLITE_BUSY/, 'a store busy past the wait fails the start');
    assert.strictEqual(calls, 3, 'the runs stop once the clock passes the wait, at 2000, 4250 and 6500, whatever their count');
    clock = 0;
    calls = 0;
    await assert.rejects(() => runMigrationsWaiting(null, '', { ...options, run: spending(5000, () => true) }), /SQLITE_BUSY/, 'one run that spent the whole wait in the busy timeout is not tried again');
    assert.strictEqual(calls, 1, 'a single run that spent the wait is the only run');
    clock = 0;
    calls = 0;
    await assert.rejects(() => runMigrationsWaiting(null, '', { ...options, run: spending(4990, () => true) }), /SQLITE_BUSY/, 'a busy timeout that returned a hair early is not followed by another run');
    assert.strictEqual(calls, 1, 'a run that leaves less than a retry step of the wait is the last one');
    clock = 0;
    calls = 0;
    const oversleeping = async ms => { clock += ms + 100; };
    await assert.rejects(() => runMigrationsWaiting(null, '', { ...options, sleep: oversleeping, run: spending(4700, () => true) }), /SQLITE_BUSY/, 'a sleep that wakes past the end of the wait is not followed by another run');
    assert.strictEqual(calls, 1, 'the sleep that woke past the end of the wait ends the start instead of starting a run there');
    clock = 0;
    calls = 0;
    // The message names no busy, so only the extended code can say it is one.
    const snapshot = Object.assign(new Error('cannot upgrade the read transaction'), { code: 'SQLITE_BUSY_SNAPSHOT' });
    await runMigrationsWaiting(null, '', { ...options, run: async () => { clock += 100; calls += 1; if (calls < 2) throw snapshot; } });
    assert.strictEqual(calls, 2, 'an extended busy code is a busy answer too');
    clock = 0;
    calls = 0;
    const broken = Object.assign(new Error('disk I/O error'), { code: 'SQLITE_IOERR' });
    await assert.rejects(() => runMigrationsWaiting(null, '', { ...options, run: async () => { clock += 1000; calls += 1; throw broken; } }), /disk I\/O error/, 'an error other than busy surfaces');
    assert.strictEqual(calls, 1, 'an error other than busy is not tried again');
    console.log(`  PASS ${name}`);
    return 0;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    return 1;
  }
}

// The creation of a search index, with the store stood in for: a busy answer
// there goes up to the wait at the migrations and drops no trigger, while an
// engine without FTS5 still drops the three sync triggers and falls back.
// Returns the count of failures, 0 or 1.
async function ftsBusyCase() {
  const name = 'a busy store at the creation of a search index reaches the wait instead of leaving the search on its fallback';
  try {
    const { ensureFtsIndex } = require(path.join(serverDir, 'build', 'memory-db.js'));
    const busy = Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'SQLITE_BUSY' });
    // A store stood in for: the marker of the index, its triggers and what
    // was read, written and dropped, so each path can be told apart.
    const makeStore = ({ marker, triggers }) => {
      const store = { marker, triggers, dropped: 0, reads: [], written: [] };
      store.all = async sql => {
        store.reads.push(sql);
        if (/schema_migrations/.test(sql)) return store.marker ? [{ version: 99 }] : [];
        if (/sqlite_master/.test(sql)) return [{ n: store.triggers }];
        return [{ 1: 1 }];
      };
      store.exec = async sql => { if (/DROP TRIGGER IF EXISTS probe_fts_after_/.test(sql)) store.dropped += 1; };
      store.run = async (sql, params) => {
        store.written.push([sql, params]);
        if (/^DELETE FROM schema_migrations/.test(sql)) store.marker = false;
        if (/^INSERT OR IGNORE INTO schema_migrations/.test(sql)) store.marker = true;
      };
      return store;
    };
    const makeSpec = store => {
      const spec = { version: 99, triggerPrefix: 'probe_fts_after_', table: 'probe_fts', fallbackNote: 'probe without FTS5', created: 0, rebuilt: 0 };
      spec.create = async () => { spec.created += 1; store.triggers = 3; };
      spec.rebuild = async () => { spec.rebuilt += 1; };
      return spec;
    };
    const fresh = makeStore({ marker: false, triggers: 0 });
    await assert.rejects(() => ensureFtsIndex(fresh, { ...makeSpec(fresh), create: async () => { throw busy; } }), /SQLITE_BUSY/, 'a busy answer at the creation goes up');
    assert.strictEqual(fresh.dropped, 0, 'a busy answer drops no trigger');
    await assert.rejects(() => ensureFtsIndex(fresh, { ...makeSpec(fresh), rebuild: async () => { throw busy; } }), /SQLITE_BUSY/, 'a busy answer at the rebuild goes up too');
    assert.strictEqual(fresh.dropped, 0, 'a busy rebuild drops no trigger');
    assert.strictEqual(fresh.marker, false, 'an index not rebuilt is not recorded');
    const healthy = makeStore({ marker: false, triggers: 0 });
    const healthySpec = makeSpec(healthy);
    assert.strictEqual(await ensureFtsIndex(healthy, healthySpec), true, 'an engine with FTS5 answers a usable index');
    assert.strictEqual(healthySpec.created, 1, 'the index is created once');
    assert.strictEqual(healthySpec.rebuilt, 1, 'a new index is backfilled once');
    assert.ok(healthy.reads.some(sql => /SELECT 1 FROM probe_fts LIMIT 1/.test(sql)), 'the virtual table is probed with a read stepped to its end');
    assert.deepStrictEqual(healthy.written, [['INSERT OR IGNORE INTO schema_migrations (version) VALUES (?)', [99]]], 'the marker of the index is written once, for its version');
    // The triggers of a recorded index were dropped by a start without FTS5,
    // and the rebuild of the repair meets a busy store: the marker was taken
    // away first, so the start tried again rebuilds the index before it is
    // recorded again.
    const repairing = makeStore({ marker: true, triggers: 0 });
    const repairSpec = makeSpec(repairing);
    repairSpec.rebuild = async () => { repairSpec.rebuilt += 1; if (repairSpec.rebuilt === 1) throw busy; };
    await assert.rejects(() => ensureFtsIndex(repairing, repairSpec), /SQLITE_BUSY/, 'a busy rebuild of a recorded index goes up');
    assert.strictEqual(repairing.marker, false, 'the marker is taken away before the repair');
    assert.strictEqual(repairing.triggers, 3, 'the triggers of the repair are in place when the busy answer comes');
    assert.strictEqual(await ensureFtsIndex(repairing, repairSpec), true, 'the repair tried again answers a usable index');
    assert.strictEqual(repairSpec.rebuilt, 2, 'the repair tried again rebuilds the index although its triggers are in place');
    assert.strictEqual(repairing.marker, true, 'the index is recorded again once rebuilt');
    const noModule = Object.assign(new Error('SQLITE_ERROR: no such module: fts5'), { code: 'SQLITE_ERROR' });
    const portable = makeStore({ marker: false, triggers: 0 });
    const usable = await ensureFtsIndex(portable, { ...makeSpec(portable), create: async () => { throw noModule; } });
    assert.strictEqual(usable, false, 'an engine without FTS5 falls back');
    assert.strictEqual(portable.dropped, 3, 'an engine without FTS5 drops the three sync triggers');
    console.log(`  PASS ${name}`);
    return 0;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    return 1;
  }
}

// Takes the markers of migrations 6, 7 and 9 away from a migrated store and
// starts a server on it: the columns those migrations add are in place, so
// a start that added them twice died on the second column. Returns the
// count of failures, 0 or 1.
async function resumedMigrationCase(home) {
  const name = 'a start that finds the columns of a migration in place and its marker missing adds nothing twice and answers';
  const dbPath = path.join(home, '.egc', 'memory', 'state.db');
  let server = null;
  try {
    const store = new sqlite3.Database(dbPath);
    store.configure('busyTimeout', 5000);
    try {
      await exec(store, 'DELETE FROM schema_migrations WHERE version IN (6, 7, 9)');
    } finally {
      await close(store);
    }
    server = startServer(home);
    const result = await server.answered;
    assert.ok(result.ok, result.why);
    // The server that just stopped may still be checkpointing.
    const after = new sqlite3.Database(dbPath);
    after.configure('busyTimeout', 5000);
    try {
      const markers = await get(after, 'SELECT COUNT(*) AS n FROM schema_migrations WHERE version IN (6, 7, 9)');
      assert.strictEqual(markers.n, 3, 'the three markers are written again');
    } finally {
      await close(after);
    }
    console.log(`  PASS ${name}`);
    return 0;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    return 1;
  } finally {
    if (server) await server.answered.catch(() => undefined);
  }
}

// Drops two columns of migration 15 and the index of one of them from a
// migrated store, the marker left in place (the shape a build of the branch
// that added the columns left, before the list grew), and starts a server on
// it: the columns the team sync reads are checked at every start, a missing
// one takes the marker away so the rest of the migration runs again, and the
// start leaves the columns, the index and the marker in place. Returns the
// count of failures, 0 or 1.
async function recordColumnsCase(home) {
  const name = 'a start puts back missing columns and the index of migration 15 although the marker of the migration was already recorded';
  const dbPath = path.join(home, '.egc', 'memory', 'state.db');
  const countUpdatedAt = db => get(db, "SELECT COUNT(*) AS n FROM pragma_table_info('working_memory') WHERE name = 'updated_at'");
  const countRecordId = db => get(db, "SELECT COUNT(*) AS n FROM pragma_table_info('decisions') WHERE name = 'record_id'");
  const countRecordIndex = db => get(db, "SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'index' AND name = 'idx_decisions_record_id'");
  const countMarker = db => get(db, 'SELECT COUNT(*) AS n FROM schema_migrations WHERE version = 15');
  let server = null;
  try {
    const store = new sqlite3.Database(dbPath);
    store.configure('busyTimeout', 5000);
    try {
      assert.strictEqual((await countMarker(store)).n, 1, 'the marker of migration 15 is in place before the start');
      await exec(store, 'ALTER TABLE working_memory DROP COLUMN updated_at');
      await exec(store, 'DROP INDEX idx_decisions_record_id');
      await exec(store, 'ALTER TABLE decisions DROP COLUMN record_id');
      assert.strictEqual((await countUpdatedAt(store)).n, 0, 'updated_at is gone before the start');
      assert.strictEqual((await countRecordId(store)).n, 0, 'record_id is gone before the start');
      assert.strictEqual((await countRecordIndex(store)).n, 0, 'the index of record_id is gone before the start');
    } finally {
      await close(store);
    }
    server = startServer(home);
    const result = await server.answered;
    assert.ok(result.ok, result.why);
    const after = new sqlite3.Database(dbPath);
    after.configure('busyTimeout', 5000);
    try {
      assert.strictEqual((await countUpdatedAt(after)).n, 1, 'updated_at is back after the start');
      assert.strictEqual((await countRecordId(after)).n, 1, 'record_id is back after the start');
      assert.strictEqual((await countRecordIndex(after)).n, 1, 'the index of record_id is back after the start, so the rest of the migration ran again');
      assert.strictEqual((await countMarker(after)).n, 1, 'the marker of migration 15 is written again');
      // Every column of the records, the ones never dropped included.
      const expected = {
        decisions: ['record_id', 'project_key', 'machine_label'],
        lessons: ['project_key', 'machine_label'],
        working_memory: ['project_key', 'machine_label', 'updated_at'],
      };
      for (const [table, columns] of Object.entries(expected)) {
        const present = (await all(after, `SELECT name FROM pragma_table_info('${table}')`)).map(row => row.name);
        for (const column of columns) {
          assert.ok(present.includes(column), `${table}.${column} is in place after the start`);
        }
      }
    } finally {
      await close(after);
    }
    console.log(`  PASS ${name}`);
    return 0;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    return 1;
  } finally {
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
    ran += 1;
    failed += await migrationWaitCase();
    ran += 1;
    failed += await ftsBusyCase();
    // A store with no tables yet, held exclusively under the rollback
    // journal: the first start waits at its first read of the schema. The
    // two cases after it need the store this one makes, so they are gated on
    // this case alone.
    ran += 1;
    const firstFailed = await heldStartup({
      name: 'the server waits for a store lock held at startup and then answers',
      home,
      hold: 'CREATE TABLE IF NOT EXISTS held (x INTEGER); BEGIN EXCLUSIVE; INSERT INTO held VALUES (1);',
      waitUntil: waitUntilAtStore,
    });
    failed += firstFailed;
    // The store the first case made, in WAL and with its tables, whose write
    // lock another connection holds: the reads go through and the migration
    // asks to write. A deferred transaction got SQLITE_BUSY at once there,
    // since SQLite does not call the busy handler for a reader that asks to
    // write (two servers of one machine starting together, main c6a0a440).
    if (firstFailed === 0) {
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
    // The store with every column in place and the markers of the three
    // migrations that add one taken away: the shape a start leaves when it
    // added a column and was refused at the marker. The next start, which
    // the wait above is, has to find the columns and add nothing twice.
    let resumedFailed = 0;
    if (firstFailed === 0) {
      ran += 1;
      resumedFailed = await resumedMigrationCase(home);
      failed += resumedFailed;
    } else {
      skipped += 1;
      console.log('  SKIP the resumed migration case: it needs the store the first case makes');
    }
    // The same store, two columns of the records and an index taken away
    // under their marker; it needs the store as the earlier cases left it.
    if (firstFailed === 0 && resumedFailed === 0) {
      ran += 1;
      failed += await recordColumnsCase(home);
    } else {
      skipped += 1;
      console.log('  SKIP the record columns case: it needs a clean store from the earlier migration cases');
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
