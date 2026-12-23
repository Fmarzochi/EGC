/**
 * The central found on the local network (mcp/servers/egc-memory/src/relay/discovery.ts):
 * the central announces itself by mDNS with a tag of its team, a machine of
 * the team finds it, a machine of another team does not, and `egc mesh find`
 * and `egc mesh connect` with no address use it. A search asks from the
 * multicast port and from a port of its own, and the central answers the
 * second kind of question to the asker alone, so a Wi-Fi that drops the
 * multicast answer (more than half of them, in the field) does not hide it.
 * Runs against the built memory server and needs multicast on the loopback
 * or LAN interface.
 */
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const net = require('net');
const { pathToFileURL } = require('url');

const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..');
const BUILD = path.join(ROOT, 'mcp', 'servers', 'egc-memory', 'build');
const MESH_CLI = path.join(ROOT, 'scripts', 'mesh.js');
// The port and the group of multicast DNS, read from the discovery module once it is loaded.
let MDNS_PORT = 0;
let MDNS_GROUP = null;
// Addresses of the documentation ranges (RFC 5737 and RFC 3849): nothing on
// a network answers there, and a record may name them freely.
const UNREACHABLE_ADDRESS = '203.0.113.9';
const NAMED_V4 = '192.0.2.5';
const OTHER_V4 = '198.51.100.9';
const NAMED_V6 = '2001:db8::1';
const OTHER_V6 = '2001:db8::2';

if (!fs.existsSync(path.join(BUILD, 'relay', 'discovery.js'))) {
  console.log(`[SKIP] discovery build not found under ${BUILD}. Run 'npm run build' in mcp/servers/egc-memory first.`);
  process.exit(0);
}

let passed = 0;
let failed = 0;
// The mDNS socket module the discovery uses, resolved the way the discovery
// reaches it: from the memory server to bonjour-service, and from there to
// its own dependency, whatever the layout of the installation.
function mdnsModule() {
  const bonjour = require.resolve('bonjour-service/package.json', { paths: [path.join(ROOT, 'mcp', 'servers', 'egc-memory')] });
  return require.resolve('multicast-dns', { paths: [path.dirname(bonjour)] });
}

// The addresses of this machine, with an IPv4-mapped address unwrapped and a zone dropped.
function plainAddress(address) {
  return address.replace(/^::ffff:/i, '').split('%')[0];
}

function myAddresses() {
  return new Set(['127.0.0.1', '::1', ...Object.values(os.networkInterfaces()).flat().map(entry => entry.address)]);
}

// The questions a search of this machine sends for a service type, counted
// by a listener in the same multicast group: only those from an address of
// this machine, so a search of another machine on the network is not
// counted; those from the multicast port apart from those from a port of
// the asker's own, which a central answers to the asker alone. The listener
// is bound before the search starts, and it listens on for a while after
// the search ends, so a question sent after the end counts as late.
async function questionsSentDuring(serviceType, search) {
  const mine = myAddresses();
  const mdns = require(mdnsModule())();
  let questions = 0;
  let oneShot = 0;
  let late = 0;
  let searching = true;
  const failed = new Promise((_, reject) => mdns.on('error', reject));
  mdns.on('query', (packet, rinfo) => {
    if (!mine.has(plainAddress(rinfo.address))) return;
    const asked = packet.questions.filter(question => question.type === 'PTR' && question.name === `_${serviceType}._tcp.local`).length;
    if (!searching) late += asked;
    else if (rinfo.port === MDNS_PORT) questions += asked;
    else oneShot += asked;
  });
  try {
    await Promise.race([new Promise(resolve => mdns.on('ready', resolve)), failed]);
    await Promise.race([search(), failed]);
    searching = false;
    await Promise.race([new Promise(resolve => setTimeout(resolve, 1200)), failed]);
  } finally {
    mdns.destroy();
  }
  return { questions, oneShot, late };
}

