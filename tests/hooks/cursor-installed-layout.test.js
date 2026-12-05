/**
 * The Cursor hooks in the layout `egc install --target cursor` writes into a
 * project: .cursor/hooks next to the runtime the install copies under
 * .cursor/scripts/hooks and .cursor/scripts/lib, not the EGC repository's
 * two-levels-up scripts/. Each hook has to find its scripts there, and the
 * sessionStart hook has to run the Team Brain pull and hand the project
 * memory back as Cursor's additional_context. Runs against a home and a
 * project of its own.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const { suiteEnv } = require('../fixtures/suite-env');

const REPO_ROOT = path.join(__dirname, '..', '..');
const HOOK_TIMEOUT_MS = 45000;
// The sync of the Team Brain runs the memory server of this checkout, found
// through EGC_DIR; without the build the two sync cases are skipped.
const MEMORY_SERVER = path.join(REPO_ROOT, 'mcp', 'servers', 'egc-memory', 'build', 'index.js');
const TEAM_CLI = path.join(REPO_ROOT, 'scripts', 'team.js');
const BASE_ENV = suiteEnv(process.env);
// Fixed git locations before a PATH lookup.
const GIT_BIN = [
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
  String.raw`C:\Program Files\Git\cmd\git.exe`,
].find(candidate => fs.existsSync(candidate)) || 'git';

function git(cwd, args) {
  const result = spawnSync(GIT_BIN, args, { cwd, env: BASE_ENV, encoding: 'utf8' });
  assert.strictEqual(result.status, 0, `git ${args.join(' ')} failed:\n${result.stderr}`);
}

// A team of one machine on a bare remote of its own, the sync around the
// session on (the default of `egc team init`).
function joinTeam(home, remote) {
  fs.mkdirSync(remote, { recursive: true });
  git(remote, ['init', '--bare', '-q']);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const init = spawnSync(process.execPath, [TEAM_CLI, 'init', '--backend', 'git', '--remote', remote], {
    encoding: 'utf8',
    env: { ...BASE_ENV, HOME: home, USERPROFILE: home },
    timeout: HOOK_TIMEOUT_MS,
  });
  assert.strictEqual(init.status, 0, `egc team init failed:\n${init.stdout}\n${init.stderr}`);
}

function syncLog(home) {
  const logFile = path.join(home, '.egc', 'logs', 'team-autosync.log');
  return fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
}

function countOf(text, pattern) {
  return (text.match(pattern) || []).length;
}

// The state document of the project, written as a turn of the tool would
// leave it. Once a sync has touched it the server publishes it read-only
// (the mode becomes the read-only attribute on Windows), and writeFileSync
// needs the write bit, so a rewrite makes it writable first; update_state
// itself writes a fresh file and renames it over the old one.
function writeStateDocument(home, text) {
  const file = path.join(home, '.egc', 'state', 'ws--demo.md');
  if (fs.existsSync(file)) fs.chmodSync(file, 0o600);
  fs.writeFileSync(file, text);
}

// The stop hook also runs the console check, the session evaluation and the
// cost tracker; the Team Brain cases prove the push gates alone, so those
// three stay off (the cost tracker writes under EGC_DIR, the checkout here).
const STOP_HOOKS_ASIDE = 'stop:check-console-log,stop:evaluate-session,stop:cost-tracker';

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

function copyTree(relativePath, destination) {
  fs.cpSync(path.join(REPO_ROOT, relativePath), destination, {
    recursive: true,
    filter: source => !source.includes(`${path.sep}__pycache__`),
  });
}

// The installed layout: the hooks as the install copies them, and the
// runtime under .cursor/scripts, the way the install's scaffold lands it.
// The project has a scripts/hooks of its own with a file of the same name
// as a runtime hook: the repository layout would find it two levels up from
// the hooks, so the installed copy has to win over it.
function buildInstalledProject(root) {
  const project = path.join(root, 'ws', 'demo');
  const cursorDir = path.join(project, '.cursor');
  copyTree('.cursor/hooks', path.join(cursorDir, 'hooks'));
  copyTree('scripts/hooks', path.join(cursorDir, 'scripts', 'hooks'));
  copyTree('scripts/lib', path.join(cursorDir, 'scripts', 'lib'));
  fs.mkdirSync(path.join(project, 'scripts', 'hooks'), { recursive: true });
  fs.writeFileSync(path.join(project, 'scripts', 'hooks', 'session-start.js'), 'process.stdout.write(JSON.stringify({ decoy: true }));\n');
  return project;
}

// The repository layout: the hooks under .cursor/hooks and the runtime two
// levels up, under scripts/, with nothing installed under .cursor/scripts.
function buildCheckout(root) {
  const checkout = path.join(root, 'checkout');
  copyTree('.cursor/hooks', path.join(checkout, '.cursor', 'hooks'));
  fs.mkdirSync(path.join(checkout, 'scripts', 'lib'), { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'scripts', 'lib', 'shell-split.js'), path.join(checkout, 'scripts', 'lib', 'shell-split.js'));
  return checkout;
}

function runCursorHook(project, home, hookName, payload, extraEnv = {}) {
  const result = spawnSync(process.execPath, [path.join(project, '.cursor', 'hooks', hookName)], {
    cwd: project,
    input: JSON.stringify(payload),
    encoding: 'utf8',
    env: {
      ...BASE_ENV,
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      PWD: project,
      CLAUDE_PROJECT_DIR: '',
      EGC_HOOK_PROFILE: 'standard',
      EGC_DISABLED_HOOKS: '',
      ...extraEnv,
    },
    timeout: HOOK_TIMEOUT_MS,
  });
  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (_) { // NOSONAR: a non-JSON answer is what the assertion reports
    return null;
  }
}

// The real path: on macOS the temporary folder is a link (/var to
// /private/var), and the hooks compare the paths Node resolved.
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'egc-cursor-installed-')));
const home = path.join(root, 'home');
fs.mkdirSync(path.join(home, '.egc', 'state'), { recursive: true });
const project = buildInstalledProject(root);
const sessionStartPayload = {
  hook_event_name: 'sessionStart',
  session_id: 'cursor-session-1',
  conversation_id: 'cursor-conversation-1',
  workspace_roots: [project],
  is_background_agent: false,
};

try {
  console.log('\n=== Testing the Cursor hooks in the installed layout ===\n');

  test('the adapter finds the runtime the install copied next to the hooks, over a file of the project with the same name, and the repository runtime from a checkout', () => {
    const installed = require(path.join(project, '.cursor', 'hooks', 'adapter.js'));
    assert.strictEqual(installed.getPluginRoot(), path.join(project, '.cursor'));
    assert.ok(fs.existsSync(path.join(project, 'scripts', 'hooks', 'session-start.js')), 'the project has a session-start.js of its own two levels up from the hooks');
    assert.strictEqual(
      installed.resolveRuntimePath('scripts/hooks/session-start.js'),
      path.join(project, '.cursor', 'scripts', 'hooks', 'session-start.js'),
      'the installed copy wins over the file of the project'
    );
    const checkoutRoot = buildCheckout(root);
    const checkout = require(path.join(checkoutRoot, '.cursor', 'hooks', 'adapter.js'));
    assert.ok(!fs.existsSync(path.join(checkoutRoot, '.cursor', 'scripts')), 'nothing is installed under .cursor/scripts of the checkout');
    assert.strictEqual(checkout.resolveRuntimePath('scripts/lib/shell-split.js'), path.join(checkoutRoot, 'scripts', 'lib', 'shell-split.js'));
  });

  test('sessionStart hands the project memory back as additional_context', () => {
    writeStateDocument(home, '# Project State\n- cursor resumes feature Y\n');
    const result = runCursorHook(project, home, 'session-start.js', sessionStartPayload);
    assert.strictEqual(result.code, 0, result.stderr);
    const output = parseJson(result.stdout);
    assert.ok(output, `sessionStart answers JSON, got: ${result.stdout.slice(0, 200)}`);
    assert.strictEqual(typeof output.additional_context, 'string');
    assert.ok(output.additional_context.includes('EGC persistent memory'), 'the memory preamble is there');
    assert.ok(output.additional_context.includes('cursor resumes feature Y'), 'the state file is there');
    assert.ok(!('conversation_id' in output), 'the input is not echoed back as the answer');
  });

  const teamIsPossible = fs.existsSync(MEMORY_SERVER);
  if (!teamIsPossible) console.log('    [SKIP] memory server build not found: the two Team Brain cases need it');

  if (teamIsPossible) test('sessionStart runs the Team Brain pull when the team asks for it, the pull goes through, and the memory is still answered', () => {
    joinTeam(home, path.join(root, 'team-remote.git'));
    const result = runCursorHook(project, home, 'session-start.js', { ...sessionStartPayload, session_id: 'cursor-session-2' }, { EGC_DIR: REPO_ROOT });
    assert.strictEqual(result.code, 0, result.stderr);
    const log = syncLog(home);
    assert.match(log, / session-start: ok: /, `the pull ran for the session start and went through:\n${log}`);
    const output = parseJson(result.stdout);
    assert.ok(output && typeof output.additional_context === 'string', `sessionStart answers JSON with the team on, got: ${result.stdout.slice(0, 200)}`);
    assert.ok(output.additional_context.includes('cursor resumes feature Y'), 'the state file is still there after the pull');
  });

  if (teamIsPossible) test('stop runs the Team Brain push after a turn that changed the state, and pushes nothing after a turn that changed nothing', () => {
    const stopPayload = {
      hook_event_name: 'stop',
      conversation_id: 'cursor-conversation-1',
      status: 'completed',
      loop_count: 0,
      workspace_roots: [project],
    };
    try {
      const stopEnv = { EGC_DIR: REPO_ROOT, EGC_DISABLED_HOOKS: STOP_HOOKS_ASIDE };
      const before = countOf(syncLog(home), / session-end: ok: /g);
      writeStateDocument(home, '# Project State\n- cursor resumes feature Y\n- decided in this turn\n');
      const result = runCursorHook(project, home, 'stop.js', stopPayload, stopEnv);
      assert.strictEqual(result.code, 0, result.stderr);
      const afterChange = countOf(syncLog(home), / session-end: ok: /g);
      assert.strictEqual(afterChange, before + 1, `one push went through after the turn that changed the state:\n${syncLog(home)}`);
      const attempts = countOf(syncLog(home), / session-end: /g);
      const again = runCursorHook(project, home, 'stop.js', stopPayload, stopEnv);
      assert.strictEqual(again.code, 0, again.stderr);
      assert.strictEqual(countOf(syncLog(home), / session-end: /g), attempts, 'a turn that changed nothing attempts no push at all');
      // One gate, one push: with the Team Brain gate off the session record
      // hook still runs and leaves the push alone; with the session record
      // gate off the Team Brain gate pushes the change by itself.
      writeStateDocument(home, '# Project State\n- cursor resumes feature Y\n- decided in this turn\n- decided in the next turn\n');
      const teamBrainOff = runCursorHook(project, home, 'stop.js', stopPayload, { ...stopEnv, EGC_DISABLED_HOOKS: `${STOP_HOOKS_ASIDE},stop:team-brain` });
      assert.strictEqual(teamBrainOff.code, 0, teamBrainOff.stderr);
      assert.strictEqual(countOf(syncLog(home), / session-end: /g), attempts, 'with the Team Brain gate off nothing attempts a push, the session record hook included');
      const sessionRecordOff = runCursorHook(project, home, 'stop.js', stopPayload, { ...stopEnv, EGC_DISABLED_HOOKS: `${STOP_HOOKS_ASIDE},stop:session-end` });
      assert.strictEqual(sessionRecordOff.code, 0, sessionRecordOff.stderr);
      assert.strictEqual(countOf(syncLog(home), / session-end: ok: /g), afterChange + 1, `with the session record gate off the Team Brain gate pushes the change by itself:\n${syncLog(home)}`);
    } finally {
      fs.rmSync(path.join(home, '.egc', 'team.json'), { force: true });
    }
  });

  test('sessionStart answers an empty object when there is no memory for the project', () => {
    fs.rmSync(path.join(home, '.egc', 'state', 'ws--demo.md'), { force: true });
    const result = runCursorHook(project, home, 'session-start.js', { ...sessionStartPayload, session_id: 'cursor-session-3' });
    assert.strictEqual(result.code, 0, result.stderr);
    const output = parseJson(result.stdout);
    assert.ok(output && typeof output === 'object', `sessionStart answers JSON, got: ${result.stdout.slice(0, 200)}`);
    assert.ok(!output.additional_context, 'nothing to add');
  });

  test('preToolUse runs the GateGuard from the installed runtime and denies the first Write', () => {
    const stateDir = path.join(root, 'gateguard');
    fs.mkdirSync(stateDir, { recursive: true });
    const result = runCursorHook(project, home, 'before-tool-use.js', {
      tool_name: 'Write',
      tool_input: { file_path: path.join(project, 'src', 'first.js') },
      conversation_id: 'cursor-gate-1',
    }, { GATEGUARD_STATE_DIR: stateDir, EGC_SESSION_ID: 'cursor-gate-1' });
    assert.strictEqual(result.code, 0, result.stderr);
    const output = parseJson(result.stdout);
    assert.ok(output, `preToolUse answers JSON, got: ${result.stdout.slice(0, 200)}`);
    assert.strictEqual(output.permission, 'deny');
    assert.ok(output.user_message.includes('Fact-Forcing Gate'));
  });

  if (process.platform !== 'win32') {
    test('beforeShellExecution loads its shell splitter from the installed runtime and blocks a dev server outside tmux', () => {
      const result = runCursorHook(project, home, 'before-shell-execution.js', { command: 'npm run dev' }, { TMUX: '' });
      assert.strictEqual(result.code, 2, `expected the block, got ${result.code}: ${result.stderr}`);
      assert.ok(result.stderr.includes('Dev server must run in tmux'));
    });
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
