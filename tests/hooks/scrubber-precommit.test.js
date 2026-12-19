'use strict';

/**
 * Tests for scripts/hooks/scrubber-precommit.js, the prepare-commit-msg
 * hook that removes AI attribution trailers from a commit message and keeps
 * the human ones: run in process through main(argv) with the message in a
 * scratch file, once as a process, and once as the hook of a repository
 * through a commit git makes. Every way it can fail
 * (no file, a path git would never give, a file that cannot be read or
 * written, a skip asked for by the environment) leaves the commit alone.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..', '..');
const HOOK = path.join(ROOT, 'scripts', 'hooks', 'scrubber-precommit.js');
const { run, main } = require(HOOK);

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-scrubber-precommit-'));
const AI_LINES = ['Co-Authored-By: Claude <noreply@anthropic.com>', 'Generated with Claude Code'];
const HUMAN_LINE = 'Co-Authored-By: Ana Silva <ana@example.com>';
const WITH_AI = `fix: keep the message\n\nBody of the change.\n\n${HUMAN_LINE}\n${AI_LINES[0]}\n${AI_LINES[1]}\n`;
const SCRUBBED = `fix: keep the message\n\nBody of the change.\n\n${HUMAN_LINE}\n`;
const WITHOUT_AI = `fix: keep the message\n\n${HUMAN_LINE}\n`;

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

// The git of this machine by its full path: the first executable named git
// in the directories of the PATH, so the suite names what it starts.
function gitBinary() {
  const names = process.platform === 'win32' ? ['git.exe', 'git.cmd', 'git'] : ['git'];
  for (const dir of (process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // not here
      }
    }
  }
  throw new Error('git was not found in the PATH');
}

// The environment of a process the suite starts, without the variables that
// make the hook step aside.
function hookEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  delete env.EGC_SKIP_PRECOMMIT;
  delete env.EGC_SKIP_GIT_HOOKS;
  return env;
}

function messageFile(name, content) {
  const file = path.join(TMP, name);
  fs.writeFileSync(file, content);
  return file;
}

// The variables that make the hook step aside, cleared before every case so
// that an environment the suite inherited does not decide it.
const SKIP_VARIABLES = { EGC_SKIP_PRECOMMIT: undefined, EGC_SKIP_GIT_HOOKS: undefined };

// What main wrote to stderr while it ran, and its return, under the given
// environment on top of a clean one, restored afterwards.
function mainWithStderr(argv, env = {}) {
  const chunks = [];
  const original = process.stderr.write;
  const before = {};
  try {
    for (const [key, value] of Object.entries({ ...SKIP_VARIABLES, ...env })) {
      before[key] = process.env[key];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    process.stderr.write = chunk => { chunks.push(String(chunk)); return true; };
    return { code: main(argv), stderr: chunks.join('') };
  } finally {
    process.stderr.write = original;
    for (const [key, value] of Object.entries(before)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

console.log('\n=== Testing the pre-commit scrubber hook ===\n');

try {
  test('run strips the AI attribution lines and keeps the human co-author and the rest of the message', () => {
    const result = run(WITH_AI);
    assert.deepStrictEqual(result.removed, AI_LINES);
    assert.strictEqual(result.message, SCRUBBED);
    assert.deepStrictEqual(run(WITHOUT_AI), { message: WITHOUT_AI, removed: [] });
  });

  test('a message with AI attribution is rewritten in place, and the hook says how many lines went', () => {
    const file = messageFile('with-ai.txt', WITH_AI);
    const { code, stderr } = mainWithStderr(['node', HOOK, file]);
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), SCRUBBED);
    assert.strictEqual(stderr, '[scrubber] removed 2 AI attribution line(s) from the commit message\n');
  });

  test('a message without AI attribution is left as it is, in silence', () => {
    const file = messageFile('clean.txt', WITHOUT_AI);
    const { code, stderr } = mainWithStderr(['node', HOOK, file]);
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), WITHOUT_AI);
    assert.strictEqual(stderr, '');
  });

  test('no file given, a path with a null byte, a path that is not a string, or a file that is not there: the hook does nothing and the commit goes on', () => {
    assert.deepStrictEqual(mainWithStderr(['node', HOOK]), { code: 0, stderr: '' });
    assert.deepStrictEqual(mainWithStderr(['node', HOOK, 'bad\0path']), { code: 0, stderr: '' });
    assert.deepStrictEqual(mainWithStderr(['node', HOOK, 42]), { code: 0, stderr: '' });
    assert.deepStrictEqual(mainWithStderr(['node', HOOK, path.join(TMP, 'missing.txt')]), { code: 0, stderr: '' });
  });

  test('EGC_SKIP_PRECOMMIT or EGC_SKIP_GIT_HOOKS leaves the message untouched, in silence; a value that is not a yes does not skip', () => {
    for (const env of [{ EGC_SKIP_PRECOMMIT: '1' }, { EGC_SKIP_PRECOMMIT: 'true' }, { EGC_SKIP_GIT_HOOKS: 'yes' }]) {
      const file = messageFile('skipped.txt', WITH_AI);
      assert.deepStrictEqual(mainWithStderr(['node', HOOK, file], env), { code: 0, stderr: '' }, JSON.stringify(env));
      assert.strictEqual(fs.readFileSync(file, 'utf8'), WITH_AI);
    }
    const file = messageFile('not-skipped.txt', WITH_AI);
    const { code } = mainWithStderr(['node', HOOK, file], { EGC_SKIP_PRECOMMIT: 'no', EGC_SKIP_GIT_HOOKS: '0' });
    assert.strictEqual(code, 0);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), SCRUBBED);
  });

  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    console.log('  [SKIP] a message file this account cannot write cannot be made here (Windows, or root)');
  } else {
    test('a message file that cannot be written is left as it is and the commit goes on', () => {
      const file = messageFile('read-only.txt', WITH_AI);
      fs.chmodSync(file, 0o400);
      try {
        const { code, stderr } = mainWithStderr(['node', HOOK, file]);
        assert.strictEqual(code, 0);
        assert.strictEqual(stderr, '', 'nothing is said when the rewrite failed');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), WITH_AI);
      } finally {
        fs.chmodSync(file, 0o600);
      }
    });
  }

  test('run as a process with the path of the message, the hook rewrites it and exits 0', () => {
    const file = messageFile('as-process.txt', WITH_AI);
    const result = spawnSync(process.execPath, [HOOK, file], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env: hookEnv() });
    if (result.error) throw result.error;
    assert.strictEqual(result.status, 0, result.stderr);
    assert.match(result.stderr, /\[scrubber\] removed 2 AI attribution line\(s\)/);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), SCRUBBED);
  });

  test('installed as the prepare-commit-msg hook of a repository, the hook scrubs the message of a commit git makes', () => {
    const dir = path.join(TMP, 'repo');
    fs.mkdirSync(dir);
    const GIT = gitBinary();
    const git = (...args) => {
      const result = spawnSync(GIT, args, { cwd: dir, encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env: hookEnv() });
      if (result.error) throw result.error;
      assert.strictEqual(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
      return result.stdout;
    };
    git('init', '-q');
    git('config', 'user.email', 'test@example.com');
    git('config', 'user.name', 'Test');
    git('config', 'commit.gpgsign', 'false');
    // The hook as git starts it: a shell script that hands the message path
    // to node, with the paths in forward slashes for the sh of every system.
    const hook = path.join(dir, '.git', 'hooks', 'prepare-commit-msg');
    fs.writeFileSync(hook, `#!/bin/sh\nexec "${process.execPath.replaceAll('\\', '/')}" "${HOOK.replaceAll('\\', '/')}" "$@"\n`);
    fs.chmodSync(hook, 0o700);
    fs.writeFileSync(path.join(dir, 'note.md'), 'a line\n');
    git('add', 'note.md');
    const message = messageFile('for-git.txt', WITH_AI);
    git('commit', '-q', '-F', message);
    assert.strictEqual(git('log', '-1', '--format=%B').trim(), SCRUBBED.trim(), 'the commit carries the message without the AI lines');
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
