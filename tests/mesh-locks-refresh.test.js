/**
 * The locks another machine holds, as the bridge records them
 * (mcp/servers/egc-memory/src/session-bus.ts, recordRemoteLocks): a refresh
 * of what a machine holds never leaves a moment with no lock of it, so a
 * claim that lands on this machine while the refresh runs is refused as any
 * other; a lock the machine released is gone after the refresh, a lock it
 * kept stays, and a record that cannot be read is skipped.
 *
 * Runs against the built memory server.
 * Run with: node tests/mesh-locks-refresh.test.js
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'mcp', 'servers', 'egc-memory', 'build');

if (!fs.existsSync(path.join(BUILD, 'session-bus.js'))) {
  console.log(`[SKIP] memory server build not found under ${BUILD}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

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

// A checkout of the team's repository on one machine: its own folder, the
// same origin, which is what the project key compares across machines. The
// identity of a project reads .git/config itself, so the checkout is laid
// out by hand and no git binary is involved.
function checkoutOf(folder) {
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(folder, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://example.com/team/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  return folder;
}

const remotePathsOf = locks => locks.filter(lock => lock.machine_id === 'machine-b').map(lock => lock.path).sort();

async function runTests() {
  console.log('\n=== Testing the refresh of the locks another machine holds ===\n');
  const bus = await import(pathToFileURL(path.join(BUILD, 'session-bus.js')).href);
  const { openCompatDatabase } = await import(pathToFileURL(path.join(BUILD, 'sqlite-compat.js')).href);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-mesh-locks-refresh-'));
  const databases = [];

  async function machine(name) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    const db = await openCompatDatabase(path.join(dir, 'state.db'), `mesh-locks-refresh-${name}`);
    databases.push(db);
    await bus.createSessionBusTables(db);
    return db;
  }

  try {
    const a = await machine('home-a');
    const b = await machine('home-b');
    await bus.announce(a, { sessionId: 'tab-on-a', projectPath: checkoutOf(path.join(root, 'work-a', 'app')) });
    await bus.announce(b, { sessionId: 'tab-on-b', projectPath: checkoutOf(path.join(root, 'work-b', 'app')) });

    // B holds two paths; what it tells the mesh is what A records, as the
    // bridge does with the presence of B.
    assert.strictEqual((await bus.claimPath(b, { sessionId: 'tab-on-b', path: 'src/parser.ts' })).ok, true);
    assert.strictEqual((await bus.claimPath(b, { sessionId: 'tab-on-b', path: 'docs/guide.md' })).ok, true);
    const held = await bus.listSharedLocks(b);
    assert.strictEqual(held.length, 2, 'B shares its two locks');
    await bus.recordRemotePresence(a, 'machine-b', 'B', []);
    await bus.recordRemoteLocks(a, 'machine-b', held);

    await test('a path another machine holds is refused here once its locks are recorded', async () => {
      const refused = await bus.claimPath(a, { sessionId: 'tab-on-a', path: 'src/parser.ts' });
      assert.strictEqual(refused.ok, false);
      assert.strictEqual(refused.holder, 'tab-on-b');
      assert.deepStrictEqual(remotePathsOf(await bus.listLocks(a)), ['docs/guide.md', 'src/parser.ts']);
    });

    await test('a claim that lands while the locks of the machine are refreshed is refused: the refresh never leaves a moment with no lock', async () => {
      // The database of A as the bridge uses it, with a claim of this machine
      // landing after the first statement of the refresh, as a claim read on
      // the same connection lands between two statements of the bridge.
      let claimed = null;
      let armed = true;
      const stepping = {
        run: async (...args) => {
          const result = await a.run(...args);
          if (armed) {
            armed = false;
            claimed = await bus.claimPath(a, { sessionId: 'tab-on-a', path: 'src/parser.ts' });
          }
          return result;
        },
        get: (...args) => a.get(...args),
        all: (...args) => a.all(...args),
        exec: sql => a.exec(sql),
      };
      await bus.recordRemoteLocks(stepping, 'machine-b', held);
      assert.ok(claimed, 'the claim ran during the refresh');
      assert.strictEqual(claimed.ok, false, 'the lock B holds is there at every moment of the refresh');
      assert.strictEqual(claimed.holder, 'tab-on-b');
      assert.deepStrictEqual(remotePathsOf(await bus.listLocks(a)), ['docs/guide.md', 'src/parser.ts'], 'both locks stand after the refresh');
    });

    await test('a lock the machine released is gone after the refresh, and a lock it kept stays', async () => {
      assert.strictEqual(await bus.releasePath(b, { sessionId: 'tab-on-b', path: 'docs/guide.md' }), true);
      const kept = await bus.listSharedLocks(b);
      assert.deepStrictEqual(kept.map(lock => lock.relative_path), ['src/parser.ts']);
      await bus.recordRemoteLocks(a, 'machine-b', kept);
      assert.deepStrictEqual(remotePathsOf(await bus.listLocks(a)), ['src/parser.ts']);
      assert.strictEqual((await bus.claimPath(a, { sessionId: 'tab-on-a', path: 'docs/guide.md' })).ok, true, 'the released path is free here');
      assert.strictEqual(await bus.releasePath(a, { sessionId: 'tab-on-a', path: 'docs/guide.md' }), true);
      assert.strictEqual((await bus.claimPath(a, { sessionId: 'tab-on-a', path: 'src/parser.ts' })).ok, false, 'the kept path is still refused');
    });

    await test('a machine that holds nothing any more leaves no lock behind, and a record that cannot be read is skipped', async () => {
      await bus.recordRemoteLocks(a, 'machine-b', [{ nonsense: true }, null, 'text']);
      assert.deepStrictEqual(remotePathsOf(await bus.listLocks(a)), []);
      assert.strictEqual((await bus.claimPath(a, { sessionId: 'tab-on-a', path: 'src/parser.ts' })).ok, true, 'the path is free once B holds nothing');
    });
  } finally {
    for (const db of databases) {
      try {
        await db.close();
      } catch {
        // the database is closed already, or never opened
      }
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
