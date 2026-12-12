'use strict';
/**
 * The git-summary tool of the OpenCode plugin runs git without a shell. A
 * base branch that carries shell punctuation, a command substitution or the
 * shape of an option runs nothing and diffs nothing, the normal base branch
 * still diffs, and a depth that is not a positive integer falls back to the
 * default. The tool is imported from the OpenCode build; the suite skips when
 * that build is absent.
 *
 * Run with: node tests/opencode-git-summary.test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const REPO_ROOT = path.join(__dirname, '..');
const TOOL = path.join(REPO_ROOT, '.opencode', 'dist', 'tools', 'git-summary.js');
if (!fs.existsSync(TOOL)) {
  console.log('[SKIP] OpenCode build not found: run node scripts/build-opencode.js first');
  process.exit(0);
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// A repository with main (one commit) and feature (one more commit), checked
// out on feature, so a diff against main names b.txt and nothing else.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-git-summary-'));
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'checkout', '-q', '-b', 'feature');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
  git(dir, 'add', 'b.txt');
  git(dir, 'commit', '-q', '-m', 'second');
  return dir;
}

async function summary(tool, dir, args) {
  const raw = await tool.execute(args, { directory: dir, worktree: dir });
  return JSON.parse(raw);
}

async function run(name, fn) {
  try {
    await fn();
    console.log(`  PASS ${name}`);
    return 0;
  } catch (error) {
    console.log(`  FAIL ${name}`);
    console.log(`    ${error.message}`);
    return 1;
  }
}

async function main() {
  console.log('\n=== Testing the git-summary tool of the OpenCode plugin ===\n');
  const { default: tool } = await import(pathToFileURL(TOOL).href);
  const dir = makeRepo();
  const marker = path.join(dir, 'pwned');
  let failed = 0;
  try {
    failed += await run('a base branch with shell punctuation runs nothing and diffs nothing', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: `main; touch ${marker} #` });
      assert.strictEqual(fs.existsSync(marker), false, 'the command after the semicolon ran');
      assert.match(result.branchDiff, /unable to diff/, 'the diff is reported as not made');
    });
    failed += await run('a base branch with a command substitution runs nothing', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: `$(touch ${marker})` });
      assert.strictEqual(fs.existsSync(marker), false, 'the substitution ran');
      assert.match(result.branchDiff, /unable to diff/, 'the diff is reported as not made');
    });
    failed += await run('a base branch shaped like an option is not taken as one', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: `--output=${marker}` });
      assert.strictEqual(fs.existsSync(marker), false, 'git wrote where the option pointed');
      assert.match(result.branchDiff, /unable to diff/, 'the diff is reported as not made');
    });
    failed += await run('a base branch that is a branch still diffs', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: 'main' });
      assert.strictEqual(result.branch, 'feature');
      assert.match(result.branchDiff, /b\.txt/, 'the file added on feature is in the diff stat');
      assert.match(result.branchDiff, /1 file changed/, 'one file changed against main');
    });
    failed += await run('a base branch that does not exist is reported, not run', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: 'no-such-branch' });
      assert.match(result.branchDiff, /unable to diff against no-such-branch/);
    });
    failed += await run('a depth that is not a positive integer falls back to the default', async () => {
      const one = await summary(tool, dir, { includeDiff: false, depth: 1 });
      assert.strictEqual(one.log.split('\n').length, 1, 'a depth of one gives one commit');
      for (const depth of [0, -1, 1.5, Number.NaN]) {
        const result = await summary(tool, dir, { includeDiff: false, depth });
        assert.strictEqual(result.log.split('\n').length, 2, `a depth of ${depth} falls back and gives both commits`);
      }
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(`\n${6 - failed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('[FAIL]', error);
  process.exit(1);
});
