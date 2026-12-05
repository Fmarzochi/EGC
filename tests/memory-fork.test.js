/**
 * A fork shares the memory of the repository it was forked from. Against the
 * built memory server, one home: a checkout of the original and a checkout
 * of the fork, which starts as a project of its own and then names its
 * upstream. From then on the two read one memory; the document the fork
 * wrote on its own joins the memory at the next write of the fork, once.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const { MEMORY_SERVER, startMemoryServer, initialize, callTool } = require('./fixtures/memory-server-client');
const { suiteEnv } = require('./fixtures/suite-env');

if (!fs.existsSync(MEMORY_SERVER)) {
  console.log(`[SKIP] memory server build not found under ${path.dirname(MEMORY_SERVER)}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

const BASE_ENV = suiteEnv(process.env);
// Fixed git locations before a PATH lookup.
const GIT_BIN = [
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
  String.raw`C:\Program Files\Git\cmd\git.exe`,
].find(candidate => fs.existsSync(candidate)) || 'git';
const ORIGINAL = 'https://github.com/Owner/Repo.git';
const FORK = 'https://github.com/Someone/Repo.git';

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

function makeCheckout(folder, remoteUrl) {
  fs.mkdirSync(folder, { recursive: true });
  git(folder, ['init', '-q', '-b', 'main']);
  git(folder, ['remote', 'add', 'origin', remoteUrl]);
  return folder;
}

// The upstream of the fork, written as git writes it, so the test does not
// depend on git being able to run a remote command.
const UPSTREAM_LINES = '[remote "upstream"]\n\turl = git@github.com:Owner/Repo.git\n\tfetch = +refs/heads/*:refs/remotes/upstream/*\n';
function nameUpstream(fork) {
  fs.appendFileSync(path.join(fork, '.git', 'config'), UPSTREAM_LINES);
}
function unnameUpstream(fork) {
  const configFile = path.join(fork, '.git', 'config');
  fs.writeFileSync(configFile, fs.readFileSync(configFile, 'utf8').replace(UPSTREAM_LINES, ''));
}

async function runTests() {
  console.log('\n=== Testing the memory of a fork and of the repository it was forked from ===\n');
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'egc-memory-fork-')));
  const home = path.join(root, 'home');
  const original = makeCheckout(path.join(root, 'work', 'original'), ORIGINAL);
  const fork = makeCheckout(path.join(root, 'work', 'fork'), FORK);
  const server = startMemoryServer({ home, projectDir: fork });

  try {
    await initialize(server, 'machine-a');

    await test('a fork that names its upstream reads the memory of the original, and its own notes join at its next write, once', async () => {
      await callTool(server, 'update_state', { project_path: fork, context: 'The fork, on its own.', decisions: [{ what: 'fork decision', why: 'made in the fork' }] });
      await callTool(server, 'update_state', { project_path: original, context: 'The original.', decisions: [{ what: 'original decision', why: 'made in the original' }] });
      assert.ok(!(await callTool(server, 'get_state', { project_path: fork })).includes('original decision'), 'two projects, two memories, before the upstream is named');

      nameUpstream(fork);
      const named = await callTool(server, 'get_state', { project_path: fork });
      assert.ok(named.includes('original decision'), `the fork reads the memory of the original:\n${named}`);

      await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'joined decision', why: 'written in the fork, read by both' }] });
      const afterWrite = await callTool(server, 'get_state', { project_path: fork });
      for (const entry of ['original decision', 'fork decision', 'joined decision']) {
        assert.ok(afterWrite.includes(entry), `the memory holds ${entry} after the write of the fork:\n${afterWrite}`);
      }
      const onOriginal = await callTool(server, 'get_state', { project_path: original });
      assert.ok(onOriginal.includes('fork decision') && onOriginal.includes('joined decision'), `the original reads what the fork wrote:\n${onOriginal}`);

      // The document the fork wrote on its own became a mark: without the
      // upstream it reads as no state, so it is not folded a second time.
      unnameUpstream(fork);
      try {
        const own = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(own.includes('was forgotten on') && !own.includes('fork decision'), `the own document of the fork became a mark:\n${own}`);
      } finally {
        nameUpstream(fork);
      }
      assert.ok((await callTool(server, 'get_state', { project_path: fork })).includes('joined decision'), 'and the shared memory stands');
    });

    await server.stop();
  } finally {
    await server.stop();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
