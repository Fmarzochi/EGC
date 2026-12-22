'use strict';

/**
 * Tests for scripts/ci/validate-hooks.js, run as the CI runs it: as a
 * process, against the hooks file of the repository and against files this
 * suite writes. EGC_HOOKS_FILE names the file under test and EGC_HOOKS_SCHEMA
 * the schema; a schema that does not exist leaves the rules of the script
 * alone to judge, which is how the shapes the schema refuses first (an
 * unknown event, a matcher list without hooks, a negative timeout) reach the
 * messages of the script.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'ci', 'validate-hooks.js');
const REAL_HOOKS = path.join(ROOT, 'hooks', 'hooks.json');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-validate-hooks-'));
const NO_SCHEMA = path.join(TMP, 'no-schema.json');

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

let counter = 0;
function writeHooks(content) {
  const file = path.join(TMP, `hooks-${counter++}.json`);
  fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
  return file;
}

// The script as a process. `withSchema: false` points it at a schema that
// does not exist, so only its own rules run.
function run(file, { withSchema = true } = {}) {
  const env = { ...process.env, EGC_HOOKS_FILE: file };
  // Nothing ambient decides the schema: the shipped one, unless withheld here.
  delete env.EGC_HOOKS_SCHEMA;
  if (!withSchema) env.EGC_HOOKS_SCHEMA = NO_SCHEMA;
  const result = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

function errors(err) {
  return err.split('\n').filter(line => line.startsWith('ERROR: '));
}

console.log('\n=== Testing validate-hooks.js ===\n');

try {
  test('the hooks file of the repository passes, with the count of its matchers', () => {
    const real = JSON.parse(fs.readFileSync(REAL_HOOKS, 'utf8'));
    const matchers = Object.values(real.hooks).reduce((sum, list) => sum + list.length, 0);
    const { code, out, err } = run(REAL_HOOKS);
    assert.strictEqual(code, 0, err);
    assert.strictEqual(out.trim(), `Validated ${matchers} hook matchers`);
  });

  test('a hooks file that does not exist is skipped, not failed', () => {
    const { code, out } = run(path.join(TMP, 'absent', 'hooks.json'));
    assert.strictEqual(code, 0);
    assert.match(out, /No hooks\.json found, skipping validation/);
  });

  test('a hooks file that is not JSON fails with the parse error', () => {
    const { code, err } = run(writeHooks('{"hooks": '));
    assert.strictEqual(code, 1);
    assert.match(err, /^ERROR: Invalid JSON in hooks\.json: /m);
  });

  test('a shape the schema refuses fails on the schema, one line per violation, before the rules of the script', () => {
    const file = writeHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command' }] }] } });
    const { code, err } = run(file);
    assert.strictEqual(code, 1);
    const lines = errors(err);
    assert.ok(lines.length > 0, 'at least one schema line');
    assert.ok(lines.every(line => line.startsWith('ERROR: hooks.json schema: ')), lines.join('\n'));
    assert.ok(!err.includes("missing or invalid 'command' field"), 'the rules of the script did not run');
  });

  test('an inline node -e that is not JavaScript is refused even when the schema accepts the hook', () => {
    const file = writeHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node -e "function ("' }] }] } });
    const { code, err } = run(file);
    assert.strictEqual(code, 1);
    assert.match(err, /ERROR: PreToolUse\[0\]\.hooks\[0\] has invalid inline JS: /);
  });

  test('an inline node -e whose escapes unfold to JavaScript passes, and a command that is not inline is not parsed', () => {
    // The escapes unfold before the parse: the quote and the backslashes into
    // a string literal, the newline and the tab between statements, and an
    // escape the script does not know (\d) into its character.
    const inline = 'node -e "const s = \\"a\\\\\\\\b\\";\\nif (s)\\n\\tconsole.log(s, \\d)" --quiet';
    const file = writeHooks({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [
      { type: 'command', command: inline, timeout: 5, async: false },
      { type: 'command', command: 'bash -c "function ("' },
      { type: 'command', command: ['node', '-e', 'function ('] },
    ] }] } });
    const { code, out, err } = run(file);
    assert.strictEqual(code, 0, err);
    assert.match(out, /Validated 1 hook matchers/);
  });

  test('the event map: every rule of the script reports its line, and an event that needs no matcher passes without one', () => {
    const file = writeHooks({ hooks: {
      Bogus: [],
      PreToolUse: 'nope',
      PostToolUse: [
        null,
        { hooks: [] },
        { matcher: 5, hooks: [] },
        { matcher: 'x' },
        { matcher: { tool: 'Bash' }, hooks: [
          {},
          { type: 'weird' },
          // A timeout that fails stops the entry there: the fields of its
          // type are judged only when the common fields pass.
          { type: 'command', timeout: -1, async: 'yes', command: '' },
          { type: 'command', async: 'yes', command: '' },
          { type: 'http', async: true, url: 'https://x.example' },
          { type: 'http', url: '', headers: [], allowedEnvVars: 'X' },
          { type: 'http', url: 'https://x.example', headers: { a: 1 }, allowedEnvVars: ['', 'B'] },
          { type: 'prompt', prompt: '', model: '' },
          { type: 'agent', prompt: 'go', model: 'm' },
        ] },
      ],
      Stop: [{ hooks: [{ type: 'command', command: ['a', 'b'] }] }],
    } });
    const { code, err } = run(file, { withSchema: false });
    assert.strictEqual(code, 1);
    assert.deepStrictEqual(errors(err), [
      'ERROR: Invalid event type: Bogus',
      'ERROR: PreToolUse must be an array',
      'ERROR: PostToolUse[0] is not an object',
      "ERROR: PostToolUse[1] missing 'matcher' field",
      "ERROR: PostToolUse[2] has invalid 'matcher' field",
      "ERROR: PostToolUse[3] missing 'hooks' array",
      "ERROR: PostToolUse[4].hooks[0] missing or invalid 'type' field",
      "ERROR: PostToolUse[4].hooks[1] has unsupported hook type 'weird'",
      "ERROR: PostToolUse[4].hooks[2] 'timeout' must be a non-negative number",
      "ERROR: PostToolUse[4].hooks[3] 'async' must be a boolean",
      "ERROR: PostToolUse[4].hooks[3] missing or invalid 'command' field",
      "ERROR: PostToolUse[4].hooks[4] 'async' is only supported for command hooks",
      "ERROR: PostToolUse[4].hooks[5] missing or invalid 'url' field",
      "ERROR: PostToolUse[4].hooks[5] 'headers' must be an object with string values",
      "ERROR: PostToolUse[4].hooks[5] 'allowedEnvVars' must be an array of strings",
      "ERROR: PostToolUse[4].hooks[6] 'headers' must be an object with string values",
      "ERROR: PostToolUse[4].hooks[6] 'allowedEnvVars' must be an array of strings",
      "ERROR: PostToolUse[4].hooks[7] missing or invalid 'prompt' field",
      "ERROR: PostToolUse[4].hooks[7] 'model' must be a non-empty string",
    ]);
  });

  test('the event map without the schema passes a clean file with every hook type, under a hooks key or bare', () => {
    const map = {
      PreToolUse: [{ matcher: 'Bash', hooks: [
        { type: 'command', command: 'echo hi', timeout: 0 },
        { type: 'http', url: 'https://x.example', headers: { a: 'b' }, allowedEnvVars: ['HOME'] },
        { type: 'prompt', prompt: 'look', model: 'm' },
        { type: 'agent', prompt: 'act' },
      ] }],
      Notification: [{ hooks: [{ type: 'command', command: 'echo' }] }],
    };
    for (const content of [{ hooks: map }, map]) {
      const { code, out, err } = run(writeHooks(content), { withSchema: false });
      assert.strictEqual(code, 0, err);
      assert.match(out, /Validated 2 hook matchers/);
    }
  });

  test('the matcher list: its rules report their line too', () => {
    const file = writeHooks([
      { hooks: [] },
      { matcher: 7, hooks: [] },
      { matcher: 'x' },
      { matcher: 'x', hooks: [{ type: 'command', command: 'node -e "1 +"' }] },
    ]);
    const { code, err } = run(file, { withSchema: false });
    assert.strictEqual(code, 1);
    assert.deepStrictEqual(errors(err), [
      "ERROR: Hook 0 missing 'matcher' field",
      "ERROR: Hook 1 has invalid 'matcher' field",
      "ERROR: Hook 2 missing 'hooks' array",
      'ERROR: Hook 3.hooks[0] has invalid inline JS: Unexpected end of input',
    ]);
  });

  test('a clean matcher list passes, under a hooks key with the schema and bare without it', () => {
    const list = [{ matcher: { tool: 'Bash' }, hooks: [{ type: 'command', command: 'node -e "console.log(1)"' }] }];
    const keyed = run(writeHooks({ hooks: list }));
    assert.strictEqual(keyed.code, 0, keyed.err);
    assert.match(keyed.out, /Validated 1 hook matchers/);
    const bare = run(writeHooks(list), { withSchema: false });
    assert.strictEqual(bare.code, 0, bare.err);
    assert.match(bare.out, /Validated 1 hook matchers/);
  });

  test('a file that is neither an object nor an array is refused as such', () => {
    const { code, err } = run(writeHooks('"text"'), { withSchema: false });
    assert.strictEqual(code, 1);
    assert.match(err, /ERROR: hooks\.json must be an object or array/);
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
