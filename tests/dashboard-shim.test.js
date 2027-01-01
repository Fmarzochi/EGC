'use strict';
/**
 * Regression tests for dashboard/shim.js
 *
 * Spawns dashboard/shim.js as a child process against an ephemeral local
 * HTTP collector so we verify that telemetry POSTs are actually flushed and
 * delivered before the shim exits (matching dashboard/shim-session.js).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { CLI_TIMEOUT_MS } = require('./fixtures/subprocess-timeouts');

const NODE = process.execPath;
const SHIM = path.join(__dirname, '..', 'dashboard', 'shim.js');

/**
 * Start a lightweight local HTTP server on an ephemeral port to capture
 * POST /event payloads sent by dashboard/shim.js.
 */
function startCollector() {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body: JSON.parse(body) });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        received,
        close: () => new Promise(done => server.close(() => done())),
      });
    });
  });
}

/**
 * Run dashboard/shim.js with the given hook payload piped to stdin and
 * EGC_PORT pointed at the test collector.
 */
function runShim(payload, port, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, [SHIM], {
      env: { ...process.env, EGC_PORT: String(port), EGC_IDE: 'claude', ...extraEnv },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stderr = '';
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      child.kill();
      const detail = stderr.trim() ? `: ${stderr.trim()}` : '';
      finish(reject, new Error(`dashboard/shim.js timed out after ${CLI_TIMEOUT_MS}ms${detail}`));
    }, CLI_TIMEOUT_MS);
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', err => finish(reject, err));
    child.once('close', code => finish(resolve, { code, stderr }));
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

// ---------------------------------------------------------------------------

test('delivers PreToolUse telemetry event before exiting', async () => {
  const collector = await startCollector();
  try {
    const result = await runShim(
      {
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
        session_id: 'sess-pre',
      },
      collector.port
    );

    assert.equal(result.code, 0);
    assert.equal(collector.received.length, 1);
    assert.equal(collector.received[0].method, 'POST');
    assert.equal(collector.received[0].url, '/event');
    assert.deepEqual(collector.received[0].body, {
      ide: 'claude',
      event: 'pre_tool',
      tool: 'Bash',
      agent: 'main',
      detail: 'git status',
      status: 'running',
      session_id: 'sess-pre',
    });
  } finally {
    await collector.close();
  }
});

test('delivers PostToolUse telemetry event before exiting', async () => {
  const collector = await startCollector();
  try {
    const result = await runShim(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'Read',
        tool_input: { file_path: 'README.md' },
        tool_response: { is_error: true, duration_ms: 42 },
        session_id: 'sess-post',
      },
      collector.port
    );

    assert.equal(result.code, 0);
    assert.equal(collector.received.length, 1);
    assert.deepEqual(collector.received[0].body, {
      ide: 'claude',
      event: 'post_tool',
      tool: 'Read',
      agent: 'main',
      detail: 'README.md',
      status: 'error',
      session_id: 'sess-post',
      duration_ms: 42,
    });
  } finally {
    await collector.close();
  }
});

test('delivers Stop telemetry event before exiting', async () => {
  const collector = await startCollector();
  try {
    const result = await runShim(
      {
        hook_event_name: 'Stop',
        session_id: 'sess-stop',
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5 },
      },
      collector.port
    );

    assert.equal(result.code, 0);
    assert.equal(collector.received.length, 1);
    assert.deepEqual(collector.received[0].body, {
      ide: 'claude',
      event: 'session_end',
      agent: 'main',
      session_id: 'sess-stop',
      stop_reason: 'end_turn',
      usage: { input_tokens: 10, output_tokens: 5 },
    });
  } finally {
    await collector.close();
  }
});

test('exits 0 without posting on unrecognized hook events or invalid JSON', async () => {
  const collector = await startCollector();
  try {
    const ignored = await runShim({ hook_event_name: 'Notification' }, collector.port);
    const malformed = await runShim('{not-json', collector.port);

    assert.equal(ignored.code, 0);
    assert.equal(malformed.code, 0);
    assert.equal(collector.received.length, 0);
  } finally {
    await collector.close();
  }
});

test('exits 0 cleanly when the dashboard server is unreachable', async () => {
  const collector = await startCollector();
  const closedPort = collector.port;
  await collector.close();

  const result = await runShim(
    {
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'ls' },
      session_id: 'sess-offline',
    },
    closedPort
  );

  assert.equal(result.code, 0);
});
