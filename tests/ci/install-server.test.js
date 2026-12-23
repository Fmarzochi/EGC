'use strict';

/**
 * Tests for scripts/ci/install-server.js, run as the CI runs it: as a
 * process, against a server directory this suite writes, with a stand-in npm
 * named by EGC_NPM that records its calls and leaves, or does not leave, a
 * node_modules/sqlite3 that loads. POSIX only, as the stand-in is a shell
 * script: the suite skips on Windows.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');
const { readCalls } = require('../fixtures/fake-tool');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'install-server.js');

if (process.platform === 'win32') {
  console.log('SKIP: install-server.test.js drives the script with a shell stand-in for npm, which Windows cannot run');
  process.exit(0);
}

// The stand-in for npm: records its path and arguments to FAKE_TOOL_LOG,
// counts its calls in FAKE_NPM_COUNT, exits 1 while the count is at most
// FAKE_NPM_FAIL_UNTIL, and from the call FAKE_NPM_SQLITE_FROM on leaves a
// node_modules/sqlite3 in the current directory that loads, or that throws
// the message of a missing binding when FAKE_NPM_BROKEN is set.
const FAKE_NPM = [
  '#!/bin/sh',
  'printf "%s\\n" "$0" "$@" >> "$FAKE_TOOL_LOG"',
  'printf "\\n" >> "$FAKE_TOOL_LOG"',
  'count=0',
  'if [ -f "$FAKE_NPM_COUNT" ]; then read -r count < "$FAKE_NPM_COUNT"; fi',
  'count=$((count + 1))',
  'printf "%s" "$count" > "$FAKE_NPM_COUNT"',
  'if [ "$count" -le "${FAKE_NPM_FAIL_UNTIL:-0}" ]; then exit 1; fi',
  'if [ "$count" -ge "${FAKE_NPM_SQLITE_FROM:-1}" ]; then',
  '  mkdir -p node_modules/sqlite3',
  '  printf \'{"name":"sqlite3","main":"index.js"}\' > node_modules/sqlite3/package.json',
  '  if [ -n "$FAKE_NPM_BROKEN" ]; then',
  '    printf \'throw new Error("Could not locate the bindings file. Tried: nothing")\' > node_modules/sqlite3/index.js',
  '  else',
  '    printf \'module.exports = { Database: function Database() {} }\' > node_modules/sqlite3/index.js',
  '  fi',
  'fi',
  'exit 0',
  '',
].join('\n');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-install-server-'));
const NPM = path.join(TMP, 'bin', 'npm');
fs.mkdirSync(path.dirname(NPM), { recursive: true });
fs.writeFileSync(NPM, FAKE_NPM, { mode: 0o700 });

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

// A case of its own: a directory with a server under it (a package.json and
// nothing else), the log and the counter of the stand-in beside it.
function makeCase({ server = true } = {}) {
  const dir = path.join(TMP, `case-${counter++}`);
  fs.mkdirSync(path.join(dir, 'server'), { recursive: true });
  if (server) fs.writeFileSync(path.join(dir, 'server', 'package.json'), '{"name":"server","private":true}\n');
  return { dir, log: path.join(dir, 'calls.log'), count: path.join(dir, 'count') };
}

// The environment of the suite without the variables of the stand-in, so a
// shell that happens to carry one cannot steer a case.
const AMBIENT = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('FAKE_NPM_') && !name.startsWith('FAKE_TOOL_')));

// The script as a process, from the directory of the case, with the stand-in
// as its npm and only the variables the case sets.
function run(testCase, args, env = {}) {
  const childEnv = { ...AMBIENT, EGC_NPM: NPM, FAKE_TOOL_LOG: testCase.log, FAKE_NPM_COUNT: testCase.count, ...env };
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: testCase.dir, env: childEnv, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr, calls: readCalls(testCase.log) };
}

const NPM_CI = [NPM, 'ci', '--foreground-scripts'];

console.log('\n=== Testing install-server.js ===\n');

try {
  test('a server whose sqlite3 comes with the first install is installed once and said so', () => {
    const testCase = makeCase();
    const { code, out, err, calls } = run(testCase, ['server']);
    assert.strictEqual(code, 0, err);
    assert.deepStrictEqual(calls, [NPM_CI]);
    assert.strictEqual(out, 'server: dependencies installed, the native sqlite3 loads\n');
    assert.strictEqual(err, '');
  });

  test('an install that leaves no sqlite3 is repeated, and the next one that brings it ends well', () => {
    const testCase = makeCase();
    const { code, out, err, calls } = run(testCase, ['server'], { FAKE_NPM_SQLITE_FROM: '2' });
    assert.strictEqual(code, 0, err);
    assert.deepStrictEqual(calls, [NPM_CI, NPM_CI]);
    assert.match(out, /^server: the native sqlite3 did not come with the install \(attempt 1 of 3\): Cannot find module '.*sqlite3'\. Installing again\.\n/);
    assert.ok(out.endsWith('server: dependencies installed, the native sqlite3 loads\n'), out);
  });

  test('three installs without sqlite3 end with the reason and the count', () => {
    const testCase = makeCase();
    const { code, out, err, calls } = run(testCase, ['server'], { FAKE_NPM_SQLITE_FROM: '99' });
    assert.strictEqual(code, 1);
    assert.deepStrictEqual(calls, [NPM_CI, NPM_CI, NPM_CI]);
    assert.match(out, /attempt 1 of 3/);
    assert.match(out, /attempt 2 of 3/);
    assert.ok(!out.includes('attempt 3 of 3'), 'the last attempt is not followed by another');
    assert.match(err, /^ERROR: server: the native sqlite3 did not come with the install after 3 attempts: Cannot find module '.*sqlite3'\n$/);
  });

  test('a sqlite3 that is there but cannot load is retried with the message of its binding', () => {
    const testCase = makeCase();
    const { code, err, calls } = run(testCase, ['server', '--attempts', '2'], { FAKE_NPM_BROKEN: '1' });
    assert.strictEqual(code, 1);
    assert.deepStrictEqual(calls, [NPM_CI, NPM_CI]);
    assert.strictEqual(err, 'ERROR: server: the native sqlite3 did not come with the install after 2 attempts: Could not locate the bindings file. Tried: nothing\n');
  });

  test('an npm that fails counts as an attempt, with its exit in the reason, and the next one is tried', () => {
    const testCase = makeCase();
    const { code, out, err, calls } = run(testCase, ['server'], { FAKE_NPM_FAIL_UNTIL: '1', FAKE_NPM_SQLITE_FROM: '2' });
    assert.strictEqual(code, 0, err);
    assert.deepStrictEqual(calls, [NPM_CI, NPM_CI]);
    assert.match(out, /\(attempt 1 of 3\): npm ci exited with status 1\. Installing again\./);
  });

  test('a single attempt installs once and gives up at once', () => {
    const testCase = makeCase();
    const { code, out, err, calls } = run(testCase, ['--attempts', '1', 'server'], { FAKE_NPM_SQLITE_FROM: '99' });
    assert.strictEqual(code, 1);
    assert.deepStrictEqual(calls, [NPM_CI]);
    assert.strictEqual(out, '');
    assert.match(err, /after 1 attempt: Cannot find module/);
  });

  test('a directory without a package.json, no directory, a bad --attempts and an unknown argument each end with the reason, before any install', () => {
    const noServer = makeCase({ server: false });
    const missing = run(noServer, ['server']);
    assert.strictEqual(missing.code, 1);
    assert.match(missing.err, /^ERROR: server has no package\.json\nUsage: node scripts\/ci\/install-server\.js <server-dir> \[--attempts N\]\n$/);
    assert.deepStrictEqual(missing.calls, []);
    const none = run(makeCase(), []);
    assert.strictEqual(none.code, 1);
    assert.match(none.err, /^ERROR: the directory of the server is required\n/);
    const bad = run(makeCase(), ['server', '--attempts', 'zero']);
    assert.strictEqual(bad.code, 1);
    assert.match(bad.err, /^ERROR: --attempts takes a whole number of at least 1\n/);
    const unknown = run(makeCase(), ['server', 'other']);
    assert.strictEqual(unknown.code, 1);
    assert.match(unknown.err, /^ERROR: Unknown argument: other\n/);
    const flag = run(makeCase(), ['server', '--bogus']);
    assert.strictEqual(flag.code, 1);
    assert.match(flag.err, /^ERROR: Unknown argument: --bogus\n/);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
