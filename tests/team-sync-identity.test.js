/**
 * Team sync identity (#2063): the same repository under two different paths
 * on two machines is one project. A state document is keyed by the normalized
 * origin remote of the repository, so what one machine writes is read by the
 * other for its own path after a sync, and nothing in the shared tree names a
 * local path or the remote URL. Runs against the built memory server modules.
 */
'use strict';

const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execSync } = require('child_process');
const { pathToFileURL } = require('url');

const BUILD = path.join(__dirname, '..', 'mcp', 'servers', 'egc-memory', 'build');
const REMOTE_HTTPS = 'https://github.com/Owner/Repo.git';
const REMOTE_SSH = 'git@github.com:Owner/Repo.git';

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function git(cwd, args) {
  execSync(`git ${args}`, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
}

// A checkout of the repository at `remoteUrl`, at the path a machine would
// hold it: two of these with the same remote under different paths stand
// for the two machines.
function makeCheckout(root, relativePath, remoteUrl) {
  const repo = path.join(root, relativePath);
  fs.mkdirSync(repo, { recursive: true });
  git(repo, 'init -q');
  fs.writeFileSync(path.join(repo, 'README.md'), 'test repo\n');
  git(repo, 'add README.md');
  git(repo, '-c user.email=test@test -c user.name=test -c commit.gpgsign=false commit -q -m initial');
  git(repo, 'checkout -q -B main');
  git(repo, `remote add origin ${remoteUrl}`);
  return repo;
}

function doc(projectPath, updated, body) {
  return `# Project State\nproject: ${projectPath}\nbranch: main\nauthor: test\nupdated: ${updated}\n\n## Context\n${body}\n`;
}

function writeSealed(encryption, filePath, content, key) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  encryption.writeStateFile(filePath, content, key);
}

