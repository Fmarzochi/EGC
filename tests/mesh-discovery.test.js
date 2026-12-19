/**
 * The central found on the local network (mcp/servers/egc-memory/src/relay/discovery.ts):
 * the central announces itself by mDNS with a tag of its team, a machine of
 * the team finds it, a machine of another team does not, and `egc mesh find`
 * and `egc mesh connect` with no address use it. Runs against the built
 * memory server and needs multicast on the loopback or LAN interface.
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

// The questions a search of this machine sends for a service type, counted
// by a listener in the same multicast group: only those from an address of
// this machine (an IPv4-mapped address unwrapped, a zone dropped), so a
// search of another machine on the network is not counted. The listener is
// bound before the search starts, and it listens on for a while after the
// search ends, so a question sent after the end counts as late.
async function questionsSentDuring(serviceType, search) {
  const mine = new Set(['127.0.0.1', '::1', ...Object.values(os.networkInterfaces()).flat().map(entry => entry.address)]);
  const mdns = require(mdnsModule())();
  let questions = 0;
  let late = 0;
  let searching = true;
  const failed = new Promise((_, reject) => mdns.on('error', reject));
  mdns.on('query', (packet, rinfo) => {
    if (!mine.has(rinfo.address.replace(/^::ffff:/i, '').replace(/%.*$/, ''))) return;
    const asked = packet.questions.filter(question => question.type === 'PTR' && question.name === `_${serviceType}._tcp.local`).length;
    if (searching) questions += asked;
    else late += asked;
  });
  try {
    await Promise.race([new Promise(resolve => mdns.on('ready', resolve)), failed]);
    await Promise.race([search(), failed]);
    searching = false;
    await Promise.race([new Promise(resolve => setTimeout(resolve, 1200)), failed]);
  } finally {
    mdns.destroy();
  }
  return { questions, late };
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
  const { discoverCentrals, teamTag } = await import(pathToFileURL(path.join(BUILD, 'relay', 'discovery.js')).href);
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

    // The central as the person runs it, in a process of its own, announcing itself.
    // Bound to every address, as a central of a home network is: one bound
    // to a single address is not announced.
    central = spawn(process.execPath, [MESH_CLI, 'serve', '--port', String(PORT), '--host', '0.0.0.0'], { env: { ...process.env, HOME: centralHome, USERPROFILE: centralHome }, stdio: ['ignore', 'pipe', 'pipe'] });
    const banner = await waitForOutput(central, /Announced on the local network|not announced/);
    assert.match(banner, /EGC mesh central listening on /, banner);
    const announced = /Announced on the local network as .* \(_egc-mesh\._tcp\)/.test(banner);
    const found = announced ? await discoverCentrals({ teamKey, timeoutMs: 2500 }) : [];
    const multicastAvailable = found.some(entry => entry.port === PORT);
    if (!multicastAvailable) {
      console.log(announced
        ? '[SKIP] the announcement did not come back on this host (no multicast on its interfaces); the discovery cases cannot run here.'
        : `[SKIP] the central could not announce itself on this host; the discovery cases cannot run here.\n${banner}`);
    }

    if (multicastAvailable) {
      await test('a machine of the team finds the central announced on the local network, by address', () => {
        const entry = found.find(item => item.port === PORT);
        assert.match(entry.name, /^EGC mesh on /);
        assert.match(entry.address, new RegExp(`^(\\d{1,3}(?:\\.\\d{1,3}){3}|\\[[0-9a-f:%.]+\\]):${PORT}$`, 'i'), entry.address);
      });

      await test('the search for the central asks again every second, so a question or an answer lost on the way is covered by the next one, and stops asking when it ends', async () => {
        const { questions, late } = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 2500 }));
        assert.ok(questions >= 3 && questions <= 5, `three questions in two and a half seconds, the first at once and one more each second, never a flood; seen: ${questions}`);
        assert.strictEqual(late, 0, 'no question after the search ended');
      });

      await test('the interval of the repeated question is the one given, never below a tenth of a second, and the search for an invitation repeats too', async () => {
        const { discoverInvitations } = await import(pathToFileURL(path.join(BUILD, 'relay', 'pairing.js')).href);
        const central = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 1300, askAgainMs: 400 }));
        assert.ok(central.questions >= 3 && central.questions <= 6, `a question at once and one more every 400 ms for 1.3 s; seen: ${central.questions}`);
        const flood = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 1300, askAgainMs: 1 }));
        assert.ok(flood.questions <= 3, `an interval below the floor is the default of a second, not a flood; seen: ${flood.questions}`);
        const overflow = await questionsSentDuring('egc-mesh', () => discoverCentrals({ teamKey, timeoutMs: 1300, askAgainMs: 2 ** 31 }));
        assert.ok(overflow.questions <= 3, `an interval past what a timer holds is the default too, not a flood; seen: ${overflow.questions}`);
        const invitation = await questionsSentDuring('egc-pair', () => discoverInvitations(1300, 400));
        assert.ok(invitation.questions >= 3 && invitation.questions <= 6, `the invitation is asked for at once and every 400 ms for 1.3 s; seen: ${invitation.questions}`);
        assert.strictEqual(invitation.late, 0, 'no question after the search ended');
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
