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
}

tally(test('the portable engine ships with the package as a regular dependency', () => {
  const root = readJson('package.json');
  assert.ok(root.dependencies['sql.js'], 'sql.js under dependencies of the root');
  assert.strictEqual(root.optionalDependencies['sql.js'], undefined, 'and not as an optional one');
}));

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