// One question for a service type from a port of this machine's own, as a
// one-shot search asks it, and the first answer that names the type: the
// packet, where it came from, and its records together.
function askFromOwnPort(typeName, id, budgetMs = 2500) {
  const mdns = require(mdnsModule())({ port: 0, reuseAddr: false });
  return new Promise((resolve, reject) => {
    const finish = (error, value) => {
      clearTimeout(timer);
      mdns.destroy(() => (error ? reject(error) : resolve(value)));
    };
    const timer = setTimeout(() => finish(new Error(`no answer to the question from a port of its own for ${typeName} within ${budgetMs} ms`)), budgetMs);
    mdns.on('error', error => finish(error));
    mdns.on('response', (packet, rinfo) => {
      const records = [...(packet.answers || []), ...(packet.additionals || [])];
      if (!records.some(record => record.type === 'PTR' && record.name === typeName)) return;
      finish(null, { packet, rinfo, records });
    });
    mdns.query({ id, questions: [{ name: typeName, type: 'PTR', class: 'IN' }] }, MDNS_GROUP, error => { if (error) finish(error); });
  });
}

// A stand-in service that answers only a question from a port other than
// the multicast one, and answers it to the asker alone, with the records
// given: what a machine hears from a central when the multicast answer
// never arrives. The addresses it names depend on who asked.
function standInAnsweringTheAskerAlone({ typeName, instance, port, txt, addressesFor }) {
  const mdns = require(mdnsModule())({ reuseAddr: true, loopback: true });
  const host = `${instance.split('.')[0].replace(/\s+/g, '-')}-stand-in.local`;
  mdns.on('query', (packet, rinfo) => {
    if (rinfo.port === MDNS_PORT) return;
    if (!(packet.questions || []).some(question => question.type === 'PTR' && question.name === typeName)) return;
    const additionals = [
      { name: instance, type: 'SRV', ttl: 10, data: { priority: 0, weight: 0, port, target: host } },
      { name: instance, type: 'TXT', ttl: 10, data: Object.entries(txt).map(([key, value]) => Buffer.from(`${key}=${value}`)) },
      ...addressesFor(rinfo).map(address => ({ name: host, type: 'A', ttl: 10, data: address })),
    ];
    mdns.respond({ id: packet.id, answers: [{ name: typeName, type: 'PTR', ttl: 10, data: instance }], additionals }, { address: rinfo.address, port: rinfo.port });
  });
  return {
    ready: new Promise((resolve, reject) => {
      mdns.on('ready', resolve);
      mdns.on('error', reject);
    }),
    stop: () => new Promise(resolve => mdns.destroy(resolve)),
  };
}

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

