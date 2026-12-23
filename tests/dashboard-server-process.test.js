/**
 * dashboard/server.js as a process, the way `egc dashboard` runs it: it says
 * where it listens and keeps its token under the home; with a home whose
 * .egc is a file it says the token could not be kept, serves the page with
 * the token of this run all the same, and its stats answer when the store
 * cannot open; and a port already taken ends it with the reason.
 *
 * Run with: node tests/dashboard-server-process.test.js
 */

'use strict';

const assert = require('assert');
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const net = require('net');
const os = require('os');
const path = require('path');

const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');
const { suiteEnv } = require('./fixtures/suite-env');
const { TOKEN_HEADER } = require('../dashboard/ops');

const ROOT = path.join(__dirname, '..');
const SERVER = path.join(ROOT, 'dashboard', 'server.js');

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

// A TCP port nothing listens on right now.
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

function serverEnv(home, port) {
  return { ...suiteEnv(process.env), HOME: home, USERPROFILE: home, EGC_PORT: String(port) };
}

// Waits for a line of the output of the server, within the shared CLI budget.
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
      reject(new Error(`the server exited with ${code} before ${pattern}\n${output}`));
    });
  });
}

function get(port, reqPath, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.setTimeout(CLI_TIMEOUT_MS, () => req.destroy(new Error(`${reqPath} did not answer within ${CLI_TIMEOUT_MS} ms`)));
    req.on('error', reject);
    req.end();
  });
}

function stop(child) {
  if (child.exitCode !== null) return Promise.resolve();
  return new Promise(resolve => {
    child.once('exit', resolve);
    child.kill('SIGTERM');
    setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 5000).unref();
  });
}

async function runTests() {
  console.log('\n=== Testing the dashboard server as a process ===\n');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-dashboard-process-'));

  try {
    await test('the server says where it listens, keeps its token under the home, and answers', async () => {
      const home = path.join(root, 'home-kept');
      fs.mkdirSync(home, { recursive: true });
      const port = await freePort();
      const child = spawn(process.execPath, [SERVER], { env: serverEnv(home, port), stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        const banner = await waitForOutput(child, new RegExp(`EGC Dashboard running at http://localhost:${port}`));
        assert.ok(!banner.includes('Could not write'), 'the token was kept under the home');
        const token = fs.readFileSync(path.join(home, '.egc', 'dashboard-token'), 'utf8').trim();
        assert.match(token, /^[0-9a-f]{64}$/, 'the token file holds the token of this run');
        const ping = await get(port, '/ping');
        assert.strictEqual(ping.status, 200, ping.body);
        assert.strictEqual(typeof JSON.parse(ping.body).ts, 'number');
      } finally {
        await stop(child);
      }
    });

    await test('a home whose .egc is a file keeps the dashboard up: the start says the token could not be kept, the page carries the token of this run, and the stats answer with nothing of the store', async () => {
      const home = path.join(root, 'home-file');
      fs.mkdirSync(home, { recursive: true });
      fs.writeFileSync(path.join(home, '.egc'), 'not a directory\n');
      const port = await freePort();
      const child = spawn(process.execPath, [SERVER], { env: serverEnv(home, port), stdio: ['ignore', 'pipe', 'pipe'] });
      try {
        const banner = await waitForOutput(child, /Doctor actions still work; the token is regenerated on each restart\./);
        assert.match(banner, new RegExp(`EGC Dashboard running at http://localhost:${port}`));
        assert.match(banner, /\[EGC\] Could not write .*dashboard-token/);
        const page = await get(port, '/');
        assert.strictEqual(page.status, 200, page.body);
        const carried = /window\.__EGC_OPS_TOKEN="([0-9a-f]{64})"/.exec(page.body);
        assert.ok(carried, 'the page carries the token minted for this run');
        const stats = await get(port, '/stats', { [TOKEN_HEADER]: carried[1] });
        assert.strictEqual(stats.status, 200, stats.body);
        const parsed = JSON.parse(stats.body);
        assert.strictEqual(parsed.decisions, 0, 'a store that cannot open counts nothing');
        assert.strictEqual(parsed.lessons, 0);
        assert.strictEqual(parsed.patterns, 0);
        assert.strictEqual(parsed.provider, 'Anthropic');
      } finally {
        await stop(child);
      }
    });

    await test('a port already taken ends the server with the reason and exit 1', async () => {
      const blocker = net.createServer();
      await new Promise((resolve, reject) => {
        blocker.on('error', reject);
        blocker.listen(0, '127.0.0.1', resolve);
      });
      try {
        const port = blocker.address().port;
        const home = path.join(root, 'home-taken');
        fs.mkdirSync(home, { recursive: true });
        const result = spawnSync(process.execPath, [SERVER], { env: serverEnv(home, port), encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
        assert.strictEqual(result.status, 1, `${result.stdout}\n${result.stderr}`);
        assert.match(result.stderr, new RegExp(`Port ${port} already in use\\. Is the dashboard already running\\?`));
      } finally {
        await new Promise(resolve => blocker.close(resolve));
      }
    });
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests().catch(error => {
  console.error(error);
  process.exit(1);
});
