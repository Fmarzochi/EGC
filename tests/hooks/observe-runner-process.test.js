'use strict';

/**
 * Tests for scripts/hooks/observe-runner.js run as the hook runs it: as a
 * process, with the hook id as its argument or in EGC_HOOK_ID, the event on
 * its standard input, and EGC_PLUGIN_ROOT naming a scratch plugin whose
 * observe.sh is a stand-in written here. What the runner prints, relays or
 * swallows in each case is read from its output and its exit status.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');
const { findShellBinary, OBSERVE_RELATIVE_PATH } = require('../../scripts/hooks/observe-runner');

const RUNNER = path.join(__dirname, '..', '..', 'scripts', 'hooks', 'observe-runner.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-observe-runner-'));
const HOME = path.join(TMP, 'home');
fs.mkdirSync(HOME, { recursive: true });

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

let counter = 0;
// A plugin root with a stand-in observe.sh of the body given (null for none).
function makePlugin(body) {
  const root = path.join(TMP, `plugin-${counter++}`);
  const script = path.join(root, OBSERVE_RELATIVE_PATH);
  fs.mkdirSync(path.dirname(script), { recursive: true });
  if (body !== null) fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  return root;
}

// The runner as a process, with the scratch home so the tee to the state
// store, best effort and detached, never reaches the real one.
function runner(args, raw, env = {}) {
  const base = { ...process.env, HOME, USERPROFILE: HOME };
  for (const key of ['EGC_HOOK_ID', 'ECC_HOOK_ID', 'EGC_OBSERVE_RUNNER_TIMEOUT_MS', 'ECC_OBSERVE_RUNNER_TIMEOUT_MS', 'BASH', 'EGC_DIR']) delete base[key];
  const result = spawnSync(process.execPath, [RUNNER, ...args], { input: raw, env: { ...base, ...env }, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

const EVENT = JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read' });

console.log('\n=== Testing observe-runner.js as a process ===\n');

try {
  if (findShellBinary() === null) {
    console.log('  (no shell for the observe script here, skipped)');
  } else {
    const echoing = makePlugin('printf "phase=%s input=%s\\n" "$1" "$(cat)"');

    test('a hook id that is neither pre nor post skips the observation and passes the event through', () => {
      const { code, out, err } = runner(['weird:observe'], EVENT, { EGC_PLUGIN_ROOT: echoing });
      assert.strictEqual(code, 0, `the runner exited ${code}; its stderr was:\n${err}`);
      assert.match(err, /\[Hook\] observe runner received an unsupported hook id; skipping observation/);
      assert.strictEqual(out, EVENT, 'the event is passed through untouched');
    });

    test('the phase comes from the hook id argument, or from EGC_HOOK_ID when there is no argument, and the script reads the event', () => {
      const pre = runner(['pre:observe:continuous-learning'], EVENT, { EGC_PLUGIN_ROOT: echoing });
      assert.strictEqual(pre.code, 0, pre.err);
      assert.strictEqual(pre.out, `phase=pre input=${EVENT}\n`, 'what the script printed replaces the event');
      const post = runner([], EVENT, { EGC_PLUGIN_ROOT: echoing, EGC_HOOK_ID: 'post:observe:continuous-learning' });
      assert.strictEqual(post.code, 0, post.err);
      assert.strictEqual(post.out, `phase=post input=${EVENT}\n`);
    });

    test('a plugin root without the observe script says so and passes the event through', () => {
      const bare = makePlugin(null);
      const { code, out, err } = runner(['pre:observe'], EVENT, { EGC_PLUGIN_ROOT: bare });
      assert.strictEqual(code, 0, `the runner exited ${code}; its stderr was:\n${err}`);
      assert.match(err, /\[Hook\] observe script not found: /);
      assert.strictEqual(out, EVENT);
    });

    test('a script that prints nothing and exits 0 leaves the event to pass through, and an empty event is passed through empty', () => {
      const quiet = makePlugin('exit 0');
      const { code, out, err } = runner(['post:observe'], EVENT, { EGC_PLUGIN_ROOT: quiet });
      assert.strictEqual(code, 0, err);
      assert.strictEqual(out, EVENT);
      const empty = runner(['post:observe'], '', { EGC_PLUGIN_ROOT: quiet });
      assert.strictEqual(empty.code, 0, empty.err);
      assert.strictEqual(empty.out, '');
    });

    test('a script that fails relays its status and its words, and prints no event', () => {
      const failing = makePlugin('echo "observer broke" >&2; exit 3');
      const { code, out, err } = runner(['post:observe'], EVENT, { EGC_PLUGIN_ROOT: failing });
      assert.strictEqual(code, 3, `the runner exited ${code}; its stderr was:\n${err}`);
      assert.match(err, /observer broke/);
      assert.strictEqual(out, '', 'a failed observation prints neither its output nor the event');
    });

    test('a script that outlives the budget is stopped, the failure is said, and the event passes through', () => {
      const slow = makePlugin('sleep 5');
      const { code, out, err } = runner(['post:observe'], EVENT, { EGC_PLUGIN_ROOT: slow, EGC_OBSERVE_RUNNER_TIMEOUT_MS: '300' });
      assert.strictEqual(code, 0, `the runner exited ${code}; its stderr was:\n${err}`);
      assert.match(err, /\[Hook\] observe runner failed: spawnSync \S+ ETIMEDOUT/, `the budget is reported as the error of the spawn:\n${err}`);
      assert.strictEqual(out, EVENT);
    });

    test('BASH names the shell only when it is a shell and it runs; anything else falls back to the shell on the PATH', () => {
      const unsafe = runner(['pre:observe'], EVENT, { EGC_PLUGIN_ROOT: echoing, BASH: '/usr/bin/python3' });
      assert.strictEqual(unsafe.code, 0, unsafe.err);
      assert.strictEqual(unsafe.out, `phase=pre input=${EVENT}\n`, 'a BASH that is not a shell is ignored');
      const absent = runner(['pre:observe'], EVENT, { EGC_PLUGIN_ROOT: echoing, BASH: path.join(TMP, 'nowhere', 'bash') });
      assert.strictEqual(absent.code, 0, absent.err);
      assert.strictEqual(absent.out, `phase=pre input=${EVENT}\n`, 'a BASH that cannot run is skipped');
    });

    test('an observe script that is a link to a file outside the plugin root is refused', () => {
      const root = makePlugin(null);
      const outside = path.join(TMP, 'outside.sh');
      fs.writeFileSync(outside, '#!/bin/sh\necho outside\n', { mode: 0o755 });
      try {
        fs.symlinkSync(outside, path.join(root, OBSERVE_RELATIVE_PATH));
      } catch (error) {
        // Only a platform without links for this user is a skip; anything else is a failure.
        if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
        console.log('    (no symbolic links for this user here, skipped)');
        return;
      }
      const { code, out, err } = runner(['post:observe'], EVENT, { EGC_PLUGIN_ROOT: root });
      assert.strictEqual(code, 0, `the runner exited ${code}; its stderr was:\n${err}`);
      assert.match(err, /\[Hook\] symlink traversal rejected: /);
      assert.strictEqual(out, EVENT);
    });
  }
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
