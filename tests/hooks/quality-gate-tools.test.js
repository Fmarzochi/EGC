/**
 * Tests for scripts/hooks/quality-gate.js with the tools it runs: a biome
 * and a prettier project with their binary under node_modules/.bin, gofmt
 * and ruff on the PATH, every one a stand-in that records its arguments and
 * answers as the environment says. The hook runs as a process, as the host
 * runs it, with the payload on its standard input.
 *
 * Run with: node tests/hooks/quality-gate-tools.test.js
 */

'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { writeFakeTool, readCalls } = require('../fixtures/fake-tool');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const HOOK = path.resolve(__dirname, '../../scripts/hooks/quality-gate.js');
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

console.log('\n=== Testing the quality gate hook with its tools ===\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-quality-gate-tools-'));
const fakeBin = path.join(root, 'bin');
const logFile = path.join(root, 'calls.log');

// A project with a formatter configured and its binary installed locally.
function project(name, configFile, binName) {
  const dir = path.join(root, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name }));
  fs.writeFileSync(path.join(dir, configFile), '{}');
  const bin = writeFakeTool(path.join(dir, 'node_modules', '.bin'), binName);
  return { dir, bin };
}

function fileIn(dir, name, content = '') {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
}

// Runs the hook as a process on one edited file, with the stand-ins first
// on the PATH and the switches given, and returns what it printed and the
// calls the stand-ins recorded.
function runHook(filePath, env = {}) {
  fs.rmSync(logFile, { force: true });
  const input = JSON.stringify({ tool_input: { file_path: filePath } });
  const result = spawnSync(process.execPath, [HOOK], {
    input,
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    env: {
      ...process.env,
      PATH: `${fakeBin}${path.delimiter}${process.env.PATH || ''}`,
      FAKE_TOOL_LOG: logFile,
      EGC_QUALITY_GATE_FIX: '',
      EGC_QUALITY_GATE_STRICT: '',
      ECC_QUALITY_GATE_FIX: '',
      ECC_QUALITY_GATE_STRICT: '',
      FAKE_TOOL_EXIT: '',
      FAKE_TOOL_STDOUT: '',
      ...env,
    },
  });
  return { input, status: result.status, stdout: result.stdout, stderr: result.stderr, calls: readCalls(logFile) };
}

