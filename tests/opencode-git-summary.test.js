'use strict';
/**
 * The git-summary tool of the OpenCode plugin runs git without a shell. A
 * base branch git does not take as a branch name (shell punctuation with a
 * space, a substitution with a space, the shape of an option, a name git
 * would expand, an empty or an overlong name) skips the diff and is reported
 * as such; a value git does take as a name but that names no revision, with
 * the punctuation of a POSIX shell or of cmd.exe in it, reaches git as one
 * argument, runs nothing else and is reported as not diffed; the normal base
 * branch still diffs, an empty diff is an empty stat, and a depth that is not
 * a positive integer falls back to the default. The tool is imported from the
 * OpenCode build, made here when it is absent or older than the source; the
 * suite skips only when the build cannot be made or loaded on this machine,
 * and fails instead where EGC_OPENCODE_BUILD=required.
 *
 * Run with: node tests/opencode-git-summary.test.js
 */
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

// A developer machine may run git through the Token Crusher shim, which
// folds a long output such as a thousand log lines; the tool and the fixture
// inherit this environment, so they get what git prints.
process.env.EGC_CRUSHER_RAW = '1';

const REPO_ROOT = path.join(__dirname, '..');
const SOURCE = path.join(REPO_ROOT, '.opencode', 'tools', 'git-summary.ts');
const TOOL = path.join(REPO_ROOT, '.opencode', 'dist', 'tools', 'git-summary.js');
const DEFAULT_DEPTH = 5;
const MAX_DEPTH = 1000;
const MAX_BRANCH_NAME_LENGTH = 4096;
const BUILD_REQUIRED = process.env.EGC_OPENCODE_BUILD === 'required';

// A machine without the OpenCode peer skips, unless the build is required.
function skipOrFail(reason) {
  if (BUILD_REQUIRED) {
    console.error(`[FAIL] ${reason} (EGC_OPENCODE_BUILD=required; npm ci in .opencode installs the peer)`);
    process.exit(1);
  }
  console.log(`[SKIP] ${reason}`);
  process.exit(0);
}

// The build is made when the compiled tool is missing or older than its
// source, so the suite never judges a stale artifact.
function ensureBuilt() {
  const stale = !fs.existsSync(TOOL) || fs.statSync(SOURCE).mtimeMs > fs.statSync(TOOL).mtimeMs;
  if (!stale) return;
  const build = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-opencode.js')], { cwd: REPO_ROOT, encoding: 'utf8' });
  const output = `${build.stdout || ''}${build.stderr || ''}`;
  if (/SKIP: build-opencode/.test(output)) skipOrFail('the OpenCode build cannot be made here: the plugin peer is not installed');
  if (build.status !== 0 || !fs.existsSync(TOOL)) {
    console.error(`[FAIL] the OpenCode build failed:\n${output}`);
    process.exit(1);
  }
}

// A build that exists but whose peer is gone (a dist copied without its
// node_modules) cannot be loaded; that is the same skip, not a failure.
async function loadTool() {
  try {
    const mod = await import(pathToFileURL(TOOL).href);
    return mod.default;
  } catch (error) {
    if (error && error.code === 'ERR_MODULE_NOT_FOUND' && /@opencode-ai\/plugin/.test(error.message)) {
      skipOrFail('the OpenCode build cannot be loaded here: the plugin peer is not installed');
    }
    throw error;
  }
}

function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
  return result.stdout.trim();
}

// A repository with main (one commit, a.txt) and feature (five more commits,
// all on b.txt), checked out on feature: a diff against main names b.txt and
// nothing else, and six commits make the default depth of five observable.
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-git-summary-'));
  git(dir, 'init', '-q');
  git(dir, 'symbolic-ref', 'HEAD', 'refs/heads/main');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  git(dir, 'add', 'a.txt');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'checkout', '-q', '-b', 'feature');
  for (let n = 1; n <= 5; n += 1) {
    fs.writeFileSync(path.join(dir, 'b.txt'), `line ${n}\n`);
    git(dir, 'add', 'b.txt');
    git(dir, 'commit', '-q', '-m', `feature ${n}`);
  }
  return dir;
}

async function summary(tool, dir, args) {
  const raw = await tool.execute(args, { directory: dir, worktree: dir });
  return JSON.parse(raw);
}

const cases = [];
function it(name, fn) {
  cases.push({ name, fn });
}

