/**
 * scripts/sessions-cli.js run as a process against a seeded store: the list
 * of sessions and the detail of one as a person reads them (the link of a
 * session, the tokens when a session has them, the workers, the skill runs
 * and the decisions, with what is unknown said so), the limit, an empty
 * store, the help, an argument the CLI does not know, and a session that is
 * not there.
 *
 * Run with: node tests/scripts/sessions-cli.test.js
 */

'use strict';

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createStateStore } = require('../../scripts/lib/state-store');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'sessions-cli.js');
const ESC = String.fromCharCode(27);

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

console.log('\n=== Testing sessions-cli.js against a seeded store ===\n');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-sessions-cli-'));
const home = path.join(root, 'home');
fs.mkdirSync(home);

// The CLI as a process, with the colors off unless a case turns them on, so
// a link prints as text followed by its address.
function runCli(args, env = {}) {
  const childEnv = { ...process.env, NO_COLOR: '1', HOME: home, USERPROFILE: home, ...env };
  if (env.NO_COLOR === null) delete childEnv.NO_COLOR;
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env: childEnv });
}

const lines = output => output.split('\n');

async function seedStore(dbPath) {
  const store = await createStateStore({ dbPath });
  try {
    store.upsertSession({
      id: 'sess-full',
      adapterId: 'cursor',
      harness: 'cursor-cli',
      state: 'active',
      repoRoot: '/work/app',
      startedAt: '2026-12-22T20:00:00.000Z',
      endedAt: null,
      snapshot: { workers: [{ id: 'w1', state: 'running', branch: 'feat/x', worktree: '/work/app-w1' }, { label: 'second' }] },
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      tokenCost: 0.0123,
    });
    store.upsertSession({
      id: 'sess-bare',
      adapterId: 'dmux-tmux',
      harness: 'egc',
      state: 'recorded',
      repoRoot: null,
      startedAt: null,
      endedAt: '2026-12-22T21:00:00.000Z',
      snapshot: {},
    });
    store.insertSkillRun({ id: 'run-1', skillId: 'tdd-workflow', skillVersion: '1.0.0', sessionId: 'sess-full', taskDescription: 'Write tests', outcome: 'success', failureReason: null, tokensUsed: 900, durationMs: 3500, userFeedback: null, createdAt: '2026-12-22T20:05:00.000Z' });
    store.insertSkillRun({ id: 'run-2', skillId: 'planner', skillVersion: '2.0.0', sessionId: 'sess-full', taskDescription: 'Plan the week', outcome: 'unknown', failureReason: null, tokensUsed: null, durationMs: null, userFeedback: null, createdAt: '2026-12-22T20:06:00.000Z' });
    store.insertDecision({ id: 'dec-1', sessionId: 'sess-full', title: 'Keep SQLite', rationale: 'queryable', alternatives: ['json-files', 'memory-only'], supersedes: null, status: 'active', createdAt: '2026-12-22T20:07:00.000Z' });
    store.insertDecision({ id: 'dec-2', sessionId: 'sess-full', title: 'No second store', rationale: 'one is enough', alternatives: [], supersedes: null, status: 'superseded', createdAt: '2026-12-22T20:08:00.000Z' });
  } finally {
    store.close();
  }
}

