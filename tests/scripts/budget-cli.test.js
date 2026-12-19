'use strict';

/**
 * Tests for scripts/budget.js, the command behind `egc budget`: run as a
 * process with a scratch home, so the budget configuration and the session
 * usage it reads and writes (~/.egc/budget.json and
 * ~/.egc/state/budget-usage.json) never touch the real ones. The help, the
 * four refusals of `set`, a `set` that keeps what it does not change, the
 * three readings of `status` (not configured, within budget, warned and
 * blocked) and `reset`.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..', '..');
const CLI = path.join(ROOT, 'scripts', 'budget.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-budget-home-'));
const CONFIG = path.join(HOME, '.egc', 'budget.json');
const USAGE = path.join(HOME, '.egc', 'state', 'budget-usage.json');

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

// The command run as egc runs it, with the scratch home as the home.
function budget(...args) {
  const result = spawnSync(process.execPath, [CLI, ...args], {
    encoding: 'utf8',
    timeout: CLI_TIMEOUT_MS,
    env: { ...process.env, HOME, USERPROFILE: HOME },
  });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

// A count as the command prints it, in the locale of this machine (the
// child inherits the environment, so both print it the same way).
function count(value) {
  return value.toLocaleString();
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// A configuration written as the command would leave it, the directory
// made first so the case does not lean on an earlier set.
function writeConfig(config) {
  fs.mkdirSync(path.dirname(CONFIG), { recursive: true });
  fs.writeFileSync(CONFIG, JSON.stringify(config));
}

function writeUsage(usage) {
  fs.mkdirSync(path.dirname(USAGE), { recursive: true });
  fs.writeFileSync(USAGE, JSON.stringify({ tokens_used: 0, cost_usd: 0, tool_calls: 0, session_start: '2026-12-19T12:00:00.000Z', ...usage }));
}

console.log('\n=== Testing egc budget, the command ===\n');

try {
  test('no subcommand, --help and -h print the help and exit 0', () => {
    for (const args of [[], ['--help'], ['-h']]) {
      const { code, out } = budget(...args);
      assert.strictEqual(code, 0, `for ${args.join(' ') || 'no argument'}`);
      assert.match(out, /EGC Budget Guardian: Set token\/cost limits per session/);
      assert.match(out, /egc budget set \[--tokens <n>\] \[--cost <\$>\] \[--warn-at <n>\] \[--action warn\|block\]/);
    }
  });

  test('an unknown subcommand is refused with the help and exit 1', () => {
    const { code, out, err } = budget('spend');
    assert.strictEqual(code, 1);
    assert.match(err, /Unknown budget subcommand: spend/);
    assert.match(out, /Usage:/);
  });

  test('set refuses tokens, cost, warn-at and action out of their ranges, each with its own message, and writes nothing', () => {
    const refusals = [
      [['--tokens', 'many'], /--tokens must be a positive integer/],
      [['--tokens', '0'], /--tokens must be a positive integer/],
      [['--cost', 'free'], /--cost must be a positive number/],
      [['--cost', '-1'], /--cost must be a positive number/],
      [['--warn-at', '0'], /--warn-at must be between 1 and 100/],
      [['--warn-at', '101'], /--warn-at must be between 1 and 100/],
      [['--action', 'shout'], /--action must be "warn" or "block"/],
    ];
    for (const [args, message] of refusals) {
      const { code, err } = budget('set', ...args);
      assert.strictEqual(code, 1, `for ${args.join(' ')}`);
      assert.match(err, message, `for ${args.join(' ')}`);
    }
    assert.strictEqual(fs.existsSync(CONFIG), false, 'no configuration is written by a refused set');
  });

  test('status before any set says the guardian is not configured and how to set it, with exit 0', () => {
    const { code, out } = budget('status');
    assert.strictEqual(code, 0);
    assert.match(out, /Budget guardian: not configured\nSet a budget with: egc budget set --tokens 100000/);
  });

  test('set writes the configuration with the defaults for what it was not given, and prints it', () => {
    const { code, out } = budget('set', '--tokens', '100000');
    assert.strictEqual(code, 0, out);
    assert.deepStrictEqual(readJson(CONFIG), { max_tokens: 100000, max_cost_usd: null, warn_at_percent: 80, action: 'warn' });
    assert.ok(out.includes(`Budget config saved:\n  Max tokens: ${count(100000)}\n  Max cost:   not set\n  Warn at:    80%\n  Action:     warn`), out);
  });

  test('a second set keeps what it does not change and prints the cost with two decimals', () => {
    const { code, out } = budget('set', '--cost', '2.5', '--warn-at', '75', '--action', 'block');
    assert.strictEqual(code, 0, out);
    assert.deepStrictEqual(readJson(CONFIG), { max_tokens: 100000, max_cost_usd: 2.5, warn_at_percent: 75, action: 'block' });
    assert.ok(out.includes(`Max tokens: ${count(100000)}\n  Max cost:   $2.50\n  Warn at:    75%\n  Action:     block`), out);
  });

  test('status within the budget shows the usage against each limit, the session and OK', () => {
    writeUsage({ tokens_used: 25000, cost_usd: 0.5, tool_calls: 12 });
    const { code, out } = budget('status');
    assert.strictEqual(code, 0, out);
    assert.ok(out.includes(`Tokens:     ${count(25000)} / ${count(100000)} (25%)`), out);
    assert.match(out, /Cost: {7}\$0\.5000 \/ \$2\.50 \(20%\)/);
    assert.match(out, /Tool calls: 12\n {2}Warn at: {4}75%\n {2}Action: {5}block\n {2}Session: {4}2026-12-19T12:00:00\.000Z/);
    assert.match(out, /Status: {5}OK: within budget/);
  });

  test('status past the warning threshold says BLOCKED with the warning when the action is block, WARNING when it is warn, and past the limit BLOCKED', () => {
    writeUsage({ tokens_used: 80000, cost_usd: 1, tool_calls: 40 });
    const blockedOnWarning = budget('status');
    assert.strictEqual(blockedOnWarning.code, 0, blockedOnWarning.out);
    assert.match(blockedOnWarning.out, /Status: {5}BLOCKED: Budget warning: 80000\/100000 tokens used \(80%\)/, 'the action block turns the warning into a block');
    writeConfig({ max_tokens: 100000, max_cost_usd: 2.5, warn_at_percent: 75, action: 'warn' });
    const warned = budget('status');
    assert.strictEqual(warned.code, 0, warned.out);
    assert.match(warned.out, /Status: {5}WARNING: Budget warning: 80000\/100000 tokens used \(80%\)/);
    writeUsage({ tokens_used: 120000, cost_usd: 3, tool_calls: 60 });
    const blocked = budget('status');
    assert.strictEqual(blocked.code, 0, blocked.out);
    assert.ok(blocked.out.includes(`Tokens:     ${count(120000)} / ${count(100000)} (120%)`), blocked.out);
    assert.match(blocked.out, /Status: {5}BLOCKED: Budget exceeded: 120000\/100000 tokens used/);
  });

  test('status with no limit on tokens and on cost says so for each and prints no status line', () => {
    writeConfig({ max_tokens: null, max_cost_usd: null, warn_at_percent: 80, action: 'warn' });
    writeUsage({ tokens_used: 1500, cost_usd: 0.0123, tool_calls: 3 });
    const { code, out } = budget('status');
    assert.strictEqual(code, 0, out);
    assert.ok(out.includes(`Tokens:     ${count(1500)} (no limit)\n  Cost:       $0.0123 (no limit)`), out);
    assert.ok(!out.includes('Status:'), 'no limit, no status');
  });

  test('status with a cost limit only measures the cost, and warns on it', () => {
    writeConfig({ max_tokens: null, max_cost_usd: 2, warn_at_percent: 80, action: 'warn' });
    writeUsage({ tokens_used: 1500, cost_usd: 1.7, tool_calls: 3 });
    const { code, out } = budget('status');
    assert.strictEqual(code, 0, out);
    assert.ok(out.includes(`Tokens:     ${count(1500)} (no limit)\n  Cost:       $1.7000 / $2.00 (85%)`), out);
    assert.match(out, /Status: {5}WARNING: Budget warning: \$1\.7000\/\$2\.00 used \(85%\)/);
  });

  test('reset zeroes the session usage on disk and prints the zeros', () => {
    const { code, out } = budget('reset');
    assert.strictEqual(code, 0, out);
    assert.match(out, /Session budget usage reset\.\n {2}Tokens: {5}0\n {2}Cost: {7}\$0\.00\n {2}Tool calls: 0/);
    const usage = readJson(USAGE);
    assert.deepStrictEqual([usage.tokens_used, usage.cost_usd, usage.tool_calls], [0, 0, 0]);
    assert.notStrictEqual(usage.session_start, '2026-12-19T12:00:00.000Z', 'the session starts anew, not at the seeded time');
    assert.ok(Date.parse(usage.session_start) > Date.parse('2026-12-19T12:00:00.000Z'), 'the new session start is a later time');
  });
} finally {
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
