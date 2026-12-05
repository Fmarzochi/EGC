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
const { readStateFileDecrypted } = require('../scripts/lib/state-crypto');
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

      // The document the fork wrote on its own was written again as the
      // merged one: a clone of the fork that has not named the upstream
      // reads the same memory.
      unnameUpstream(fork);
      try {
        const own = await callTool(server, 'get_state', { project_path: fork });
        for (const entry of ['original decision', 'fork decision', 'joined decision']) {
          assert.ok(own.includes(entry), `the address the fork had on its own holds ${entry}:\n${own}`);
        }
      } finally {
        nameUpstream(fork);
      }
      // A second write folds nothing twice: the two documents are one.
      await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'second write', why: 'the fold is idempotent' }] });
      const twice = await callTool(server, 'get_state', { project_path: fork });
      assert.strictEqual(twice.split('fork decision').length, 2, `the entry of the fork appears once:\n${twice}`);
    });

    await test('what a clone of the fork without the upstream forgot stays forgotten at the next write of the fork, and a legacy file of a branch with the same sanitized name is left alone', async () => {
      // The clone without the upstream forgets: its mark lands under the
      // address of the fork. The next write of the fork named by the upstream
      // starts anew instead of bringing the forgotten entries back.
      unnameUpstream(fork);
      assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Project memory forgotten'));
      nameUpstream(fork);
      await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'after the forget of the clone', why: 'the mark of the clone leads' }] });
      for (const checkout of [fork, original]) {
        const state = await callTool(server, 'get_state', { project_path: checkout });
        assert.ok(state.includes('after the forget of the clone') && !state.includes('joined decision') && !state.includes('fork decision'), `the memory started anew for ${path.basename(checkout)}:\n${state}`);
      }
      unnameUpstream(fork);
      try {
        const own = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(own.includes('after the forget of the clone') && !own.includes('fork decision'), `and the address the fork had on its own holds the new memory only:\n${own}`);
      } finally {
        nameUpstream(fork);
      }

      // A file of the older layout named by the sanitized name of the branch
      // joins when its header names this branch, and is left alone when it
      // names another branch that sanitizes alike (feat/login and feat-login).
      const built = require(path.join(path.dirname(MEMORY_SERVER), 'branch-state.js'));
      const legacyFile = path.join(home, '.egc', 'state', built.projectSlug(fork), `${built.sanitizeBranchName('feat-login')}.md`);
      const legacyDoc = (branchName, entry) => `# Project State\nproject: ${fork}\nbranch: ${branchName}\nauthor: old\nupdated: ${new Date(Date.now() - 60000).toISOString()}\n\n## Context\n\nThe older layout.\n\n## Active Decisions\n- ${entry}\n\n## Do Not Repeat\n\n## Preferences\n\n## Next Session\n`;
      git(fork, ['symbolic-ref', 'HEAD', 'refs/heads/feat-login']);
      try {
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'dash decision', why: 'written on feat-login' }] });
        fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
        fs.writeFileSync(legacyFile, legacyDoc('feat-login', 'legacy dash decision'));
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'dash two', why: 'written on feat-login again' }] });
        const joined = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(joined.includes('legacy dash decision') && joined.includes('dash two'), `the file of the older layout of this branch joined:\n${joined}`);
        // Read through the server, with the upstream unnamed and the document
        // under the address of the fork set aside, the file of the older
        // layout is the one read: it holds the merged document.
        const forkKeyed = path.join(home, '.egc', 'state', built.projectIdentity(fork).fork.key, `${built.branchStateKey('feat-login')}.md`);
        const aside = fs.existsSync(forkKeyed);
        unnameUpstream(fork);
        if (aside) fs.renameSync(forkKeyed, `${forkKeyed}.aside`);
        try {
          const throughLegacy = await callTool(server, 'get_state', { project_path: fork });
          assert.ok(throughLegacy.includes('legacy dash decision') && throughLegacy.includes('dash decision') && throughLegacy.includes('dash two'), `the file of the older layout was written again as the merged document:\n${throughLegacy}`);
        } finally {
          if (aside) fs.renameSync(`${forkKeyed}.aside`, forkKeyed);
          nameUpstream(fork);
        }

        const otherBranchText = legacyDoc('feat/login', 'slash decision');
        fs.chmodSync(legacyFile, 0o600);
        fs.writeFileSync(legacyFile, otherBranchText);
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'dash three', why: 'written on feat-login once more' }] });
        const apart = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(apart.includes('dash three') && !apart.includes('slash decision'), `the document of the other branch did not join:\n${apart}`);
        assert.strictEqual(fs.readFileSync(legacyFile, 'utf8'), otherBranchText, 'and was left as it was');
        // A forget on this branch leaves the document of the other branch alone too.
        assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Project memory forgotten'));
        assert.strictEqual(fs.readFileSync(legacyFile, 'utf8'), otherBranchText, 'the forget left the document of the other branch as it was');
        assert.ok((await callTool(server, 'get_state', { project_path: fork })).includes('was forgotten on'), 'and this branch reads the mark');
      } finally {
        git(fork, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      }
    });

    await test('a fork forgets under the address it had on its own too, so a clone that has not named the upstream forgets with it', async () => {
      const built = require(path.join(path.dirname(MEMORY_SERVER), 'branch-state.js'));
      const stateDir = path.join(home, '.egc', 'state');
      const file = `${built.branchStateKey('main')}.md`;
      const ofOriginal = path.join(stateDir, built.projectKey(original), file);
      const ofFork = path.join(stateDir, built.projectIdentity(fork).fork.key, file);
      assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Project memory forgotten'));
      assert.ok((await callTool(server, 'get_state', { project_path: original })).includes('was forgotten on'), 'the original reads the mark');
      unnameUpstream(fork);
      try {
        const own = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(own.includes('was forgotten on') && !own.includes('fork decision'), `the address the fork had on its own holds the mark too:\n${own}`);
      } finally {
        nameUpstream(fork);
      }
      // A second forget writes nothing: both marks stay byte for byte.
      const marks = [ofOriginal, ofFork].map(mark => fs.readFileSync(mark));
      assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Nothing to forget'), 'forgetting twice is nothing');
      assert.ok([ofOriginal, ofFork].every((mark, index) => fs.readFileSync(mark).equals(marks[index])), 'and the marks were not written again');
      // A clone that has not named the upstream writes a memory under the
      // address of the fork; the fork forgets it: the mark under the address
      // of the original is written again, to retire those entries too.
      unnameUpstream(fork);
      try {
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'clone decision', why: 'written by the clone after the forget' }] });
      } finally {
        nameUpstream(fork);
      }
      assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Project memory forgotten'), 'the memory of the clone is forgotten');
      assert.ok(!fs.readFileSync(ofOriginal).equals(marks[0]), 'the mark of the original carries the entries of the clone as retired');
      unnameUpstream(fork);
      try {
        assert.ok((await callTool(server, 'get_state', { project_path: fork })).includes('was forgotten on'), 'the address of the fork holds the mark again');
      } finally {
        nameUpstream(fork);
      }
      // The original writes while the address of the fork holds a mark; the
      // next forget in the fork writes that mark again, carrying the entries
      // of the original as retired.
      await callTool(server, 'update_state', { project_path: original, decisions: [{ what: 'original anew', why: 'written by the original after the forget' }] });
      const stateDoc = require(path.join(path.dirname(MEMORY_SERVER), 'state-doc.js'));
      const keyFile = path.join(home, '.egc', 'encryption.key');
      const document = file => stateDoc.parseStateDocument(readStateFileDecrypted(file, keyFile));
      const entryOfOriginal = Object.values(document(ofOriginal).sections).flat().find(line => line.includes('original anew'));
      assert.ok(entryOfOriginal, 'the document of the original holds the new entry');
      assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Project memory forgotten'), 'the memory of the original is forgotten from the fork');
      const retiredByFork = stateDoc.parseRetired(stateDoc.headerValue(document(ofFork), 'retired')).map(mark => mark.hash);
      assert.ok(retiredByFork.includes(stateDoc.entryHash(entryOfOriginal)), 'the mark under the address of the fork retires the entry of the original');
      await callTool(server, 'update_state', { project_path: fork, context: 'Started anew after the forget.', decisions: [{ what: 'anew', why: 'after the forget' }] });
      const anew = await callTool(server, 'get_state', { project_path: original });
      assert.ok(anew.includes('anew') && !anew.includes('fork decision') && !anew.includes('clone decision') && !anew.includes('original anew'), `the memory starts anew for both:\n${anew}`);
      // A branch without a document of its own starts from the document of
      // the default branch, in a fork as anywhere.
      git(fork, ['symbolic-ref', 'HEAD', 'refs/heads/feat/inherits']);
      try {
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'on the new branch', why: 'first write there' }] });
        const inherited = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(inherited.includes('anew') && inherited.includes('on the new branch'), `the first write on a branch keeps the memory of the default branch:\n${inherited}`);
      } finally {
        git(fork, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      }
      // A forget on a branch without a document of its own forgets what that
      // branch reads, and the default branch keeps its memory.
      git(fork, ['symbolic-ref', 'HEAD', 'refs/heads/feat/forgets-inherited']);
      try {
        assert.ok((await callTool(server, 'forget_state', { project_path: fork, confirm: true })).includes('Project memory forgotten'), 'the memory read from the default branch is forgotten on this branch');
        assert.ok((await callTool(server, 'get_state', { project_path: fork })).includes('was forgotten on'), 'and this branch reads the mark');
      } finally {
        git(fork, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
      }
      assert.ok((await callTool(server, 'get_state', { project_path: fork })).includes('anew'), 'while the default branch keeps its memory');
    });

    await test('a document of the older layout of the fork joins too, and a lesson the fork saved on its own is found from the original after the next start', async () => {
      const built = require(path.join(path.dirname(MEMORY_SERVER), 'branch-state.js'));
      const slugFile = path.join(home, '.egc', 'state', built.projectSlug(fork), `${built.sanitizeBranchName('main')}.md`);
      fs.mkdirSync(path.dirname(slugFile), { recursive: true });
      fs.writeFileSync(slugFile, `# Project State\nproject: ${fork}\nbranch: main\nauthor: old\nupdated: ${new Date(Date.now() - 120000).toISOString()}\n\n## Context\n\nThe old layout of the fork.\n\n## Active Decisions\n- slug decision\n\n## Do Not Repeat\n\n## Preferences\n\n## Next Session\n`);
      await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'after slug', why: 'folds the older layout too' }] });
      const state = await callTool(server, 'get_state', { project_path: fork });
      assert.ok(state.includes('slug decision') && state.includes('after slug'), `the document of the older layout joined:\n${state}`);
      unnameUpstream(fork);
      try {
        const own = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(own.includes('slug decision') && own.includes('after slug'), `and the addresses the fork had on its own hold the merged document:\n${own}`);
      } finally {
        nameUpstream(fork);
      }

      // A detached checkout of the fork: its document for the commit joins
      // the one of the original for that commit, and stays current too.
      git(fork, ['-c', 'user.email=test@test', '-c', 'user.name=test', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'detached']);
      const commit = git(fork, ['rev-parse', 'HEAD']);
      git(fork, ['checkout', '-q', '--detach', commit]);
      try {
        unnameUpstream(fork);
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'detached fork decision', why: 'written detached, on its own' }] });
        nameUpstream(fork);
        await callTool(server, 'update_state', { project_path: fork, decisions: [{ what: 'detached joined', why: 'written detached, named by the upstream' }] });
        const detached = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(detached.includes('detached fork decision') && detached.includes('detached joined'), `the detached documents are one:\n${detached}`);
        unnameUpstream(fork);
        const ownDetached = await callTool(server, 'get_state', { project_path: fork });
        assert.ok(ownDetached.includes('detached fork decision') && ownDetached.includes('detached joined'), `and the address the fork had on its own holds both:\n${ownDetached}`);
      } finally {
        nameUpstream(fork);
        git(fork, ['checkout', '-q', 'main']);
      }

      unnameUpstream(fork);
      const forkOnItsOwn = startMemoryServer({ home, projectDir: fork });
      try {
        await initialize(forkOnItsOwn, 'machine-a-fork');
        await callTool(forkOnItsOwn, 'lesson_save', { content: 'the fork learned to run the tests twice', context: 'a lesson of the fork on its own' });
      } finally {
        await forkOnItsOwn.stop();
      }
      nameUpstream(fork);
      const originalServer = startMemoryServer({ home, projectDir: original });
      try {
        await initialize(originalServer, 'machine-a-original');
        const recalled = await callTool(originalServer, 'lesson_recall', { query: 'run the tests twice' });
        assert.ok(recalled.includes('run the tests twice'), `the lesson of the fork is found from the original once the server started again:\n${recalled}`);
      } finally {
        await originalServer.stop();
      }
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