async function main() {
  console.log('\n=== Testing the git-summary tool of the OpenCode plugin ===\n');
  ensureBuilt();
  const tool = await loadTool();
  let dir;
  let failed = 0;
  try {
    dir = makeRepo();
    // The marker a payload would create in the repository, which is the
    // working directory of every git call the tool makes.
    const marker = path.join(dir, 'pwned');
    const refused = base => `unable to diff against ${base}: not a branch name`;
    const clearMarker = () => {
      fs.rmSync(marker, { force: true });
      fs.rmSync(`${marker}...HEAD`, { force: true });
    };

    it('a base branch with shell punctuation and a space skips the diff and runs nothing', async () => {
      clearMarker();
      const base = 'main; touch pwned #';
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: base });
      assert.strictEqual(fs.existsSync(marker), false, 'the command after the semicolon ran');
      assert.strictEqual(result.branchDiff, refused(base));
    });
    it('a base branch with a command substitution and a space skips the diff and runs nothing', async () => {
      clearMarker();
      const base = '$(touch pwned)';
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: base });
      assert.strictEqual(fs.existsSync(marker), false, 'the substitution ran');
      assert.strictEqual(result.branchDiff, refused(base));
    });
    it('a base branch shaped like an option skips the diff and writes nowhere', async () => {
      clearMarker();
      // Relative, so only the leading "-" stands between it and git.
      const base = '--output=pwned';
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: base });
      assert.strictEqual(fs.existsSync(marker), false, 'git wrote where the option pointed');
      assert.strictEqual(fs.existsSync(`${marker}...HEAD`), false, 'git wrote where the option and the range pointed');
      assert.strictEqual(result.branchDiff, refused(base));
    });
    it('a base branch git takes as a name but that is no revision reaches git as one argument and runs nothing else', async () => {
      // No space in either, so git check-ref-format takes them; the first is
      // a substitution for a POSIX shell, the second a chain for cmd.exe
      // that would write the marker through a redirection. Without a shell
      // each is only the characters of a revision git does not know.
      for (const base of ['$(touch${IFS}pwned)', 'a&cd.>pwned&b']) {
        clearMarker();
        const result = await summary(tool, dir, { includeDiff: true, baseBranch: base });
        assert.strictEqual(fs.existsSync(marker), false, `the payload ran for ${base}`);
        assert.strictEqual(result.branchDiff, `unable to diff against ${base}`);
      }
    });
    it('a base branch that git would expand to another name is refused', async () => {
      // The previous checkout of the fixture is main, so git check-ref-format
      // takes @{-1} and prints main: not the name given, so no diff runs.
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: '@{-1}' });
      assert.strictEqual(result.branchDiff, refused('@{-1}'));
    });
    it('an empty base branch and one longer than an argument should be are refused before git sees them', async () => {
      const empty = await summary(tool, dir, { includeDiff: true, baseBranch: '' });
      assert.strictEqual(empty.branchDiff, refused(''));
      const overlong = 'a'.repeat(MAX_BRANCH_NAME_LENGTH + 1);
      const refusedLong = await summary(tool, dir, { includeDiff: true, baseBranch: overlong });
      assert.strictEqual(refusedLong.branchDiff, refused(overlong));
      const longest = 'a'.repeat(MAX_BRANCH_NAME_LENGTH);
      const taken = await summary(tool, dir, { includeDiff: true, baseBranch: longest });
      assert.strictEqual(taken.branchDiff, `unable to diff against ${longest}`, 'a name at the limit reaches git, which knows no such revision');
    });
    it('a base branch that is a branch still diffs', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: 'main' });
      assert.strictEqual(result.branch, 'feature');
      assert.match(result.branchDiff, /b\.txt/, 'the file changed on feature is in the diff stat');
      assert.match(result.branchDiff, /1 file changed/, 'one file changed against main');
    });
    it('a base branch with nothing to diff gives an empty stat, not a failure', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: 'feature' });
      assert.strictEqual(result.branchDiff, '');
    });
    it('a base branch that names no revision fails the diff cleanly', async () => {
      const result = await summary(tool, dir, { includeDiff: true, baseBranch: 'no-such-branch' });
      assert.strictEqual(result.branchDiff, 'unable to diff against no-such-branch');
    });
    it('a depth that is a positive integer is honoured, capped, and any other depth falls back to the default', async () => {
      const one = await summary(tool, dir, { includeDiff: false, depth: 1 });
      assert.strictEqual(one.log.split('\n').length, 1, 'a depth of one gives one commit');
      const six = await summary(tool, dir, { includeDiff: false, depth: 6 });
      assert.strictEqual(six.log.split('\n').length, 6, 'a depth of six gives all six commits');
      for (const depth of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, undefined]) {
        const result = await summary(tool, dir, { includeDiff: false, depth });
        assert.strictEqual(result.log.split('\n').length, DEFAULT_DEPTH, `a depth of ${depth} falls back to ${DEFAULT_DEPTH} commits`);
      }
      // A thousand more commits in one fast-import, so a depth above the cap
      // can be told from the cap itself. This case runs last.
      const head = git(dir, 'rev-parse', 'HEAD');
      const stream = [];
      for (let n = 1; n <= MAX_DEPTH; n += 1) {
        const message = `extra ${n}\n`;
        const parent = n === 1 ? head : ':' + (n - 1);
        stream.push(
          'commit refs/heads/feature\n',
          `mark :${n}\n`,
          'committer test <test@example.com> 1700000000 +0000\n',
          `data ${Buffer.byteLength(message)}\n${message}`,
          `from ${parent}\n\n`,
        );
      }
      const imported = spawnSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream.join(''), encoding: 'utf8' });
      assert.strictEqual(imported.status, 0, `git fast-import failed: ${imported.stderr}`);
      assert.strictEqual(git(dir, 'rev-list', '--count', 'HEAD'), String(MAX_DEPTH + 6), 'the fast-import added a thousand commits to the checked out branch');
      const capped = await summary(tool, dir, { includeDiff: false, depth: MAX_DEPTH + 4000 });
      const lines = capped.log.split('\n');
      assert.strictEqual(lines.length, MAX_DEPTH, `a depth above the cap gives ${MAX_DEPTH} commits, got ${lines.length}: ${lines[0]}`);
    });

    for (const { name, fn } of cases) {
      try {
        await fn();
        console.log(`  PASS ${name}`);
      } catch (error) {
        failed += 1;
        console.log(`  FAIL ${name}`);
        console.log(`    ${error.message}`);
      }
    }
  } finally {
    if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  console.log(`\n${cases.length - failed} passed, ${failed} failed\n`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error('[FAIL]', error);
  process.exit(1);
});
