'use strict';

/**
 * The harness the dashboard suites share: dashboard/server.js is required
 * with its listener intercepted, so its routes answer on a port of the
 * test's own instead of the panel port, with a home of this process alone,
 * so the token the server mints never touches the real ~/.egc. The timers
 * the server starts are kept, cleared at the end, and offered to the test,
 * which can run them at once instead of waiting for them.
 */

const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

// Pointed before the server resolves it: the first require of this module
// is the first thing a dashboard suite does.
const SANDBOX_HOME = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'egc-dashboard-home-')));
process.env.HOME = SANDBOX_HOME;
process.env.USERPROFILE = SANDBOX_HOME;
process.on('exit', () => {
  try {
    fs.rmSync(SANDBOX_HOME, { recursive: true, force: true });
  } catch {
    // best effort: a leftover scratch directory is not a test failure
  }
});

const { TOKEN_HEADER, resolveTokenPath } = require('../../dashboard/ops');
const { PORT: PANEL_PORT } = require('../../dashboard/port');
const SERVER_MODULE = require.resolve('../../dashboard/server.js');

function dashboardToken() {
  return fs.readFileSync(resolveTokenPath(), 'utf8').trim();
}

// Requires the server afresh with its listener, its timers and its file
// watch intercepted, serves its routes from a server of the test on a free
// port, and hands the port, the cleanup and the timers to the test.
function runWithDashboardServer(testFn, done) {
  const originalCreateServer = http.createServer;
  const originalSetInterval = global.setInterval;
  const originalWatchFile = fs.watchFile;

  let serverHandler = null;
  const activeIntervals = [];
  const intervalCallbacks = [];
  const watchedFiles = [];

  // Listeners the server attaches to its http.Server (the WebSocket upgrade
  // among them) are replayed onto the real test server below.
  const serverListeners = [];
  http.createServer = (handler) => {
    serverHandler = handler;
    return { listen: () => {}, on: (event, listener) => { serverListeners.push([event, listener]); } };
  };

  global.setInterval = (cb, ms) => {
    const timerId = originalSetInterval(cb, ms);
    activeIntervals.push(timerId);
    intervalCallbacks.push(cb);
    return timerId;
  };

  fs.watchFile = (filename, options, listener) => {
    watchedFiles.push(filename);
    if (typeof options === 'function') {
      originalWatchFile(filename, {}, options);
    } else {
      originalWatchFile(filename, options, listener);
    }
  };

  const cleanupHandles = () => {
    activeIntervals.forEach(id => clearInterval(id));
    watchedFiles.forEach(file => fs.unwatchFile(file));
  };

  try {
    delete require.cache[SERVER_MODULE];
    require(SERVER_MODULE);
  } catch (err) {
    // A require that fails halfway may already have started a timer or a
    // watch; both are cleared here, or the process would stay alive after
    // the failure is reported.
    cleanupHandles();
    return done(err);
  } finally {
    http.createServer = originalCreateServer;
    global.setInterval = originalSetInterval;
    fs.watchFile = originalWatchFile;
  }

  if (typeof serverHandler !== 'function') {
    cleanupHandles();
    return done(new Error('Failed to intercept dashboard server route handler logic'));
  }

  const testServer = http.createServer(serverHandler);
  // Only the WebSocket upgrade is replayed: the server's own 'error'
  // listener exits the process, which would hide a failing test.
  for (const [event, listener] of serverListeners) {
    if (event === 'upgrade') testServer.on(event, listener);
  }
  let finished = false;

  const cleanup = (err) => {
    if (finished) return;
    finished = true;
    testServer.close(() => {
      cleanupHandles();
      done(err);
    });
  };

  testServer.on('error', (err) => {
    cleanup(err);
  });

  // The timers of the server, run at once: the sweep that marks a provider
  // offline runs every fifteen seconds on its own.
  const runIntervals = () => { for (const cb of intervalCallbacks) cb(); };

  testServer.listen(0, '127.0.0.1', () => {
    const DYNAMIC_PORT = testServer.address().port;
    try {
      testFn(DYNAMIC_PORT, cleanup, { runIntervals });
    } catch (err) {
      cleanup(err);
    }
  });
}

function withDashboardServer(fn) {
  return new Promise((resolve, reject) => {
    runWithDashboardServer((port, cleanup, context) => {
      fn(port, context).then(() => cleanup(), err => cleanup(err));
    }, err => (err ? reject(err) : resolve()));
  });
}

function requestDashboard(port, { body, headers = {}, method = 'POST', path: reqPath = '/event' } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : body;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
      method,
      headers: { 'Content-Length': Buffer.byteLength(payload), ...headers },
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function getWithToken(port, reqPath, token) {
  return new Promise((resolve, reject) => {
    const headers = token === undefined ? {} : { [TOKEN_HEADER]: token };
    const req = http.request({ hostname: '127.0.0.1', port, path: reqPath, method: 'GET', headers }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { data += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.end();
  });
}

function eventHeaders(extra = {}) {
  return { 'Content-Type': 'application/json', [TOKEN_HEADER]: dashboardToken(), ...extra };
}

module.exports = {
  SANDBOX_HOME,
  TOKEN_HEADER,
  PANEL_PORT,
  dashboardToken,
  runWithDashboardServer,
  withDashboardServer,
  requestDashboard,
  getWithToken,
  eventHeaders,
};
