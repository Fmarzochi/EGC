/**
 * `egc team host`: this machine becomes the vault of the team. A bare git
 * repository under the home or at --dir, on the branch named, kept to the
 * account; the path for this machine and the SSH address for the others
 * printed, quoted and encoded when the path has a space; the team
 * initialized here against the vault in the same step unless --no-init; a
 * vault already there kept on its branch; a branch name git refuses, a place
 * that is neither empty nor a bare repository, a folder inside a repository
 * and a link to nowhere refused. Runs with homes of its own; the step that
 * initializes the team runs the built memory server and is skipped without
 * the build.
 */
'use strict';

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { permissionBitsEnforced } = require('./fixtures/dir-permissions');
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
// with homes of its own: the real ~/.egc is never read or touched.
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-host-home-'));
const DEFAULT_VAULT = path.join(HOME, '.egc', 'team-vault.git');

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

function teamCli(args, home = HOME) {
  return spawnSync(process.execPath, [TEAM_CLI, ...args], {
    encoding: 'utf8',
    env: { ...suiteEnv(process.env), HOME: home, USERPROFILE: home },
    timeout: FULL_INSTALL_TIMEOUT_MS,
  });
}

function git(args, cwd) {
  return execFileSync(GIT_BIN, args, { cwd, encoding: 'utf8', env: { ...suiteEnv(process.env), HOME, USERPROFILE: HOME }, stdio: 'pipe' }).trim();
}

function account() {
  try {
    return os.userInfo().username;
  } catch (_) {
    return process.env.USER || process.env.USERNAME || 'you';
  }
}

