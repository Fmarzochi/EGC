/**
 * scripts/ci/validate-install-manifests.js run as a process, as the CI runs
 * it, against a scratch root named by EGC_MANIFESTS_ROOT: a consistent set
 * of manifests passes with its counts, a root without manifests is skipped,
 * a manifest that is not JSON or does not match its schema ends the run,
 * and every rule over the modules, the profiles and the components is
 * reported with the id it concerns.
 *
 * Run with: node tests/ci/validate-install-manifests.test.js
 */

'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const REPO = path.join(__dirname, '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'ci', 'validate-install-manifests.js');
const REQUIRED_PROFILES = ['core', 'developer', 'security', 'research', 'full'];
const DOCS_REASON = 'the tool has no hooks: https://example.com/docs read on 2026-12-22';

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

console.log('\n=== Testing validate-install-manifests.js against a scratch root ===\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-install-manifests-'));
let roots = 0;

// A module the schema accepts, with one path named after it.
function moduleOf(id, overrides = {}) {
  return { id, kind: 'rules', description: `module ${id}`, paths: [id], targets: ['egc'], dependencies: [], defaultInstall: true, cost: 'light', stability: 'stable', ...overrides };
}

// The five profiles the validator requires, each with the modules given.
function profilesOf(moduleIds, overrides = {}) {
  const profiles = {};
  for (const id of REQUIRED_PROFILES) profiles[id] = { description: `profile ${id}`, modules: moduleIds };
  return { ...profiles, ...overrides };
}

// A scratch root with the real schemas, the manifests given (an object is
// written as JSON, a string as it is, undefined is left out) and a directory
// for every module path named in `paths`.
function scratchRoot({ modules, profiles, components, paths = [] }) {
  roots += 1;
  const dir = path.join(root, `root-${roots}`);
  fs.mkdirSync(path.join(dir, 'manifests'), { recursive: true });
  fs.cpSync(path.join(REPO, 'schemas'), path.join(dir, 'schemas'), { recursive: true });
  const write = (name, value) => {
    if (value === undefined) return;
    fs.writeFileSync(path.join(dir, 'manifests', name), typeof value === 'string' ? value : JSON.stringify(value, null, 2));
  };
  write('install-modules.json', modules);
  write('install-profiles.json', profiles);
  write('install-components.json', components);
  for (const relative of paths) fs.mkdirSync(path.join(dir, relative), { recursive: true });
  return dir;
}

function runValidator(dir, env = {}) {
  return spawnSync(process.execPath, [SCRIPT], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    env: { ...process.env, EGC_MANIFESTS_ROOT: dir, EGC_MANIFEST_STRICT: '', ...env },
  });
}

const errorLines = result => result.stderr.split('\n').filter(line => line.startsWith('ERROR:'));