async function runTests() {
  const dbPath = path.join(root, 'state.db');
  await seedStore(dbPath);
  const emptyDb = path.join(root, 'empty.db');
  const empty = await createStateStore({ dbPath: emptyDb });
  empty.close();

  try {
    test('the list names each session with its link, its harness and adapter, its state, what is unknown, its workers and its tokens where it has them', () => {
      const result = runCli(['--db', dbPath]);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = result.stdout;
      assert.match(out, /^Recent sessions:\n/);
      assert.ok(out.includes('- sess-full (egc://session/sess-full) [cursor-cli/cursor] active'), out);
      assert.ok(out.includes('  Repo: /work/app\n  Started: 2026-12-22T20:00:00.000Z\n  Ended: (active)\n  Workers: 2\n'), out);
      assert.match(out, /Tokens: 1[.,]500 \(in: 1[.,]200, out: 300\) \$0\.0123/);
      assert.ok(out.includes('- sess-bare (egc://session/sess-bare) [egc/dmux-tmux] recorded'), out);
      assert.ok(out.includes('  Repo: (unknown)\n  Started: (unknown)\n  Ended: 2026-12-22T21:00:00.000Z\n  Workers: 0\n'), out);
      assert.strictEqual(lines(out).filter(line => line.includes('Tokens:')).length, 1, 'a session without tokens has no tokens line');
      assert.ok(out.endsWith('Total sessions: 2\n'), out);
    });

    test('the limit cuts the list and not the total, in text and in JSON', () => {
      // The store lists the newest first, by its start or, without one, its
      // end: the bare session ended after the full one started.
      const text = runCli(['--db', dbPath, '--limit', '1']);
      assert.strictEqual(text.status, 0, text.stderr);
      const listed = lines(text.stdout).filter(line => line.startsWith('- '));
      assert.strictEqual(listed.length, 1);
      assert.ok(listed[0].startsWith('- sess-bare (egc://session/sess-bare) [egc/dmux-tmux] recorded'), listed[0]);
      assert.ok(text.stdout.endsWith('Total sessions: 2\n'));
      const json = runCli(['--db', dbPath, '--limit', '1', '--json']);
      assert.strictEqual(json.status, 0, json.stderr);
      const payload = JSON.parse(json.stdout);
      assert.strictEqual(payload.sessions.length, 1);
      assert.strictEqual(payload.totalCount, 2);
      const [kept] = payload.sessions;
      assert.strictEqual(kept.id, 'sess-bare');
      assert.strictEqual(kept.harness, 'egc');
      assert.strictEqual(kept.adapterId, 'dmux-tmux');
      assert.strictEqual(kept.state, 'recorded');
      assert.strictEqual(kept.workerCount, 0);
      assert.strictEqual(kept.totalTokens, null);
    });

    test('an empty store says so', () => {
      const result = runCli(['--db', emptyDb]);
      assert.strictEqual(result.status, 0, result.stderr);
      assert.strictEqual(result.stdout, 'Recent sessions:\n\nNo sessions found.\n');
    });

    test('the detail of a session lists its tokens, its workers, its skill runs and its decisions, with what is unknown said so', () => {
      const result = runCli(['sess-full', '--db', dbPath]);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = result.stdout;
      assert.ok(out.startsWith('Session: sess-full (egc://session/sess-full)\nHarness: cursor-cli\nAdapter: cursor\nState: active\nRepo: /work/app\nStarted: 2026-12-22T20:00:00.000Z\nEnded: (active)\n'), out);
      assert.match(out, /Tokens: 1[.,]500 \(in: 1[.,]200, out: 300\) \$0\.0123/);
      assert.ok(out.includes('Workers: 2\n  - w1 running\n    Branch: feat/x\n    Worktree: /work/app-w1\n  - second unknown\n    Branch: (unknown)\n    Worktree: (unknown)\n'), out);
      // The newest first, as the store lists them.
      assert.ok(out.includes('Skill runs: 2\n  - run-2 unknown planner@2.0.0\n    Task: Plan the week\n    Duration: (unknown) ms\n  - run-1 success tdd-workflow@1.0.0\n    Task: Write tests\n    Duration: 3500 ms\n'), out);
      assert.ok(out.includes('Decisions: 2\n  - dec-2 superseded\n    Title: No second store\n    Alternatives: (none)\n  - dec-1 active\n    Title: Keep SQLite\n    Alternatives: json-files, memory-only\n'), out);
    });

    test('the detail of a bare session has no tokens line and says none for workers, skill runs and decisions', () => {
      const result = runCli(['sess-bare', '--db', dbPath]);
      assert.strictEqual(result.status, 0, result.stderr);
      const out = result.stdout;
      assert.ok(out.includes('Repo: (unknown)\nStarted: (unknown)\nEnded: 2026-12-22T21:00:00.000Z\n'), out);
      assert.ok(!out.includes('Tokens:'));
      assert.ok(out.includes('Workers: 0\n  - none\n'), out);
      assert.ok(out.includes('Skill runs: 0\n  - none\n'), out);
      assert.ok(out.includes('Decisions: 0\n  - none\n'), out);
    });

    test('with the colors on, the link of a session is an OSC 8 hyperlink around its id', () => {
      const result = runCli(['sess-bare', '--db', dbPath], { NO_COLOR: null, TERM: 'xterm-256color' });
      assert.strictEqual(result.status, 0, result.stderr);
      assert.ok(result.stdout.startsWith(`Session: ${ESC}]8;;egc://session/sess-bare${ESC}\\sess-bare${ESC}]8;;${ESC}\\\n`), JSON.stringify(result.stdout.split('\n')[0]));
    });

    test('a session that is not there, an argument the CLI does not know and a second session id each end with the reason, and the help ends well', () => {
      const missing = runCli(['nope', '--db', dbPath]);
      assert.strictEqual(missing.status, 1);
      assert.strictEqual(missing.stderr.trim(), 'Error: Session not found: nope');
      const unknown = runCli(['--db', dbPath, '--bogus']);
      assert.strictEqual(unknown.status, 1);
      assert.strictEqual(unknown.stderr.trim(), 'Error: Unknown argument: --bogus');
      const twice = runCli(['sess-full', 'sess-bare', '--db', dbPath]);
      assert.strictEqual(twice.status, 1);
      assert.strictEqual(twice.stderr.trim(), 'Error: Unknown argument: sess-bare');
      for (const flag of ['--help', '-h']) {
        const help = runCli([flag]);
        assert.strictEqual(help.status, 0, help.stderr);
        assert.match(help.stdout, /Usage: node scripts\/sessions-cli\.js \[<session-id>\] \[--db <path>\] \[--json\] \[--limit <n>\]/);
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
