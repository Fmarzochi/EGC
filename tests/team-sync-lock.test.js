/**
 * The lock the team sync takes: one sync at a time on the machine, through
 * the lock of the state store. The syncs of one process take turns; a lock
 * still empty (a holder between creating it and writing its name) is held; a
 * lock left by a process that is gone is reclaimed; one held by a live
 * process is waited for, and given up after the wait. Runs against the
 * built memory server module.
 */
'use strict';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const BUILD = path.join(__dirname, '..', 'mcp', 'servers', 'egc-memory', 'build');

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

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(check, what, budgetMs = 10000) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A process that is there for `ms` milliseconds, then gone.
function liveProcess(ms) {
  return spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
}

// Another process that takes the same lock through the built module, marks
// when its sync started and ended, and holds the lock for `holdMs`.
function syncingProcess(buildFile, lockFile, marks, holdMs) {
  const script = path.join(path.dirname(marks), 'holder.js');
  fs.writeFileSync(script, [
    "const fs = require('fs');",
    `const marks = ${JSON.stringify(marks)};`,
    `import(${JSON.stringify(pathToFileURL(buildFile).href)}).then(({ withTeamSyncLock }) => withTeamSyncLock(async () => {`,
    '  const started = Date.now();',
    '  fs.writeFileSync(marks, JSON.stringify({ started }));',
    `  await new Promise(resolve => setTimeout(resolve, ${holdMs}));`,
    '  fs.writeFileSync(marks, JSON.stringify({ started, ended: Date.now() }));',
    `}, { lockFile: ${JSON.stringify(lockFile)} }));`,
  ].join('\n'));
  return spawn(process.execPath, [script], { stdio: 'ignore' });
}

// The lock file as the state store writes it for a holder.
function heldBy(lockFile, pid) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ token: `token-of-${pid}`, pid, acquiredAt: Date.now() - 60000, hostname: os.hostname() }));
}

async function runTests() {
  console.log('\n=== Testing the lock of the team sync ===\n');
  const buildFile = path.join(BUILD, 'sync', 'sync-lock.js');
  if (!fs.existsSync(buildFile)) {
    console.log(`[SKIP] sync lock build not found at ${buildFile}. Run 'npm run build' in mcp/servers/egc-memory first.`);
    process.exit(0);
  }
  const { withTeamSyncLock } = await import(pathToFileURL(buildFile).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-sync-lock-'));
  const lockFile = path.join(root, 'nested', 'team-sync.lock');

  try {
    await test('the lock is taken for the sync and released after it, whether the sync ends well or throws', async () => {
      let holder = null;
      const answer = await withTeamSyncLock(async () => {
        holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'));
        return 'synced';
      }, { lockFile });
      assert.strictEqual(answer, 'synced');
      assert.strictEqual(holder && holder.pid, process.pid, 'the lock names this process while the sync runs');
      assert.ok(!fs.existsSync(lockFile), 'the lock is gone after the sync');
      await assert.rejects(() => withTeamSyncLock(async () => { throw new Error('the remote is down'); }, { lockFile }), /the remote is down/);
      assert.ok(!fs.existsSync(lockFile), 'the lock is gone after a sync that threw');
    });

    await test('the syncs of this process take turns: the second starts after the first ended', async () => {
      const order = [];
      const first = withTeamSyncLock(async () => {
        order.push('first starts');
        await sleep(300);
        order.push('first ends');
      }, { lockFile });
      const second = withTeamSyncLock(async () => {
        order.push('second starts');
      }, { lockFile });
      await Promise.all([first, second]);
      assert.deepStrictEqual(order, ['first starts', 'first ends', 'second starts']);
    });

    await test('a sync of another process holds the lock: the sync of this process starts only after that one ended', async () => {
      const marks = path.join(root, 'holder-marks.json');
      const holder = syncingProcess(buildFile, lockFile, marks, 1200);
      try {
        await until(() => fs.existsSync(marks), 'the other process to take the lock');
        let startedHere = 0;
        await withTeamSyncLock(async () => { startedHere = Date.now(); }, { lockFile, waitMs: 10000 });
        const other = JSON.parse(fs.readFileSync(marks, 'utf8'));
        assert.ok(other.ended, 'the other process ended its sync before this one started');
        assert.ok(startedHere >= other.ended, `this sync started ${startedHere - other.ended} ms after the other ended`);
      } finally {
        holder.kill();
      }
    });

    await test('a lock left by a process that is gone is reclaimed at once, within a wait shorter than one poll', async () => {
      const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      heldBy(lockFile, gone.pid);
      const startedAt = Date.now();
      await withTeamSyncLock(async () => {}, { lockFile, waitMs: 50 });
      assert.ok(Date.now() - startedAt < 2000, 'no waiting on a process that is gone');
      assert.ok(!fs.existsSync(lockFile));
    });

    await test('a lock that names this process with a token it does not hold is a leftover of an earlier life of the PID, reclaimed', async () => {
      heldBy(lockFile, process.pid);
      const startedAt = Date.now();
      let ran = false;
      await withTeamSyncLock(async () => { ran = true; }, { lockFile, waitMs: 5000 });
      assert.ok(ran && Date.now() - startedAt < 2000, 'no waiting on a leftover of this process');
      assert.ok(!fs.existsSync(lockFile));
    });

    await test('a lock file left empty for over a minute, by a process killed while writing it, is reclaimed', async () => {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, '');
      const anHourAgo = new Date(Date.now() - 3600000);
      fs.utimesSync(lockFile, anHourAgo, anHourAgo);
      let ran = false;
      await withTeamSyncLock(async () => { ran = true; }, { lockFile, waitMs: 5000 });
      assert.ok(ran, 'the sync ran over the abandoned file');
      assert.ok(!fs.existsSync(lockFile));
    });

    await test('a lock file still empty, a holder between creating it and writing its name, is held, not taken', async () => {
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, '');
      try {
        let ran = false;
        await assert.rejects(
          () => withTeamSyncLock(async () => { ran = true; }, { lockFile, waitMs: 600 }),
          error => error.message.includes(lockFile) && /nothing was synced/.test(error.message)
        );
        assert.ok(!ran, 'the sync did not run over the lock of another');
        assert.ok(fs.existsSync(lockFile), 'the lock is left where it is');
      } finally {
        fs.rmSync(lockFile, { force: true });
      }
    });

    await test('a lock held by a live process is waited for, and the sync runs once the process is gone', async () => {
      const holder = liveProcess(1500);
      try {
        heldBy(lockFile, holder.pid);
        const startedAt = Date.now();
        let ran = false;
        await withTeamSyncLock(async () => { ran = true; }, { lockFile, waitMs: 10000 });
        const waited = Date.now() - startedAt;
        assert.ok(ran, 'the sync ran');
        assert.ok(waited >= 1000, `the sync waited for the holder to go, waited ${waited} ms`);
      } finally {
        holder.kill();
      }
    });

    await test('a holder that does not go away is given up after the wait, with the lock file named', async () => {
      const holder = liveProcess(8000);
      try {
        heldBy(lockFile, holder.pid);
        let ran = false;
        await assert.rejects(
          () => withTeamSyncLock(async () => { ran = true; }, { lockFile, waitMs: 600 }),
          error => error.message.includes(lockFile) && /nothing was synced/.test(error.message)
        );
        assert.ok(!ran, 'the sync did not run');
        assert.ok(fs.existsSync(lockFile), 'the lock of the live holder is left where it is');
      } finally {
        holder.kill();
        fs.rmSync(lockFile, { force: true });
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