async function runTests() {
  console.log('\n=== Testing team sync project identity ===\n');
  let branchState;
  let teamSync;
  let encryption;
  let envelope;
  try {
    branchState = await import(pathToFileURL(path.join(BUILD, 'branch-state.js')).href);
    teamSync = await import(pathToFileURL(path.join(BUILD, 'sync', 'TeamSync.js')).href);
    encryption = await import(pathToFileURL(path.join(BUILD, 'encryption.js')).href);
    envelope = await import(pathToFileURL(path.join(BUILD, 'sync', 'envelope.js')).href);
  } catch (error) {
    console.error(`[SKIP] Could not import the memory server build: ${error.message}. Run 'npm run build' in mcp/servers/egc-memory first.`);
    process.exit(0);
  }
  let passed = 0;
  let failed = 0;
  const run = (name, fn) => {
    if (test(name, fn)) passed++; else failed++;
  };

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-team-identity-'));
  try {
    const syncDir = path.join(dir, 'sync', 'state');
    const stateA = path.join(dir, 'home-a', '.egc', 'state');
    const stateB = path.join(dir, 'home-b', '.egc', 'state');
    const repoA = makeCheckout(dir, path.join('linux', 'Projetos', 'EGC'), REMOTE_HTTPS);
    const repoB = makeCheckout(dir, path.join('mac', 'Projects', 'egc-clone'), REMOTE_SSH);
    const teamKey = crypto.randomBytes(32);
    const keyA = crypto.randomBytes(32);
    const keyB = crypto.randomBytes(32);

    run('the document of a repository is named by its remote identity, the same on both machines, with no path and no URL in the name', () => {
      const fileA = branchState.resolveStateWrite(stateA, repoA, 'main');
      const relative = path.relative(stateA, fileA);
      assert.match(relative.split(path.sep)[0], /^Repo--[0-9a-f]{64}$/, 'the readable name of the repository bound to the hash of its identity');
      for (const piece of ['linux', 'Projetos', 'EGC', 'github', 'Owner', 'mac', 'egc-clone']) {
        assert.ok(!relative.includes(piece), `${piece} is not in the name of the document`);
      }
      assert.strictEqual(path.relative(stateB, branchState.resolveStateWrite(stateB, repoB, 'main')), relative, 'the other machine names the same document the same way, from another path and another form of the URL');
    });

    run('after one sync each way, each machine reads the decision of the other for its own path', () => {
      const fileA = branchState.resolveStateWrite(stateA, repoA, 'main');
      writeSealed(encryption, fileA, doc(repoA, '2026-11-07T10:00:00.000Z', 'decided on machine A'), keyA);
      assert.strictEqual(teamSync.stageTeamState(stateA, syncDir, teamKey, keyA), 1);
      assert.deepStrictEqual(fs.readdirSync(syncDir), [path.basename(path.dirname(fileA))], 'the shared tree holds the keyed directory and nothing named after the path');

      const toB = teamSync.mergeTeamStateFrom(syncDir, stateB, teamKey, keyB);
      assert.strictEqual(toB.merged, 1, JSON.stringify(toB));
      const readB = branchState.resolveStateRead(stateB, repoB, 'main');
      assert.strictEqual(readB.source, 'branch', 'the second machine reads it as the state of its own checkout');
      assert.ok(encryption.readStateFile(readB.filePath, keyB).includes('decided on machine A'));

      const fileB = branchState.resolveStateWrite(stateB, repoB, 'main');
      assert.strictEqual(fileB, readB.filePath, 'the second machine writes where it read');
      writeSealed(encryption, fileB, doc(repoB, '2026-11-07T11:00:00.000Z', 'decided on machine A\ndecided on machine B'), keyB);
      assert.strictEqual(teamSync.stageTeamState(stateB, syncDir, teamKey, keyB), 1);
      const toA = teamSync.mergeTeamStateFrom(syncDir, stateA, teamKey, keyA);
      assert.strictEqual(toA.merged, 1, JSON.stringify(toA));
      const readA = branchState.resolveStateRead(stateA, repoA, 'main');
      assert.strictEqual(readA.filePath, fileA);
      const content = encryption.readStateFile(fileA, keyA);
      assert.ok(content.includes('decided on machine A'), 'the decision of the first machine is on the first machine');
      assert.ok(content.includes('decided on machine B'), 'and so is the decision of the second one');
    });

    run('a document an older version keyed by the path is shared under the key of its repository, so the other machine reads it for its own checkout', () => {
      const legacyRepoA = makeCheckout(dir, path.join('linux', 'old', 'legacy'), 'https://example.com/Legacy/Repo.git');
      const legacyRepoB = makeCheckout(dir, path.join('mac', 'elsewhere', 'legacy-clone'), 'git@example.com:Legacy/Repo.git');
      const legacyName = path.join(branchState.projectSlug(legacyRepoA), `${branchState.branchStateKey('main')}.md`);
      const legacyFile = path.join(stateA, legacyName);
      writeSealed(encryption, legacyFile, doc(legacyRepoA, '2026-11-07T09:00:00.000Z', 'before the identity'), keyA);
      assert.strictEqual(branchState.resolveStateRead(stateA, legacyRepoA, 'main').filePath, legacyFile, 'read where it is, with no manual step');
      const keyedFile = branchState.resolveStateWrite(stateA, legacyRepoA, 'main');
      assert.ok(!keyedFile.includes(branchState.projectSlug(legacyRepoA)), 'the next write of that project goes under its remote key');
      const keyedName = path.relative(stateA, keyedFile);

      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      assert.ok(fs.existsSync(path.join(syncDir, keyedName)), 'the legacy document is shared under the key of its repository');
      assert.ok(!fs.existsSync(path.join(syncDir, legacyName)), 'and not under the name of a folder of this machine');
      const toB = teamSync.mergeTeamStateFrom(syncDir, stateB, teamKey, keyB);
      assert.ok(toB.merged >= 1, JSON.stringify(toB));
      const readB = branchState.resolveStateRead(stateB, legacyRepoB, 'main');
      assert.strictEqual(readB.source, 'branch', 'the other machine reads it for its own checkout of that repository');
      assert.ok(encryption.readStateFile(readB.filePath, keyB).includes('before the identity'));

      teamSync.mergeTeamStateFrom(syncDir, stateA, teamKey, keyA);
      const readA = branchState.resolveStateRead(stateA, legacyRepoA, 'main');
      assert.strictEqual(readA.filePath, keyedFile, 'the sync back gives the first machine the keyed copy, which it reads from then on');
      assert.ok(encryption.readStateFile(keyedFile, keyA).includes('before the identity'));
      assert.ok(encryption.readStateFile(legacyFile, keyA).includes('before the identity'), 'the legacy document is left as it was');

      writeSealed(encryption, keyedFile, doc(legacyRepoA, '2026-11-07T12:00:00.000Z', 'after the identity'), keyA);
      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      const shared = fs.readFileSync(path.join(syncDir, keyedName), 'utf8');
      const opened = envelope.openEnvelope(shared, teamKey, keyedName);
      assert.ok(opened.includes('after the identity'), 'once a keyed document exists, the legacy one is not staged over it');
    });

    run('a fork named by the repository it was forked from keeps its own address current too, so a checkout of the original and a clone of the fork that has not named the upstream read one memory', () => {
      const forkA = makeCheckout(dir, path.join('linux', 'forks', 'repo'), 'https://example.com/Someone/Forked.git');
      fs.appendFileSync(path.join(forkA, '.git', 'config'), '[remote "upstream"]\n\turl = https://example.com/Owner/Forked.git\n');
      const originalB = makeCheckout(dir, path.join('mac', 'work', 'forked'), 'git@example.com:Owner/Forked.git');
      const forkB = makeCheckout(dir, path.join('mac', 'work', 'my-fork'), 'git@example.com:Someone/Forked.git');
      const identity = branchState.projectIdentity(forkA);
      assert.strictEqual(identity.key, branchState.projectKey(originalB), 'the fork and the original share one key');
      assert.strictEqual(identity.fork.key, branchState.projectKey(forkB), 'and the address of the fork is the key a clone without the upstream uses');
      const ownName = path.join(identity.fork.key, `${branchState.branchStateKey('main')}.md`);
      const keyedName = path.join(identity.key, `${branchState.branchStateKey('main')}.md`);
      writeSealed(encryption, path.join(stateA, ownName), doc(forkA, '2026-12-05T09:00:00.000Z', 'written in the fork on its own'), keyA);
      assert.strictEqual(branchState.resolveStateRead(stateA, forkA, 'main').filePath, path.join(stateA, ownName), 'read where it is until the fork is written again');
      assert.strictEqual(path.relative(stateA, branchState.resolveStateWrite(stateA, forkA, 'main')), keyedName, 'the next write goes under the key of the original');

      // What update_state writes in the fork once the upstream is named: the
      // merged document under the key of the original, and the same document
      // under the address the fork had on its own.
      const merged = doc(forkA, '2026-12-05T12:00:00.000Z', 'written in the fork, read by both');
      writeSealed(encryption, path.join(stateA, keyedName), merged, keyA);
      writeSealed(encryption, path.join(stateA, ownName), merged, keyA);
      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      assert.ok(fs.existsSync(path.join(syncDir, keyedName)) && fs.existsSync(path.join(syncDir, ownName)), 'both documents travel, each under its own name');
      const toB = teamSync.mergeTeamStateFrom(syncDir, stateB, teamKey, keyB);
      assert.ok(toB.merged >= 2, JSON.stringify(toB));
      assert.ok(encryption.readStateFile(branchState.resolveStateRead(stateB, originalB, 'main').filePath, keyB).includes('written in the fork, read by both'), 'the checkout of the original on the other machine reads it');
      assert.ok(encryption.readStateFile(branchState.resolveStateRead(stateB, forkB, 'main').filePath, keyB).includes('written in the fork, read by both'), 'and so does the clone of the fork that has not named the upstream');
    });

    run('a keyed document that arrives from the other machine first merges with the legacy one instead of shadowing it unread', () => {
      const remote = 'https://example.com/Second/Repo.git';
      const secondA = makeCheckout(dir, path.join('linux', 'second', 'app'), remote);
      const secondB = makeCheckout(dir, path.join('mac', 'second', 'clone'), remote);
      const legacyFile = path.join(stateA, branchState.projectSlug(secondA), `${branchState.branchStateKey('main')}.md`);
      writeSealed(encryption, legacyFile, doc(secondA, '2026-11-07T11:00:00.000Z', 'decided on A before the upgrade'), keyA);
      const keyedB = branchState.resolveStateWrite(stateB, secondB, 'main');
      writeSealed(encryption, keyedB, doc(secondB, '2026-11-07T10:00:00.000Z', 'decided on B after the upgrade'), keyB);
      assert.ok(teamSync.stageTeamState(stateB, syncDir, teamKey, keyB) >= 1);

      const toA = teamSync.mergeTeamStateFrom(syncDir, stateA, teamKey, keyA);
      assert.ok(toA.merged >= 1, JSON.stringify(toA));
      const keyedA = branchState.resolveStateWrite(stateA, secondA, 'main');
      assert.ok(fs.existsSync(keyedA), 'the keyed document now exists on the first machine');
      assert.ok(encryption.readStateFile(keyedA, keyA).includes('decided on A before the upgrade'), 'and it carries the newer legacy state, which was never read by the other machine');
      assert.strictEqual(branchState.resolveStateRead(stateA, secondA, 'main').filePath, keyedA);

      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      const toB = teamSync.mergeTeamStateFrom(syncDir, stateB, teamKey, keyB);
      assert.ok(toB.merged >= 1, JSON.stringify(toB));
      assert.ok(encryption.readStateFile(keyedB, keyB).includes('decided on A before the upgrade'), 'the other machine reads it after the next sync');
    });

    run('a pre-hash main.md is not shared next to the hashed document of the same branch, and two legacy checkouts of one repository share the newer', () => {
      const remote = 'https://example.com/Third/Repo.git';
      const third = makeCheckout(dir, path.join('linux', 'third', 'app'), remote);
      const key = branchState.projectKey(third);
      writeSealed(encryption, path.join(stateA, key, `${branchState.branchStateKey('main')}.md`), doc(third, '2026-11-07T12:00:00.000Z', 'hashed and keyed'), keyA);
      writeSealed(encryption, path.join(stateA, branchState.projectSlug(third), 'main.md'), doc(third, '2026-11-07T13:00:00.000Z', 'pre-hash main.md'), keyA);
      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      assert.ok(!fs.existsSync(path.join(syncDir, key, 'main.md')), 'the pre-hash file of a branch that has a hashed keyed document is not shared');

      const remoteTwice = 'https://example.com/Fourth/Repo.git';
      const cloneOne = makeCheckout(dir, path.join('linux', 'fourth', 'one'), remoteTwice);
      const cloneTwo = makeCheckout(dir, path.join('linux', 'fourth', 'two'), remoteTwice);
      const branchName = `${branchState.branchStateKey('main')}.md`;
      writeSealed(encryption, path.join(stateA, branchState.projectSlug(cloneOne), branchName), doc(cloneOne, '2026-11-07T10:00:00.000Z', 'older clone'), keyA);
      writeSealed(encryption, path.join(stateA, branchState.projectSlug(cloneTwo), branchName), doc(cloneTwo, '2026-11-07T11:00:00.000Z', 'newer clone'), keyA);
      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      const sharedName = path.join(branchState.projectKey(cloneOne), branchName);
      const opened = envelope.openEnvelope(fs.readFileSync(path.join(syncDir, sharedName), 'utf8'), teamKey, sharedName);
      assert.ok(opened.includes('newer clone'), 'the newer of the two legacy documents is the one shared');
    });

    run('a pre-hash branch file and a flat file of the versions before branches take the hashed name of their branch, so they meet the keyed document', () => {
      const remote = 'https://example.com/Fifth/Repo.git';
      const fifthA = makeCheckout(dir, path.join('linux', 'fifth', 'app'), remote);
      const fifthB = makeCheckout(dir, path.join('mac', 'fifth', 'clone'), remote);
      const hashedMain = `${branchState.branchStateKey('main')}.md`;
      writeSealed(encryption, path.join(stateA, branchState.projectSlug(fifthA), 'main.md'), doc(fifthA, '2026-11-07T11:00:00.000Z', 'pre-hash on A'), keyA);
      const keyedB = path.join(stateB, branchState.projectKey(fifthB), hashedMain);
      writeSealed(encryption, keyedB, doc(fifthB, '2026-11-07T10:00:00.000Z', 'hashed on B'), keyB);
      teamSync.stageTeamState(stateB, syncDir, teamKey, keyB);
      teamSync.mergeTeamStateFrom(syncDir, stateA, teamKey, keyA);
      const keyedA = path.join(stateA, branchState.projectKey(fifthA), hashedMain);
      assert.ok(fs.existsSync(keyedA), 'the hashed document lands on A');
      assert.ok(encryption.readStateFile(keyedA, keyA).includes('pre-hash on A'), 'merged with the newer pre-hash document, under the hashed name');
      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      assert.ok(!fs.existsSync(path.join(syncDir, branchState.projectKey(fifthA), 'main.md')), 'nothing is shared under the pre-hash name');

      const sixth = makeCheckout(dir, path.join('linux', 'sixth', 'app'), 'https://example.com/Sixth/Repo.git');
      const flatDoc = `# Project State\nproject: ${sixth}\nauthor: test\nupdated: 2026-11-07T09:00:00.000Z\n\n## Context\nflat, before branches\n`;
      writeSealed(encryption, path.join(stateA, `${branchState.projectSlug(sixth)}.md`), flatDoc, keyA);
      teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
      const sharedFlat = path.join(branchState.projectKey(sixth), hashedMain);
      assert.ok(fs.existsSync(path.join(syncDir, sharedFlat)), 'a flat document is shared as the document of the default branch');
      assert.ok(!fs.existsSync(path.join(syncDir, `${branchState.projectKey(sixth)}.md`)), 'and not as a flat file under the key');

      if (process.platform !== 'win32') {
        const seventh = makeCheckout(dir, path.join('linux', 'seventh', 'app'), 'https://example.com/Seventh/Repo.git');
        writeSealed(encryption, path.join(stateA, branchState.projectSlug(seventh), hashedMain), doc(seventh, '2026-11-07T08:00:00.000Z', 'legacy behind a planted link'), keyA);
        const keyedDir = path.join(stateA, branchState.projectKey(seventh));
        fs.mkdirSync(keyedDir, { recursive: true });
        fs.symlinkSync(path.join(dir, 'elsewhere.md'), path.join(keyedDir, hashedMain));
        teamSync.stageTeamState(stateA, syncDir, teamKey, keyA);
        const sharedSeventh = path.join(branchState.projectKey(seventh), hashedMain);
        assert.ok(fs.existsSync(path.join(syncDir, sharedSeventh)), 'a link planted at the keyed path does not pass for the keyed document, so the legacy one is still shared');
        assert.ok(envelope.openEnvelope(fs.readFileSync(path.join(syncDir, sharedSeventh), 'utf8'), teamKey, sharedSeventh).includes('legacy behind a planted link'));
      }
    });

    const countingProbes = () => {
      const counted = { presence: 0, exists: 0, realpath: 0 };
      const base = {
        exists: target => { counted.exists += 1; return branchState.LIVE_PROBES.exists(target); },
        presence: target => { counted.presence += 1; return branchState.LIVE_PROBES.presence(target); },
        realpath: target => { counted.realpath += 1; return branchState.LIVE_PROBES.realpath(target); },
      };
      return { counted, probes: branchState.memoizedProbes(base) };
    };
    const ancestorsOf = target => {
      let count = 0;
      for (let current = path.resolve(target); ; current = path.dirname(current)) {
        count += 1;
        if (path.dirname(current) === current) return count;
      }
    };

    run('the memoized probes ask the filesystem once per path, nothing under a directory the machine does not have, and change no identity', () => {
      const { counted, probes } = countingProbes();
      const fakeHome = path.join(dir, 'home');
      fs.mkdirSync(fakeHome, { recursive: true });
      const elsewhere = path.join(fakeHome, `nowhere-${crypto.randomBytes(4).toString('hex')}`, 'felipe', 'Projetos');
      const foreign = Array.from({ length: 300 }, (_, i) => path.join(elsewhere, `project-${i}`));
      for (const projectPath of foreign) {
        assert.deepStrictEqual(branchState.projectIdentity(projectPath, probes), branchState.projectIdentity(projectPath), `the identity of ${projectPath} is the same with the memo`);
      }
      assert.strictEqual(counted.presence, 2 * ancestorsOf(fakeHome) + 1, `three hundred paths under a directory that is not there cost one lookup per existing ancestor, one for its .git and one for the missing directory, not ${counted.presence}`);
      assert.strictEqual(counted.exists, 0, 'existence is answered from the presence already asked');
      assert.strictEqual(counted.realpath, 0, 'no canonical form is asked for a path that is not there');
      const inside = path.join(repoA, 'src', 'deep');
      fs.mkdirSync(inside, { recursive: true });
      const known = [repoA, inside, path.join(dir, 'not-a-repo')];
      for (const projectPath of known) {
        assert.deepStrictEqual(branchState.projectIdentity(projectPath, probes), branchState.projectIdentity(projectPath), `the identity of ${projectPath} is the same with the memo`);
      }
      const first = branchState.projectIdentity(repoA, probes);
      assert.strictEqual(first.kind, 'remote', 'a repository of this machine is still named by its remote');
      assert.strictEqual(branchState.projectIdentity(inside, probes), first, 'a subdirectory of the repository takes the identity object of its root, so the git config is read once per repository');
      assert.strictEqual(counted.realpath, 1, 'the root of the repository is canonicalized once for the checkout and its subdirectory');
      const before = { ...counted };
      for (const projectPath of [...known, ...foreign.slice(0, 20)]) branchState.projectIdentity(projectPath, probes);
      assert.deepStrictEqual(counted, before, 'a path asked again costs no lookup');
      assert.strictEqual(branchState.projectIdentity(repoA, probes), first, 'the identity of a project asked again is the one remembered, not computed again');
    });

    run('a path written on another operating system, or an empty one, is not asked of this filesystem at all and keeps the identity of its slug', () => {
      const { counted, probes } = countingProbes();
      const foreign = process.platform === 'win32'
        ? Array.from({ length: 50 }, (_, i) => `/home/ana/Projects/project-${i}`)
        : Array.from({ length: 50 }, (_, i) => `C:\\Users\\ana\\Projects\\project-${i}`);
      for (const projectPath of [...foreign, '']) {
        const identity = branchState.projectIdentity(projectPath, probes);
        assert.deepStrictEqual(identity, { key: branchState.projectSlug(projectPath), kind: 'path', remote: null }, `"${projectPath}" keeps the identity of its slug`);
        assert.deepStrictEqual(branchState.projectIdentity(projectPath), identity, 'the live probes agree');
        assert.strictEqual(probes.presence(projectPath), 'missing', 'asked directly, the path is not there');
        assert.strictEqual(probes.exists(projectPath), false, 'asked directly, the path does not exist');
        assert.strictEqual(probes.realpath(projectPath), null, 'asked directly, the path has no canonical form');
      }
      assert.deepStrictEqual(counted, { presence: 0, exists: 0, realpath: 0 }, 'no lookup for a path of another operating system or an empty one');
    });

    run('a directory whose stat is refused with EACCES is not taken as missing, so a repository under it keeps its identity', () => {
      const sealed = path.join(dir, 'sealed');
      const repo = makeCheckout(dir, path.join('sealed', 'team', 'app'), 'https://example.com/Sealed/App.git');
      const live = branchState.projectIdentity(repo);
      const realStat = fs.statSync;
      fs.statSync = function (target, ...rest) {
        if (path.resolve(String(target)) === sealed) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        return realStat.call(fs, target, ...rest);
      };
      let memoized;
      try {
        memoized = branchState.projectIdentity(repo, branchState.memoizedProbes());
      } finally {
        fs.statSync = realStat;
      }
      assert.deepStrictEqual(memoized, live, 'the identity is the one of the live probes');
      assert.strictEqual(memoized.kind, 'remote', 'the repository under that directory is still named by its remote');
    });

    if (process.platform !== 'win32') {
      run('a path with a .. segment is asked as it is, so a link before the .. resolves as the kernel resolves it', () => {
        const probes = branchState.memoizedProbes();
        branchState.projectIdentity(repoA, probes);
        const link = path.join(dir, 'link');
        fs.symlinkSync(path.join(repoA, 'src'), link);
        const throughLink = `${link}${path.sep}..`;
        assert.deepStrictEqual(branchState.projectIdentity(throughLink, probes), branchState.projectIdentity(throughLink), 'the identity through the link is the one of the live probes');
        assert.strictEqual(probes.realpath(throughLink), fs.realpathSync.native(repoA), 'the canonical form follows the link before the .., as the filesystem does, not the lexical parent');
        const readme = `${link}${path.sep}..${path.sep}README.md`;
        assert.strictEqual(probes.exists(readme), branchState.LIVE_PROBES.exists(readme), 'existence through the link and the .. is the one of the filesystem');
        assert.strictEqual(probes.exists(readme), true, 'the README of the repository is found through the link');
        assert.strictEqual(probes.realpath(readme), branchState.LIVE_PROBES.realpath(readme), 'the canonical form is the one of the filesystem');
        const escaped = path.join(repoA, 'escaped-link');
        fs.symlinkSync(path.join(dir, 'home'), escaped);
        assert.deepStrictEqual(branchState.projectIdentity(escaped, probes), branchState.projectIdentity(escaped), 'a link inside the repository that points outside keeps the identity the live probes give, which is the one of the root under the home or the temp directory, not a guess from the memo');
        const fileAsDirectory = `${path.join(repoA, 'README.md')}${path.sep}`;
        assert.strictEqual(probes.presence(fileAsDirectory), branchState.LIVE_PROBES.presence(fileAsDirectory), 'a file asked with a trailing separator answers as the filesystem answers');
        assert.strictEqual(probes.exists(fileAsDirectory), false, 'a file is not a directory');
        assert.strictEqual(probes.realpath(fileAsDirectory), null, 'a file asked as a directory has no canonical form');
        const directoryWithSeparator = `${repoA}${path.sep}`;
        assert.strictEqual(probes.realpath(directoryWithSeparator), branchState.LIVE_PROBES.realpath(directoryWithSeparator), 'a directory asked with a trailing separator keeps its canonical form');
        for (const oddName of ['odd\\', 'odd\\.']) {
          const oddFile = path.join(repoA, oddName);
          fs.writeFileSync(oddFile, 'a file whose name ends with a backslash\n');
          assert.strictEqual(probes.presence(oddFile), branchState.LIVE_PROBES.presence(oddFile), `${oddName} is a name on this system, not a directory asked with a separator`);
          assert.strictEqual(probes.exists(oddFile), true, `${oddName} exists`);
          assert.strictEqual(probes.realpath(oddFile), branchState.LIVE_PROBES.realpath(oddFile), `${oddName} keeps the canonical form of the filesystem`);
        }
      });

      run('a link that leaves a checkout outside the home and the temp directory does not take the remote of the root already met', () => {
        const outsideRepo = makeCheckout(dir, path.join('elsewhere', 'app'), 'https://example.com/Elsewhere/App.git');
        const escaped = path.join(outsideRepo, 'escaped-link');
        fs.symlinkSync(path.join(dir, 'home'), escaped);
        const fakeHome = path.join(dir, 'other-home');
        const fakeTmp = path.join(dir, 'other-tmp');
        fs.mkdirSync(fakeHome, { recursive: true });
        fs.mkdirSync(fakeTmp, { recursive: true });
        const realHomedir = os.homedir;
        const realTmpdir = os.tmpdir;
        os.homedir = () => fakeHome;
        os.tmpdir = () => fakeTmp;
        try {
          const probes = branchState.memoizedProbes();
          assert.strictEqual(branchState.projectIdentity(outsideRepo, probes).kind, 'remote', 'the checkout outside the home and the temp directory is still named by its remote, since the repository holds the path');
          const live = branchState.projectIdentity(escaped);
          const memoized = branchState.projectIdentity(escaped, probes);
          assert.deepStrictEqual(memoized, live, 'the memo gives the answer of the live probes');
          assert.strictEqual(memoized.kind, 'path', 'the link that leaves the checkout keeps the slug of its path, since the repository does not hold where it points');
        } finally {
          os.homedir = realHomedir;
          os.tmpdir = realTmpdir;
        }
      });
    }

    run('a path of thousands of segments in a document of another machine does not overflow the memo', () => {
      const probes = branchState.memoizedProbes();
      const deep = path.join(dir, 'home', ...Array.from({ length: 9000 }, () => 'a'));
      assert.deepStrictEqual(branchState.projectIdentity(deep, probes), { key: branchState.projectSlug(deep), kind: 'path', remote: null }, 'a path that deep keeps the identity of its slug');
    });

    run('the staging and the merge of two hundred legacy documents of another machine cost a handful of lookups, not a walk per document', () => {
      fs.mkdirSync(path.join(dir, 'home'), { recursive: true });
      const stateC = path.join(dir, 'home-c', '.egc', 'state');
      const nowhere = path.join(dir, 'home', `nowhere-${crypto.randomBytes(4).toString('hex')}`);
      const elsewhere = path.join(nowhere, 'ana', 'Projects');
      for (let i = 0; i < 200; i += 1) {
        const projectPath = path.join(elsewhere, `project-${i}`);
        writeSealed(encryption, path.join(stateC, `${branchState.projectSlug(projectPath)}.md`), doc(projectPath, '2026-12-01T08:00:00.000Z', `document ${i} of another machine`), keyA);
      }
      const real = { existsSync: fs.existsSync, statSync: fs.statSync, lstatSync: fs.lstatSync, realpathSync: fs.realpathSync };
      let lookups = 0;
      const counting = fn => function (target, ...rest) {
        if (String(target).startsWith(nowhere)) lookups += 1;
        return fn.call(fs, target, ...rest);
      };
      const realpathCounting = counting(real.realpathSync);
      realpathCounting.native = counting(real.realpathSync.native);
      fs.existsSync = counting(real.existsSync);
      fs.statSync = counting(real.statSync);
      fs.lstatSync = counting(real.lstatSync);
      fs.realpathSync = realpathCounting;
      let staged;
      let merged;
      let afterStaging;
      try {
        staged = teamSync.stageTeamState(stateC, path.join(dir, 'sync-c', 'state'), teamKey, keyA);
        afterStaging = lookups;
        merged = teamSync.mergeTeamStateFrom(path.join(dir, 'sync-c', 'state'), stateC, teamKey, keyA);
      } finally {
        fs.existsSync = real.existsSync;
        fs.statSync = real.statSync;
        fs.lstatSync = real.lstatSync;
        fs.realpathSync = real.realpathSync;
      }
      assert.strictEqual(staged, 200, 'every document is staged as it is');
      assert.ok(afterStaging >= 1 && afterStaging <= 4, `the staging asked about the tree that is not there ${afterStaging} times; the walk per document asked more than a thousand`);
      assert.ok(lookups - afterStaging >= 1 && lookups - afterStaging <= 4, `the merge asked about the tree that is not there ${lookups - afterStaging} times`);
      assert.deepStrictEqual([merged.rejected, merged.unopened], [[], []], 'the merge reads the two hundred documents back without a refusal');
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
