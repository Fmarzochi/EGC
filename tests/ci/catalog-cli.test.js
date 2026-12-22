'use strict';

/**
 * Tests for scripts/ci/catalog.js as the CI and the maintainer run it: as a
 * process against the repository, in its three outputs (text, markdown and
 * the JSON it prints by default), and, through a small runner that calls its
 * main against a scratch root, the two outputs when the documentation
 * counts do not match the catalog and the exit status that follows.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'catalog.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-catalog-cli-'));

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

// The environment of the runs: nothing ambient turns the strict mode on.
function childEnv(env = {}) {
  const base = { ...process.env };
  delete base.EGC_CATALOG_STRICT;
  return { ...base, ...env };
}

function cli(args, env = {}) {
  const result = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: ROOT, env: childEnv(env), encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

// A root whose documentation claims nine of everything over one of each.
function makeMismatchedRoot() {
  const root = path.join(TMP, 'root');
  for (const dir of ['agents', 'commands', path.join('skills', 'one'), 'rules']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  fs.writeFileSync(path.join(root, 'agents', 'one.md'), '# one\n');
  fs.writeFileSync(path.join(root, 'commands', 'one.md'), '# one\n');
  fs.writeFileSync(path.join(root, 'skills', 'one', 'SKILL.md'), '# one\n');
  fs.writeFileSync(path.join(root, 'rules', 'one.md'), '# one\n');
  fs.writeFileSync(path.join(root, 'README.md'), 'Quick start: you get access to 9 agents, 9 skills, and 9 commands, plus 9 rules.\n');
  return root;
}

// main of the script against the scratch root, as a process, so its exit
// status and what it prints are read as the CI would read them.
function mainAgainst(root, outputMode) {
  const runner = path.join(TMP, 'run-main.js');
  fs.writeFileSync(runner, [
    `const { main } = require(${JSON.stringify(SCRIPT)});`,
    `main({ root: ${JSON.stringify(root)}, outputMode: ${JSON.stringify(outputMode)} });`,
    '',
  ].join('\n'));
  const result = spawnSync(process.execPath, [runner], { cwd: ROOT, env: childEnv(), encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

console.log('\n=== Testing catalog.js as a process ===\n');

try {
  test('the text output prints the four counts and says the documentation matches, and exits 0', () => {
    const { code, out, err } = cli(['--text']);
    assert.strictEqual(code, 0, err);
    assert.match(out, /^Catalog counts:\n- agents: \d+\n- commands: \d+\n- skills: \d+\n- rules: \d+\n\nDocumentation counts match the repository catalog\.\n$/);
    assert.strictEqual(err, '');
  });

  test('the markdown output is a table of the four categories with their patterns, and says the documentation matches', () => {
    const { code, out } = cli(['--md']);
    assert.strictEqual(code, 0);
    assert.match(out, /^# EGC Catalog Verification\n\n\| Category \| Count \| Pattern \|\n\| --- \| ---: \| --- \|\n/);
    assert.match(out, /\| Agents \| \d+ \| `agents\/\*\.md` \|\n/);
    assert.match(out, /\| Skills \| \d+ \| `skills\/\*\*\/SKILL\.md` \|\n/);
    assert.match(out, /\| Rules \| \d+ \| `rules\/\*\.md, rules\/\*\/\*\.md` \|\n/);
    assert.match(out, /\nDocumentation counts match the repository catalog\.\n$/);
    assert.ok(!out.includes('## Mismatches'));
  });

  test('without a flag the output is the JSON of the catalog and its checks, every check ok', () => {
    const { code, out } = cli([]);
    assert.strictEqual(code, 0);
    const result = JSON.parse(out);
    assert.deepStrictEqual(Object.keys(result).sort(), ['catalog', 'checks']);
    for (const category of ['agents', 'commands', 'skills', 'rules']) {
      assert.strictEqual(typeof result.catalog[category].count, 'number', `${category} has a count`);
      assert.strictEqual(result.catalog[category].count, result.catalog[category].files.length, `${category} counts its files`);
    }
    assert.ok(result.checks.length > 0);
    assert.ok(result.checks.every(check => check.ok), 'the documentation of the repository matches its catalog');
  });

  test('a documentation that does not match is listed in the text output, on the error stream, and the run exits 1', () => {
    const { code, out, err } = mainAgainst(makeMismatchedRoot(), 'text');
    assert.strictEqual(code, 1);
    assert.match(out, /^Catalog counts:\n- agents: 1\n- commands: 1\n- skills: 1\n- rules: 1\n\n$/);
    assert.match(err, /^Documentation count mismatches found:\n/);
    for (const category of ['agents', 'skills', 'commands', 'rules']) {
      assert.ok(err.includes(`- README.md quick-start summary: ${category} documented = 9, actual 1\n`), `${category} is listed`);
    }
    assert.ok(!out.includes('match the repository catalog'));
  });

  test('the same mismatch in markdown goes under a Mismatches heading, and the run exits 1', () => {
    const { code, out } = mainAgainst(makeMismatchedRoot(), 'md');
    assert.strictEqual(code, 1);
    assert.match(out, /\| Agents \| 1 \| `agents\/\*\.md` \|\n/);
    assert.match(out, /\n## Mismatches\n\n- README\.md quick-start summary: agents documented = 9, actual 1\n/);
    for (const category of ['agents', 'skills', 'commands', 'rules']) {
      assert.ok(out.includes(`- README.md quick-start summary: ${category} documented = 9, actual 1\n`), `${category} is listed`);
    }
    assert.ok(!out.includes('match the repository catalog'));
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
