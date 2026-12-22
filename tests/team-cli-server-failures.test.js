/**
 * Tests for scripts/team.js against a memory server the suite controls:
 * what the command prints and how it exits when the server never answers,
 * exits early, refuses, or reports a sync and a status with every field.
 * The CLI spawns the script EGC_MEMORY_SERVER names, so the CLI of the tree
 * itself runs against the fake of tests/fixtures/fake-memory-server.js (a
 * copy of the CLI in a temporary tree would not count for its coverage).
 *
 * Run with: node tests/team-cli-server-failures.test.js
 */

'use strict';

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { suiteEnv } = require('./fixtures/suite-env');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'team.js');
const FAKE_SERVER = path.join(ROOT, 'tests', 'fixtures', 'fake-memory-server.js');
const TEAM_KEY = 'ab'.repeat(32);
const TEST_ENV = suiteEnv(process.env);

// Fixed git locations before a PATH lookup.
const GIT_BIN = [
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
  String.raw`C:\Program Files\Git\cmd\git.exe`,
].find(candidate => fs.existsSync(candidate)) || 'git';

const results = [];

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    results.push(true);
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    results.push(false);
  }
}

function git(args, cwd) {
  return execFileSync(GIT_BIN, args, { cwd, encoding: 'utf8', env: TEST_ENV, stdio: 'pipe' }).trim();
}

