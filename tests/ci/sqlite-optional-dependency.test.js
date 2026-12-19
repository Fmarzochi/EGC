'use strict';

// The single install command has to finish on every platform Node runs on.
// The native sqlite3 driver is a prebuilt download that does not exist for
// every platform (Windows on ARM or 32 bit, Linux ARMv7, FreeBSD) and no
// longer builds from source under tar 8, so it is an optional dependency of
// the package and of both MCP servers: npm skips it where it cannot install
// and EGC runs the same SQLite database through the portable sql.js engine,
// which therefore stays a regular dependency.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');
const PACKAGES = ['.', 'mcp/servers/egc-memory', 'mcp/servers/egc-guardian'];

function readJson(relativePath) {
  return JSON.parse(fs.readFileSync(path.join(repoRoot, relativePath), 'utf8'));
}

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

console.log('\n=== Testing the optional native sqlite3 dependency ===\n');
let passed = 0;
let failed = 0;
const tally = (ok) => { if (ok) passed++; else failed++; };

for (const dir of PACKAGES) {
  tally(test(`${dir}: sqlite3 is an optional dependency, never a required one, in the manifest and in the lockfile`, () => {
    const manifest = readJson(path.join(dir, 'package.json'));
    const lock = readJson(path.join(dir, 'package-lock.json'));
    assert.ok(manifest.optionalDependencies && manifest.optionalDependencies.sqlite3, 'sqlite3 under optionalDependencies');
    assert.strictEqual(manifest.dependencies && manifest.dependencies.sqlite3, undefined, 'sqlite3 not under dependencies');
    assert.strictEqual(lock.packages['node_modules/sqlite3'].optional, true, 'the lockfile marks sqlite3 optional');
    assert.strictEqual(lock.packages[''].optionalDependencies.sqlite3, manifest.optionalDependencies.sqlite3, 'the lockfile root agrees with the manifest');
    assert.strictEqual(lock.packages[''].dependencies && lock.packages[''].dependencies.sqlite3, undefined, 'the lockfile root does not require it');
  }));

  // tar 8 (the override that fixed the tar advisories) declares Node 22 or
  // later. npm 10 on Node 20 drops an optional subtree whose engines are not
  // met, and sqlite3 pulls tar in, so without tar as a dependency of its own
  // the optional sqlite3 silently vanished on Node 20. Declared directly, tar
  // is a required node (an engine warning, as before) and sqlite3 stays.
  tally(test(`${dir}: tar is a dependency of its own, so Node 20 keeps the native driver`, () => {
    const manifest = readJson(path.join(dir, 'package.json'));
    const lock = readJson(path.join(dir, 'package-lock.json'));
    assert.ok(manifest.dependencies.tar, 'tar under dependencies');
    const override = manifest.overrides && manifest.overrides.tar;
    assert.ok(override === '$tar' || override === manifest.dependencies.tar, 'the override follows the dependency ($tar) or carries the same range');
    assert.strictEqual(lock.packages[''].dependencies.tar, manifest.dependencies.tar, 'the lockfile root requires tar as the manifest does');
    assert.strictEqual(lock.packages['node_modules/tar'].optional, undefined, 'the lockfile does not mark tar optional');
  }));
}

// Both engines are loaded from the root of the package (scripts/lib/state-store
// resolves them from there, never from a server's own node_modules), so the
// root is where the portable engine has to be a regular dependency, in the
// manifest and in the lockfile.
tally(test('the portable engine ships with the package as a regular dependency, in the manifest and in the lockfile', () => {
  const root = readJson('package.json');
  const lock = readJson('package-lock.json');
  assert.ok(root.dependencies['sql.js'], 'sql.js under dependencies of the root');
  assert.strictEqual(root.optionalDependencies['sql.js'], undefined, 'and not as an optional one');
  assert.strictEqual(lock.packages[''].dependencies['sql.js'], root.dependencies['sql.js'], 'the lockfile root requires it');
  const entry = lock.packages['node_modules/sql.js'];
  assert.ok(entry, 'the lockfile resolves it');
  for (const flag of ['optional', 'dev', 'devOptional']) {
    assert.strictEqual(entry[flag], undefined, `the lockfile does not mark sql.js ${flag}`);
  }
}));

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
