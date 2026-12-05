/**
 * forget_state: the memory of a project forgotten on one machine is
 * forgotten on the others. The document becomes the mark of its deletion,
 * told to the sessions of the machine and carried by the team sync; the
 * other machine reads no state; a write after it starts the memory anew and
 * comes back; nothing goes without confirm; the user-wide memory can be
 * forgotten too. Runs against the built memory server, two homes, one
 * checkout and a bare remote, the syncs driven by hand through the CLI.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { MEMORY_SERVER, startMemoryServer, initialize, callTool } = require('./fixtures/memory-server-client');
const { suiteEnv } = require('./fixtures/suite-env');
const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

if (!fs.existsSync(MEMORY_SERVER)) {
  console.log(`[SKIP] memory server build not found under ${path.dirname(MEMORY_SERVER)}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

const TEAM_CLI = path.join(__dirname, '..', 'scripts', 'team.js');
const BASE_ENV = suiteEnv(process.env);
// Fixed git locations before a PATH lookup.
const GIT_BIN = [
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
  String.raw`C:\Program Files\Git\cmd\git.exe`,
].find(candidate => fs.existsSync(candidate)) || 'git';

let passed = 0;
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

function git(cwd, args) {
  return execFileSync(GIT_BIN, args, { cwd, env: BASE_ENV, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

// The CLI with the home of one machine; a sync by hand, so the test decides
// when the machines meet (the servers run with the sync around the session
// off and a push delay of a minute, so nothing syncs by itself).
function teamCli(home, args) {
  return execFileSync(process.execPath, [TEAM_CLI, ...args], { encoding: 'utf8', env: { ...BASE_ENV, HOME: home, USERPROFILE: home }, stdio: ['ignore', 'pipe', 'pipe'], timeout: CLI_TIMEOUT_MS });
}

function makeCheckout(folder) {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, ['init', '-q', '-b', 'main']);
  git(folder, ['remote', 'add', 'origin', 'https://example.com/team/app.git']);
  return folder;
}

async function runTests() {
  console.log('\n=== Testing forget_state across the machines of a team ===\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-memory-forget-'));
  const homeA = path.join(root, 'home-a');
  const homeB = path.join(root, 'home-b');
  const project = makeCheckout(path.join(root, 'work', 'app'));
  const remote = path.join(root, 'team-remote');
  fs.mkdirSync(remote, { recursive: true });
  git(remote, ['init', '--bare', '-q']);
  git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  const initA = teamCli(homeA, ['init', '--backend', 'git', '--remote', remote, '--no-autosync']);
  const key = /([0-9a-f]{64})/.exec(initA);
  assert.ok(key, `the init of the first machine prints the team key:\n${initA}`);
  teamCli(homeB, ['init', '--backend', 'git', '--remote', remote, '--key', key[1], '--no-autosync']);

  const servers = [];
  const start = home => {
    const server = startMemoryServer({ home, projectDir: project, env: { EGC_MEMORY_PUSH_DELAY_MS: '60000' } });
    servers.push(server);
    return server;
  };

  try {
    const a = start(homeA);
    await initialize(a, 'machine-a');

    await test('nothing is forgotten without confirm, and a project without state has nothing to forget', async () => {
      const refused = await callTool(a, 'forget_state', { project_path: project });
      assert.ok(refused.includes('needs confirm: true'), refused);
      const nothing = await callTool(a, 'forget_state', { project_path: project, confirm: true });
      assert.ok(nothing.includes('Nothing to forget'), nothing);
    });

    await test('a document of the older layout, keyed by the path, is forgotten too, and nothing of it stays on disk', async () => {
      const { flatStateFile } = require(path.join(path.dirname(MEMORY_SERVER), 'branch-state.js'));
      const flat = flatStateFile(path.join(homeA, '.egc', 'state'), project);
      fs.mkdirSync(path.dirname(flat), { recursive: true });
      fs.writeFileSync(flat, `# Project State\nproject: ${project}\nauthor: old\nupdated: ${new Date(Date.now() - 60000).toISOString()}\n\n## Context\n\nThe old layout.\n\n## Active Decisions\n- legacy secret\n\n## Do Not Repeat\n\n## Preferences\n\n## Next Session\n`);
      assert.ok((await callTool(a, 'get_state', { project_path: project })).includes('legacy secret'), 'the document of the older layout is read');
      const forgotten = await callTool(a, 'forget_state', { project_path: project, confirm: true });
      assert.ok(forgotten.includes('Project memory forgotten'), forgotten);
      assert.ok(!(await callTool(a, 'get_state', { project_path: project })).includes('legacy secret'), 'the memory is forgotten');
      assert.ok(!fs.readFileSync(flat, 'utf8').includes('legacy secret'), 'nothing of the older layout stays in its file');
      // On a branch without a document of its own, the document read in its
      // place is the one of the older layout: the mark, so no state and
      // nothing more to forget.
      git(project, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
      try {
        const onOther = await callTool(a, 'get_state', { project_path: project });
        assert.ok(onOther.includes('was forgotten on') && !onOther.includes('legacy secret'), `the file of the older layout became the mark too:\n${onOther}`);
        assert.ok((await callTool(a, 'forget_state', { project_path: project, confirm: true })).includes('Nothing to forget'), 'nothing more to forget on a branch that reads the mark');
      } finally {
        git(project, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      }
      // The branch holds its mark already and a document of the older layout
      // turns up live beside it: forgetting again marks that one too.
      fs.rmSync(`${flat}.hmac`, { force: true });
      fs.chmodSync(flat, 0o600);
      fs.writeFileSync(flat, `# Project State\nproject: ${project}\nauthor: old\nupdated: ${new Date(Date.now() - 30000).toISOString()}\n\n## Context\n\nThe old layout again.\n\n## Active Decisions\n- legacy secret two\n\n## Do Not Repeat\n\n## Preferences\n\n## Next Session\n`);
      assert.ok((await callTool(a, 'forget_state', { project_path: project, confirm: true })).includes('Project memory forgotten'), 'the document of the older layout beside the mark is forgotten');
      git(project, ['symbolic-ref', 'HEAD', 'refs/heads/other']);
      try {
        const onOther = await callTool(a, 'get_state', { project_path: project });
        assert.ok(onOther.includes('was forgotten on') && !onOther.includes('legacy secret two'), `and reads as the mark on a branch without a document of its own:\n${onOther}`);
      } finally {
        git(project, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      }
    });

    await test('a document forgotten on one machine reads as no state there and, after a sync each way, on the other; a write after it starts anew and comes back', async () => {
      // A context file of the project with a memory block written earlier:
      // the forget empties the block whether or not a write could refresh
      // it, and keeps the rest of the file.
      const claudeFile = path.join(project, 'CLAUDE.md');
      fs.writeFileSync(claudeFile, '# Project\n\nNotes of the person.\n\n<!-- egc:start -->\n## EGC Project Memory\n\n**Active decisions:**\n- decision one\n<!-- egc:end -->\n');
      await callTool(a, 'update_state', { project_path: project, context: 'The app, remembered.', decisions: [{ what: 'decision one', why: 'because' }] });
      teamCli(homeA, ['sync']);
      teamCli(homeB, ['sync']);
      const b = start(homeB);
      await initialize(b, 'machine-b');
      assert.ok((await callTool(b, 'get_state', { project_path: project })).includes('The app, remembered.'), 'the other machine holds the document');

      const forgotten = await callTool(a, 'forget_state', { project_path: project, confirm: true });
      assert.ok(forgotten.includes('Project memory forgotten'), forgotten);
      const onA = await callTool(a, 'get_state', { project_path: project });
      assert.ok(onA.includes('was forgotten on') && !onA.includes('The app, remembered.'), `the machine that forgot reads no state:\n${onA}`);
      const mirror = fs.readFileSync(claudeFile, 'utf8');
      assert.ok(!mirror.includes('decision one') && mirror.includes('Notes of the person.') && mirror.includes('<!-- egc:start -->'), `the memory block of the context file was emptied and the rest of the file kept:\n${mirror}`);
      assert.ok((await callTool(a, 'forget_state', { project_path: project, confirm: true })).includes('Nothing to forget'), 'forgetting twice is nothing');

      teamCli(homeA, ['sync']);
      teamCli(homeB, ['sync']);
      const onB = await callTool(b, 'get_state', { project_path: project });
      assert.ok(onB.includes('was forgotten on') && !onB.includes('The app, remembered.'), `the other machine reads no state after the sync:\n${onB}`);

      await callTool(b, 'update_state', { project_path: project, context: 'The app, started anew.' });
      const anewOnB = await callTool(b, 'get_state', { project_path: project });
      assert.ok(anewOnB.includes('The app, started anew.') && !anewOnB.includes('forgotten'), `a write after the deletion starts the memory anew:\n${anewOnB}`);
      teamCli(homeB, ['sync']);
      teamCli(homeA, ['sync']);
      const backOnA = await callTool(a, 'get_state', { project_path: project });
      assert.ok(backOnA.includes('The app, started anew.') && !backOnA.includes('forgotten'), `the new document reaches the machine that forgot:\n${backOnA}`);
      assert.ok(!backOnA.includes('decision one'), 'what was forgotten does not come back with it');
      await b.stop();
    });

    await test('the user-wide memory can be forgotten too, and the appendix carries nothing of it', async () => {
      await callTool(a, 'update_state', { project_path: project, scope: 'global', preferences: ['short answers'] });
      assert.ok((await callTool(a, 'get_state', { project_path: project })).includes('short answers'), 'the appendix carries the preference');
      const forgotten = await callTool(a, 'forget_state', { scope: 'global', confirm: true });
      assert.ok(forgotten.includes('User-wide memory forgotten'), forgotten);
      assert.ok(!(await callTool(a, 'get_state', { project_path: project })).includes('short answers'), 'the appendix carries nothing of a memory forgotten');
      assert.ok((await callTool(a, 'forget_state', { scope: 'global', confirm: true })).includes('Nothing to forget'), 'forgetting the user-wide memory twice is nothing');
    });

    await a.stop();
  } finally {
    for (const server of servers) await server.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
