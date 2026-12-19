'use strict';

/**
 * Tests for scripts/dashboard.js, the command behind `egc dashboard`, run
 * as the person runs it: its help, its status and stop against a port with
 * nothing or something on it, a stale and a live PID file, and (where the
 * server starts within its budget) a real start that writes the PID file,
 * a second start that only opens the browser, and the stop that ends it.
 * HOME points at a scratch directory, so the PID file never touches the
 * real one, and the browser opener on PATH is a script that records its
 * argument instead of opening anything.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..');
const CLI = path.join(ROOT, 'scripts', 'dashboard.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-dashboard-cli-'));
const PID_FILE = path.join(HOME, '.egc', 'dashboard.pid');
const FAKE_BIN = path.join(HOME, 'bin');
const OPENED_FILE = path.join(HOME, 'opened.txt');
fs.mkdirSync(FAKE_BIN, { recursive: true });
// The opener the script runs on this platform, replaced by one that writes
// the URL it was given; Windows opens through the shell's `start`, which
// cannot be shadowed this way, so the browser is never asked for there.
const OPENER = process.platform === 'darwin' ? 'open' : 'xdg-open';
if (process.platform !== 'win32') {
  fs.writeFileSync(path.join(FAKE_BIN, OPENER), '#!/bin/sh\nprintf %s "$1" > "$OPENED_FILE"\n', { mode: 0o700 });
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

function freePort() {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function run(args, port, dashboardDir) {
  // The dashboard directory of the parent environment, if any, never
  // reaches the command: without one given here, the shipped one is used.
  const env = { ...process.env, HOME, USERPROFILE: HOME, PATH: `${FAKE_BIN}${path.delimiter}${process.env.PATH}`, EGC_PORT: String(port), OPENED_FILE };
  delete env.EGC_DASHBOARD_DIR;
  if (dashboardDir) env.EGC_DASHBOARD_DIR = dashboardDir;
  const result = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: CLI_TIMEOUT_MS, env });
  return { code: result.status, out: `${result.stdout}${result.stderr}` };
}

// A dashboard directory of the test's making: the port helper of the real
// one (the command reads the port through it), a server of the given
// source, and a manifest with the given dependencies, or none.
function fakeDashboard(name, { server, manifest } = {}) {
  const dir = path.join(HOME, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.copyFileSync(path.join(ROOT, 'dashboard', 'port.js'), path.join(dir, 'port.js'));
  if (server !== undefined) fs.writeFileSync(path.join(dir, 'server.js'), server);
  if (manifest !== undefined) fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest));
  return dir;
}

// A server that answers /ping like the dashboard does, standing in for one.
// It runs in a process of its own: the command under test is run with
// spawnSync, which holds this process, so a server here could not answer.
const PING_SERVER = [
  "const http = require('node:http');",
  "const server = http.createServer((req, res) => { res.statusCode = req.url === '/ping' ? 200 : 404; res.end(); });",
  "server.listen(Number(process.argv[1]), '127.0.0.1', () => process.stdout.write('listening\\n'));",
].join('\n');
function pingServer(port) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', PING_SERVER, String(port)], { stdio: ['ignore', 'pipe', 'inherit'] });
    child.once('error', reject);
    child.stdout.once('data', () => resolve({ close: () => endProcess(child) }));
    child.once('exit', code => reject(new Error(`the ping server ended with ${code} before listening`)));
  });
}

// A child ended and gone: nothing to wait for when it has exited already.
function endProcess(child) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise(done => { child.once('exit', done); child.kill(); });
}

// Whether a process is still there to receive a signal.
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// The pid of a process that has already exited: nobody's now.
async function gonePid() {
  const gone = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
  await new Promise(resolve => gone.on('exit', resolve));
  return gone.pid;
}

function writePidFile(pid) {
  fs.mkdirSync(path.dirname(PID_FILE), { recursive: true });
  fs.writeFileSync(PID_FILE, String(pid));
}

function readPidFile() {
  try { return Number.parseInt(fs.readFileSync(PID_FILE, 'utf8'), 10); } catch { return null; }
}

// Ends the process the PID file names, waits for it to go (up to a few
// seconds), and removes the file, so nothing of a case outlives it.
async function killPidFile() {
  const pid = readPidFile();
  if (pid && isAlive(pid)) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    const deadline = Date.now() + 5000;
    while (isAlive(pid) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
  }
  fs.rmSync(PID_FILE, { force: true });
}

async function runTests() {
  console.log('\n=== Testing egc dashboard, the command ===\n');

  try {
    const port = await freePort();
    await test('--help prints the usage and the three forms', () => {
      const { code, out } = run(['--help'], port);
      assert.strictEqual(code, 0, out);
      assert.match(out, /Usage: egc dashboard \[stop\|status\]/);
      assert.match(out, /--no-browser/);
      assert.match(out, /stop {7}Stop the background server/);
    });

    await test('status says stopped when nothing answers on the port', () => {
      const { code, out } = run(['status'], port);
      assert.strictEqual(code, 0, out);
      assert.match(out, /^stopped/m);
    });

    await test('stop with no PID file and nothing running says so and exits 0', () => {
      const { code, out } = run(['stop'], port);
      assert.strictEqual(code, 0, out);
      assert.match(out, /Dashboard is not running\./);
    });

    await test('stop with a stale PID file cleans it up and says so', async () => {
      writePidFile(await gonePid());
      const { code, out } = run(['stop'], port);
      assert.strictEqual(code, 0, out);
      assert.match(out, /Dashboard is not running \(stale PID cleaned up\)\./);
      assert.ok(!fs.existsSync(PID_FILE), 'the stale PID file is removed');
    });

    await test('stop with the PID file of a live process ends it and removes the file', async () => {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      try {
        const exited = new Promise(resolve => child.on('exit', resolve));
        writePidFile(child.pid);
        const { code, out } = run(['stop'], port);
        assert.strictEqual(code, 0, out);
        assert.match(out, new RegExp(`Dashboard stopped \\(pid ${child.pid}\\)\\.`));
        await exited;
        assert.ok(!fs.existsSync(PID_FILE), 'the PID file is removed with the process');
      } finally {
        await endProcess(child);
      }
    });

    await test('with a server on the port but no PID file, status shows it running and stop asks for a manual stop', async () => {
      const server = await pingServer(port);
      try {
        const status = run(['status'], port);
        assert.strictEqual(status.code, 0, status.out);
        assert.match(status.out, new RegExp(`^running {2}http://localhost:${port}$`, 'm'), `running, with no pid since there is no PID file: ${JSON.stringify(status.out)}`);
        const stop = run(['stop'], port);
        assert.strictEqual(stop.code, 0, stop.out);
        assert.match(stop.out, /No PID file found\. Stop the server manually\./);
        // A stale PID file beside a live server on the port: the file goes,
        // the server stays, and the person is asked to stop it by hand.
        writePidFile(await gonePid());
        const stale = run(['stop'], port);
        assert.strictEqual(stale.code, 0, stale.out);
        assert.match(stale.out, /No PID file found\. Stop the server manually\./);
        assert.ok(!fs.existsSync(PID_FILE), 'the stale PID file is removed');
        assert.match(run(['status'], port).out, /^running/m, 'the server on the port is still there');
      } finally {
        await server.close();
      }
    });

    await test('a dashboard directory without the server is a damaged installation, named', () => {
      const { code, out } = run(['--no-browser'], port, fakeDashboard('no-server'));
      assert.strictEqual(code, 1, out);
      assert.match(out, /EGC Dashboard not found\. Expected: .*no-server.*server\.js/);
    });

    await test('a dashboard whose manifest is missing is a damaged installation, with the reinstall command', () => {
      const { code, out } = run(['--no-browser'], port, fakeDashboard('no-manifest', { server: '' }));
      assert.strictEqual(code, 1, out);
      assert.match(out, /Dashboard manifest missing or unreadable:/);
      assert.match(out, /npm install -g @egchq\/egc/);
    });

    if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
      console.log('  [SKIP] a directory this account cannot write into cannot be made here (Windows, or root)');
    } else {
      await test('a dashboard missing a dependency in a directory this account cannot write into says what to run instead of installing', () => {
        const dir = fakeDashboard('read-only', { server: '', manifest: { dependencies: { 'egc-no-such-dependency': '1.0.0' } } });
        fs.chmodSync(dir, 0o500);
        try {
          const { code, out } = run(['--no-browser'], port, dir);
          assert.strictEqual(code, 1, out);
          assert.match(out, /Dashboard dependencies are missing and the package directory is not writable:/);
          assert.match(out, /sudo npm --prefix ".*read-only" install/);
        } finally {
          fs.chmodSync(dir, 0o700);
        }
      });
    }

    await test('a server that never answers is reported as failed to start, after the wait', async () => {
      const dir = fakeDashboard('never-listens', { server: 'setInterval(() => {}, 1000);\n', manifest: {} });
      try {
        const { code, out } = run(['--no-browser'], port, dir);
        assert.strictEqual(code, 1, out);
        assert.match(out, /EGC Dashboard failed to start\. Check server\.js for errors\./);
        assert.ok(readPidFile() > 0, 'the PID file names the server that never answered, so it can be ended');
      } finally {
        await killPidFile();
      }
    });

    await test('an invalid EGC_PORT is warned about and the default port is used', () => {
      const { code, out } = run(['status'], 'not-a-port');
      assert.strictEqual(code, 0, out);
      assert.match(out, /EGC_PORT="not-a-port" is not a valid port number\. Falling back to 7890\./);
      assert.match(out, /^(stopped|running {2}http:\/\/localhost:7890.*)$/m, 'the status is answered for the default port');
    });

    if (process.platform === 'win32') {
      console.log('  [SKIP] the real start is not run on Windows: the server may take longer than the 3 s the command waits on a busy runner, and the browser cannot be shadowed there');
    } else {
      await test('start --no-browser runs the real server, writes the PID file, a second start only opens the browser, and stop ends it', async () => {
        const started = run(['--no-browser'], port);
        try {
          assert.strictEqual(started.code, 0, started.out);
          assert.match(started.out, new RegExp(`EGC Dashboard running at http://localhost:${port}`));
          const pid = readPidFile();
          assert.ok(Number.isInteger(pid) && pid > 0, 'the PID file names the server');
          assert.ok(!fs.existsSync(OPENED_FILE), 'no browser with --no-browser');
          const status = run(['status'], port);
          assert.strictEqual(status.code, 0, status.out);
          assert.match(status.out, new RegExp(`^running {2}http://localhost:${port} {2}\\(pid ${pid}\\)$`, 'm'));
          const again = run([], port);
          assert.strictEqual(again.code, 0, again.out);
          assert.match(again.out, new RegExp(`EGC Dashboard already running at http://localhost:${port}`));
          assert.strictEqual(fs.readFileSync(OPENED_FILE, 'utf8'), `http://localhost:${port}`, 'the browser is asked for the dashboard once the server runs');
          const stopped = run(['stop'], port);
          assert.strictEqual(stopped.code, 0, stopped.out);
          assert.match(stopped.out, new RegExp(`Dashboard stopped \\(pid ${pid}\\)\\.`));
          assert.ok(!fs.existsSync(PID_FILE), 'the PID file is gone');
        } finally {
          await killPidFile();
        }
      });
    }
  } finally {
    await killPidFile();
    fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