try {
  test('a consistent set of manifests passes with the count of modules, components and profiles, with and without a components manifest', () => {
    const modules = { version: 1, modules: [moduleOf('a'), moduleOf('b', { dependencies: ['a'] })] };
    const full = scratchRoot({
      modules,
      profiles: { version: 1, profiles: profilesOf(['a', 'b']) },
      components: { version: 1, components: [{ id: 'baseline:rules', family: 'baseline', description: 'rules', modules: ['a', 'b'] }] },
      paths: ['a', 'b'],
    });
    const result = runValidator(full);
    assert.strictEqual(result.status, 0, result.stderr);
    assert.strictEqual(result.stdout.trim(), 'Validated 2 install modules, 1 install components, and 5 profiles');
    const bare = runValidator(scratchRoot({ modules, profiles: { version: 1, profiles: profilesOf(['a', 'b']) }, paths: ['a', 'b'] }));
    assert.strictEqual(bare.status, 0, bare.stderr);
    assert.strictEqual(bare.stdout.trim(), 'Validated 2 install modules, 0 install components, and 5 profiles');
  });

  test('a root without the two manifests is skipped, a manifest that is not JSON ends the run with the file named', () => {
    const skipped = runValidator(scratchRoot({ modules: { version: 1, modules: [moduleOf('a')] } }));
    assert.strictEqual(skipped.status, 0, skipped.stderr);
    assert.strictEqual(skipped.stdout.trim(), 'Install manifests not found, skipping validation');
    const broken = runValidator(scratchRoot({ modules: '{ "version": 1, "modules": [', profiles: { version: 1, profiles: profilesOf(['a']) } }));
    assert.strictEqual(broken.status, 1);
    assert.match(broken.stderr, /^ERROR: Invalid JSON in install-modules\.json: /m);
    assert.strictEqual(broken.stdout, '');
  });

  test('a manifest that does not match its schema ends the run, every violation of every manifest reported with its path', () => {
    const { cost, ...withoutCost } = moduleOf('a');
    assert.strictEqual(cost, 'light');
    const result = runValidator(scratchRoot({
      modules: { version: 1, modules: [withoutCost] },
      profiles: { version: 1, profiles: { ...profilesOf(['a']), odd: { description: 'odd', modules: ['a'], extra: true } } },
      components: { version: 1, components: [{ id: 'baseline:rules', family: 'baseline', description: 'rules', modules: [] }] },
      paths: ['a'],
    }));
    assert.strictEqual(result.status, 1);
    assert.deepStrictEqual(errorLines(result), [
      "ERROR: install-modules.json schema: /modules/0 must have required property 'cost'",
      'ERROR: install-profiles.json schema: /profiles/odd must NOT have additional properties',
      'ERROR: install-components.json schema: /components/0/modules must NOT have fewer than 1 items',
    ]);
  });

  test('the rules over the modules are each reported with the module: an unknown or self dependency, a target listed as unsupported too, a duplicate id, a path claimed twice, a path that does not exist', () => {
    const result = runValidator(scratchRoot({
      modules: {
        version: 1,
        modules: [
          moduleOf('a', { dependencies: ['ghost', 'a'], unsupportedTargets: { egc: DOCS_REASON } }),
          moduleOf('a', { paths: ['shared'] }),
          moduleOf('b', { paths: ['shared', 'nowhere'] }),
        ],
      },
      profiles: { version: 1, profiles: profilesOf(['a', 'b']) },
      paths: ['a', 'shared'],
    }));
    assert.strictEqual(result.status, 1);
    assert.deepStrictEqual(errorLines(result), [
      'ERROR: Module a depends on unknown module ghost',
      'ERROR: Module a cannot depend on itself',
      'ERROR: Module a lists egc both as a target and as unsupported',
      'ERROR: Duplicate install module id: a',
      'ERROR: Install path shared is claimed by both a and b',
      'ERROR: Module b references missing path: nowhere',
    ]);
  });

  test('a path that does not exist is an error by default and a warning with EGC_MANIFEST_STRICT=0', () => {
    const dir = scratchRoot({ modules: { version: 1, modules: [moduleOf('a', { paths: ['a', 'later'] })] }, profiles: { version: 1, profiles: profilesOf(['a']) }, paths: ['a'] });
    const strict = runValidator(dir);
    assert.strictEqual(strict.status, 1);
    assert.deepStrictEqual(errorLines(strict), ['ERROR: Module a references missing path: later']);
    const relaxed = runValidator(dir, { EGC_MANIFEST_STRICT: '0' });
    assert.strictEqual(relaxed.status, 0, relaxed.stderr);
    assert.strictEqual(relaxed.stderr.trim(), 'WARN: Module a references missing path: later');
    assert.strictEqual(relaxed.stdout.trim(), 'Validated 1 install modules, 0 install components, and 5 profiles');
  });

  if (process.platform === 'win32') {
    console.log('  [SKIP] a symbolic link needs a privilege on Windows: the case of a path that leaves the root through a link runs on POSIX systems');
  } else {
    test('a path that leaves the root through a link is refused, as the installer refuses it', () => {
      const dir = scratchRoot({ modules: { version: 1, modules: [moduleOf('a', { paths: ['linked/inside'] })] }, profiles: { version: 1, profiles: profilesOf(['a']) } });
      const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-install-manifests-outside-'));
      try {
        // A runner that refuses to make a link cannot run this case; any
        // other failure of the link is a failure of the suite.
        try {
          fs.symlinkSync(outside, path.join(dir, 'linked'), 'dir');
        } catch (error) {
          if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
          console.log(`  [SKIP] this runner refuses to make a symbolic link (${error.code})`);
          return;
        }
        const result = runValidator(dir);
        assert.strictEqual(result.status, 1);
        assert.deepStrictEqual(errorLines(result), ["ERROR: Module a path 'linked/inside' resolves outside the repository through a link"]);
      } finally {
        fs.rmSync(outside, { recursive: true, force: true });
      }
    });
  }

  test('the rules over the profiles are each reported: a required profile missing, an unknown or repeated module, a module the full profile leaves out', () => {
    const { research, ...withoutResearch } = profilesOf(['a', 'b']);
    assert.ok(research);
    const result = runValidator(scratchRoot({
      modules: { version: 1, modules: [moduleOf('a'), moduleOf('b')] },
      profiles: { version: 1, profiles: { ...withoutResearch, core: { description: 'core', modules: ['a', 'a', 'ghost'] }, full: { description: 'full', modules: ['a'] } } },
      paths: ['a', 'b'],
    }));
    assert.strictEqual(result.status, 1);
    assert.deepStrictEqual(errorLines(result), [
      'ERROR: Missing required install profile: research',
      'ERROR: Profile core contains duplicate module a',
      'ERROR: Profile core references unknown module ghost',
      'ERROR: full profile is missing module b',
    ]);
  });

  test('the rules over the components are each reported: a repeated id, an id that does not carry the prefix of its family, an unknown or repeated module', () => {
    const result = runValidator(scratchRoot({
      modules: { version: 1, modules: [moduleOf('a')] },
      profiles: { version: 1, profiles: profilesOf(['a']) },
      components: {
        version: 1,
        components: [
          { id: 'baseline:rules', family: 'baseline', description: 'rules', modules: ['a', 'a', 'ghost'] },
          { id: 'baseline:rules', family: 'baseline', description: 'again', modules: ['a'] },
          { id: 'lang:python', family: 'baseline', description: 'misfiled', modules: ['a'] },
        ],
      },
      paths: ['a'],
    }));
    assert.strictEqual(result.status, 1);
    assert.deepStrictEqual(errorLines(result), [
      'ERROR: Component baseline:rules contains duplicate module a',
      'ERROR: Component baseline:rules references unknown module ghost',
      'ERROR: Duplicate install component id: baseline:rules',
      'ERROR: Component lang:python does not match expected baseline prefix baseline:',
    ]);
  });
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
