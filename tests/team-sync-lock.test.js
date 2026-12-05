/**
 * The lock the team sync takes: one sync at a time on the machine. The syncs
 * of one process queue behind each other; a lock left by a process that is
 * gone is taken over; one held by a live process is waited for, and given up
 * after the wait. Runs against the built memory server module.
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

// A process that is there for `ms` milliseconds, then gone.
function liveProcess(ms) {
  return spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], { stdio: 'ignore' });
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
      let seen = false;
      const answer = await withTeamSyncLock(async () => {
        seen = fs.existsSync(lockFile) && fs.readFileSync(lockFile, 'utf8') === String(process.pid);
        return 'synced';
      }, { lockFile });
      assert.strictEqual(answer, 'synced');
      assert.ok(seen, 'the lock names this process while the sync runs');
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

    await test('a lock left by a process that is gone is taken over at once', async () => {
      const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
      fs.mkdirSync(path.dirname(lockFile), { recursive: true });
      fs.writeFileSync(lockFile, String(gone.pid));
      const startedAt = Date.now();
      await withTeamSyncLock(async () => {}, { lockFile, waitMs: 5000 });
      assert.ok(Date.now() - startedAt < 2000, 'no waiting on a process that is gone');
      assert.ok(!fs.existsSync(lockFile));
    });

    await test('a lock that names this process is a leftover, not a holder', async () => {
      fs.writeFileSync(lockFile, String(process.pid));
      const startedAt = Date.now();
      await withTeamSyncLock(async () => {}, { lockFile, waitMs: 5000 });
      assert.ok(Date.now() - startedAt < 2000, 'no waiting on a leftover of this process');
    });

    await test('a lock held by a live process is waited for, and the sync runs once the process is gone', async () => {
      const holder = liveProcess(1500);
      try {
        fs.writeFileSync(lockFile, String(holder.pid));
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
        fs.writeFileSync(lockFile, String(holder.pid));
        let ran = false;
        await assert.rejects(
          () => withTeamSyncLock(async () => { ran = true; }, { lockFile, waitMs: 600 }),
          error => error.message.includes(lockFile) && /nothing was synced/.test(error.message)
        );
        assert.ok(!ran, 'the sync did not run');
        assert.ok(fs.existsSync(lockFile), 'the lock of the live holder is left where it is');
      } finally {
        holder.kill();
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