function runTests() {
  console.log('\n=== Testing the team CLI against a failing memory server ===\n');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-cli-failures-'));

  const home = () => fs.mkdtempSync(path.join(base, 'home-'));
  const configured = (extra = {}) => {
    const dir = home();
    fs.mkdirSync(path.join(dir, '.egc'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.egc', 'team.json'), JSON.stringify({ backend: 'git', remote: 'ssh://git@sync.example.invalid/team.git', branch: 'main', teamKey: TEAM_KEY, ...extra }));
    return dir;
  };
  // The budget the CLI gives the server: long enough for a slow runner to
  // start the CLI and the fake server and reach the hang, short enough to
  // keep the suite quick.
  const run = (dir, args, mode, budget = '2000', server = FAKE_SERVER) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    env: { ...TEST_ENV, HOME: dir, USERPROFILE: dir, EGC_MEMORY_SERVER: server, EGC_FAKE_MODE: mode, EGC_TEAM_CALL_TIMEOUT_MS: budget },
  });

  try {
    test('a server EGC_MEMORY_SERVER names that is not there ends the command before anything runs: the server is not built', () => {
      const result = run(configured(), ['sync'], 'answers', '2000', path.join(base, 'not-built', 'index.js'));
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /Memory server not built\. Run "npm run build" in mcp\/servers\/egc-memory\//);
      assert.ok(!result.stdout.includes('Sync complete'), 'nothing ran without a server');
    });

    test('sync against a server that never answers exits 1, names the budget and what the server wrote, and says what a git prompt is', () => {
      const result = run(configured(), ['sync'], 'hangs');
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /team sync needs the memory server \(The memory server did not answer team_sync within 2 s; the server wrote: \[memory\] git: Host key verification pending\)/);
      assert.match(result.stderr, /run "git ls-remote <remote>" once in a terminal/);
    });

    test('sync against a server that never answers the handshake exits 1 naming the handshake, with no prompt hint', () => {
      const result = run(configured(), ['sync'], 'hangs-handshake');
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /team sync needs the memory server \(The memory server did not answer the handshake before team_sync within 2 s; the server wrote: \[memory\] opening the store\)/);
      assert.ok(!result.stderr.includes('git ls-remote'), 'a handshake that never came back is not a git prompt');
    });

    test('sync against a server that exits before answering exits 1 with its exit code and its last line, and no prompt hint', () => {
      const result = run(configured(), ['sync'], 'exits');
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /The memory server exited with code 3 before answering team_sync; the server wrote: \[memory\] store: cannot open \/nowhere\/state\.db/);
      assert.ok(!result.stderr.includes('git ls-remote'), 'an exit is not a prompt');
    });

    test('sync against a server that reports pulled, pushed, rejected and conflicting files prints each count and the warning, and completes', () => {
      const result = run(configured(), ['sync'], 'sync-report');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Sync complete:/);
      assert.match(result.stdout, /Pulled: 2 files/);
      assert.match(result.stdout, /Pushed: 1 commits/);
      assert.match(result.stdout, /Rejected: 3 files \(not verified team envelopes\)/);
      assert.match(result.stdout, /Conflicts: 1 \(resolve manually in ~\/\.egc\/team-sync\/\)/);
      assert.match(result.stdout, /Warning: a document above the cap stayed home/);
    });

    test('init refused by the server exits 1 with the refusal and writes no configuration', () => {
      const dir = home();
      const result = run(dir, ['init', '--backend', 'git', '--remote', 'x', '--key', TEAM_KEY], 'refuses');
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /Error: The remote x cannot be read: refused/);
      assert.match(result.stderr, /No configuration was written\./);
      assert.ok(!fs.existsSync(path.join(dir, '.egc', 'team.json')), 'the refused init leaves no team.json');
    });

    test('init against a server that never answers keeps the configuration, says so, and names the budget and the prompt', () => {
      const dir = home();
      const result = run(dir, ['init', '--backend', 'git', '--remote', 'ssh://git@sync.example.invalid/team.git', '--key', TEAM_KEY], 'hangs');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Note: Memory server setup returned: The memory server did not answer team_init within 2 s; the server wrote: \[memory\] git: Host key verification pending/);
      assert.match(result.stdout, /run "git ls-remote <remote>" once in a terminal/);
      assert.match(result.stdout, /The config file is saved\./);
      assert.ok(fs.existsSync(path.join(dir, '.egc', 'team.json')), 'the configuration stays for the next sync');
    });

    test('init against a server that exits keeps the configuration and names the exit', () => {
      const dir = home();
      const result = run(dir, ['init', '--backend', 'git', '--remote', 'ssh://git@sync.example.invalid/team.git', '--key', TEAM_KEY], 'exits');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Note: Memory server setup returned: The memory server exited with code 3 before answering team_init; the server wrote: \[memory\] store: cannot open \/nowhere\/state\.db/);
      assert.ok(!result.stdout.includes('git ls-remote'), 'an exit is not a prompt');
      assert.ok(fs.existsSync(path.join(dir, '.egc', 'team.json')), 'the configuration stays for the next sync');
    });

    test('a budget that is not a whole number of milliseconds a timer can hold falls back to the default instead of a zero budget', () => {
      // 2147483648 is one past what a timer holds: Node would fire it at once.
      for (const budget of ['0', '-5', 'abc', '', '500ms', '2147483648']) {
        const result = run(home(), ['init', '--backend', 'git', '--remote', 'x', '--key', TEAM_KEY], 'refuses', budget);
        assert.strictEqual(result.status, 1, `budget ${JSON.stringify(budget)}: ${result.stderr}`);
        assert.match(result.stderr, /Error: The remote x cannot be read: refused/, `budget ${JSON.stringify(budget)} let the refusal through`);
        assert.ok(!result.stderr.includes('did not answer'), `budget ${JSON.stringify(budget)} was not read as zero`);
      }
    });

    test('status against a server that reports prints the last sync, the uncommitted changes, the conflicts and the remote the server names', () => {
      const result = run(configured(), ['status'], 'status-report');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Last sync: 2026-12-22T10:00:00\.000Z/);
      assert.match(result.stdout, /Uncommitted changes: false/);
      assert.match(result.stdout, /Conflicts: 2/);
      assert.match(result.stdout, /Remote: ssh:\/\/git@vault\.example\.invalid\/team\.git/);
      assert.match(result.stdout, /Autosync: off/);
    });

    test('status against a server that exits falls back to the local checkout instead of failing', () => {
      const result = run(configured(), ['status'], 'exits');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Remote:\s+ssh:\/\/git@sync\.example\.invalid\/team\.git/);
      assert.match(result.stdout, /Repo:\s+not initialized/);
    });

    test('status against a server that never answers falls back to the local checkout once the budget runs out', () => {
      const result = run(configured(), ['status'], 'hangs');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Remote:\s+ssh:\/\/git@sync\.example\.invalid\/team\.git/);
      assert.match(result.stdout, /Repo:\s+not initialized/);
    });

    test('the fallback status shows the checkout of the sync when there is one, with its last commit, and without one when it has no commit yet', () => {
      const withCommit = configured();
      const checkout = path.join(withCommit, '.egc', 'team-sync');
      fs.mkdirSync(checkout, { recursive: true });
      git(['init', '-q'], checkout);
      git(['-c', 'user.name=EGC Test', '-c', 'user.email=egc-test@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'sealed state'], checkout);
      const committed = run(withCommit, ['status'], 'exits');
      assert.strictEqual(committed.status, 0, committed.stderr);
      assert.match(committed.stdout, /Repo:\s+initialized/);
      assert.match(committed.stdout, /Last commit: \d{4}-\d{2}-\d{2} /);

      const empty = configured();
      fs.mkdirSync(path.join(empty, '.egc', 'team-sync'), { recursive: true });
      git(['init', '-q'], path.join(empty, '.egc', 'team-sync'));
      const uncommitted = run(empty, ['status'], 'exits');
      assert.strictEqual(uncommitted.status, 0, uncommitted.stderr);
      assert.match(uncommitted.stdout, /Repo:\s+initialized/);
      assert.ok(!uncommitted.stdout.includes('Last commit:'), 'a checkout without a commit names none');
    });

    test('status shows the last automatic run beside the switch when the stamp of the autosync is there', () => {
      const dir = configured({ autosync: true });
      fs.writeFileSync(path.join(dir, '.egc', 'team-autosync.json'), JSON.stringify({ lastRun: '2026-12-22T09:00:00.000Z', reason: 'session-start', ok: true, detail: 'pulled 2 files, pushed 1 commits' }));
      const result = run(dir, ['status'], 'exits');
      assert.strictEqual(result.status, 0, result.stderr);
      assert.match(result.stdout, /Autosync: on \(last run 2026-12-22T09:00:00\.000Z, session-start, ok: pulled 2 files, pushed 1 commits\)/);
    });
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}\n`);
  process.exitCode = failed > 0 ? 1 : 0;
}

runTests();
