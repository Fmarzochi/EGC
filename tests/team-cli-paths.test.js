/**
 * Tests for the paths of scripts/team.js that need no memory server: the
 * help and an unknown subcommand, the commands that need a team when there
 * is none, the key typed in the hidden field and interrupted, a machine
 * without git on its PATH, a vault whose HEAD is not a branch, a place the
 * command cannot read, and the refusals of invite and join. The CLI of the
 * tree runs as a process with a home of its own.
 *
 * Run with: node tests/team-cli-paths.test.js
 */

'use strict';

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');

const { suiteEnv } = require('./fixtures/suite-env');

const ROOT = path.resolve(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'team.js');
const RELAY_BUILT = fs.existsSync(path.join(ROOT, 'mcp', 'servers', 'egc-memory', 'build', 'relay', 'pairing.js'));
const TEAM_KEY = 'ab'.repeat(32);
const TEST_ENV = suiteEnv(process.env);
const IS_WINDOWS = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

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

// A TCP port nothing listens on right now.
function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function runTests() {
  console.log('\n=== Testing the paths of the team CLI that need no server ===\n');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-cli-paths-'));
  const home = () => fs.mkdtempSync(path.join(base, 'home-'));
  const withTeam = (config = { backend: 'git', remote: 'ssh://git@sync.example.invalid/team.git', branch: 'main', teamKey: TEAM_KEY }) => {
    const dir = home();
    fs.mkdirSync(path.join(dir, '.egc'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.egc', 'team.json'), typeof config === 'string' ? config : JSON.stringify(config));
    return dir;
  };
  const run = (dir, args, options = {}) => spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: 60000,
    input: options.input ?? '',
    env: { ...TEST_ENV, HOME: dir, USERPROFILE: dir, ...(options.env ?? {}) },
  });

  try {
    test('no subcommand, --help and -h print the usage and exit 0', () => {
      for (const args of [[], ['--help'], ['-h']]) {
        const result = run(home(), args);
        assert.strictEqual(result.status, 0, `${JSON.stringify(args)}: ${result.stderr}`);
        assert.match(result.stdout, /EGC Team Memory: Sync state across teammates/);
        assert.match(result.stdout, /egc team host \[--dir <path>\]/);
        assert.match(result.stdout, /egc team join \[<host:port>\]/);
      }
    });

    test('an unknown subcommand is named, followed by the usage, and exits 1', () => {
      const result = run(home(), ['dance']);
      assert.strictEqual(result.status, 1, result.stderr);
      assert.match(result.stderr, /Unknown team subcommand: dance/);
      assert.match(result.stdout, /Usage:/);
    });

    test('autosync and status without a team say the team is not initialized and exit 1', () => {
      const switched = run(home(), ['autosync', 'on']);
      assert.strictEqual(switched.status, 1, switched.stderr);
      assert.match(switched.stderr, /Team not initialized\. Run "egc team init" first\./);
      const status = run(home(), ['status']);
      assert.strictEqual(status.status, 1, status.stderr);
      assert.match(status.stderr, /Team not initialized\. Run "egc team init" first\./);
    });

    test('the key typed in the hidden field and interrupted with Ctrl-C ends the init with 130 and writes nothing', () => {
      const dir = home();
      const result = run(dir, ['init', '--backend', 'git', '--remote', 'ssh://git@sync.example.invalid/team.git', '--key'], { input: 'ab\u0003' });
      assert.strictEqual(result.status, 130, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stderr, /Team key \(64 hexadecimal characters, not shown\):/);
      assert.ok(!fs.existsSync(path.join(dir, '.egc', 'team.json')), 'an interrupted init writes no team.json');
    });

    test('without git on the PATH, the command that needs git says so in one sentence, and a command that needs no git answers as usual', () => {
      const emptyPath = path.join(base, 'empty-path');
      fs.mkdirSync(emptyPath, { recursive: true });
      const needsGit = run(home(), ['host', '--dir', path.join(base, 'vault-without-git')], { env: { PATH: emptyPath, Path: emptyPath } });
      assert.strictEqual(needsGit.status, 1, needsGit.stdout);
      assert.strictEqual(needsGit.stderr.trim(), 'Error: git executable not found. Install git and ensure it is on PATH.');
      assert.ok(!needsGit.stderr.includes('    at '), `no stack frame reaches the person:\n${needsGit.stderr}`);
      const needsNone = run(home(), ['status'], { env: { PATH: emptyPath, Path: emptyPath } });
      assert.strictEqual(needsNone.status, 1, needsNone.stdout);
      assert.match(needsNone.stderr, /Team not initialized\. Run "egc team init" first\./);
      assert.ok(!needsNone.stderr.includes('git executable'), 'a command that needs no git is not stopped by its absence');
    });

    if (IS_WINDOWS) {
      console.log('  [SKIP] a PATH lookup that answers a relative path: the lookup of Windows is not replaced by a script');
    } else {
      test('a PATH lookup that answers a relative path is refused: git is used by its absolute path alone', () => {
        const fakeBin = path.join(base, 'relative-which');
        fs.mkdirSync(fakeBin, { recursive: true });
        fs.writeFileSync(path.join(fakeBin, 'which'), '#!/bin/sh\necho git\n', { mode: 0o700 });
        const result = run(home(), ['host', '--dir', path.join(base, 'vault-relative-which')], { env: { PATH: fakeBin } });
        assert.strictEqual(result.status, 1, result.stdout);
        assert.match(result.stderr, /git executable not found at an absolute path \(got: git\)/);
      });
    }

    test('egc team host takes a vault already there whose HEAD is not a branch as a vault on main', () => {
      const vault = path.join(base, 'detached-vault.git');
      fs.mkdirSync(vault, { recursive: true });
      git(['init', '--bare', '-q'], vault);
      fs.writeFileSync(path.join(vault, 'HEAD'), `${'0'.repeat(40)}\n`);
      const result = run(home(), ['host', '--dir', vault, '--no-init']);
      assert.strictEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /Team vault on this machine \(already there\):/);
      assert.match(result.stdout, /Branch:\s+main/);
      assert.ok(!result.stdout.includes('egc team join from an invitation'), 'a machine without a team is not told to invite');
    });

    if (IS_WINDOWS || IS_ROOT) {
      console.log('  [SKIP] a place the command cannot read: the mode of a directory keeps nothing out here');
    } else {
      test('a place the command cannot read ends it with the error of the system and exit 1', () => {
        const locked = path.join(base, 'locked');
        fs.mkdirSync(locked, { recursive: true, mode: 0o000 });
        fs.chmodSync(locked, 0o000);
        try {
          const result = run(home(), ['host', '--dir', path.join(locked, 'vault.git'), '--no-init']);
          assert.strictEqual(result.status, 1, result.stdout);
          assert.match(result.stderr, /Error: EACCES/);
        } finally {
          fs.chmodSync(locked, 0o700);
        }
      });
    }

    if (!RELAY_BUILT) {
      console.log('  [SKIP] the refusals of invite and join need the built memory server (npm run build in mcp/servers/egc-memory)');
    } else {
      test('egc team invite refuses a team that cannot be handed over and a port outside the range', () => {
        const partial = run(withTeam({ backend: 'git', branch: 'main', teamKey: TEAM_KEY }), ['invite']);
        assert.strictEqual(partial.status, 1, partial.stdout);
        assert.match(partial.stderr, /is missing its backend, remote or branch, so it cannot be handed over/);
        const port = run(withTeam(), ['invite', '--port', '70000']);
        assert.strictEqual(port.status, 1, port.stdout);
        assert.match(port.stderr, /--port takes a number from 0 to 65535/);
      });

      const closedPort = await freePort();
      test('egc team join refuses a configuration that does not read as a team, and says why a join that reached nobody failed', () => {
        const unreadable = run(withTeam('not json at all'), ['join']);
        assert.strictEqual(unreadable.status, 1, unreadable.stdout);
        assert.match(unreadable.stderr, /has a team configuration that cannot be read as a team/);
        assert.match(unreadable.stderr, /Nothing here writes over it\./);
        const nobody = run(home(), ['join', `127.0.0.1:${closedPort}`]);
        assert.strictEqual(nobody.status, 1, nobody.stdout);
        assert.match(nobody.stderr, /Not joined: /);
      });
    }
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }

  const passed = results.filter(Boolean).length;
  const failed = results.length - passed;
  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}\n`);
  process.exitCode = failed > 0 ? 1 : 0;
}

runTests().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
