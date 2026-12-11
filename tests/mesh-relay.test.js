/**
 * The mesh relay between machines (mcp/servers/egc-memory/src/relay): the
 * keys derived from the team key, the answer to the central's challenge, the
 * sealed box and the refusal of a replayed or stale message; the central
 * letting in only the machines of the team, passing a box to one machine or
 * to all, keeping one for a machine that is off and giving way to a newer
 * connection of the same machine; and `egc mesh serve`. Runs against the
 * built memory server.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..');
const SERVER_DIR = path.join(ROOT, 'mcp', 'servers', 'egc-memory');
const BUILD = path.join(SERVER_DIR, 'build', 'relay');
const MESH_CLI = path.join(ROOT, 'scripts', 'mesh.js');
// In-process steps (a frame over the loopback) get five seconds; a CLI
// subprocess gets the budget the suite gives every CLI child.
const STEP_TIMEOUT_MS = 5000;

if (!fs.existsSync(path.join(BUILD, 'hub.js'))) {
  console.log(`[SKIP] relay build not found under ${BUILD}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

const protocol = require(path.join(BUILD, 'protocol.js'));
const { startHub, CLOSE_NOT_MEMBER, CLOSE_NO_HELLO, CLOSE_REPLACED, PENDING_PER_SENDER, PENDING_PER_TARGET } = require(path.join(BUILD, 'hub.js'));
const WebSocket = require(require.resolve('ws', { paths: [SERVER_DIR] }));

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

function within(promise, what, budgetMs = STEP_TIMEOUT_MS) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), budgetMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

// A ping the central answers on the same stream: every frame written before
// it, on either side, has been handled when the pong arrives, so the barrier
// takes the place of a wait on the clock.
function flushSocket(connection) {
  return within(new Promise(resolve => {
    connection.socket.once('pong', resolve);
    connection.socket.ping();
  }), 'a pong frame');
}

// A machine connected to the central: every frame it receives is queued, and
// next(type) resolves with the first frame of that type not yet taken.
function connectMachine(port, machine, authKey) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  const frames = [];
  const waiters = [];
  const closed = new Promise(resolve => socket.on('close', code => resolve(code)));
  socket.on('message', data => {
    const frame = protocol.parseHubFrame(data.toString());
    if (frame?.t === 'challenge') {
      socket.send(JSON.stringify({ t: 'hello', v: protocol.MESH_PROTOCOL_VERSION, machine, proof: protocol.helloProof(authKey, frame.challenge, machine) }));
      return;
    }
    frames.push(frame);
    for (const waiter of waiters.splice(0)) waiter();
  });
  const next = type => within(new Promise(resolve => {
    const take = () => {
      const index = frames.findIndex(frame => frame?.t === type);
      if (index === -1) {
        waiters.push(take);
        return;
      }
      resolve(frames.splice(index, 1)[0]);
    };
    take();
  }), `a ${type} frame`);
  const sendBox = (to, box, id) => socket.send(JSON.stringify({ t: 'send', v: protocol.MESH_PROTOCOL_VERSION, to, id, box }));
  const has = type => frames.some(frame => frame?.t === type);
  const drop = type => {
    for (let index = frames.length - 1; index >= 0; index -= 1) {
      if (frames[index]?.t === type) frames.splice(index, 1);
    }
  };
  return { socket, next, has, drop, closed, sendBox, close: () => socket.close() };
}

// Closes the connection of machine `id` and waits until the central told
// `observer` that the machine left. A client sees its own close before the
// central has handled it, so a box sent right after would still find the
// machine online, on a socket on its way out, and be kept for it instead of
// answered; the presence frame says the central caught up.
async function leaveSeen(observer, connection, id) {
  observer.drop('presence');
  connection.close();
  await connection.closed;
  let frame;
  do {
    frame = await observer.next('presence');
  } while (frame.machine !== id || frame.online);
}

// A sealed box from one machine to another, with a fresh id.
function boxFor(sealKey, from, to, body) {
  const id = protocol.newHexId();
  return { id, box: protocol.sealBox(sealKey, { from, to, id }, { type: 'event', body }) };
}

// Sends `count` boxes from a connected machine to `target` and returns their
// ids in order; the central handles the frames of one connection in order,
// so the error it answers about a stranger, sent last, says that every box
// before it was handled (stored for a target that is off), and the barrier
// after it says that no other error came for any of them.
async function sendRun(sealKey, machine, from, target, count) {
  assert.ok(!machine.has('error'), 'no error frame waits before the run');
  const ids = [];
  for (let index = 0; index < count; index += 1) {
    const item = boxFor(sealKey, from, target, index);
    ids.push(item.id);
    machine.sendBox(target, item.box, item.id);
  }
  const stranger = protocol.newHexId();
  const probe = boxFor(sealKey, from, stranger, 'probe');
  machine.sendBox(stranger, probe.box, probe.id);
  const [refused] = await Promise.all([machine.next('error'), flushSocket(machine)]);
  assert.match(refused.reason, /was seen in the last day/);
  assert.ok(!machine.has('error'), 'no box before the probe was refused');
  return ids;
}

// Connects `machine` and takes the boxes waiting for it, `count` of them in
// order, then checks that nothing more arrives: the central writes what waits
// right after the welcome, so a pong taken after the welcome comes after all
// of it.
async function drain(port, machine, authKey, count) {
  const connection = connectMachine(port, machine, authKey);
  await connection.next('welcome');
  const ids = [];
  for (let index = 0; index < count; index += 1) ids.push((await connection.next('deliver')).id);
  await flushSocket(connection);
  assert.ok(!connection.has('deliver'), `nothing beyond the ${count} boxes arrives`);
  return { connection, ids };
}

async function runTests() {
  console.log('\n=== Testing the mesh relay ===\n');
  const teamKey = Buffer.alloc(32, 7);
  const authKey = protocol.meshAuthKey(teamKey);
  const sealKey = protocol.meshSealKey(teamKey);
  const A = protocol.newHexId();
  const B = protocol.newHexId();

  await test('the central key and the box key are derived apart from the team key and from each other', () => {
    assert.notDeepStrictEqual(authKey, sealKey);
    assert.notDeepStrictEqual(authKey, teamKey);
    assert.deepStrictEqual(protocol.meshAuthKey(Buffer.alloc(32, 7)), authKey, 'the same team key gives the same keys');
  });

  await test('the answer to a challenge proves the key for that challenge and that machine only', () => {
    const challenge = protocol.newChallenge();
    const proof = protocol.helloProof(authKey, challenge, A);
    assert.ok(protocol.proofMatches(authKey, challenge, A, proof));
    assert.ok(!protocol.proofMatches(authKey, protocol.newChallenge(), A, proof), 'another challenge');
    assert.ok(!protocol.proofMatches(authKey, challenge, B, proof), 'another machine');
    assert.ok(!protocol.proofMatches(protocol.meshAuthKey(Buffer.alloc(32, 8)), challenge, A, proof), 'another team');
    assert.ok(!protocol.proofMatches(authKey, challenge, A, 'not hex'), 'a malformed answer');
  });

  await test('a sealed box opens only with the box key, for its sender, addressee and id, and untouched', () => {
    const address = { from: A, to: B, id: protocol.newHexId() };
    const box = protocol.sealBox(sealKey, address, { type: 'event', body: { text: 'hello from A' } }, 1_000_000);
    const opened = protocol.openBox(sealKey, address, box);
    assert.deepStrictEqual(opened, { ts: 1_000_000, message: { type: 'event', body: { text: 'hello from A' } } });
    assert.strictEqual(protocol.openBox(sealKey, { ...address, to: protocol.BROADCAST }, box), null, 'another addressee');
    assert.strictEqual(protocol.openBox(sealKey, { ...address, id: protocol.newHexId() }, box), null, 'another id');
    assert.strictEqual(protocol.openBox(authKey, address, box), null, 'the central key');
    const bytes = Buffer.from(box, 'base64');
    bytes[bytes.length - 1] ^= 1;
    assert.strictEqual(protocol.openBox(sealKey, address, bytes.toString('base64')), null, 'an altered box');
  });

  await test('a message is accepted once, within its day and not ahead of the clock beyond the skew', () => {
    let now = 50_000_000_000;
    const guard = new protocol.ReplayGuard(() => now);
    const id = protocol.newHexId();
    const sealedAt = now - 1000;
    assert.ok(guard.accept(id, sealedAt));
    assert.ok(!guard.accept(id, sealedAt), 'the same id again');
    assert.ok(!guard.accept(protocol.newHexId(), now - protocol.MESSAGE_TTL_MS - 1), 'older than a day');
    assert.ok(!guard.accept(protocol.newHexId(), now + protocol.CLOCK_SKEW_MS + 1), 'too far ahead');
    now += protocol.MESSAGE_TTL_MS + 2000;
    assert.ok(!guard.accept(id, sealedAt), 'once the id is forgotten, the old message stays refused by its age');
  });

  await test('a frame outside the protocol is refused: another version, a bad id, a box that is not base64 or too large', () => {
    const id = protocol.newHexId();
    const ok = { t: 'send', v: 1, to: B, id, box: 'AAAA' };
    assert.ok(protocol.parseMachineFrame(JSON.stringify(ok)));
    assert.strictEqual(protocol.parseMachineFrame(JSON.stringify({ ...ok, v: 2 })), null);
    assert.strictEqual(protocol.parseMachineFrame(JSON.stringify({ ...ok, to: 'machine-b' })), null);
    assert.strictEqual(protocol.parseMachineFrame(JSON.stringify({ ...ok, box: 'not base64!' })), null);
    assert.strictEqual(protocol.parseMachineFrame(JSON.stringify({ ...ok, box: 'A'.repeat(protocol.MAX_BOX_BYTES + 4) })), null);
    assert.strictEqual(protocol.parseMachineFrame('not json'), null);
  });

  const hub = await startHub({ authKey, port: 0, host: '127.0.0.1', helloTimeoutMs: 500, heartbeatMs: 60_000 });
  try {
    await test('two machines of the team get in, see each other, and a box sent to one reaches it sealed as sent', async () => {
      const a = connectMachine(hub.port, A, authKey);
      await a.next('welcome');
      const b = connectMachine(hub.port, B, authKey);
      const welcomeB = await b.next('welcome');
      assert.deepStrictEqual(welcomeB.online, [A]);
      assert.deepStrictEqual(await a.next('presence'), { t: 'presence', v: 1, machine: B, online: true });
      const id = protocol.newHexId();
      a.sendBox(B, protocol.sealBox(sealKey, { from: A, to: B, id }, { type: 'event', body: 'to B' }), id);
      const delivered = await b.next('deliver');
      assert.strictEqual(delivered.from, A);
      assert.strictEqual(protocol.openBox(sealKey, { from: delivered.from, to: delivered.to, id: delivered.id }, delivered.box).message.body, 'to B');
      const all = protocol.newHexId();
      b.sendBox(protocol.BROADCAST, protocol.sealBox(sealKey, { from: B, to: protocol.BROADCAST, id: all }, { type: 'event', body: 'to all' }), all);
      const broadcast = await a.next('deliver');
      assert.strictEqual(broadcast.to, protocol.BROADCAST);
      a.close();
      b.close();
      await Promise.all([a.closed, b.closed]);
    });

    await test('a box for a machine that is off waits at the central and arrives when it connects again', async () => {
      const a = connectMachine(hub.port, A, authKey);
      await a.next('welcome');
      const id = protocol.newHexId();
      a.sendBox(B, protocol.sealBox(sealKey, { from: A, to: B, id }, { type: 'event', body: 'while you were off' }), id);
      const b = connectMachine(hub.port, B, authKey);
      await b.next('welcome');
      const delivered = await b.next('deliver');
      assert.strictEqual(delivered.id, id);
      a.close();
      b.close();
      await Promise.all([a.closed, b.closed]);
    });

    await test('a machine without the team key is shut out, and one that never answers is closed', async () => {
      const outsider = connectMachine(hub.port, protocol.newHexId(), protocol.meshAuthKey(Buffer.alloc(32, 9)));
      assert.strictEqual(await within(outsider.closed, 'the outsider to be closed'), CLOSE_NOT_MEMBER);
      const silent = new WebSocket(`ws://127.0.0.1:${hub.port}`);
      const code = await within(new Promise(resolve => silent.on('close', resolve)), 'the silent socket to be closed');
      assert.strictEqual(code, CLOSE_NO_HELLO);
    });

    await test('a box for a machine never seen is answered with an error, and a second connection of a machine replaces the first', async () => {
      const a = connectMachine(hub.port, A, authKey);
      await a.next('welcome');
      const id = protocol.newHexId();
      const stranger = protocol.newHexId();
      a.sendBox(stranger, protocol.sealBox(sealKey, { from: A, to: stranger, id }, { type: 'event', body: 'lost' }), id);
      assert.match((await a.next('error')).reason, /was seen in the last day/);
      const again = connectMachine(hub.port, A, authKey);
      await again.next('welcome');
      assert.strictEqual(await within(a.closed, 'the first connection to be replaced'), CLOSE_REPLACED);
      again.close();
      await again.closed;
    });
  } finally {
    await hub.close();
  }

  // The limits the guide promises between machines, read with a clock of
  // the test's own: 200 boxes waiting per sender, 1000 per machine, a day.
  let clock = 1_700_000_000_000;
  const timed = await startHub({ authKey, port: 0, host: '127.0.0.1', helloTimeoutMs: STEP_TIMEOUT_MS, heartbeatMs: 60_000, now: () => clock });
  try {
    await test('for a machine that is off the central keeps 200 boxes per sender and 1000 in all, the oldest giving way, and forgets a box, and a machine, after a day', async () => {
      assert.strictEqual(PENDING_PER_SENDER, 200);
      assert.strictEqual(PENDING_PER_TARGET, 1000);
      assert.strictEqual(protocol.MESSAGE_TTL_MS, 86_400_000);
      const a = connectMachine(timed.port, A, authKey);
      await a.next('welcome');
      const C = protocol.newHexId();
      const seen = connectMachine(timed.port, C, authKey);
      await seen.next('welcome');
      await leaveSeen(a, seen, C);

      // Per sender: an older box of another sender stays while the oldest
      // of the sender over its cap gives way.
      const otherId = protocol.newHexId();
      const other = connectMachine(timed.port, otherId, authKey);
      await other.next('welcome');
      const fromOther = await sendRun(sealKey, other, otherId, C, 1);
      const fromA = await sendRun(sealKey, a, A, C, PENDING_PER_SENDER + 1);
      await leaveSeen(a, other, otherId);
      let c = await drain(timed.port, C, authKey, PENDING_PER_SENDER + 1);
      assert.deepStrictEqual(c.ids, [...fromOther, ...fromA.slice(1)], 'the 200 newest boxes of one sender, in order, after the older box of another: the oldest of the sender over the cap gave way');
      await leaveSeen(a, c.connection, C);

      const senders = [];
      const expected = [];
      for (let index = 0; index < 6; index += 1) {
        const id = protocol.newHexId();
        const sender = connectMachine(timed.port, id, authKey);
        await sender.next('welcome');
        const sent = await sendRun(sealKey, sender, id, C, PENDING_PER_SENDER);
        senders.push(sender);
        if (index > 0) expected.push(...sent);
      }
      c = await drain(timed.port, C, authKey, PENDING_PER_TARGET);
      assert.deepStrictEqual(c.ids, expected, 'the 1000 newest boxes for one machine, in order: the 200 of the first sender gave way');
      for (const sender of senders) sender.close();
      await Promise.all(senders.map(sender => sender.closed));
      await leaveSeen(a, c.connection, C);

      // A day: a box kept just under a day still arrives; one kept past its
      // day is forgotten while a younger box waiting beside it arrives.
      const underADay = await sendRun(sealKey, a, A, C, 1);
      clock += protocol.MESSAGE_TTL_MS - 1;
      c = await drain(timed.port, C, authKey, 1);
      assert.deepStrictEqual(c.ids, underADay, 'a box kept just under a day still arrives');
      await leaveSeen(a, c.connection, C);

      await sendRun(sealKey, a, A, C, 1);
      clock += protocol.MESSAGE_TTL_MS - 1;
      const younger = await sendRun(sealKey, a, A, C, 1);
      clock += 2;
      c = await drain(timed.port, C, authKey, 1);
      assert.deepStrictEqual(c.ids, younger, 'a box kept past its day is forgotten; the younger one waiting beside it arrives');
      await leaveSeen(a, c.connection, C);

      // A machine silent for a day is no longer waited for.
      clock += protocol.MESSAGE_TTL_MS + 1;
      assert.ok(!a.has('error'), 'no error frame waits before the last box');
      const gone = boxFor(sealKey, A, C, 'to a machine silent for a day');
      a.sendBox(C, gone.box, gone.id);
      assert.match((await a.next('error')).reason, /was seen in the last day/, 'a machine silent for a day is no longer waited for');
      a.close();
      await a.closed;
    });
  } finally {
    await timed.close();
  }

  await test('egc mesh serve runs the central with the key of the team and stops on SIGTERM; without a team it says so', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-mesh-serve-'));
    // The central is tracked outside the try: an assertion that fails after
    // the spawn must not leave a server running behind the suite.
    let child = null;
    let exited = null;
    try {
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const lonely = spawnSync(process.execPath, [MESH_CLI, 'serve', '--port', '0', '--host', '127.0.0.1'], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
      assert.strictEqual(lonely.status, 1);
      assert.match(lonely.stderr, /No team on this machine/);
      const badPort = spawnSync(process.execPath, [MESH_CLI, 'serve', '--port', 'many'], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
      assert.strictEqual(badPort.status, 2);
      fs.mkdirSync(path.join(home, '.egc'), { recursive: true });
      fs.writeFileSync(path.join(home, '.egc', 'team.json'), '{ not json');
      const damaged = spawnSync(process.execPath, [MESH_CLI, 'serve', '--port', '0', '--host', '127.0.0.1'], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
      assert.strictEqual(damaged.status, 1);
      assert.match(damaged.stderr, /holds no valid team key/);
      assert.match(damaged.stderr, /without `--key`/, 'the message warns against re-initializing over the file');
      fs.writeFileSync(path.join(home, '.egc', 'team.json'), JSON.stringify({ backend: 'git', remote: path.join(home, 'x.git'), branch: 'main', teamKey: teamKey.toString('hex') }));
      child = spawn(process.execPath, [MESH_CLI, 'serve', '--port', '0', '--host', '127.0.0.1'], { env });
      exited = new Promise(resolve => child.on('exit', resolve));
      const port = await within(new Promise(resolve => {
        let out = '';
        child.stdout.on('data', chunk => {
          out += chunk;
          const match = /listening on 127\.0\.0\.1:(\d+)/.exec(out);
          if (match) resolve(Number(match[1]));
        });
      }), 'the central to listen', CLI_TIMEOUT_MS);
      const a = connectMachine(port, A, authKey);
      await a.next('welcome');
      a.close();
      await a.closed;
      child.kill('SIGTERM');
      await within(exited, 'the central to stop', CLI_TIMEOUT_MS);
    } finally {
      if (child && child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
        await exited;
      }
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
