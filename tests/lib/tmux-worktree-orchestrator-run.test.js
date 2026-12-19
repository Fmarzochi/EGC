'use strict';

/**
 * Tests for the part of scripts/lib/tmux-worktree-orchestrator.js that runs
 * commands: executePlan against a real git repository, with a tmux that is
 * a shell script on the PATH, which logs what it was asked and answers as
 * tmux would. The worktrees and branches are made and removed by the real
 * git; the existing session, the pane id and a split that fails are what
 * the stand-in says. The suite runs where a shell script can stand in for
 * tmux, which is not Windows.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const {
  buildOrchestrationPlan,
  executePlan,
  rollbackCreatedResources,
} = require('../../scripts/lib/tmux-worktree-orchestrator');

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

console.log('\n=== Testing the tmux worktree orchestrator against git and a stand-in tmux ===\n');

if (process.platform === 'win32') {
  console.log('  - skipped on Windows: the stand-in tmux is a shell script');
  console.log('\nResults: Passed: 0, Failed: 0, Skipped: 1');
  process.exit(0);
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-orchestrator-run-'));
const REPO = path.join(ROOT, 'repo');
const BIN = path.join(ROOT, 'bin');
const TMUX_LOG = path.join(ROOT, 'tmux.log');
const SESSION_EXISTS = path.join(ROOT, 'session-exists');
const SPLIT_FAILS = path.join(ROOT, 'split-fails');
const PANE_SILENT = path.join(ROOT, 'pane-silent');
const PANE_COUNT = path.join(ROOT, 'pane-count');
const originalPath = process.env.PATH;

// The git of this machine by its full path: the fixed places first (a shim
// of a version manager on the PATH would need the rest of the PATH, which
// the last case takes away), then the first executable named git in the
// directories of the PATH. The suite names what it starts; the module under
// test finds its own git and the stand-in tmux on the PATH.
function findGit() {
  const fixed = ['/usr/bin/git', '/usr/local/bin/git', '/opt/homebrew/bin/git'];
  const onPath = (originalPath || '').split(path.delimiter).filter(Boolean).map(dir => path.resolve(dir, 'git'));
  for (const candidate of [...fixed, ...onPath]) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // not here
    }
  }
  throw new Error('git was not found');
}
let GIT;

function git(...args) {
  return execFileSync(GIT, args, { cwd: REPO, encoding: 'utf8' }).trim();
}

// The stand-in tmux: every call lands in the log as one line; has-session
// answers by a marker file that kill-session removes, as tmux forgets a
// session it killed; split-window prints a new pane id each time (%1, %2,
// ...) unless a marker keeps it silent or another makes it fail; -V prints
// a version.
function installFakeTmux() {
  fs.mkdirSync(BIN, { recursive: true });
  const script = [
    '#!/bin/sh',
    `printf '%s\\n' "$*" >> "${TMUX_LOG}"`,
    'case "$1" in',
    '  -V) echo "tmux 3.4"; exit 0 ;;',
    `  has-session) [ -e "${SESSION_EXISTS}" ] && exit 0 || exit 1 ;;`,
    `  kill-session) rm -f "${SESSION_EXISTS}"; exit 0 ;;`,
    `  split-window) if [ -e "${SPLIT_FAILS}" ]; then echo "split refused" >&2; exit 1; fi; n=$(cat "${PANE_COUNT}" 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > "${PANE_COUNT}"; [ -e "${PANE_SILENT}" ] || echo "%$n"; exit 0 ;;`,
    '  *) exit 0 ;;',
    'esac',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(BIN, 'tmux'), script);
  fs.chmodSync(path.join(BIN, 'tmux'), 0o700);
}

function tmuxCalls() {
  return fs.existsSync(TMUX_LOG) ? fs.readFileSync(TMUX_LOG, 'utf8').trim().split('\n').filter(Boolean) : [];
}

function resetTmuxLog() {
  fs.rmSync(TMUX_LOG, { force: true });
  fs.rmSync(PANE_COUNT, { force: true });
}

// The calls of one worker, in the order tmux received them: its split, the
// layout after it, the title of its pane and the launch in that pane.
function workerSequence(calls, worker, paneId) {
  const indexes = [
    calls.findIndex(call => call === `split-window -d -P -F #{pane_id} -t run-proof -c ${worker.worktreePath}`),
    calls.findIndex((call, index) => call === 'select-layout -t run-proof tiled' && index > calls.findIndex(entry => entry.endsWith(`-c ${worker.worktreePath}`))),
    calls.findIndex(call => call === `select-pane -t ${paneId} -T ${worker.workerSlug}`),
    calls.findIndex(call => call.startsWith(`send-keys -t ${paneId} cd `) && call.includes(worker.launchCommand)),
  ];
  assert.ok(indexes.every(index => index >= 0), `every call of ${worker.workerSlug} is there: ${indexes.join(', ')}`);
  return indexes;
}

function planFor(overrides = {}) {
  return buildOrchestrationPlan({
    repoRoot: REPO,
    sessionName: 'Run Proof',
    worktreeRoot: path.join(ROOT, 'worktrees'),
    coordinationRoot: path.join(ROOT, 'coordination'),
    seedPaths: ['notes/seed.md'],
    launcherCommand: 'echo {{worker_slug}} > {{status_file}}',
    workers: [
      { name: 'Docs', task: 'Write the docs' },
      { name: 'Code', task: 'Write the code', launcherCommand: 'printf code' },
    ],
    ...overrides,
  });
}

function worktreePaths() {
  return git('worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).map(line => line.slice('worktree '.length));
}

try {
  GIT = findGit();
  fs.mkdirSync(path.join(REPO, 'notes'), { recursive: true });
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'Test');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(REPO, 'README.md'), 'repo\n');
  fs.writeFileSync(path.join(REPO, 'notes', 'seed.md'), 'committed seed\n');
  git('add', '.');
  git('commit', '-q', '-m', 'seed');
  fs.writeFileSync(path.join(REPO, 'notes', 'seed.md'), 'local seed, not committed\n');
  installFakeTmux();
  process.env.PATH = `${BIN}${path.delimiter}${originalPath}`;

  test('executePlan makes a worktree and a branch per worker with git, writes the coordination files, overlays the seed and drives tmux in order', () => {
    const plan = planFor();
    const result = executePlan(plan);
    assert.deepStrictEqual(result, { coordinationDir: plan.coordinationDir, sessionName: 'run-proof', workerCount: 2 });
    const listed = worktreePaths();
    for (const worker of plan.workerPlans) {
      assert.ok(listed.some(listedPath => fs.realpathSync(listedPath) === fs.realpathSync(worker.worktreePath)), `the worktree of ${worker.workerSlug} is listed: ${listed.join(', ')}`);
      assert.strictEqual(git('show-ref', '--verify', '--quiet', `refs/heads/${worker.branchName}`), '', `the branch of ${worker.workerSlug} exists`);
      assert.strictEqual(fs.readFileSync(path.join(worker.worktreePath, 'notes', 'seed.md'), 'utf8'), 'local seed, not committed\n', 'the seed path carries the local copy into the worktree');
      assert.ok(fs.existsSync(worker.taskFilePath), 'the task file is written');
    }
    const calls = tmuxCalls();
    assert.strictEqual(calls[0], '-V');
    assert.strictEqual(calls[1], 'has-session -t run-proof');
    assert.match(calls[2], /^new-session -d -s run-proof -n orchestrator -c /);
    assert.match(calls[3], /^send-keys -t run-proof /);
    assert.strictEqual(calls.filter(call => call.startsWith('split-window -d -P -F #{pane_id} -t run-proof -c ')).length, 2);
    assert.strictEqual(calls.filter(call => call === 'select-layout -t run-proof tiled').length, 2);
    // Each worker gets the pane its own split answered (%1, then %2), and
    // its four calls come in order, the second worker after the first.
    const [docs, code] = plan.workerPlans;
    const docsCalls = workerSequence(calls, docs, '%1');
    const codeCalls = workerSequence(calls, code, '%2');
    assert.deepStrictEqual([...docsCalls].sort((a, b) => a - b), docsCalls, 'the split, the layout, the title and the launch of docs come in that order');
    assert.deepStrictEqual([...codeCalls].sort((a, b) => a - b), codeCalls, 'the split, the layout, the title and the launch of code come in that order');
    assert.ok(docsCalls[3] < codeCalls[0], 'the second worker starts after the first is launched');
    assert.ok(!calls.some(call => call.startsWith('select-pane -t %1 -T code') || call.startsWith('select-pane -t %2 -T docs')), 'no pane is titled for the other worker');
  });

  test('a session that already exists stops the plan before anything is made, unless the plan replaces what exists', () => {
    resetTmuxLog();
    fs.writeFileSync(SESSION_EXISTS, '');
    try {
      const before = worktreePaths().length;
      assert.throws(() => executePlan(planFor({ sessionName: 'Other Proof' })), /tmux session already exists: other-proof/);
      assert.strictEqual(worktreePaths().length, before, 'no worktree was added');
      assert.ok(!tmuxCalls().some(call => call.startsWith('new-session')), 'no session was created');
    } finally {
      fs.rmSync(SESSION_EXISTS, { force: true });
    }
  });

  test('replaceExisting kills the session and removes the worktrees and branches of the plan before making them again', () => {
    resetTmuxLog();
    fs.writeFileSync(SESSION_EXISTS, '');
    const plan = planFor({ replaceExisting: true });
    // A file of this run in each worktree: gone when the worktree was made
    // again from the branch point.
    for (const worker of plan.workerPlans) fs.writeFileSync(path.join(worker.worktreePath, 'of-the-first-run.txt'), 'first run\n');
    const result = executePlan(plan);
    assert.strictEqual(result.workerCount, 2);
    const calls = tmuxCalls();
    assert.strictEqual(calls[1], 'has-session -t run-proof');
    assert.strictEqual(calls[2], 'kill-session -t run-proof', 'the session is killed right after it is found, before the session is made again');
    assert.strictEqual(fs.existsSync(SESSION_EXISTS), false, 'the stand-in forgot the session it killed, as tmux does');
    assert.strictEqual(calls.filter(call => call.startsWith('new-session')).length, 1, 'the session is made again once');
    for (const worker of plan.workerPlans) {
      assert.strictEqual(fs.existsSync(path.join(worker.worktreePath, 'of-the-first-run.txt')), false, `the worktree of ${worker.workerSlug} was made again`);
      assert.ok(fs.existsSync(path.join(worker.worktreePath, 'README.md')), `the worktree of ${worker.workerSlug} stands`);
      assert.strictEqual(git('show-ref', '--verify', '--quiet', `refs/heads/${worker.branchName}`), '', `the branch of ${worker.workerSlug} exists again`);
    }
    assert.strictEqual(worktreePaths().length, 3, 'the repository and the two worktrees, nothing left over');
  });

  test('a tmux command that fails rolls back what the run made with the real git, and the error names the command', () => {
    resetTmuxLog();
    const plan = planFor({ sessionName: 'Rolled Back' });
    fs.writeFileSync(SPLIT_FAILS, '');
    try {
      assert.throws(() => executePlan(plan), /tmux split-window .* failed: split refused/);
    } finally {
      fs.rmSync(SPLIT_FAILS, { force: true });
    }
    for (const worker of plan.workerPlans) {
      assert.strictEqual(fs.existsSync(worker.worktreePath), false, `the worktree of ${worker.workerSlug} is gone`);
      assert.strictEqual(spawnSync(GIT, ['show-ref', '--verify', '--quiet', `refs/heads/${worker.branchName}`], { cwd: REPO }).status, 1, `the branch of ${worker.workerSlug} is gone`);
    }
    assert.strictEqual(fs.existsSync(plan.coordinationDir), false, 'the coordination directory the run made is gone');
    assert.ok(tmuxCalls().includes('kill-session -t rolled-back'), 'the session the run made is killed');
    assert.strictEqual(worktreePaths().length, 3, 'the worktrees of the other plan stay');
  });

  test('a split that answers no pane id stops the run, and a rollback that fails is added to the error', () => {
    resetTmuxLog();
    fs.writeFileSync(PANE_SILENT, '');
    try {
      assert.throws(() => executePlan(planFor({ sessionName: 'Silent Pane' })), /tmux split-window did not return a pane id for Docs/);
    } finally {
      fs.rmSync(PANE_SILENT, { force: true });
    }
    assert.strictEqual(worktreePaths().length, 3, 'the worktrees of the silent run are rolled back');
    // The real commands, except the removal of a worktree, which is refused:
    // the run fails at the split and the rollback cannot finish.
    const realRun = (program, args, options = {}) => {
      const result = spawnSync(program, args, { cwd: options.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      if (result.status !== 0) throw new Error(`${program} ${args.join(' ')} failed`);
      return result;
    };
    const refusingRemoval = (program, args, options) => {
      if (program === 'git' && args[0] === 'worktree' && args[1] === 'remove') throw new Error('removal refused');
      return realRun(program, args, options);
    };
    fs.writeFileSync(SPLIT_FAILS, '');
    const plan = planFor({ sessionName: 'Half Cleaned' });
    try {
      assert.throws(() => executePlan(plan, { runCommand: refusingRemoval }), /tmux split-window .* failed; cleanup failed: rollback failed: removal refused/);
    } finally {
      fs.rmSync(SPLIT_FAILS, { force: true });
      for (const worker of plan.workerPlans) {
        if (fs.existsSync(worker.worktreePath)) execFileSync(GIT, ['worktree', 'remove', '--force', worker.worktreePath], { cwd: REPO, encoding: 'utf8' });
      }
      execFileSync(GIT, ['worktree', 'prune'], { cwd: REPO, encoding: 'utf8' });
      for (const worker of plan.workerPlans) {
        if (spawnSync(GIT, ['show-ref', '--verify', '--quiet', `refs/heads/${worker.branchName}`], { cwd: REPO }).status === 0) {
          execFileSync(GIT, ['branch', '-D', worker.branchName], { cwd: REPO, encoding: 'utf8' });
        }
      }
    }
  });

  test('replaceExisting removes a directory left at the path of a worktree that git no longer lists', () => {
    resetTmuxLog();
    const plan = planFor({ sessionName: 'Stray Dir', replaceExisting: true });
    const [first] = plan.workerPlans;
    fs.mkdirSync(first.worktreePath, { recursive: true });
    fs.writeFileSync(path.join(first.worktreePath, 'left.txt'), 'left behind\n');
    try {
      const result = executePlan(plan);
      assert.strictEqual(result.workerCount, 2);
      assert.strictEqual(fs.existsSync(path.join(first.worktreePath, 'left.txt')), false, 'the stray directory was removed before the worktree was made there');
      assert.ok(fs.existsSync(path.join(first.worktreePath, 'README.md')), 'the worktree stands at the path now');
    } finally {
      for (const worker of plan.workerPlans) {
        if (fs.existsSync(worker.worktreePath)) execFileSync(GIT, ['worktree', 'remove', '--force', worker.worktreePath], { cwd: REPO, encoding: 'utf8' });
        if (spawnSync(GIT, ['show-ref', '--verify', '--quiet', `refs/heads/${worker.branchName}`], { cwd: REPO }).status === 0) {
          execFileSync(GIT, ['branch', '-D', worker.branchName], { cwd: REPO, encoding: 'utf8' });
        }
      }
    }
  });

  test('rollbackCreatedResources with nothing of its own made removes nothing and keeps the coordination directory it did not make', () => {
    const plan = planFor();
    rollbackCreatedResources(plan, { workerPlans: [], sessionCreated: false, removeCoordinationDir: false });
    assert.strictEqual(worktreePaths().length, 3);
    assert.ok(fs.existsSync(plan.coordinationDir));
  });

  test('rollbackCreatedResources removes a worktree directory git does not list and reports a command that fails', () => {
    const plan = planFor({ sessionName: 'Stray' });
    const [stray] = plan.workerPlans;
    fs.mkdirSync(stray.worktreePath, { recursive: true });
    fs.writeFileSync(path.join(stray.worktreePath, 'left.txt'), 'left behind\n');
    rollbackCreatedResources(plan, { workerPlans: [stray], sessionCreated: false, removeCoordinationDir: false });
    assert.strictEqual(fs.existsSync(stray.worktreePath), false, 'a directory git does not list is removed as a file tree');
    const refusing = (program, args) => { throw new Error(`${program} ${args[0]} refused`); };
    assert.throws(
      () => rollbackCreatedResources(plan, { workerPlans: [stray], sessionCreated: true, removeCoordinationDir: false }, { runCommand: refusing, branchExists: () => true, listWorktrees: () => [] }),
      /rollback failed: tmux kill-session refused; git worktree refused; git branch refused/,
    );
  });

  test('a repository root that is not a repository and a tmux that is not on the PATH are reported as the commands that failed', () => {
    const outside = fs.mkdtempSync(path.join(ROOT, 'outside-'));
    assert.throws(() => executePlan(planFor({ repoRoot: outside, sessionName: 'Outside' })), /git rev-parse --is-inside-work-tree failed/);
    // A PATH with git alone: a directory that holds only a link to git, so
    // tmux is not there whatever the machine has installed.
    const gitOnly = path.join(ROOT, 'git-only');
    fs.mkdirSync(gitOnly, { recursive: true });
    fs.symlinkSync(GIT, path.join(gitOnly, 'git'));
    process.env.PATH = gitOnly;
    try {
      assert.throws(() => executePlan(planFor({ sessionName: 'No Tmux' })), /spawnSync tmux ENOENT/, 'the program that is not there is named by the spawn error itself');
    } finally {
      process.env.PATH = `${BIN}${path.delimiter}${originalPath}`;
    }
  });
} finally {
  process.env.PATH = originalPath;
  try {
    for (const listedPath of worktreePaths().slice(1)) execFileSync(GIT, ['worktree', 'remove', '--force', listedPath], { cwd: REPO, encoding: 'utf8' });
  } catch {
    // the repository may be gone with the root below
  }
  fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