// A free TCP port for the central of this run, so another listener on the
// machine never stands in the way.
function freePort() {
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

// Waits for a line of the child's output, within the shared CLI budget.
function waitForOutput(child, pattern, budgetMs = CLI_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let output = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}\n${output}`)), budgetMs);
    const onData = chunk => {
      output += chunk;
      if (pattern.test(output)) {
        clearTimeout(timer);
        resolve(output);
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('exit', code => {
      clearTimeout(timer);
      reject(new Error(`the central exited with ${code} before ${pattern}\n${output}`));
    });
  });
}

async function runTests() {
  console.log('\n=== Testing the discovery of the central ===\n');
  const discovery = await import(pathToFileURL(path.join(BUILD, 'relay', 'discovery.js')).href);
  const { discoverCentrals, pickAddress, teamTag } = discovery;
  MDNS_PORT = discovery.MDNS_PORT;
  MDNS_GROUP = discovery.MDNS_GROUP;
  const { discoverInvitations, invite, PAIR_PROTOCOL_VERSION } = await import(pathToFileURL(path.join(BUILD, 'relay', 'pairing.js')).href);
  const PORT = await freePort();
  const teamKey = Buffer.alloc(32, 7);
  const otherKey = Buffer.alloc(32, 9);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-mesh-discovery-'));
  const centralHome = path.join(root, 'home-central');
  fs.mkdirSync(path.join(centralHome, '.egc'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(centralHome, '.egc', 'team.json'), JSON.stringify({ backend: 'git', remote: 'https://example.com/team/brain.git', branch: 'main', teamKey: teamKey.toString('hex') }));
  let central = null;

  try {
    await test('the tag of a team is twelve characters of its marker and differs between teams', () => {
      assert.match(teamTag(teamKey), /^[0-9a-f]{12}$/);
      assert.notStrictEqual(teamTag(teamKey), teamTag(otherKey));
      assert.strictEqual(teamTag(teamKey), teamTag(Buffer.alloc(32, 7)), 'the same key gives the same tag');
    });

    await test('the address of a central is the one its answer came from when the record names it, the first IPv4 otherwise, an IPv6 one in brackets', () => {
      assert.strictEqual(pickAddress({ addresses: [UNREACHABLE_ADDRESS, NAMED_V4], referer: { address: NAMED_V4 } }), NAMED_V4, 'the answer came from an address of the record: that one is reachable');
      assert.strictEqual(pickAddress({ addresses: [UNREACHABLE_ADDRESS, NAMED_V4], referer: { address: OTHER_V4 } }), UNREACHABLE_ADDRESS, 'an answer from an address the record does not name leaves the first IPv4');
      assert.strictEqual(pickAddress({ addresses: [UNREACHABLE_ADDRESS, NAMED_V4] }), UNREACHABLE_ADDRESS, 'no referer: the first IPv4');
      assert.strictEqual(pickAddress({ addresses: [NAMED_V6, NAMED_V4] }), NAMED_V4, 'an IPv4 address before an IPv6 one');
      assert.strictEqual(pickAddress({ addresses: [NAMED_V6] }), `[${NAMED_V6}]`, 'an IPv6 address alone, in brackets');
      assert.strictEqual(pickAddress({ addresses: [NAMED_V6, OTHER_V6], referer: { address: OTHER_V6 } }), `[${OTHER_V6}]`, 'the IPv6 address the answer came from, in brackets');
      assert.strictEqual(pickAddress({}), null, 'no address, nothing');
    });

    // The central as the person runs it, in a process of its own, announcing itself.
    // Bound to every address, as a central of a home network is: one bound
    // to a single address is not announced.
    central = spawn(process.execPath, [MESH_CLI, 'serve', '--port', String(PORT), '--host', '0.0.0.0'], { env: { ...process.env, HOME: centralHome, USERPROFILE: centralHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    const banner = await waitForOutput(central, /Announced on the local network|not announced/);
    assert.match(banner, /EGC mesh central listening on /, banner);
    const announced = /Announced on the local network as .* \(_egc-mesh\._tcp\)/.test(banner);
    // The probe of this host: a search that found nothing and had a question
    // fail to go out for want of a route to the multicast group (a runner
    // with no network) throws that reason, and the discovery cases cannot
    // run here. Any other failure of the search is a failure of the suite.
    const NO_ROUTE_CODES = ['EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL'];
    let found = [];
    let probeFailure = '';
    if (announced) {
      try {
        found = await discoverCentrals({ teamKey, timeoutMs: 2500 });
      } catch (error) {
        if (!NO_ROUTE_CODES.includes(error.code)) throw error;
        probeFailure = `: ${error.message}`;
      }
    }
    const multicastAvailable = found.some(entry => entry.port === PORT);
    if (!multicastAvailable) {
      const noMulticast = `[SKIP] the announcement did not come back on this host (no multicast on its interfaces${probeFailure}); the discovery cases cannot run here.`;
      console.log(announced ? noMulticast : `[SKIP] the central could not announce itself on this host; the discovery cases cannot run here.\n${banner}`);
    }

    if (multicastAvailable) {
      await test('a machine of the team finds the central announced on the local network, by address', () => {
        const entry = found.find(item => item.port === PORT);
        assert.match(entry.name, /^EGC mesh on /);
        assert.match(entry.address, new RegExp(`^(\\d{1,3}(?:\\.\\d{1,3}){3}|\\[[0-9a-f:%.]+\\]):${PORT}$`, 'i'), entry.address);
      });

      await test('the search asks again every second, from the multicast port and from a port of its own alike, and stops asking when it ends', async () => {
        const { questions, oneShot, late } = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 2500 }));
        assert.ok(questions >= 3 && questions <= 5, `three questions in two and a half seconds from the multicast port, the first at once and one more each second, never a flood; seen: ${questions}`);
        assert.ok(oneShot >= 3 && oneShot <= 5, `the same questions from a port of the search's own, so a central that answers the asker alone is heard where the multicast answer is dropped; seen: ${oneShot}`);
        assert.strictEqual(late, 0, 'no question after the search ended');
      });

      await test('the central answers a question from a port of its own to that port alone: the id of the question, the records of the announcement, a life of ten seconds at most', async () => {
        const id = 4242;
        const { packet, rinfo, records } = await askFromOwnPort('_egc-mesh._tcp.local', id);
        assert.strictEqual(rinfo.port, MDNS_PORT, `the answer comes from the multicast port of the central; came from ${rinfo.port}`);
        assert.ok(myAddresses().has(plainAddress(rinfo.address)), `the answer comes from this machine, where the central runs; came from ${rinfo.address}`);
        assert.strictEqual(packet.id, id, 'the answer carries the id of the question, as a one-shot answer does');
        const pointer = records.find(record => record.type === 'PTR' && record.name === '_egc-mesh._tcp.local');
        assert.match(pointer.data, /^EGC mesh on .*\._egc-mesh\._tcp\.local$/, pointer.data);
        const service = records.find(record => record.type === 'SRV' && record.name === pointer.data);
        assert.strictEqual(service.data.port, PORT, 'the SRV record names the port of the central');
        const text = records.find(record => record.type === 'TXT' && record.name === pointer.data);
        assert.ok(text.data.map(String).includes(`team=${teamTag(teamKey)}`), `the TXT record carries the tag of the team: ${text.data.map(String)}`);
        assert.ok(records.some(record => (record.type === 'A' || record.type === 'AAAA') && record.name === service.data.target), 'the addresses of the host come with the answer');
        const lives = records.map(record => `${record.type}:${record.ttl}`).join(' ');
        assert.ok(records.every(record => record.ttl <= 10), `a one-shot answer lives ten seconds at most: ${lives}`);
        assert.ok(!records.some(record => record.name.startsWith('_services._dns-sd._udp')), 'the enumeration of service types is not part of the answer');
        assert.deepStrictEqual((packet.questions || []).map(question => [question.name, question.type]), [['_egc-mesh._tcp.local', 'PTR']], 'a conventional unicast answer repeats the question of the asker');
      });

      await test('the search finds a central heard only through its answer to a question from a port of its own, at the address the answer came from', async () => {
        const standInPort = await freePort();
        const standIn = standInAnsweringTheAskerAlone({
          typeName: '_egc-mesh._tcp.local',
          instance: 'Stand-in central._egc-mesh._tcp.local',
          port: standInPort,
          txt: { team: teamTag(teamKey), v: '1' },
          // An address nothing answers at first, then the one the asker used.
          addressesFor: rinfo => [UNREACHABLE_ADDRESS, plainAddress(rinfo.address)],
        });
        try {
          await standIn.ready;
          const seen = await discoverCentrals({ teamKey, timeoutMs: 2500 });
          const entry = seen.find(item => item.port === standInPort);
          assert.ok(entry, `the stand-in, which never answers by multicast, is found through its answer to the asker: ${JSON.stringify(seen)}`);
          assert.strictEqual(entry.name, 'Stand-in central');
          const host = entry.address.slice(0, entry.address.lastIndexOf(':'));
          assert.notStrictEqual(host, UNREACHABLE_ADDRESS, 'the address the answer came from is preferred to the first one named');
          assert.ok(myAddresses().has(host.replace(/^\[|\]$/g, '')), `the address is one of this machine, where the stand-in runs: ${entry.address}`);
          assert.ok(seen.some(item => item.port === PORT), 'the central that answers by multicast is still found beside it');
        } finally {
          await standIn.stop();
        }
      });

      await test('the interval of the repeated question is the one given, never below a tenth of a second, and the search for an invitation repeats too, from both ports', async () => {
        const central = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 1300, askAgainMs: 400 }));
        assert.ok(central.questions >= 3 && central.questions <= 6, `a question at once and one more every 400 ms for 1.3 s; seen: ${central.questions}`);
        assert.ok(central.oneShot >= 3 && central.oneShot <= 6, `the same from a port of its own; seen: ${central.oneShot}`);
        const flood = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 1300, askAgainMs: 1 }));
        assert.ok(flood.questions <= 3 && flood.oneShot <= 3, `an interval below the floor is the default of a second, not a flood; seen: ${flood.questions} and ${flood.oneShot}`);
        const overflow = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 1300, askAgainMs: 2 ** 31 }));
        assert.ok(overflow.questions <= 3 && overflow.oneShot <= 3, `an interval past what a timer holds is the default too, not a flood; seen: ${overflow.questions} and ${overflow.oneShot}`);
        const invitation = await questionsSentDuring('egc-pair', () => discoverInvitations(1300, 400));
        assert.ok(invitation.questions >= 3 && invitation.questions <= 6, `the invitation is asked for at once and every 400 ms for 1.3 s; seen: ${invitation.questions}`);
        assert.ok(invitation.oneShot >= 3 && invitation.oneShot <= 6, `and from a port of its own; seen: ${invitation.oneShot}`);
        assert.strictEqual(invitation.late, 0, 'no question after the search ended');
      });

      await test('an invitation answers a question from a port of its own to the asker alone, and the search for an invitation finds one heard only that way', async () => {
        // The invitation as `egc team invite` makes it, waiting for a machine
        // that never comes; the search runs while it stands.
        const standing = invite({
          team: { backend: 'git', remote: 'https://example.com/team/brain.git', branch: 'main', teamKey: teamKey.toString('hex') },
          central: null,
          port: 0,
          host: '0.0.0.0',
          announce: true,
          timeoutMs: 4000,
          confirm: () => new Promise(() => undefined),
        });
        const standInPort = await freePort();
        const standIn = standInAnsweringTheAskerAlone({
          typeName: '_egc-pair._tcp.local',
          instance: 'Stand-in invitation._egc-pair._tcp.local',
          port: standInPort,
          txt: { v: String(PAIR_PROTOCOL_VERSION) },
          addressesFor: rinfo => [UNREACHABLE_ADDRESS, plainAddress(rinfo.address)],
        });
        try {
          await standIn.ready;
          const { packet, rinfo, records } = await askFromOwnPort('_egc-pair._tcp.local', 777);
          assert.strictEqual(rinfo.port, MDNS_PORT);
          assert.strictEqual(packet.id, 777);
          const named = records.map(record => `${record.type}:${record.name}`).join(' ');
          assert.ok(records.some(record => record.type === 'PTR' && /^EGC pairing on /.test(record.data)), `the invitation answered the asker: ${named}`);
          assert.ok(records.every(record => record.ttl <= 10), 'a one-shot answer lives ten seconds at most');
          const invitations = await discoverInvitations(2500);
          const entry = invitations.find(item => item.address.endsWith(`:${standInPort}`));
          assert.ok(entry, `the stand-in invitation, which never answers by multicast, is found: ${JSON.stringify(invitations)}`);
          assert.strictEqual(entry.name, 'Stand-in invitation');
          assert.ok(!entry.address.startsWith(UNREACHABLE_ADDRESS), 'at the address the answer came from');
          assert.ok(invitations.some(item => /^EGC pairing on /.test(item.name)), 'the invitation that answers by multicast is still found beside it');
        } finally {
          await standIn.stop();
          const outcome = await standing;
          assert.strictEqual(outcome.paired, false, 'nobody joined the standing invitation');
        }
      });

      await test('a machine of another team does not see it', async () => {
        const other = await discoverCentrals({ teamKey: otherKey, timeoutMs: 1500 });
        assert.ok(!other.some(entry => entry.port === PORT), `the central of this team is not listed for another: ${JSON.stringify(other)}`);
      });

      await test('egc mesh find lists it and egc mesh connect with no address joins it', () => {
        const home = path.join(root, 'home-cli');
        fs.mkdirSync(path.join(home, '.egc'), { recursive: true, mode: 0o700 });
        fs.writeFileSync(path.join(home, '.egc', 'team.json'), JSON.stringify({ backend: 'git', remote: 'https://example.com/team/brain.git', branch: 'main', teamKey: teamKey.toString('hex') }));
        const env = { ...process.env, HOME: home, USERPROFILE: home };
        const run = args => spawnSync(process.execPath, [MESH_CLI, ...args], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
        const listed = run(['find']);
        assert.strictEqual(listed.status, 0, `${listed.stdout}\n${listed.stderr}`);
        assert.match(listed.stdout, new RegExp(`:${PORT} {2}EGC mesh on `));
        const joined = run(['connect']);
        assert.strictEqual(joined.status, 0, `${joined.stdout}\n${joined.stderr}`);
        assert.match(joined.stdout, new RegExp(`Central: ws://\\S+:${PORT}`));
        const config = JSON.parse(fs.readFileSync(path.join(home, '.egc', 'mesh.json'), 'utf8'));
        assert.match(config.central, new RegExp(`:${PORT}$`));
      });
    }

    await test('without a team, egc mesh find says the central is found by the key of the team', () => {
      const home = path.join(root, 'home-no-team');
      const env = { ...process.env, HOME: home, USERPROFILE: home };
      const result = spawnSync(process.execPath, [MESH_CLI, 'find'], { env, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
      assert.strictEqual(result.status, 1);
      assert.match(result.stderr, /No team on this machine/);
    });
  } finally {
    if (central && central.exitCode === null) {
      await new Promise(resolve => {
        central.once('exit', resolve);
        central.kill('SIGTERM');
        setTimeout(() => { central.kill('SIGKILL'); resolve(); }, 5000).unref();
      });
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