try {
  test('the hook echoes its input and runs nothing for a file without a formatter', () => {
    const plain = path.join(root, 'plain');
    fs.mkdirSync(plain, { recursive: true });
    fs.writeFileSync(path.join(plain, 'package.json'), '{}');
    const result = runHook(fileIn(plain, 'notes.md', '# notes\n'));
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout, result.input, 'the payload passes through unchanged');
    assert.deepStrictEqual(result.calls, [], 'no tool runs without a formatter configured');
  });

  if (IS_WINDOWS) {
    console.log('  [SKIP] the stand-ins are shell scripts: the cases with tools run on POSIX systems');
  } else {
    writeFakeTool(fakeBin, 'gofmt');
    writeFakeTool(fakeBin, 'ruff');
    const biome = project('with-biome', 'biome.json', 'biome');
    const prettier = project('with-prettier', '.prettierrc', 'prettier');

    test('biome checks a markdown file of a biome project, writes with the fix switch, and leaves JavaScript to the post-edit hook', () => {
      const readme = fileIn(biome.dir, 'README.md', '# hi\n');
      const checked = runHook(readme);
      assert.strictEqual(checked.status, 0, checked.stderr);
      assert.deepStrictEqual(checked.calls, [[biome.bin, 'check', readme]], 'one check of the markdown file');
      const written = runHook(readme, { EGC_QUALITY_GATE_FIX: 'true' });
      assert.deepStrictEqual(written.calls, [[biome.bin, 'check', readme, '--write']], 'the fix switch adds --write');
      const script = runHook(fileIn(biome.dir, 'index.js', 'const a = 1;\n'));
      assert.deepStrictEqual(script.calls, [], 'a JavaScript file of a biome project is formatted by the post-edit hook, not here');
    });

    test('a biome check that fails is said in strict mode and silent otherwise', () => {
      const readme = fileIn(biome.dir, 'FAIL.md', '# hi\n');
      const quiet = runHook(readme, { FAKE_TOOL_EXIT: '1' });
      assert.strictEqual(quiet.status, 0);
      assert.strictEqual(quiet.stderr, '', 'without the strict switch a failure is not reported');
      const strict = runHook(readme, { FAKE_TOOL_EXIT: '1', EGC_QUALITY_GATE_STRICT: 'true' });
      assert.strictEqual(strict.status, 0, 'a failed check never blocks the host');
      assert.match(strict.stderr, /\[QualityGate\] Biome check failed for /);
      assert.strictEqual(strict.stdout, strict.input);
    });

    test('prettier checks a markdown file of a prettier project, writes with the fix switch, and says a failure in strict mode', () => {
      const doc = fileIn(prettier.dir, 'DOC.md', '# hi\n');
      const checked = runHook(doc);
      assert.deepStrictEqual(checked.calls, [[prettier.bin, '--check', doc]]);
      const written = runHook(doc, { ECC_QUALITY_GATE_FIX: 'true' });
      assert.deepStrictEqual(written.calls, [[prettier.bin, '--write', doc]], 'the old name of the fix switch still works');
      const strict = runHook(doc, { FAKE_TOOL_EXIT: '2', ECC_QUALITY_GATE_STRICT: 'true' });
      assert.match(strict.stderr, /\[QualityGate\] Prettier check failed for /);
      const quiet = runHook(doc, { FAKE_TOOL_EXIT: '2' });
      assert.strictEqual(quiet.stderr, '');
    });

    test('a Go file is formatted with the fix switch, listed in strict mode, and left alone otherwise', () => {
      const goDir = path.join(root, 'go');
      fs.mkdirSync(goDir, { recursive: true });
      const source = fileIn(goDir, 'main.go', 'package main\n');
      const idle = runHook(source);
      assert.deepStrictEqual(idle.calls, [], 'neither switch: gofmt is not run');
      const formatted = runHook(source, { EGC_QUALITY_GATE_FIX: 'true' });
      assert.deepStrictEqual(formatted.calls, [[path.join(fakeBin, 'gofmt'), '-w', source]]);
      assert.strictEqual(formatted.stderr, '');
      const failedFormat = runHook(source, { EGC_QUALITY_GATE_FIX: 'true', EGC_QUALITY_GATE_STRICT: 'true', FAKE_TOOL_EXIT: '1' });
      assert.match(failedFormat.stderr, /\[QualityGate\] gofmt failed for /);
      const clean = runHook(source, { EGC_QUALITY_GATE_STRICT: 'true' });
      assert.deepStrictEqual(clean.calls, [[path.join(fakeBin, 'gofmt'), '-l', source]], 'strict alone lists the file without writing it');
      assert.strictEqual(clean.stderr, '', 'a file gofmt lists nothing for is clean');
      const unformatted = runHook(source, { EGC_QUALITY_GATE_STRICT: 'true', FAKE_TOOL_STDOUT: source });
      assert.match(unformatted.stderr, /\[QualityGate\] gofmt check failed for /, 'a file gofmt lists is not formatted');
      const broken = runHook(source, { EGC_QUALITY_GATE_STRICT: 'true', FAKE_TOOL_EXIT: '1' });
      assert.match(broken.stderr, /\[QualityGate\] gofmt failed for /);
    });

    test('a Python file goes through ruff: a check by default, a format with the fix switch, a report in strict mode', () => {
      const pyDir = path.join(root, 'py');
      fs.mkdirSync(pyDir, { recursive: true });
      const source = fileIn(pyDir, 'app.py', 'x = 1\n');
      const checked = runHook(source);
      assert.deepStrictEqual(checked.calls, [[path.join(fakeBin, 'ruff'), 'format', '--check', source]]);
      const formatted = runHook(source, { EGC_QUALITY_GATE_FIX: 'true' });
      assert.deepStrictEqual(formatted.calls, [[path.join(fakeBin, 'ruff'), 'format', source]]);
      const quiet = runHook(source, { FAKE_TOOL_EXIT: '1' });
      assert.strictEqual(quiet.stderr, '');
      const strict = runHook(source, { FAKE_TOOL_EXIT: '1', EGC_QUALITY_GATE_STRICT: 'true' });
      assert.match(strict.stderr, /\[QualityGate\] Ruff check failed for /);
      assert.strictEqual(strict.status, 0);
    });
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
