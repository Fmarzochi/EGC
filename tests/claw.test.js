'use strict';

/**
 * Tests for scripts/claw.js, the NanoClaw REPL behind `egc claw`: the
 * session files it keeps (turns appended, parsed, counted, compacted,
 * exported, branched, searched), the prompt it builds, the skills it loads
 * as context, and the REPL itself run as a process with its commands typed
 * in. HOME points at a scratch directory, so the sessions never touch the
 * real ones; the message that would reach the model is never sent, since
 * that is a call to the backend and not to this script.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'claw.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-claw-home-'));
const WORK = path.join(HOME, 'work');
let claw;

// A skill in the working directory, the scratch home in the environment and
// the module under test: set up inside the try, so the home goes even when
// this throws.
function setUp() {
  fs.mkdirSync(path.join(WORK, 'skills', 'demo'), { recursive: true });
  fs.writeFileSync(path.join(WORK, 'skills', 'demo', 'SKILL.md'), '# Demo skill\nAnswer briefly.\n');
  process.env.HOME = HOME;
  process.env.USERPROFILE = HOME;
  process.chdir(WORK);
  claw = require(CLI);
}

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

// What a function printed, with console.log held meanwhile.
function printed(fn) {
  const lines = [];
  const original = console.log;
  console.log = (...parts) => lines.push(parts.join(' '));
  try {
    fn();
  } finally {
    console.log = original;
  }
  return lines.join('\n');
}

function sessionWithTurns(name, count) {
  const file = claw.getSessionPath(name);
  for (let turn = 1; turn <= count; turn += 1) {
    claw.appendTurn(file, turn % 2 ? 'User' : 'Assistant', `message ${turn}`, `2026-12-19T05:00:${String(turn).padStart(2, '0')}.000Z`);
  }
  return file;
}

function repl(lines, env = {}) {
  const result = spawnSync(process.execPath, [CLI], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    cwd: WORK,
    input: `${lines.join('\n')}\n`,
    env: { ...process.env, HOME, USERPROFILE: HOME, ...env },
  });
  if (result.error) throw result.error;
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

console.log('\n=== Testing the NanoClaw REPL ===\n');

try {
  setUp();

  test('a session name is letters, digits and hyphens, never empty and never starting with a hyphen', () => {
    for (const good of ['default', 'my-session', 'a1', 'A']) assert.strictEqual(claw.isValidSessionName(good), true, good);
    for (const bad of ['', '-x', 'a b', 'a/b', 'a.b', 42, null, undefined]) assert.strictEqual(claw.isValidSessionName(bad), false, String(bad));
  });

  test('the sessions live under ~/.gemini/claw, one Markdown file each, and none are listed before the first', () => {
    assert.strictEqual(claw.getClawDir(), path.join(HOME, '.gemini', 'claw'));
    assert.strictEqual(claw.getSessionPath('work'), path.join(HOME, '.gemini', 'claw', 'work.md'));
    assert.deepStrictEqual(claw.listSessions(), [], 'no directory yet, no sessions');
    assert.deepStrictEqual(claw.listSessions(path.join(HOME, 'nowhere')), []);
  });

  test('a turn is appended with its role and time, read back whole, and parsed into turns', () => {
    const file = sessionWithTurns('first', 3);
    const history = claw.loadHistory(file);
    assert.match(history, /^### \[2026-12-19T05:00:01\.000Z\] User\nmessage 1\n---\n/);
    const turns = claw.parseTurns(history);
    assert.deepStrictEqual(turns.map(turn => turn.role), ['User', 'Assistant', 'User']);
    assert.deepStrictEqual(turns.map(turn => turn.content), ['message 1', 'message 2', 'message 3']);
    assert.strictEqual(claw.loadHistory(path.join(HOME, 'missing.md')), '', 'a session that is not there reads as empty');
    assert.deepStrictEqual(claw.listSessions(), ['first']);
    const stamped = claw.getSessionPath('stamped');
    claw.appendTurn(stamped, 'User', 'now');
    assert.match(claw.loadHistory(stamped), /^### \[\d{4}-\d{2}-\d{2}T[^\]]+\] User\nnow\n---\n$/, 'without a time given, the time is now');
  });

  test('the metrics of a session count its turns by role, its characters and an estimate of its tokens', () => {
    const file = sessionWithTurns('metrics', 5);
    const metrics = claw.getSessionMetrics(file);
    assert.deepStrictEqual({ turns: metrics.turns, userTurns: metrics.userTurns, assistantTurns: metrics.assistantTurns }, { turns: 5, userTurns: 3, assistantTurns: 2 });
    assert.strictEqual(metrics.charCount, claw.loadHistory(file).length);
    assert.strictEqual(metrics.tokenEstimate, Math.ceil(metrics.charCount / 4));
    assert.strictEqual(claw.estimateTokenCount(''), 0);
    assert.strictEqual(claw.estimateTokenCount(undefined), 0);
    assert.strictEqual(claw.estimateTokenCount('abcde'), 2);
  });

  test('the prompt carries the system context, the history and the message, each under its heading, and only what is there', () => {
    assert.strictEqual(claw.buildPrompt('', '', 'hello'), '=== USER MESSAGE ===\nhello');
    const full = claw.buildPrompt('be brief', 'older turns', 'hello');
    assert.strictEqual(full, '=== SYSTEM CONTEXT ===\nbe brief\n\n=== CONVERSATION HISTORY ===\nolder turns\n\n=== USER MESSAGE ===\nhello');
  });

  test('the skills named are read from skills/<name>/SKILL.md under the working directory, a missing one skipped', () => {
    assert.strictEqual(claw.loadEGCContext([]), '');
    assert.strictEqual(claw.loadEGCContext('demo'), '# Demo skill\nAnswer briefly.\n');
    assert.strictEqual(claw.loadEGCContext(['demo', 'no-such-skill']), '# Demo skill\nAnswer briefly.\n');
    assert.strictEqual(claw.loadEGCContext(' demo , , no-such-skill '), '# Demo skill\nAnswer briefly.\n', 'a comma list is trimmed');
    const before = process.env.CLAW_SKILLS;
    process.env.CLAW_SKILLS = 'demo';
    try {
      assert.strictEqual(claw.loadEGCContext(), '# Demo skill\nAnswer briefly.\n', 'with no list given, CLAW_SKILLS names the skills');
    } finally {
      if (before === undefined) delete process.env.CLAW_SKILLS; else process.env.CLAW_SKILLS = before;
    }
  });

  test('a model name with characters a command line could misread is refused before anything runs', () => {
    assert.throws(() => claw.askGemini('', '', 'hi', 'bad model; rm'), /Invalid model name/);
    assert.throws(() => claw.askGemini('', '', 'hi', 'x'.repeat(101)), /Invalid model name/);
  });

  test('a search finds the sessions that hold the words, with a snippet around them, and nothing for an empty query', () => {
    sessionWithTurns('needle-a', 2);
    claw.appendTurn(claw.getSessionPath('needle-a'), 'User', 'the quick brown fox');
    claw.appendTurn(claw.getSessionPath('needle-b'), 'Assistant', 'nothing of note');
    assert.deepStrictEqual(claw.searchSessions(''), []);
    assert.deepStrictEqual(claw.searchSessions('   '), []);
    const found = claw.searchSessions('BROWN FOX');
    assert.deepStrictEqual(found.map(match => match.session), ['needle-a']);
    assert.match(found[0].snippet, /quick brown fox/);
    assert.ok(!found[0].snippet.includes('\n'), 'the snippet is one line');
    assert.deepStrictEqual(claw.searchSessions('absent words'), []);
  });

  test('compaction keeps the last turns under a header and leaves a short session alone', () => {
    const long = sessionWithTurns('long', 25);
    assert.strictEqual(claw.compactSession(long, 20), true);
    const compacted = claw.loadHistory(long);
    assert.match(compacted, /^# NanoClaw Compaction\nCompacted at: .+\nRetained turns: 20\/25\n/);
    assert.strictEqual(claw.parseTurns(compacted).length, 20);
    assert.strictEqual(claw.parseTurns(compacted)[0].content, 'message 6');
    assert.strictEqual(claw.compactSession(long, 20), false, 'nothing more to compact');
    assert.strictEqual(claw.compactSession(sessionWithTurns('short', 3)), false);
    assert.strictEqual(claw.compactSession(path.join(HOME, 'missing.md')), false, 'no history, no compaction');
  });

  test('a session exports as Markdown, JSON or text, to a path of its own or one given, and refuses a format it does not know', () => {
    const file = sessionWithTurns('export', 2);
    const dir = path.dirname(file);
    const md = claw.exportSession(file, undefined);
    assert.deepStrictEqual(md, { ok: true, path: path.join(dir, 'export.export.md') });
    assert.strictEqual(fs.readFileSync(md.path, 'utf8'), claw.loadHistory(file));
    assert.deepStrictEqual(claw.exportSession(file, 'markdown'), { ok: true, path: path.join(dir, 'export.export.md') });
    const json = claw.exportSession(file, 'JSON');
    assert.strictEqual(json.path, path.join(dir, 'export.export.json'));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(json.path, 'utf8')), { session: 'export', turns: claw.parseTurns(claw.loadHistory(file)) });
    const chosen = path.join(HOME, 'chosen.txt');
    const txt = claw.exportSession(file, 'txt', chosen);
    assert.deepStrictEqual(txt, { ok: true, path: chosen });
    assert.strictEqual(fs.readFileSync(chosen, 'utf8'), '[2026-12-19T05:00:01.000Z] User:\nmessage 1\n\n[2026-12-19T05:00:02.000Z] Assistant:\nmessage 2\n');
    assert.deepStrictEqual(claw.exportSession(file, 'text', path.join(HOME, 'again.txt')).ok, true);
    assert.deepStrictEqual(claw.exportSession(file, 'yaml'), { ok: false, message: 'Unsupported export format: yaml' });
    assert.deepStrictEqual(claw.exportSession(path.join(HOME, 'missing.md'), 'md'), { ok: false, message: 'No session history to export.' });
  });

  test('a branch copies the session under a new valid name, and refuses an invalid one', () => {
    const file = sessionWithTurns('trunk', 2);
    const branched = claw.branchSession(file, 'leaf');
    assert.deepStrictEqual(branched, { ok: true, path: claw.getSessionPath('leaf'), session: 'leaf' });
    assert.strictEqual(fs.readFileSync(branched.path, 'utf8'), claw.loadHistory(file));
    const elsewhere = claw.branchSession(file, 'leaf2', path.join(HOME, 'elsewhere'));
    assert.strictEqual(elsewhere.path, path.join(HOME, 'elsewhere', 'leaf2.md'));
    assert.deepStrictEqual(claw.branchSession(file, 'bad name'), { ok: false, message: 'Invalid branch session name: bad name' });
  });

  test('the clear, history, sessions and help commands print what they do', () => {
    const file = sessionWithTurns('printing', 2);
    assert.strictEqual(printed(() => claw.handleHistory(file)), claw.loadHistory(file));
    assert.strictEqual(printed(() => claw.handleClear(file)), 'Session cleared.');
    assert.strictEqual(fs.readFileSync(file, 'utf8'), '');
    assert.strictEqual(printed(() => claw.handleHistory(file)), '(no history)');
    assert.strictEqual(printed(() => claw.handleSessions(path.join(HOME, 'nowhere'))), '(no sessions)');
    assert.match(printed(() => claw.handleSessions()), /^Sessions:\n( {2}- .+\n?)+$/);
    const help = printed(() => claw.handleHelp());
    assert.match(help, /^NanoClaw REPL Commands:/);
    for (const command of ['/help', '/clear', '/history', '/sessions', '/model', '/load', '/branch', '/search', '/compact', '/export', '/metrics', 'exit']) {
      assert.ok(help.includes(`  ${command}`), `the help lists ${command}`);
    }
  });

  test('egc claw --help prints the usage instead of opening the REPL, and an invalid CLAW_SESSION is refused', () => {
    const usage = spawnSync(process.execPath, [CLI, '--help'], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS, cwd: WORK, env: { ...process.env, HOME, USERPROFILE: HOME } });
    assert.strictEqual(usage.status, 0, usage.stderr);
    assert.match(usage.stdout, /^Usage: egc claw\n/);
    assert.match(usage.stdout, /CLAW_SESSION {3}session name to open/);
    assert.ok(!usage.stdout.includes('claw>'), 'no prompt with --help');
    const invalid = repl([], { CLAW_SESSION: 'not valid' });
    assert.strictEqual(invalid.code, 1);
    assert.match(invalid.out, /Error: Invalid session name "not valid"\. Use alphanumeric characters and hyphens only\./);
    const closed = repl([], { CLAW_SESSION: 'default' });
    assert.strictEqual(closed.code, 0, 'a REPL whose input ends closes without error');
  });

  test('a command is its word alone or followed by a space, never a word that only starts with it', () => {
    assert.strictEqual(claw.isCommand('/load', '/load'), true);
    assert.strictEqual(claw.isCommand('/load demo', '/load'), true);
    assert.strictEqual(claw.isCommand('/loader', '/load'), false, 'a word that only starts with a command is a message to the model');
    assert.strictEqual(claw.isCommand('/model', '/model'), true);
    assert.strictEqual(claw.isCommand('/models', '/model'), false);
    assert.strictEqual(claw.isCommand('load', '/load'), false);
  });

  test('the REPL answers every command typed into it and quits on exit, without a message to the backend', () => {
    sessionWithTurns('repl', 22);
    // A phrase no other session of this run holds, for the search.
    claw.appendTurn(claw.getSessionPath('repl'), 'User', 'the zebra crossed the river', '2026-12-19T05:00:23.000Z');
    const { code, out } = repl([
      '/help', '', '/model', '/model gemini-test', '/load', '/load no-such-skill', '/load demo',
      '/sessions', '/metrics', '/search zebra crossed', '/search nothing-here', '/search', '/compact', '/compact',
      '/export', '/export yaml', '/export json', '/branch', '/branch bad name', '/branch repl-branch', '/metrics',
      '/history', '/clear', '/history', 'exit', '/help',
    ], { CLAW_SESSION: 'repl', CLAW_SKILLS: 'demo,no-such-skill', CLAW_MODEL: 'gemini-model-under-test' });
    assert.strictEqual(code, 0, out);
    assert.match(out, /NanoClaw v2: Session: repl\nModel: gemini-model-under-test\nLoaded 1 skill\(s\) as context\.\nType \/help for commands, exit to quit\./);
    assert.match(out, /NanoClaw REPL Commands:/);
    assert.match(out, /Current model: gemini-model-under-test/);
    assert.match(out, /Model set to: gemini-test/);
    assert.match(out, /Usage: \/load <skill-name>/, 'a command typed alone prints its usage instead of going to the backend');
    assert.match(out, /Skill not found: no-such-skill/);
    assert.match(out, /Usage: \/export <md\|json\|txt> \[path\]/);
    assert.match(out, /Usage: \/branch <session-name>/, 'a branch asked without a name prints the usage');
    assert.match(out, /Loaded skill: demo/);
    assert.match(out, /Sessions:\n(.*\n)*? {2}- repl\n/);
    assert.match(out, /Session: repl\nModel: gemini-test\nTurns: 23 \(user 12, assistant 11\)/);
    assert.match(out, /Found 1 match\(es\):\n- repl: .*zebra crossed/);
    assert.match(out, /Usage: \/search <text>/, 'a search asked without text prints the usage');
    assert.strictEqual((out.match(/\(no matches\)/g) || []).length, 1, 'a search that finds nothing says so');
    assert.match(out, /Session compacted\./);
    assert.match(out, /No compaction needed\./);
    assert.match(out, /Unsupported export format: yaml/);
    assert.match(out, /Exported: .*repl\.export\.json/);
    assert.match(out, /Invalid branch session name: bad name/);
    assert.match(out, /Branched to session: repl-branch/);
    assert.match(out, /Session: repl-branch\nModel: gemini-test\nTurns: 20/);
    assert.match(out, /### \[2026-12-19T05:00:04\.000Z\] Assistant\nmessage 4/, 'the history of the branch, compacted to the last twenty turns, is printed');
    assert.ok(!out.includes('message 3\n---'), 'the turns before the last twenty are gone');
    assert.match(out, /Session cleared\.\n(claw> )?\(no history\)/);
    assert.match(out, /Goodbye\./);
    assert.strictEqual((out.match(/NanoClaw REPL Commands:/g) || []).length, 1, 'the /help typed after exit is never read');
    assert.strictEqual(fs.existsSync(claw.getSessionPath('repl-branch')), true);
  });
} finally {
  process.chdir(os.tmpdir());
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
