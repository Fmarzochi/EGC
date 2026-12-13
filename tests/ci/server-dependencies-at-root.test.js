'use strict';

// The package ships the builds of the two MCP servers without their own
// node_modules, so at runtime every module a build requires resolves from the
// node_modules of the package root, which npm fills from the root manifest
// alone. A dependency a server declares and the root does not is present in
// the repository (each server installs its own) and absent from every npm
// install: the mesh of 1.1.25 died that way on `Cannot find module
// 'bonjour-service'` at `egc mesh serve`, `egc mesh find`, `egc team invite`
// and `egc team join`, while every suite passed from the checkout. Each
// dependency of a server has to be in the root manifest, required or optional
// as the server has it, and resolved in the root lockfile.
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const repoRoot = path.join(__dirname, '..', '..');
const SERVERS = ['mcp/servers/egc-memory', 'mcp/servers/egc-guardian'];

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

console.log('\n=== Testing that the root package declares every dependency of the servers it ships ===\n');
let passed = 0;
let failed = 0;
const tally = (ok) => { if (ok) passed++; else failed++; };

const root = readJson('package.json');
const rootLock = readJson('package-lock.json');
const rootRequired = Object.keys(root.dependencies || {});
const rootOptional = Object.keys(root.optionalDependencies || {});

for (const dir of SERVERS) {
  const server = readJson(path.join(dir, 'package.json'));
  const required = Object.keys(server.dependencies || {});
  const optional = Object.keys(server.optionalDependencies || {});
  tally(test(`${dir}: every dependency of the server is declared at the root, required or optional as the server has it`, () => {
    const wrong = [
      ...required.filter(name => !rootRequired.includes(name)).map(name => `${name} is required by the server and not required at the root`),
      ...optional.filter(name => !rootOptional.includes(name)).map(name => `${name} is optional in the server and not optional at the root`),
    ];
    assert.deepStrictEqual(wrong, [], wrong.join('; '));
  }));
  tally(test(`${dir}: every dependency of the server is resolved in the root lockfile, so an install ships it`, () => {
    const unresolved = [...required, ...optional].filter(name => !rootLock.packages[`node_modules/${name}`]);
    assert.deepStrictEqual(unresolved, [], `not in the root lockfile: ${unresolved.join(', ')}`);
  }));
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