function sshAddressOf(dir) {
  const posixPath = process.platform === 'win32' ? `/${dir.replace(/\\/g, '/')}` : dir;
  const encoded = posixPath.split('/').map(part => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/');
  return `ssh://${encodeURIComponent(account())}@${os.hostname()}${encoded}`;
}

// The value as the command prints it: bare when every character is one the
// shell takes as it is, quoted otherwise (a Windows path always is, for its
// backslashes).
function quoted(value) {
  if (/^[A-Za-z0-9_.,:@%+=/-]+$/.test(value)) return value;
  return process.platform === 'win32' ? `"${value}"` : JSON.stringify(value).replace(/[$`]/g, String.raw`\$&`);
}

console.log('\n=== Testing egc team host ===\n');

try {
  test('host --no-init makes the vault under the home, on main and kept to the account, prints the addresses and leaves this machine without a team', () => {
    const result = teamCli(['host', '--no-init']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(git(['--git-dir', '.', 'rev-parse', '--is-bare-repository'], DEFAULT_VAULT), 'true', 'the vault is a bare repository');
    assert.strictEqual(git(['--git-dir', '.', 'symbolic-ref', 'HEAD'], DEFAULT_VAULT), 'refs/heads/main', 'on main');
    if (permissionBitsEnforced()) assert.strictEqual(fs.statSync(DEFAULT_VAULT).mode & 0o777, 0o700, 'the vault is kept to the account');
    assert.ok(result.stdout.includes(`egc team init --backend git --remote ${quoted(DEFAULT_VAULT)}\n`), `the command for this machine is printed, on main without --branch:\n${result.stdout}`);
    assert.ok(result.stdout.includes(`egc team init --backend git --remote ${quoted(sshAddressOf(DEFAULT_VAULT))} --key`), `the SSH address for the others is printed:\n${result.stdout}`);
    assert.ok(!result.stdout.includes('egc team join'), 'with no team on this machine, no invitation is offered');
    assert.ok(!fs.existsSync(path.join(HOME, '.egc', 'team.json')), 'no team on this machine');
  });

  test('--dir or --branch without a value ends the command before anything is made', () => {
    const missing = teamCli(['host', '--no-init', '--dir']);
    assert.strictEqual(missing.status, 1);
    assert.ok(missing.stderr.includes('--dir needs a value'), missing.stderr);
    const flagAsValue = teamCli(['host', '--no-init', '--dir', '--branch', 'team']);
    assert.strictEqual(flagAsValue.status, 1);
    assert.ok(flagAsValue.stderr.includes('--dir needs a value'), flagAsValue.stderr);
    assert.ok(!fs.existsSync(path.join(process.cwd(), '--branch')), 'no vault under a directory named after a flag');
    const branchMissing = teamCli(['host', '--no-init', '--branch']);
    assert.strictEqual(branchMissing.status, 1);
    assert.ok(branchMissing.stderr.includes('--branch needs a value'), branchMissing.stderr);
  });

  test('a team configuration that cannot be read is said as such, with the vault ready and nothing joined', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-host-broken-'));
    try {
      fs.mkdirSync(path.join(home, '.egc'), { recursive: true });
      fs.writeFileSync(path.join(home, '.egc', 'team.json'), '{ not json');
      const result = teamCli(['host'], home);
      assert.strictEqual(result.status, 1);
      assert.ok(result.stderr.includes('not a readable team configuration'), result.stderr);
      assert.ok(result.stderr.includes(path.join(home, '.egc', 'team.json')), 'the file is named');
      assert.strictEqual(git(['--git-dir', '.', 'rev-parse', '--is-bare-repository'], path.join(home, '.egc', 'team-vault.git')), 'true', 'the vault was made all the same');
      assert.strictEqual(fs.readFileSync(path.join(home, '.egc', 'team.json'), 'utf8'), '{ not json', 'the file was left for the person');
    } finally {
      fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  });

  test('--dir and --branch put the vault elsewhere, on another branch, the commands printed carry the branch, and the parents of --dir are made as the system makes them', () => {
    const vault = path.join(HOME, 'vaults', 'team.git');
    const result = teamCli(['host', '--no-init', '--dir', vault, '--branch', 'team']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(git(['--git-dir', '.', 'rev-parse', '--is-bare-repository'], vault), 'true');
    assert.strictEqual(git(['--git-dir', '.', 'symbolic-ref', 'HEAD'], vault), 'refs/heads/team');
    assert.ok(result.stdout.includes('Branch:  team'), result.stdout);
    assert.ok(result.stdout.includes(`--remote ${quoted(vault)} --branch team\n`), `the command for this machine names the branch:\n${result.stdout}`);
    assert.ok(result.stdout.includes(`${quoted(sshAddressOf(vault))} --branch team --key`), `the command for the others names the branch:\n${result.stdout}`);
    if (permissionBitsEnforced()) {
      assert.strictEqual(fs.statSync(vault).mode & 0o777, 0o700, 'the vault is kept to the account');
      assert.strictEqual(fs.statSync(path.join(HOME, 'vaults')).mode & 0o777, 0o777 & ~process.umask(), 'the parent is made as the system makes a directory');
    }
  });

  test('a branch name the shell would act on is quoted in the commands printed', () => {
    const vault = path.join(HOME, 'vaults', 'shell.git');
    const result = teamCli(['host', '--no-init', '--dir', vault, '--branch', 'team&echo']);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(git(['--git-dir', '.', 'symbolic-ref', 'HEAD'], vault), 'refs/heads/team&echo');
    assert.ok(result.stdout.includes('--branch "team&echo"'), `the branch is quoted:\n${result.stdout}`);
    assert.ok(!result.stdout.includes('--branch team&echo'), 'never bare');
  });

  test('a vault already there is kept on its branch, its addresses printed again, and another --branch is refused', () => {
    const vault = path.join(HOME, 'vaults', 'team.git');
    const again = teamCli(['host', '--no-init', '--dir', vault]);
    assert.strictEqual(again.status, 0, again.stderr);
    assert.ok(again.stdout.includes('already there'), again.stdout);
    assert.ok(again.stdout.includes('Branch:  team'), `the branch of the vault is read from it:\n${again.stdout}`);
    assert.ok(again.stdout.includes(`--remote ${quoted(vault)} --branch team\n`), again.stdout);
    const other = teamCli(['host', '--no-init', '--dir', vault, '--branch', 'other']);
    assert.strictEqual(other.status, 1, 'another branch is refused');
    assert.ok(other.stderr.includes('on branch team, not other'), other.stderr);
    assert.strictEqual(git(['--git-dir', '.', 'symbolic-ref', 'HEAD'], vault), 'refs/heads/team', 'the vault stays on its branch');
  });

  test('a branch name git refuses is refused before anything is made', () => {
    const vault = path.join(HOME, 'vaults', 'bad.git');
    const result = teamCli(['host', '--no-init', '--dir', vault, '--branch', 'bad..name']);
    assert.strictEqual(result.status, 1, 'refused');
    assert.ok(result.stderr.includes('not a branch name git accepts'), result.stderr);
    assert.ok(!fs.existsSync(vault), 'nothing was made');
  });

  test('a place that is neither empty nor a bare repository is refused and left as it is: a directory with files, a folder inside a repository, a link to nowhere', () => {
    const notes = path.join(HOME, 'notes');
    fs.mkdirSync(notes, { recursive: true });
    fs.writeFileSync(path.join(notes, 'todo.md'), 'keep me\n');
    const withFiles = teamCli(['host', '--no-init', '--dir', notes]);
    assert.strictEqual(withFiles.status, 1, 'a directory with files is refused');
    assert.ok(withFiles.stderr.includes('--dir'), `the refusal names the way out:\n${withFiles.stderr}`);
    assert.strictEqual(fs.readFileSync(path.join(notes, 'todo.md'), 'utf8'), 'keep me\n', 'nothing was touched');
    assert.ok(!fs.existsSync(path.join(notes, 'HEAD')), 'no repository was made there');
    // The hooks folder of the vault holds the sample hooks git writes: a
    // folder inside a repository, not a repository.
    const inside = path.join(HOME, 'vaults', 'team.git', 'hooks');
    const insideRepository = teamCli(['host', '--no-init', '--dir', inside]);
    assert.strictEqual(insideRepository.status, 1, `a folder inside a repository is refused:\n${insideRepository.stdout}`);
    if (process.platform !== 'win32') {
      const dangling = path.join(HOME, 'dangling.git');
      fs.symlinkSync(path.join(HOME, 'nowhere'), dangling);
      const toNowhere = teamCli(['host', '--no-init', '--dir', dangling]);
      assert.strictEqual(toNowhere.status, 1, 'a link to nowhere is refused');
      assert.ok(toNowhere.stderr.includes('neither empty nor a bare git repository'), `refused with the reason, not a stack trace:\n${toNowhere.stderr}`);
    }
  });

  test('a path with a space is quoted in the commands printed and encoded in the SSH address', () => {
    const vault = path.join(HOME, 'my vault.git');
    const result = teamCli(['host', '--no-init', '--dir', vault]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.ok(result.stdout.includes(`--remote "${vault}"`), `the path is quoted:\n${result.stdout}`);
    assert.ok(result.stdout.includes(`${quoted(sshAddressOf(vault))} --key`), `the SSH address is encoded (my%20vault.git):\n${result.stdout}`);
    assert.ok(result.stdout.includes('my%20vault.git'), result.stdout);
  });

  if (fs.existsSync(MEMORY_SERVER)) {
    test('host makes the vault and initializes the team of this machine against it in one step, key included, the sync completes, and a second run leaves the team as it is', () => {
      const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-host-init-'));
      try {
        const vault = path.join(home, '.egc', 'team-vault.git');
        const config = path.join(home, '.egc', 'team.json');
        const result = teamCli(['host'], home);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.ok(!result.stdout.includes('already there'), 'the vault was made in this run');
        assert.ok(result.stdout.includes('Team initialized'), result.stdout);
        assert.ok(result.stdout.includes('egc team join'), 'with a team on this machine, the invitation is offered too');
        assert.ok(/Team key \(share it out of band/.test(result.stdout), 'the key is printed once, for the other machines');
        const written = JSON.parse(fs.readFileSync(config, 'utf8'));
        assert.strictEqual(written.remote, vault, 'the team of this machine points at the vault');
        assert.strictEqual(written.backend, 'git');
        assert.strictEqual(written.branch, 'main');
        assert.strictEqual(written.autosync, true, 'the sync around the session is on, as init leaves it');
        const sync = teamCli(['sync'], home);
        assert.strictEqual(sync.status, 0, sync.stderr);
        assert.ok(sync.stdout.includes('Sync complete'), sync.stdout);
        const before = fs.readFileSync(config, 'utf8');
        const again = teamCli(['host'], home);
        assert.strictEqual(again.status, 0, again.stderr);
        assert.ok(again.stdout.includes('already in a team'), `a second run leaves the team as it is:\n${again.stdout}`);
        assert.strictEqual(fs.readFileSync(config, 'utf8'), before, 'the configuration and the key are as they were');
      } finally {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    });
  } else {
    console.log('    [SKIP] memory server build not found: the step that initializes the team is not run');
  }
} finally {
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
