/**
 * Tests for scripts/hooks/stop-format-typecheck.js with the tools it runs:
 * the formatter of a biome or a prettier project under node_modules/.bin,
 * and npx on the PATH for tsc, every one a stand-in that records its
 * arguments and answers as the environment says. The hook runs as a
 * process, with the accumulator of edited files written for a session of
 * its own.
 *
 * Run with: node tests/hooks/stop-format-typecheck-tools.test.js
 */

'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { writeFakeTool, readCalls } = require('../fixtures/fake-tool');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const HOOK = path.resolve(__dirname, '../../scripts/hooks/stop-format-typecheck.js');
const IS_WINDOWS = process.platform === 'win32';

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

console.log('\n=== Testing the stop hook with its tools ===\n');

if (IS_WINDOWS) {
  console.log('  [SKIP] the stand-ins are shell scripts: this suite runs on POSIX systems');
  console.log('\nResults: Passed: 0, Failed: 0');
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-stop-format-tools-'));
const fakeBin = path.join(root, 'bin');
const logFile = path.join(root, 'calls.log');
const npx = writeFakeTool(fakeBin, 'npx');
let runs = 0;

// A project with a formatter configured and its binary installed locally.
function project(name, configFile, binName) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  fs.writeFileSync(path.join(dir, configFile), '{}');
  const bin = writeFakeTool(path.join(dir, 'node_modules', '.bin'), binName);
  return { dir, bin };
}

function fileIn(dir, name, content) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

// Writes the accumulator of a session of its own with the files given, runs
// the hook as a process with the stand-ins first on the PATH, and returns
// what it printed, the calls recorded, and whether the accumulator is left.
function runStop(files, env = {}) {
  fs.rmSync(logFile, { force: true });
  runs += 1;
  const sessionId = `stop-tools-${process.pid}-${runs}`;
  const accumulator = path.join(os.tmpdir(), `egc-edited-${sessionId}.txt`);
  fs.writeFileSync(accumulator, `${files.join('\n')}\n`, { mode: 0o600 });
  const result = spawnSync(process.execPath, [HOOK], {
    input: '{}',
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    env: {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
      FAKE_TOOL_LOG: logFile,
      FAKE_TOOL_EXIT: '',
      FAKE_TOOL_STDOUT: '',
      EGC_SESSION_ID: sessionId,
      ...env,
    },
  });
  const accumulatorLeft = fs.existsSync(accumulator);
  fs.rmSync(accumulator, { force: true });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr, calls: readCalls(logFile), accumulatorLeft };
}

try {
  const biome = project('with-biome', 'biome.json', 'biome');
  const prettier = project('with-prettier', '.prettierrc', 'prettier');

  test('the edited files of a biome project are formatted in one call, each once, and the accumulator is consumed', () => {
    const a = fileIn(biome.dir, 'a.js', 'const a = 1;\n');
    const b = fileIn(biome.dir, 'b.jsx', 'const b = 2;\n');
    const result = runStop([a, b, a]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, '{}', 'the payload passes through');
    assert.deepStrictEqual(result.calls, [[biome.bin, 'check', '--write', a, b]], 'one call for the project, each file once');
    assert.strictEqual(result.accumulatorLeft, false, 'the accumulator is consumed');
    assert.strictEqual(result.stderr, '');
  });

  test('the edited files of a prettier project go to prettier with --write, and a formatter that fails does not stop the hook', () => {
    const a = fileIn(prettier.dir, 'a.js', 'const a = 1;\n');
    const formatted = runStop([a]);
    assert.deepStrictEqual(formatted.calls, [[prettier.bin, '--write', a]]);
    assert.strictEqual(formatted.stderr, '');
    const failing = runStop([a], { FAKE_TOOL_EXIT: '1' });
    assert.strictEqual(failing.status, 0, 'the hook never blocks the host');
    assert.deepStrictEqual(failing.calls, [[prettier.bin, '--write', a]]);
    assert.strictEqual(failing.stderr, '', 'a formatter that fails is not reported');
  });

  test('TypeScript files under a tsconfig are typechecked once per tsconfig, and the errors that name an edited file, relative to the tsconfig or absolute, are reported', () => {
    const typed = path.join(root, 'typed');
    fs.mkdirSync(typed, { recursive: true });
    fs.writeFileSync(path.join(typed, 'package.json'), '{}');
    fs.writeFileSync(path.join(typed, 'tsconfig.json'), '{}');
    const a = fileIn(path.join(typed, 'src'), 'a.ts', 'export const a: number = 1;\n');
    const b = fileIn(path.join(typed, 'src'), 'b.ts', 'export const b = 2;\n');
    const c = fileIn(path.join(typed, 'src'), 'c.ts', 'export const c = 3;\n');
    // tsc names a file relative to its working directory, the tsconfig
    // directory here, and some tools repeat the absolute path: both forms
    // reach the edited file they name.
    const errors = [
      'src/a.ts(1,14): error TS2322: boom',
      `${b}(1,14): error TS2451: twice`,
      'src/other.ts(3,1): error TS1005: elsewhere',
    ].join('\n');
    const result = runStop([a, b, c], { FAKE_TOOL_EXIT: '2', FAKE_TOOL_STDOUT: errors });
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(result.calls, [[npx, 'tsc', '--noEmit', '--pretty', 'false']], 'one tsc per tsconfig, through npx, with no formatter configured here');
    assert.match(result.stderr, /\[Hook\] TypeScript errors in a\.ts:/);
    assert.ok(result.stderr.includes('error TS2322: boom'), 'the error in the relative form reaches the edited file');
    assert.match(result.stderr, /\[Hook\] TypeScript errors in b\.ts:/);
    assert.ok(result.stderr.includes('error TS2451: twice'), 'the error in the absolute form reaches the edited file');
    assert.ok(!result.stderr.includes('c.ts'), 'a file with no error of its own is not named');
    assert.ok(!result.stderr.includes('elsewhere'), 'an error of a file that was not edited is not repeated');
    const clean = runStop([a]);
    assert.deepStrictEqual(clean.calls, [[npx, 'tsc', '--noEmit', '--pretty', 'false']]);
    assert.strictEqual(clean.stderr, '', 'a typecheck that passes says nothing');
  });

  test('a TypeScript file with no tsconfig above it and a path that does not exist leave the tools alone', () => {
    const a = fileIn(path.join(root, 'loose'), 'a.ts', 'export const a = 1;\n');
    const result = runStop([a, path.join(root, 'missing', 'x.ts')]);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.deepStrictEqual(result.calls, []);
    assert.strictEqual(result.stderr, '');
    assert.strictEqual(result.accumulatorLeft, false);
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
