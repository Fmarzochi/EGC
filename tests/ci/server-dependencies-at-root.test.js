'use strict';

// The package ships the builds of the two MCP servers without their own
// node_modules, so at runtime every module a build requires resolves from the
// node_modules of the package root, which npm fills from the root manifest
// alone. A dependency a server declares and the root does not is present in
// the repository (each server installs its own) and absent from an npm
// install until `egc install` builds the servers on the machine, which the
// next `npm install -g` takes away again: the mesh of 1.1.25 died that way on
// `Cannot find module 'bonjour-service'` at `egc mesh serve`, `egc mesh find`,
// `egc team invite` and `egc team join`, while every suite passed from the
// checkout. Each dependency of a server has to be in the root manifest with
// the same range (one version is installed for both, so the ranges have to
// agree), required or optional as the server has it, and resolved in the root
// lockfile as a plain install of the package brings it; and each server has
// to declare the Node floor of the package, since one install serves both.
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
const rootRequired = root.dependencies || {};
const rootOptional = root.optionalDependencies || {};
const lockPackages = rootLock.packages || {};
const lockRoot = lockPackages[''] || {};
const has = (object, name) => Object.prototype.hasOwnProperty.call(object, name);

tally(test('the root lockfile records the dependencies of the root manifest as they are', () => {
  assert.deepStrictEqual(lockRoot.dependencies || {}, rootRequired, 'the dependencies of the lockfile root follow the manifest');
  assert.deepStrictEqual(lockRoot.optionalDependencies || {}, rootOptional, 'the optional dependencies of the lockfile root follow the manifest');
}));

for (const dir of SERVERS) {
  const server = readJson(path.join(dir, 'package.json'));
  const required = server.dependencies || {};
  const optional = server.optionalDependencies || {};

  tally(test(`${dir}: every dependency of the server is declared at the root with the same range, required or optional as the server has it`, () => {
    const wrong = [];
    for (const [name, range] of Object.entries(required)) {
      if (!has(rootRequired, name)) wrong.push(`${name} is required by the server and not required at the root`);
      else if (rootRequired[name] !== range) wrong.push(`${name}: the server requires ${range}, the root ${rootRequired[name]}`);
      if (has(rootOptional, name)) wrong.push(`${name} is required by the server and optional at the root, which npm takes as optional`);
    }
    for (const [name, range] of Object.entries(optional)) {
      if (!has(rootOptional, name)) wrong.push(`${name} is optional in the server and not optional at the root`);
      else if (rootOptional[name] !== range) wrong.push(`${name}: the server has optional ${range}, the root ${rootOptional[name]}`);
      if (has(rootRequired, name)) wrong.push(`${name} is optional in the server and required at the root, so the root cannot do without what the server can`);
    }
    assert.deepStrictEqual(wrong, [], wrong.join('; '));
  }));

  tally(test(`${dir}: every dependency of the server is resolved in the root lockfile as a plain install of the package brings it`, () => {
    const wrong = [];
    for (const name of Object.keys(required)) {
      const entry = lockPackages[`node_modules/${name}`];
      if (!entry || !entry.version) wrong.push(`${name} is not resolved at node_modules/${name} in the root lockfile`);
      else if (entry.dev || entry.optional || entry.devOptional) wrong.push(`${name} is resolved as dev or optional in the root lockfile, so a plain install may leave it out`);
    }
    for (const name of Object.keys(optional)) {
      const entry = lockPackages[`node_modules/${name}`];
      if (!entry || !entry.version) wrong.push(`${name} is not resolved at node_modules/${name} in the root lockfile`);
      else if (entry.dev || entry.devOptional) wrong.push(`${name} is resolved through the dev dependencies in the root lockfile, so a plain install may leave it out`);
    }
    assert.deepStrictEqual(wrong, [], wrong.join('; '));
  }));

  tally(test(`${dir}: the server declares the Node floor of the root, since one install serves both`, () => {
    assert.strictEqual(server.engines && server.engines.node, root.engines.node, `the server says ${server.engines && server.engines.node}, the root ${root.engines.node}`);
  }));
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
