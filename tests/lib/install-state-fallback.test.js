'use strict';

/**
 * Tests for the validator scripts/lib/install-state.js keeps for a checkout
 * without its dependencies: when ajv cannot be loaded, the module checks an
 * install-state against the same rules by hand. This file runs itself again
 * as a child process with ajv withheld (tests/fixtures/without-ajv.js), so
 * that the fallback is the validator under test, and relays what the child
 * found.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..', '..');
const MODULE = path.join(ROOT, 'scripts', 'lib', 'install-state.js');
const PRELOAD = path.join(ROOT, 'tests', 'fixtures', 'without-ajv.js');
const CHILD_FLAG = 'EGC_TEST_INSTALL_STATE_WITHOUT_AJV';

if (process.env[CHILD_FLAG] !== '1') {
  const result = spawnSync(process.execPath, ['-r', PRELOAD, __filename], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    env: { ...process.env, [CHILD_FLAG]: '1' },
  });
  if (result.error) throw result.error;
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  if (result.status === null) process.stderr.write(`the child ended by signal ${result.signal}\n`);
  process.exit(result.status ?? 1);
}

assert.throws(() => require('ajv'), /withheld by the test/, 'the preload withholds ajv from this process');
const { createInstallState, readInstallState, validateInstallState, writeInstallState } = require(MODULE);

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

const SHA = 'a'.repeat(64);

// A state as egc install writes it, with one operation.
function validState() {
  return {
    schemaVersion: 'egc.install.v1',
    installedAt: '2026-12-19T12:00:00.000Z',
    target: { id: 'claude', target: 'claude', kind: 'home', root: '/home/someone', installStatePath: '/home/someone/.egc/install-state.json' },
    request: { profile: 'full', modules: ['core'], includeComponents: [], excludeComponents: [], legacyLanguages: [], legacyMode: false },
    resolution: { selectedModules: ['core'], skippedModules: [] },
    source: { repoVersion: '1.1.25', repoCommit: 'abc1234', manifestVersion: 1 },
    operations: [{
      kind: 'copy',
      moduleId: 'core',
      sourceRelativePath: 'skills/demo/SKILL.md',
      destinationPath: '/home/someone/.claude/skills/demo/SKILL.md',
      strategy: 'replace',
      ownership: 'egc',
      scaffoldOnly: false,
      contentSha256: SHA,
    }],
  };
}

// A path as a literal inside a regular expression.
function escapeRegExp(text) {
  return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

// The errors of a state, each as its path and message on one line.
function errorsOf(state) {
  const result = validateInstallState(state);
  return result.errors.map(error => `${error.instancePath} ${error.message}`);
}

console.log('\n=== Testing the install-state validator without ajv ===\n');

test('a state as egc install writes it is valid, with no errors', () => {
  const result = validateInstallState(validState());
  assert.strictEqual(result.valid, true, JSON.stringify(result.errors));
  assert.deepStrictEqual(result.errors, []);
});

test('the state must be an object, and nothing else is checked when it is not', () => {
  for (const notAnObject of [null, undefined, 'state', 7, ['state']]) {
    assert.deepStrictEqual(errorsOf(notAnObject), ['/ must be object'], `for ${JSON.stringify(notAnObject)}`);
  }
});

test('an unknown key at the top, the schema version, the install time and the validation time are each refused', () => {
  const state = { ...validState(), extra: true, schemaVersion: 'egc.install.v0', installedAt: '', lastValidatedAt: 5 };
  const errors = errorsOf(state);
  assert.ok(errors.includes('/extra must NOT have additional properties'), errors.join('; '));
  assert.ok(errors.includes('/schemaVersion must equal egc.install.v1'), errors.join('; '));
  assert.ok(errors.includes('/installedAt must be non-empty string'), errors.join('; '));
  assert.ok(errors.includes('/lastValidatedAt must be non-empty string'), errors.join('; '));
  assert.strictEqual(errors.length, 4, errors.join('; '));
});

test('the target is an object with an id, a root and a state path, an optional non-empty name, and a kind of home or project', () => {
  assert.deepStrictEqual(errorsOf({ ...validState(), target: 'claude' }), ['/target must be object']);
  const target = { id: '', target: 5, kind: 'elsewhere', root: '', installStatePath: '', note: 'x' };
  const errors = errorsOf({ ...validState(), target });
  assert.deepStrictEqual(errors.sort(), [
    '/target/id must be non-empty string',
    '/target/installStatePath must be non-empty string',
    '/target/kind must be equal to one of the allowed values',
    '/target/note must NOT have additional properties',
    '/target/root must be non-empty string',
    '/target/target must be non-empty string',
  ]);
  assert.deepStrictEqual(errorsOf({ ...validState(), target: { ...validState().target, target: null } }), ['/target/target must be non-empty string'], 'a null name is refused, as the schema refuses it');
  const unnamed = { ...validState().target, kind: 'project' };
  delete unnamed.target;
  assert.deepStrictEqual(errorsOf({ ...validState(), target: unnamed }), [], 'a target without a name and the project kind are accepted');
});

test('the request has a profile (or null), four lists of non-empty strings and a legacy flag', () => {
  assert.deepStrictEqual(errorsOf({ ...validState(), request: [] }), ['/request must be object']);
  const request = { modules: 'core', includeComponents: ['ok', ''], excludeComponents: [], legacyLanguages: [], legacyMode: 'no', extra: 1 };
  const errors = errorsOf({ ...validState(), request });
  assert.deepStrictEqual(errors.sort(), [
    '/request/extra must NOT have additional properties',
    '/request/includeComponents/1 must be non-empty string',
    '/request/legacyMode must be boolean',
    '/request/modules must be array',
    '/request/profile must be string or null',
  ]);
  assert.deepStrictEqual(errorsOf({ ...validState(), request: { ...validState().request, profile: null } }), [], 'a null profile is accepted');
});

test('the resolution has the selected and the skipped modules as lists', () => {
  assert.deepStrictEqual(errorsOf({ ...validState(), resolution: null }), ['/resolution must be object']);
  const errors = errorsOf({ ...validState(), resolution: { selectedModules: {}, skippedModules: [''], other: [] } });
  assert.deepStrictEqual(errors.sort(), [
    '/resolution/other must NOT have additional properties',
    '/resolution/selectedModules must be array',
    '/resolution/skippedModules/0 must be non-empty string',
  ]);
});

test('the source has a version and a commit, each a string (empty too) or null and never missing, and a manifest version of one or more', () => {
  assert.deepStrictEqual(errorsOf({ ...validState(), source: 'npm' }), ['/source must be object']);
  const errors = errorsOf({ ...validState(), source: { repoVersion: 5, repoCommit: '', manifestVersion: 0, origin: 'x' } });
  assert.deepStrictEqual(errors.sort(), [
    '/source/manifestVersion must be integer >= 1',
    '/source/origin must NOT have additional properties',
    '/source/repoVersion must be string or null',
  ], 'an empty commit passes, as the schema has no minimum length there');
  assert.deepStrictEqual(errorsOf({ ...validState(), source: { manifestVersion: 1 } }).sort(), [
    '/source/repoCommit must be string or null',
    '/source/repoVersion must be string or null',
  ], 'the two keys are required, as the schema requires them');
  assert.deepStrictEqual(errorsOf({ ...validState(), source: { repoVersion: null, repoCommit: null, manifestVersion: 3 } }), []);
});

test('the operations are a list of objects, each with its six words, a flag and an optional digest', () => {
  assert.deepStrictEqual(errorsOf({ ...validState(), operations: {} }), ['/operations must be array']);
  assert.deepStrictEqual(errorsOf({ ...validState(), operations: [null, 'copy'] }), ['/operations/0 must be object', '/operations/1 must be object']);
  const errors = errorsOf({ ...validState(), operations: [{ contentSha256: 'xyz', scaffoldOnly: 'yes' }] });
  assert.deepStrictEqual(errors.sort(), [
    '/operations/0/contentSha256 must match pattern "^[0-9a-f]{64}$"',
    '/operations/0/destinationPath must be non-empty string',
    '/operations/0/kind must be non-empty string',
    '/operations/0/moduleId must be non-empty string',
    '/operations/0/ownership must be non-empty string',
    '/operations/0/scaffoldOnly must be boolean',
    '/operations/0/sourceRelativePath must be non-empty string',
    '/operations/0/strategy must be non-empty string',
  ]);
  const [operation] = validState().operations;
  delete operation.contentSha256;
  assert.deepStrictEqual(errorsOf({ ...validState(), operations: [operation] }), [], 'the digest is optional');
});

test('a destination is absolute and a source relative, and neither climbs with a parent segment', () => {
  const [operation] = validState().operations;
  const withPaths = (destinationPath, sourceRelativePath) => errorsOf({ ...validState(), operations: [{ ...operation, destinationPath, sourceRelativePath }] });
  const destination = '/operations/0/destinationPath must be an absolute path without ".." segments';
  const source = '/operations/0/sourceRelativePath must be a relative path without ".." segments';
  assert.deepStrictEqual(withPaths('relative/file.md', 'skills/demo/SKILL.md'), [destination]);
  assert.deepStrictEqual(withPaths('/home/someone/../root/file.md', 'skills/demo/SKILL.md'), [destination]);
  assert.deepStrictEqual(withPaths('/home/someone/file.md', '/etc/passwd'), [source]);
  assert.deepStrictEqual(withPaths('/home/someone/file.md', 'skills/../../outside.md'), [source]);
  assert.deepStrictEqual(withPaths('C:\\Users\\someone\\file.md', 'skills\\demo\\SKILL.md'), [], 'paths of the other platform family are anchored and relative the same way');
  assert.deepStrictEqual(withPaths('\\\\server\\share\\file.md', 'skills/demo/SKILL.md'), [], 'a UNC share is a root');
  assert.deepStrictEqual(withPaths('\\file.md', 'skills/demo/SKILL.md'), [destination], 'a lone backslash is no root, as the schema says');
  assert.deepStrictEqual(withPaths('C:file.md', 'skills/demo/SKILL.md'), [destination], 'a drive without its separator is no root');
  assert.deepStrictEqual(withPaths('/home/someone/file.md', 'C:skills/demo/SKILL.md'), [source], 'a drive without its separator is not relative either');
  assert.deepStrictEqual(withPaths('/home/someone/file.md', '\\skills\\demo\\SKILL.md'), [source], 'a lone backslash starts on a root');
});

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-install-state-fallback-'));
try {
  test('a state file that fails the rules is refused with the errors in the message, and one that is not JSON names the read', () => {
    const invalid = path.join(home, 'invalid.json');
    fs.writeFileSync(invalid, JSON.stringify({ ...validState(), schemaVersion: 'egc.install.v0' }));
    assert.throws(() => readInstallState(invalid), new RegExp(`Invalid install-state \\(${escapeRegExp(invalid)}\\): /schemaVersion must equal egc.install.v1`));
    const broken = path.join(home, 'broken.json');
    fs.writeFileSync(broken, '{"schemaVersion": ');
    assert.throws(() => readInstallState(broken), /Failed to read install-state: /);
  });

  test('a state is written as JSON with a final newline and read back whole, after the same check', () => {
    const file = path.join(home, 'nested', 'install-state.json');
    const state = validState();
    assert.strictEqual(writeInstallState(file, state), state);
    const text = fs.readFileSync(file, 'utf8');
    assert.ok(text.endsWith('}\n'), 'the file ends with a newline');
    assert.deepStrictEqual(readInstallState(file), state);
    assert.throws(() => writeInstallState(path.join(home, 'never.json'), { ...state, operations: 'none' }), /Invalid install-state .*: \/operations must be array/);
    assert.strictEqual(fs.existsSync(path.join(home, 'never.json')), false, 'nothing is written for a state that fails');
  });

  test('createInstallState builds a state the fallback accepts, copies the operations, and refuses an operation that is not there', () => {
    const operations = validState().operations;
    const state = createInstallState({
      installedAt: '2026-12-19T12:00:00.000Z',
      lastValidatedAt: '2026-12-19T12:30:00.000Z',
      adapter: { id: 'claude', target: 'claude', kind: 'home' },
      targetRoot: '/home/someone',
      installStatePath: '/home/someone/.egc/install-state.json',
      request: { profile: 'full', modules: ['core'] },
      resolution: { selectedModules: ['core'] },
      source: { repoVersion: '1.1.25', manifestVersion: 1 },
      operations,
    });
    assert.strictEqual(state.lastValidatedAt, '2026-12-19T12:30:00.000Z');
    assert.deepStrictEqual(state.request, { profile: 'full', modules: ['core'], includeComponents: [], excludeComponents: [], legacyLanguages: [], legacyMode: false });
    assert.deepStrictEqual(state.source, { repoVersion: '1.1.25', repoCommit: null, manifestVersion: 1 });
    operations[0].kind = 'changed afterwards';
    assert.strictEqual(state.operations[0].kind, 'copy', 'the operations are copied, not shared');
    assert.throws(() => createInstallState({
      adapter: { id: 'claude' },
      targetRoot: '/home/someone',
      installStatePath: '/home/someone/.egc/install-state.json',
      request: {},
      resolution: {},
      source: { manifestVersion: 1 },
      operations: [undefined],
    }), /Invalid install-state \(create\): \/operations\/0 must be object/);
  });
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
