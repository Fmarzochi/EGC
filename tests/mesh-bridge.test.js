/**
 * The bridge of a machine on the mesh (mcp/servers/egc-memory/src/relay/bridge.ts):
 * two machines, each with its own home and bus and its own checkout of the
 * same repository, connect to the central, tell each other their sessions,
 * and session_peers on one lists the sessions of the other with its label;
 * a central that goes away is reconnected to when it comes back; a machine
 * that leaves disappears from the other; the election gives the bridge to
 * one process of a machine, a lost lock makes it step down and the next
 * server takes over, and forgetting the central stops a running bridge; and
 * `egc mesh connect`, `status`, `label` and `disconnect` keep the
 * configuration and the identity. Runs against the built memory server.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { pathToFileURL } = require('url');

const { CLI_TIMEOUT_MS, POOL_SCALE } = require('./fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'mcp', 'servers', 'egc-memory', 'build');
const MESH_CLI = path.join(ROOT, 'scripts', 'mesh.js');
// A step waits 8 s alone, twice that under the pool, and twice again on
// Windows, where the loopback and the SQLite file of each machine are slower
// on a loaded runner: on 21/12 the Windows lane of main waited more than 8 s
// for a lock to cross, in the pool and alone, with the relay forwarding every
// second.
const STEP_TIMEOUT_MS = 8000 * POOL_SCALE * (process.platform === 'win32' ? 2 : 1);

if (!fs.existsSync(path.join(BUILD, 'relay', 'bridge.js'))) {
  console.log(`[SKIP] bridge build not found under ${BUILD}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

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

// Waits for a condition, polling, within the step budget.
async function until(check, what, budgetMs = STEP_TIMEOUT_MS) {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

// A checkout of the team's repository on one machine: its own folder, the
// same origin, which is what the project filter compares across machines.
// The identity of a project reads .git/config itself, so the checkout is
// laid out by hand and no git binary is involved.
function checkoutOf(folder) {
  fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
  fs.writeFileSync(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(folder, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n[remote "origin"]\n\turl = https://example.com/team/app.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n');
  return folder;
}

function readStatus(home) {
  return JSON.parse(fs.readFileSync(path.join(home, '.egc', 'mesh', 'bridge.json'), 'utf8'));
}

async function runTests() {
  console.log('\n=== Testing the mesh bridge ===\n');
  const { startHub } = await import(pathToFileURL(path.join(BUILD, 'relay', 'hub.js')).href);
  const protocol = await import(pathToFileURL(path.join(BUILD, 'relay', 'protocol.js')).href);
  const { MeshBridge, BridgeLock, startBridgeIfElected } = await import(pathToFileURL(path.join(BUILD, 'relay', 'bridge.js')).href);
  const { loadOrCreateMachine } = await import(pathToFileURL(path.join(BUILD, 'relay', 'machine.js')).href);
  const meshConfig = await import(pathToFileURL(path.join(BUILD, 'relay', 'mesh-config.js')).href);
  const { openCompatDatabase } = await import(pathToFileURL(path.join(BUILD, 'sqlite-compat.js')).href);
  const bus = await import(pathToFileURL(path.join(BUILD, 'session-bus.js')).href);
  const notify = await import(pathToFileURL(path.join(BUILD, 'memory-notify.js')).href);
  const encryption = await import(pathToFileURL(path.join(BUILD, 'encryption.js')).href);
  const branchState = await import(pathToFileURL(path.join(BUILD, 'branch-state.js')).href);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-mesh-bridge-'));
  const teamKey = Buffer.alloc(32, 5);
  const authKey = protocol.meshAuthKey(teamKey);
  let hub = await startHub({ authKey, port: 0, host: '127.0.0.1', heartbeatMs: 60_000 });
  const central = `ws://127.0.0.1:${hub.port}`;

  const databases = [];
  async function machine(name) {
    const home = path.join(root, name);
    fs.mkdirSync(path.join(home, '.egc', 'memory'), { recursive: true });
    const db = await openCompatDatabase(path.join(home, '.egc', 'memory', 'state.db'), `mesh-bridge-${name}`);
    databases.push(db);
    await bus.createSessionBusTables(db);
    const identity = loadOrCreateMachine(home);
    // The personal key of the machine's state on disk; no integrity key, as
    // for any home that is not the process's own.
    const keys = { personal: encryption.loadOrCreateEncKey(path.join(home, '.egc', 'encryption.key')), integrity: null };
    return { home, db, identity, keys };
  }

  const a = await machine('home-a');
  const b = await machine('home-b');
  const projectOnA = checkoutOf(path.join(root, 'work-a', 'app'));
  const projectOnB = checkoutOf(path.join(root, 'work-b', 'app'));
  // A second checkout of the same repository on machine A.
  const projectOnA2 = checkoutOf(path.join(root, 'work-a2', 'app'));
  const bridges = [];
  const handles = [];
  const bridgeFor = (m, extra = {}) => {
    const bridge = new MeshBridge({ home: m.home, db: m.db, teamKey, central, machine: m.identity, keys: m.keys, presenceMs: 300, reconnectMaxMs: 500, ...extra });
    bridges.push(bridge);
    return bridge;
  };

  try {
    await test('the identity of a machine is made once and kept', () => {
      assert.match(a.identity.id, /^[0-9a-f]{32}$/);
      assert.ok(a.identity.label.length > 0);
      assert.deepStrictEqual(loadOrCreateMachine(a.home), a.identity, 'a second load reads the same identity');
      assert.notStrictEqual(a.identity.id, b.identity.id, 'two homes are two machines');
      const damaged = path.join(root, 'home-damaged');
      fs.mkdirSync(path.join(damaged, '.egc'), { recursive: true });
      fs.writeFileSync(path.join(damaged, '.egc', 'machine.json'), '{not an identity');
      const recovered = loadOrCreateMachine(damaged);
      assert.match(recovered.id, /^[0-9a-f]{32}$/, 'a damaged file is replaced by a fresh identity');
      assert.deepStrictEqual(loadOrCreateMachine(damaged), recovered, 'and the replacement is the one kept');
      assert.ok(fs.readdirSync(path.join(damaged, '.egc')).some(name => name.startsWith('machine.json.damaged.')), 'the damaged file was set aside, not overwritten');
    });

    const bridgeA = bridgeFor(a);
    const bridgeB = bridgeFor(b);
    await test('two machines connect to the central and see each other online', async () => {
      bridgeA.start();
      bridgeB.start();
      await until(() => bridgeA.connected && bridgeB.connected, 'both bridges to connect');
      await until(() => bridgeA.online.has(b.identity.id) && bridgeB.online.has(a.identity.id), 'each to see the other online');
    });

    await test('a session announced on one machine is listed by session_peers on the other, with the label of its machine, under the other checkout of the same repository', async () => {
      await bus.announce(b.db, { sessionId: 'tab-on-b', projectPath: projectOnB, territory: 'the bridge' });
      await until(async () => (await bus.listRemoteSessions(a.db)).length > 0, 'the presence of B to land on A');
      const peers = await bus.listPeers(a.db);
      const remote = peers.find(peer => peer.id === 'tab-on-b');
      assert.ok(remote, `the session of B is among the peers of A: ${JSON.stringify(peers)}`);
      assert.strictEqual(remote.machine_label, b.identity.label);
      assert.strictEqual(remote.machine_id, b.identity.id);
      assert.strictEqual(remote.territory, 'the bridge');
      const filtered = await bus.listPeers(a.db, projectOnA);
      assert.ok(filtered.some(peer => peer.id === 'tab-on-b'), 'the project filter matches the remote session by the identity of its repository, not by the folder');
      const other = await bus.listPeers(a.db, path.join(root, 'elsewhere'));
      assert.ok(!other.some(peer => peer.id === 'tab-on-b'), 'another project does not list it');
    });

    await test('an event sent to a session of another machine reaches it, and a broadcast reaches the sessions of the other machines in the same repository', async () => {
      await bus.announce(a.db, { sessionId: 'tab-on-a', projectPath: projectOnA, territory: 'the sender' });
      await until(async () => (await bus.listRemoteSessions(b.db)).some(session => session.id === 'tab-on-a'), 'the presence of A to land on B');
      const direct = await bus.sendEvent(a.db, { fromSession: 'tab-on-a', toSession: 'tab-on-b', projectPath: projectOnA, kind: 'handoff', payload: 'take the parser' });
      assert.strictEqual(direct.ok, true, `the event for the remote session is accepted: ${direct.reason}`);
      let received = [];
      await until(async () => {
        received = await bus.readEvents(b.db, { sessionId: 'tab-on-b', projectPath: projectOnB });
        return received.some(event => event.kind === 'handoff');
      }, 'the direct event to reach B');
      const handoff = received.find(event => event.kind === 'handoff');
      assert.strictEqual(handoff.from_session, 'tab-on-a');
      assert.strictEqual(handoff.payload, 'take the parser');
      await bus.announce(a.db, { sessionId: 'tab-on-a2', projectPath: projectOnA2, territory: 'the other checkout' });
      const broadcast = await bus.sendEvent(b.db, { fromSession: 'tab-on-b', projectPath: projectOnB, kind: 'notice', payload: 'to everyone' });
      assert.strictEqual(broadcast.ok, true);
      await until(async () => (await bus.readEvents(a.db, { sessionId: 'tab-on-a', projectPath: projectOnA })).some(event => event.kind === 'notice'), 'the broadcast to reach A');
      await until(async () => (await bus.readEvents(a.db, { sessionId: 'tab-on-a2', projectPath: projectOnA2 })).some(event => event.kind === 'notice'), 'the broadcast to reach the other checkout of the repository on A');
      const { events: outboundAgain } = await bus.listOutboundEvents(a.db, 0, null);
      assert.ok(!outboundAgain.some(event => event.kind === 'notice'), 'an event that came in from B never goes out of A again');
      const refused = await bus.sendEvent(a.db, { fromSession: 'tab-on-a', toSession: 'nobody-anywhere', projectPath: projectOnA, kind: 'x' });
      assert.strictEqual(refused.ok, false, 'a session on no machine is still refused');
    });

    await test('a broadcast from a session of another machine that bears the same id as a session here still reaches it: the id of a session is unique on its machine alone', async () => {
      await bus.announce(a.db, { sessionId: 'tab', projectPath: projectOnA, territory: 'the same name on A' });
      await bus.announce(b.db, { sessionId: 'tab', projectPath: projectOnB, territory: 'the same name on B' });
      await until(async () => (await bus.listRemoteSessions(a.db)).some(session => session.id === 'tab'), 'the presence of the namesake on B to land on A');
      const sent = await bus.sendEvent(b.db, { fromSession: 'tab', projectPath: projectOnB, kind: 'namesake', payload: 'from the tab on B' });
      assert.strictEqual(sent.ok, true, sent.reason);
      let received = [];
      await until(async () => {
        received = await bus.readEvents(a.db, { sessionId: 'tab', projectPath: projectOnA });
        return received.some(event => event.kind === 'namesake');
      }, 'the broadcast of the namesake on B to reach the tab on A');
      assert.strictEqual(received.find(event => event.kind === 'namesake').payload, 'from the tab on B');
      const own = await bus.sendEvent(a.db, { fromSession: 'tab', projectPath: projectOnA, kind: 'own-words', payload: 'said here' });
      assert.strictEqual(own.ok, true, own.reason);
      const after = await bus.readEvents(a.db, { sessionId: 'tab', projectPath: projectOnA });
      assert.ok(!after.some(event => event.kind === 'own-words'), 'a session still does not read what it said itself');
    });

    await test('a path a session of another machine holds is refused here, naming the machine, and is free again once it is released', async () => {
      const claimedOnB = await bus.claimPath(b.db, { sessionId: 'tab-on-b', path: 'src/parser.ts' });
      assert.strictEqual(claimedOnB.ok, true);
      await until(async () => (await bus.listLocks(a.db)).some(lock => lock.machine_id === b.identity.id), 'the lock of B to reach A');
      const refusedOnA = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'src/parser.ts' });
      assert.strictEqual(refusedOnA.ok, false);
      assert.strictEqual(refusedOnA.holder, 'tab-on-b');
      assert.ok(refusedOnA.reason.includes(b.identity.label), `the refusal names the machine: ${refusedOnA.reason}`);
      const nested = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'src/parser.ts/inner' });
      assert.strictEqual(nested.ok, false, 'a path below the remote lock is refused too');
      const other = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'src/lexer.ts' });
      assert.strictEqual(other.ok, true, 'another path is free');
      assert.strictEqual(await bus.releasePath(b.db, { sessionId: 'tab-on-b', path: 'src/parser.ts' }), true);
      await until(async () => (await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'src/parser.ts' })).ok, 'the path to be free on A after B released it');
      await bus.releasePath(a.db, { sessionId: 'tab-on-a', path: 'src/parser.ts' });
      await bus.releasePath(a.db, { sessionId: 'tab-on-a', path: 'src/lexer.ts' });
    });

    await test('a path another machine holds in another case is the same file: refused here too, as a Mac or a Windows machine keeps its locks in one case', async () => {
      // Machine B keeps its key in lower case, as a machine on Windows or on
      // a default macOS disk does; A asks for the path as the repository
      // spells it.
      const claimedOnB = await bus.claimPath(b.db, { sessionId: 'tab-on-b', path: 'docs/readme.md' });
      assert.strictEqual(claimedOnB.ok, true);
      await until(async () => (await bus.listLocks(a.db)).some(lock => lock.machine_id === b.identity.id && lock.path.endsWith('readme.md')), 'the lock of B to reach A');
      const refusedOnA = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'docs/README.md' });
      assert.strictEqual(refusedOnA.ok, false, 'README.md on A is the readme.md B holds');
      assert.strictEqual(refusedOnA.holder, 'tab-on-b');
      // The refusal names the path as B holds it whenever that differs from
      // what the caller typed, on every platform: the key of A folds the
      // case, the message compares the spellings.
      assert.ok(refusedOnA.reason.endsWith(' as docs/readme.md'), `the refusal names the path as B holds it: ${refusedOnA.reason}`);
      const below = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'Docs/README.md/part' });
      assert.strictEqual(below.ok, false, 'a path below it, in any case, is refused too');
      const sibling = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'docs/README.rst' });
      assert.strictEqual(sibling.ok, true, 'another file of the folder is free');
      assert.strictEqual(await bus.releasePath(b.db, { sessionId: 'tab-on-b', path: 'docs/readme.md' }), true);
      await until(async () => (await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: 'docs/README.md' })).ok, 'the path to be free on A after B released it');
      await bus.releasePath(a.db, { sessionId: 'tab-on-a', path: 'docs/README.md' });
      await bus.releasePath(a.db, { sessionId: 'tab-on-a', path: 'docs/README.rst' });
      // A letter with more than one lower form: the Greek sigma, final (ς)
      // in the name A asks for and capital (Σ) in the one B holds.
      const upperGreek = 'notes/\u039f\u0394\u0397\u0393\u039f\u03a3.md';
      const finalSigma = 'notes/\u03bf\u03b4\u03b7\u03b3\u03bf\u03c2.md';
      // B keeps its key in one case on a Mac or on Windows, so the lock is
      // looked for with its case folded on both sides.
      const fold = text => text.normalize('NFC').toUpperCase().toLowerCase();
      const holdsGreek = lock => lock.machine_id === b.identity.id && fold(lock.path).endsWith(fold(upperGreek.split('/').pop()));
      assert.strictEqual((await bus.claimPath(b.db, { sessionId: 'tab-on-b', path: upperGreek })).ok, true);
      await until(async () => (await bus.listLocks(a.db)).some(holdsGreek), 'the Greek lock of B to reach A');
      const greek = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: finalSigma });
      assert.strictEqual(greek.ok, false, 'the final sigma meets the capital one: the same file');
      assert.strictEqual(greek.holder, 'tab-on-b');
      assert.strictEqual(await bus.releasePath(b.db, { sessionId: 'tab-on-b', path: upperGreek }), true);
      await until(async () => !(await bus.listLocks(a.db)).some(holdsGreek), 'the Greek lock of B to leave A');
      // A letter composed on one side (é as one code point) and decomposed
      // on the other (E and a combining acute), as a disk may hand it.
      const composed = 'docs/r\u00e9union.md';
      const decomposedUpper = 'docs/RE\u0301UNION.md';
      assert.strictEqual((await bus.claimPath(b.db, { sessionId: 'tab-on-b', path: composed })).ok, true);
      await until(async () => (await bus.listLocks(a.db)).some(lock => lock.machine_id === b.identity.id && lock.path.normalize('NFC').endsWith('union.md')), 'the composed lock of B to reach A');
      const decomposed = await bus.claimPath(a.db, { sessionId: 'tab-on-a', path: decomposedUpper });
      assert.strictEqual(decomposed.ok, false, 'the decomposed capital meets the composed small letter: the same file');
      assert.strictEqual(decomposed.holder, 'tab-on-b');
      assert.strictEqual(await bus.releasePath(b.db, { sessionId: 'tab-on-b', path: composed }), true);
      await until(async () => !(await bus.listLocks(a.db)).some(lock => lock.machine_id === b.identity.id && lock.path.normalize('NFC').endsWith('union.md')), 'the composed lock of B to leave A');
    });

    await test('a box sent to one machine reaches it opened, and the status file says who is online', async () => {
      const received = [];
      const bridgeC = bridgeFor(await machine('home-c'), { onMessage: (from, message) => received.push({ from, message }) });
      bridgeC.start();
      await until(() => bridgeC.connected, 'C to connect');
      assert.ok(bridgeA.send(bridgeC.machine.id, { type: 'event', body: { text: 'hello C' } }), 'A hands the box to the central');
      // The presences of the other machines reach C through the same callback.
      const event = () => received.find(item => item.message.type === 'event');
      await until(() => Boolean(event()), 'C to receive the box');
      assert.strictEqual(event().from, a.identity.id);
      assert.deepStrictEqual(event().message, { type: 'event', body: { text: 'hello C' } });
      await until(() => readStatus(a.home).online.includes(bridgeC.machine.id), 'the status of A to list C');
      const status = readStatus(a.home);
      assert.strictEqual(status.connected, true);
      assert.ok(status.online.includes(b.identity.id));
      await bridgeC.stop();
    });

    await test('a central that goes away is reconnected to when it comes back, and the presence resumes', async () => {
      const port = hub.port;
      await hub.close();
      await until(() => !bridgeA.connected && !bridgeB.connected, 'both bridges to notice the central is gone');
      hub = await startHub({ authKey, port, host: '127.0.0.1', heartbeatMs: 60_000 });
      await until(() => bridgeA.connected && bridgeB.connected, 'both bridges to reconnect');
      await until(() => bridgeA.online.has(b.identity.id) && bridgeB.online.has(a.identity.id), 'each to see the other online again');
      await bus.announce(b.db, { sessionId: 'tab-on-b', projectPath: projectOnB, territory: 'the bridge' });
      await until(async () => (await bus.listRemoteSessions(a.db)).some(session => session.id === 'tab-on-b'), 'the presence of B to reach A again');
    });

    await test('a central that falls silent is taken as lost within the liveness window, and the bridge reconnects by itself', async () => {
      // A central that never pings within the test stands for a network that
      // went away under the machine: nothing closes the socket, nothing
      // arrives, and without a watchdog the bridge would stay "connected"
      // until the kernel gave up on the connection many minutes later.
      const silent = await startHub({ authKey, port: 0, host: '127.0.0.1', heartbeatMs: 600_000 });
      const h = await machine('home-h');
      const heard = [];
      const bridgeH = bridgeFor(h, { central: `ws://127.0.0.1:${silent.port}`, livenessMs: 400, presenceMs: 60_000, log: line => heard.push(line) });
      bridgeH.start();
      await until(() => bridgeH.connected, 'H to connect to the silent central');
      // The notice has to come within the window and a scheduling margin, not
      // within the budget of the suite: a watchdog late by seconds is no watchdog.
      const connectedAt = Date.now();
      await until(() => heard.some(line => line.includes('nothing heard from') && line.includes('taken as lost')), 'the bridge to take the silent link as lost within the window', 2000);
      assert.ok(Date.now() - connectedAt < 2000, 'the silent link was taken as lost within the window and a margin');
      await until(() => heard.filter(line => line.startsWith('mesh: connected to')).length >= 2, 'the bridge to reconnect after the silence');
      await bridgeH.stop();
      await silent.close();
    });

    await test('a central that pings keeps the link alive past the liveness window', async () => {
      const lively = await startHub({ authKey, port: 0, host: '127.0.0.1', heartbeatMs: 100 });
      const i = await machine('home-i');
      const heard = [];
      const bridgeI = bridgeFor(i, { central: `ws://127.0.0.1:${lively.port}`, livenessMs: 400, presenceMs: 60_000, log: line => heard.push(line) });
      bridgeI.start();
      await until(() => bridgeI.connected, 'I to connect to the central that pings');
      await new Promise(resolve => setTimeout(resolve, 1200));
      assert.ok(bridgeI.connected, 'the bridge stays connected while the central pings');
      assert.ok(!heard.some(line => line.includes('taken as lost')), `no liveness notice while the central pings: ${heard.join(' | ')}`);
      await bridgeI.stop();
      await lively.close();
    });

    await test('a stall of the process itself is not a silence of the central: the watchdog leaves the verdict to its next tick', async () => {
      // The central and the bridge share this process. When it stands still for
      // longer than the window (a loaded runner, a collection, a laptop that
      // slept), the pings sent meanwhile are still in the socket when the
      // watchdog wakes, and a verdict taken right then drops a link that is
      // fine: the bun lane of main did that on 02/01 after a one second stall.
      const lively = await startHub({ authKey, port: 0, host: '127.0.0.1', heartbeatMs: 100 });
      const j = await machine('home-j');
      const heard = [];
      const bridgeJ = bridgeFor(j, { central: `ws://127.0.0.1:${lively.port}`, livenessMs: 400, presenceMs: 60_000, log: line => heard.push(line) });
      bridgeJ.start();
      await until(() => bridgeJ.connected, 'J to connect to the central that pings');
      // Two stalls closer than one tick of the watchdog: the pings read between
      // them clear the count, so the tick after the second stall is a first
      // sighting of silence again, not the second.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
      await new Promise(resolve => setTimeout(resolve, 10));
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 900);
      await new Promise(resolve => setTimeout(resolve, 400));
      assert.ok(bridgeJ.connected, 'the bridge stays connected after the stalls');
      assert.ok(!heard.some(line => line.includes('taken as lost')), `no liveness notice after a stall of the process: ${heard.join(' | ')}`);
      await bridgeJ.stop();
      await lively.close();
    });

    await test('a central that fell silent is still taken as lost when every tick of the watchdog wakes late', async () => {
      // A process that stalls again and again (a throttled runner) must not
      // hide a real loss: the second tick that sees the silence decides, late
      // or not, because a poll of the socket ran between the two.
      const silent = await startHub({ authKey, port: 0, host: '127.0.0.1', heartbeatMs: 600_000 });
      const k = await machine('home-k');
      const heard = [];
      const bridgeK = bridgeFor(k, { central: `ws://127.0.0.1:${silent.port}`, livenessMs: 400, presenceMs: 60_000, log: line => heard.push(line) });
      bridgeK.start();
      await until(() => bridgeK.connected, 'K to connect to the silent central');
      const startedAt = Date.now();
      while (!heard.some(line => line.includes('taken as lost')) && Date.now() - startedAt < 3000) {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
        await new Promise(resolve => setImmediate(resolve));
      }
      assert.ok(heard.some(line => line.includes('taken as lost')), `the silent central is taken as lost between the stalls: ${heard.join(' | ')}`);
      await bridgeK.stop();
      await silent.close();
    });

    await test('a machine that leaves is forgotten by the others', async () => {
      await bridgeB.stop();
      await until(async () => (await bus.listRemoteSessions(a.db)).every(session => session.machine_id !== b.identity.id), 'B to leave the peers of A');
      assert.ok(!bridgeA.online.has(b.identity.id));
    });

    await test('the election gives the bridge to one process, and a stale holder is replaced', () => {
      const home = path.join(root, 'home-lock');
      let now = 1_000_000_000_000;
      const first = new BridgeLock(home, () => now);
      const second = new BridgeLock(home, () => now);
      assert.strictEqual(first.claim(), true);
      assert.strictEqual(second.claim(), false, 'the lock is held by a live process');
      assert.strictEqual(first.renew(), true);
      now += 120_000;
      assert.strictEqual(second.claim(), true, 'a heartbeat older than the limit frees the lock');
      assert.strictEqual(first.renew(), false, 'the first holder sees it lost the lock');
      second.release();
      assert.ok(!fs.existsSync(path.join(home, '.egc', 'mesh', 'bridge.lock')));
    });

    await test('the servers of a machine hold one bridge among them: a lost lock makes the holder step down and the next server takes over, and forgetting the central stops it', async () => {
      const e = await machine('home-e');
      meshConfig.writeMeshConfig(central, e.home);
      const options = { db: e.db, home: e.home, teamKey, electionMs: 150, presenceMs: 300, reconnectMaxMs: 500 };
      const first = startBridgeIfElected(options);
      const second = startBridgeIfElected(options);
      handles.push(first, second);
      const holders = () => [first, second].filter(handle => handle.bridge?.connected);
      await until(() => holders().length === 1, 'one server to hold the bridge and connect');
      assert.strictEqual(second.bridge, null, 'the second server stands aside while the first holds the lock');
      const lockFile = path.join(e.home, '.egc', 'mesh', 'bridge.lock');
      fs.writeFileSync(lockFile, JSON.stringify({ pid: 999_999, token: 'f'.repeat(32), heartbeatAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }));
      await until(() => first.bridge === null, 'the holder to step down once its lock is gone');
      await until(() => holders().length === 1, 'the next server to take the stale lock and connect');
      meshConfig.clearMeshConfig(e.home);
      await until(() => first.bridge === null && second.bridge === null, 'the bridge to step down once the central is forgotten');
      await until(() => readStatus(e.home).connected === false, 'the status file to say the bridge is down');
      meshConfig.writeMeshConfig(central, e.home);
      await until(() => holders().length === 1, 'a central configured later to be joined');
      await first.stop();
      await second.stop();
      assert.ok(!fs.existsSync(lockFile), 'the stopped bridge released its lock');
    });

    await test('the state a machine wrote reaches the other machine sealed and is merged into its own state, with no git between them', async () => {
      const stateDirA = path.join(a.home, '.egc', 'state');
      const fileA = branchState.resolveStateWrite(stateDirA, projectOnA, 'main', null);
      fs.mkdirSync(path.dirname(fileA), { recursive: true });
      encryption.writeStateFile(fileA, '# Project State\nproject: /work/app\nbranch: main\n\n## Context\nWritten on machine A.\n\n## Active Decisions\n- Ship the envelope through the mesh: the other machine reads it before any sync\n', a.keys.personal);
      // The two halves on their own first: sealed on A, merged on a third home.
      const envelopes = await import(pathToFileURL(path.join(BUILD, 'relay', 'state-envelope.js')).href);
      const notice = { kind: 'state', projectPath: projectOnA, branch: 'main', scope: 'project', at: new Date().toISOString(), hint: '' };
      const sealed = envelopes.sealStateDocument(a.home, a.keys, teamKey, notice);
      assert.ok(sealed, 'the document of A is sealed');
      assert.strictEqual(sealed.tree, 'state');
      const third = await machine('home-third');
      const outcome = envelopes.receiveStateEnvelope(third.home, third.keys, teamKey, sealed);
      assert.deepStrictEqual({ merged: outcome.merged, rejected: outcome.rejected, unopened: outcome.unopened, unreadable: outcome.unreadable }, { merged: 1, rejected: [], unopened: [], unreadable: [] }, `the third home merges it: ${JSON.stringify(outcome)}`);
      // Then over the central, to a machine that is online (B left earlier).
      const g = await machine('home-g');
      const bridgeG = bridgeFor(g);
      bridgeG.start();
      await until(() => bridgeG.connected && bridgeA.online.has(g.identity.id), 'G to connect and be seen by A');
      const told = await bus.sendEvent(a.db, { fromSession: 'tab-on-a', projectPath: projectOnA, kind: notify.MEMORY_CHANGED_KIND, payload: JSON.stringify(notice) });
      assert.strictEqual(told.ok, true);
      const fileG = branchState.resolveStateWrite(path.join(g.home, '.egc', 'state'), projectOnB, 'main', null);
      await until(() => fs.existsSync(fileG), 'the state of A to land on G');
      const onG = encryption.readStateFile(fileG, g.keys.personal);
      assert.ok(onG.includes('Ship the envelope through the mesh'), `G reads the decision A wrote, under its own key:\n${onG}`);
      assert.ok(!fs.existsSync(path.join(g.home, '.egc', 'mesh', 'inbox', 'state', path.relative(stateDirA, fileA))), 'the inbox copy is gone once merged');
      assert.ok(fs.readFileSync(fileG).subarray(0, 8).toString('utf8') !== '# Projec', 'the document on G is encrypted on disk');
      await bridgeG.stop();
    });

    await test('a word that memory changed on another machine pulls the team state here, sooner than a write of our own would push', async () => {
      const pulls = [];
      notify.configureMemorySync({ sync: async () => { pulls.push(Date.now()); }, enabled: () => true, pullDelayMs: 100, pushDelayMs: 60_000 });
      try {
        const d = await machine('home-d');
        const f = await machine('home-f');
        const bridgeD = bridgeFor(d);
        const bridgeF = bridgeFor(f);
        bridgeD.start();
        bridgeF.start();
        await until(() => bridgeD.connected && bridgeF.connected, 'D and F to connect');
        await bus.announce(d.db, { sessionId: 'tab-on-d', projectPath: projectOnA, territory: 'writing' });
        await bus.announce(f.db, { sessionId: 'tab-on-f', projectPath: projectOnB, territory: 'reading' });
        await until(async () => (await bus.listRemoteSessions(d.db)).some(session => session.id === 'tab-on-f'), 'the presence of F to reach D');
        const told = await bus.sendEvent(d.db, { fromSession: 'tab-on-d', projectPath: projectOnA, kind: notify.MEMORY_CHANGED_KIND, payload: JSON.stringify({ kind: 'state', projectPath: projectOnA, branch: 'main', scope: 'project' }) });
        assert.strictEqual(told.ok, true);
        const sentAt = Date.now();
        await until(() => pulls.length >= 1, 'F to pull after the word from D');
        assert.ok(pulls[0] - sentAt < STEP_TIMEOUT_MS, 'the pull came within the budget');
        await until(async () => (await bus.readEvents(f.db, { sessionId: 'tab-on-f', projectPath: projectOnB })).some(event => event.kind === notify.MEMORY_CHANGED_KIND), 'the notice to be on the bus of F for its sessions');
        await bridgeD.stop();
        await bridgeF.stop();
      } finally {
        notify.configureMemorySync();
      }
    });

    await test('egc mesh connect, status, label and disconnect keep the configuration and the identity', () => {
      const home = path.join(root, 'home-cli');
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const run = args => spawnSync(process.execPath, [MESH_CLI, ...args], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
      const before = run(['status']);
      assert.strictEqual(before.status, 0, before.stderr);
      const id = /\(([0-9a-f]{32})\)/.exec(before.stdout)?.[1];
      assert.ok(id, `status shows the id of the machine: ${before.stdout}`);
      const bad = run(['connect', 'not an address']);
      assert.strictEqual(bad.status, 2);
      assert.match(bad.stderr, /Not an address of a mesh central/);
      assert.strictEqual(run(['connect', 'https://central:47470']).status, 2, 'an address with another scheme is refused');
      const bare = run(['connect', 'central.local']);
      assert.strictEqual(bare.status, 0, bare.stderr);
      assert.match(bare.stdout, /Central: ws:\/\/central\.local:47470/, 'a host alone gets the port of the central');
      assert.strictEqual(run(['connect', 'wss://alice:secret@central.local:47470']).status, 2, 'credentials in the address are refused');
      const ok = run(['connect', '192.168.1.50:47470']);
      assert.strictEqual(ok.status, 0, ok.stderr);
      assert.match(ok.stdout, /Central: ws:\/\/192\.168\.1\.50:47470/);
      const labeled = run(['label', 'desk at home']);
      assert.strictEqual(labeled.status, 0, labeled.stderr);
      assert.strictEqual(labeled.stdout.trim(), `Machine: desk at home (${id})`, 'the label changes and the id does not');
      const status = run(['status']);
      assert.strictEqual(status.status, 0, status.stderr);
      assert.match(status.stdout, new RegExp(`Machine: desk at home \\(${id}\\)`));
      assert.match(status.stdout, /Central: ws:\/\/192\.168\.1\.50:47470/);
      assert.match(status.stdout, /Bridge: {2}not running/);
      // A live bridge of this very process with no connection: the Bridge line
      // states the fact alone, and the Memory line reads the team configuration.
      fs.writeFileSync(path.join(home, '.egc', 'team.json'), JSON.stringify({ backend: 'git', remote: 'https://example.com/team.git', branch: 'main', teamKey: 'ab'.repeat(32), autosync: true }), { mode: 0o600 });
      fs.mkdirSync(path.join(home, '.egc', 'mesh'), { recursive: true });
      const configuredCentral = /Central: (\S+)/.exec(status.stdout)[1];
      fs.writeFileSync(path.join(home, '.egc', 'mesh', 'bridge.json'), JSON.stringify({ pid: process.pid, machine: { id, label: 'desk at home' }, central: configuredCentral, connected: false, online: [], updatedAt: new Date().toISOString() }));
      const away = run(['status']);
      assert.strictEqual(away.status, 0, away.stderr);
      assert.match(away.stdout, /Bridge: {2}reconnecting \(pid \d+\): no connection to the central/);
      assert.match(away.stdout, /Memory: {2}still travels through the team vault \(autosync on\)/);
      fs.writeFileSync(path.join(home, '.egc', 'team.json'), JSON.stringify({ backend: 'git', remote: 'https://example.com/team.git', branch: 'main', teamKey: 'ab'.repeat(32), autosync: false }), { mode: 0o600 });
      assert.match(run(['status']).stdout, /Memory: {2}autosync is off: egc team sync carries the state/);
      fs.rmSync(path.join(home, '.egc', 'mesh', 'bridge.json'));
      const off = run(['disconnect']);
      assert.strictEqual(off.status, 0, off.stderr);
      assert.match(off.stdout, /Central forgotten/);
      assert.match(run(['status']).stdout, /Central: none/);
      assert.match(run(['disconnect']).stdout, /No central was configured/);
    });
  } finally {
    for (const handle of handles) await handle.stop();
    for (const bridge of bridges) await bridge.stop();
    await hub.close();
    for (const db of databases) await db.close?.();
    // Windows releases the handles of a closed database a moment later.
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
