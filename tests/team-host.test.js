/**
 * `egc team host`: this machine becomes the vault of the team. A bare git
 * repository under the home or at --dir, on the branch named; the path for
 * this machine and the SSH address for the others printed; the team
 * initialized here against the vault in the same step unless --no-init; a
 * vault already there kept; a place that is neither empty nor a bare
 * repository refused. Runs with a home of its own; the step that
 * initializes the team runs the built memory server and is skipped without
 * the build.
 */
'use strict';

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { FULL_INSTALL_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');
const { suiteEnv } = require('./fixtures/suite-env');

const ROOT = path.join(__dirname, '..');
const TEAM_CLI = path.join(ROOT, 'scripts', 'team.js');
const MEMORY_SERVER = path.join(ROOT, 'mcp', 'servers', 'egc-memory', 'build', 'index.js');

// Fixed git locations before a PATH lookup.
const GIT_BIN = [
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
  String.raw`C:\Program Files\Git\cmd\git.exe`,
].find(candidate => fs.existsSync(candidate)) || 'git';

// The command and the server read the home directory, so the suite runs
// with a home of its own: the real ~/.egc is never read or touched.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-host-home-'));
const TEST_ENV = { ...suiteEnv(process.env), HOME, USERPROFILE: HOME };
const DEFAULT_VAULT = path.join(HOME, '.egc', 'team-vault.git');
const TEAM_CONFIG = path.join(HOME, '.egc', 'team.json');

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

function teamCli(args) {
  return spawnSync(process.execPath, [TEAM_CLI, ...args], { encoding: 'utf8', env: TEST_ENV, timeout: FULL_INSTALL_TIMEOUT_MS });
}

function git(args, cwd) {
  return execFileSync(GIT_BIN, args, { cwd, encoding: 'utf8', env: TEST_ENV, stdio: 'pipe' }).trim();
}

function sshPathOf(dir) {
  return process.platform === 'win32' ? `/${dir.replace(/\\/g, '/')}` : dir;
}

console.log('\n=== Testing egc team host ===\n');

try {
  test('host --no-init makes the vault under the home, on main, prints the addresses and leaves this machine without a team', () => {
    const result = teamCli(['host', '--no-init']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(git(['rev-parse', '--is-bare-repository'], DEFAULT_VAULT), 'true', 'the vault is a bare repository');
    assert.strictEqual(git(['symbolic-ref', 'HEAD'], DEFAULT_VAULT), 'refs/heads/main', 'on main');
    assert.ok(result.stdout.includes(`egc team init --backend git --remote ${DEFAULT_VAULT}`), `the command for this machine is printed:\n${result.stdout}`);
    assert.ok(result.stdout.includes(`ssh://${os.userInfo().username}@${os.hostname()}${sshPathOf(DEFAULT_VAULT)}`), `the SSH address for the others is printed:\n${result.stdout}`);
    assert.ok(result.stdout.includes('egc team join'), 'the invitation path is named too');
    assert.ok(!fs.existsSync(TEAM_CONFIG), 'no team on this machine');
  });

  test('--dir and --branch put the vault elsewhere, on another branch', () => {
    const vault = path.join(HOME, 'vaults', 'team.git');
    const result = teamCli(['host', '--no-init', '--dir', vault, '--branch', 'team']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(git(['rev-parse', '--is-bare-repository'], vault), 'true');
    assert.strictEqual(git(['symbolic-ref', 'HEAD'], vault), 'refs/heads/team');
    assert.ok(result.stdout.includes('Branch:  team'), result.stdout);
  });

  test('a vault already there is kept, and its addresses are printed again', () => {
    const vault = path.join(HOME, 'vaults', 'team.git');
    const result = teamCli(['host', '--no-init', '--dir', vault, '--branch', 'team']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes('already there'), result.stdout);
    assert.ok(result.stdout.includes(`--remote ${vault}`), result.stdout);
    assert.strictEqual(git(['symbolic-ref', 'HEAD'], vault), 'refs/heads/team', 'the branch of the vault is untouched');
  });

  test('a place that is neither empty nor a bare repository is refused, and left as it is', () => {
    const notes = path.join(HOME, 'notes');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'todo.md'), 'keep me\n');
    const result = teamCli(['host', '--no-init', '--dir', notes]);
    assert.strictEqual(result.status, 1, 'refused');
    assert.ok(result.stderr.includes('--dir'), `the refusal names the way out:\n${result.stderr}`);
    assert.strictEqual(fs.readFileSync(path.join(notes, 'todo.md'), 'utf8'), 'keep me\n', 'nothing was touched');
    assert.ok(!fs.existsSync(path.join(notes, 'HEAD')), 'no repository was made there');
  });

  if (fs.existsSync(MEMORY_SERVER)) {
    test('host initializes the team of this machine against the vault in the same step, key included, and the sync completes', () => {
      const result = teamCli(['host']);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(result.stdout.includes('Team initialized'), result.stdout);
      assert.ok(/Team key \(share it out of band/.test(result.stdout), 'the key is printed once, for the other machines');
      const config = JSON.parse(fs.readFileSync(TEAM_CONFIG, 'utf8'));
      assert.strictEqual(config.remote, DEFAULT_VAULT, 'the team of this machine points at the vault');
      assert.strictEqual(config.backend, 'git');
      assert.strictEqual(config.autosync, true, 'the sync around the session is on, as init leaves it');
      const sync = teamCli(['sync']);
      assert.strictEqual(sync.status, 0, sync.stderr);
      assert.ok(sync.stdout.includes('Sync complete'), sync.stdout);
      const again = teamCli(['host']);
      assert.strictEqual(again.status, 0, again.stderr);
      assert.ok(again.stdout.includes('already in a team'), `a second run leaves the team as it is:\n${again.stdout}`);
    });
  } else {
    console.log('    [SKIP] memory server build not found: the step that initializes the team is not run');
  }
} finally {
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
