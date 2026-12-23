'use strict';

// The root manifest and the two server manifests have to carry the same
// range of every dependency the servers declare
// (tests/ci/server-dependencies-at-root.test.js). Dependabot updates the
// three from one entry grouped by dependency name, but with the default
// versioning strategy it raised the range in the servers (an unpublished
// package counts as an application) and left the range of the root as it was
// (a published package counts as a library whose range already allowed the
// new version), so #2302 and #2306 arrived with the servers on ^1.32.3 and
// ^8.1.10 and the root on ^1.32.2 and ^8.0.2 and failed that test on every
// lane. The entry has to raise the range in every manifest it covers.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const repoRoot = path.join(__dirname, '..', '..');
const SHARED_DIRECTORIES = ['/', '/mcp/servers/egc-guardian', '/mcp/servers/egc-memory'];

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

console.log('\n=== Testing the Dependabot entry that moves the root and the servers together ===\n');
let passed = 0;
let failed = 0;
const tally = (ok) => { if (ok) passed++; else failed++; };

const config = yaml.load(fs.readFileSync(path.join(repoRoot, '.github', 'dependabot.yml'), 'utf8'));
const updates = Array.isArray(config.updates) ? config.updates : [];
const npmEntries = updates.filter((entry) => entry['package-ecosystem'] === 'npm');
const directoriesOf = (entry) => (Array.isArray(entry.directories) ? entry.directories : [entry.directory]).filter(Boolean);
const shared = npmEntries.find((entry) => SHARED_DIRECTORIES.every((dir) => directoriesOf(entry).includes(dir)));

tally(test('one npm entry covers the root and the two servers, and no other npm entry covers any of them', () => {
  assert.ok(shared, 'no npm entry lists the root and the two servers together');
  assert.deepStrictEqual([...directoriesOf(shared)].sort(), [...SHARED_DIRECTORIES].sort(), 'the shared entry covers the three directories and no other');
  const elsewhere = npmEntries
    .filter((entry) => entry !== shared)
    .flatMap((entry) => directoriesOf(entry).filter((dir) => SHARED_DIRECTORIES.includes(dir)));
  assert.deepStrictEqual(elsewhere, [], `another npm entry covers ${elsewhere.join(', ')}`);
}));

tally(test('the shared entry raises the range in every manifest, so the root moves with the servers', () => {
  assert.ok(shared, 'no shared entry');
  assert.strictEqual(shared['versioning-strategy'], 'increase', `versioning-strategy is ${shared['versioning-strategy']}`);
}));

tally(test('the shared entry groups its minor and patch updates by dependency name, so one dependency arrives as one pull request', () => {
  assert.ok(shared, 'no shared entry');
  const groups = Object.values(shared.groups || {});
  const coversMinorAndPatch = (group) => Array.isArray(group['update-types']) && ['minor', 'patch'].every((type) => group['update-types'].includes(type));
  const minorAndPatch = groups.filter(coversMinorAndPatch);
  assert.ok(minorAndPatch.length > 0, 'no group of the shared entry covers the minor and patch updates');
  for (const group of minorAndPatch) {
    assert.strictEqual(group['group-by'], 'dependency-name', `a group of the shared entry over minor and patch updates is grouped by ${group['group-by']}`);
  }
}));

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}\n`);
process.exit(failed > 0 ? 1 : 0);
