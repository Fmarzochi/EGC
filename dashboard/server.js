#!/usr/bin/env node
'use strict';

const http    = require('http');
const path    = require('path');
const fs      = require('fs');
const os      = require('os');
const { execSync, execFileSync } = require('child_process');
const { KNOWN_IDES, createAccumulator } = require('./accumulator');
const { TOKEN_HEADER, createOpsHandler, isLoopbackHost, isPanelOrigin, loadOrCreateOpsToken, tokensMatch } = require('./ops');
const { SUPPORTED_INSTALL_TARGETS } = require('../scripts/lib/install-manifests');
const { PORT } = require('./port');
const PUBLIC = path.join(__dirname, 'public');
const CFG    = path.join(__dirname, 'config.json');

// Minted before the first request is served: /ops refuses anything that does
// not present it, and the panel receives it the same way it receives the port.
const OPS = loadOrCreateOpsToken();
const OPS_TOKEN = OPS.token;

// Every ide an event may name: what the panel renders plus every install
// target a hook can announce itself as. Anything else is refused server-side.
const ACCEPTED_IDES = new Set([...KNOWN_IDES, ...SUPPORTED_INSTALL_TARGETS]);
const IDE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
function isAcceptedIde(value) {
  return typeof value === 'string' && IDE_ID_RE.test(value) && ACCEPTED_IDES.has(value);
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(payload));
}

// POST /event is for the local senders only: they present the dashboard
// token, send JSON, and never carry a browser Origin other than the panel's.
function rejectEventRequest(req, res, reqOrigin) {
  const presented = req.headers[TOKEN_HEADER];
  if (!tokensMatch(typeof presented === 'string' ? presented : '', OPS_TOKEN)) {
    sendJson(res, 401, { error: 'Missing or invalid dashboard token' });
    return true;
  }
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    sendJson(res, 415, { error: 'Content-Type must be application/json' });
    return true;
  }
  if (reqOrigin && !isPanelOrigin(reqOrigin, PORT)) {
    sendJson(res, 403, { error: 'Origin not allowed' });
    return true;
  }
  return false;
}
// The routes that answer with what the dashboard has recorded (sessions,
// costs, telemetry, the replay): only a page this server served, which
// carries the token, reads them.
const DATA_ROUTES = new Set(['/capabilities', '/telemetry', '/replay/sessions', '/replay/events', '/session-history', '/prices', '/cost-summary', '/stats']);

function rejectDataRequest(req, res) {
  if (req.method !== 'GET' || !DATA_ROUTES.has(req.url.split('?')[0])) return false;
  const presented = req.headers[TOKEN_HEADER];
  if (tokensMatch(typeof presented === 'string' ? presented : '', OPS_TOKEN)) return false;
  sendJson(res, 401, { error: 'Missing or invalid dashboard token' });
  return true;
}

const handleOps = createOpsHandler({ token: OPS_TOKEN, port: PORT });

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.png':  'image/png',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
};

const SERVER_START = Date.now();

// EGC state queries are routed through the shared operations layer (#1235).
// The private EGC_DB_CANDIDATES list, raw sqlite3 shell invocations, and the
// hand-rolled ~/.egc/state/*.md parser that lived here have all been removed;
// operations.state() returns plain JSON {decisions, lessons, patterns, dbPath}
// and handles path resolution and store lifecycle internally.
const { state: queryStateOp } = require('../scripts/lib/operations/index');

async function queryEgcStats() {
  try {
    // state() opens, queries, and closes the store; returns plain JSON only.
    return await queryStateOp();
  } catch (_) {
    return null;
  }
}

function buildStaticManifest(dir) {
  const manifest = new Map();
  if (!fs.existsSync(dir)) return manifest;
  let topLevelFailed = false;
  function scan(current, base) {
    let entries;
    try { entries = fs.readdirSync(current); } catch (_) {
      if (current === dir) topLevelFailed = true;
      return;
    }
    for (const name of entries) {
      const abs = path.join(current, name);
      const rel  = base + '/' + name;
      try {
        const st = fs.lstatSync(abs);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) scan(abs, rel);
        else manifest.set(rel, abs);
      } catch (_) {}
    }
  }
  scan(dir, '');
  return topLevelFailed ? null : manifest;
}

let lastManifestMtime = 0;
function manifestMtime(dir) {
  try { return fs.statSync(dir).mtimeMs; } catch (_) { return 0; }
}
let STATIC_FILES = buildStaticManifest(PUBLIC) || new Map();

// Late-added static files (dropped in after an in-place package upgrade while
// the daemon stays up) must be served without a restart. The manifest also
// doubles as the path-traversal guard, so raw request paths are never resolved
// against the filesystem directly - on a miss the manifest is rebuilt from a
// directory scan, debounced so a burst of misses refreshes at most once per
// interval. See EGC#918, EGC#928 for the concurrency edge-case fix.
let staticRefreshAt = 0;
const STATIC_REFRESH_INTERVAL_MS = 3000;
function refreshStaticManifestIfStale() {
  const now = Date.now();
  if (now - staticRefreshAt < STATIC_REFRESH_INTERVAL_MS) return;
  staticRefreshAt = now;
  const mt = manifestMtime(PUBLIC);
  if (mt === lastManifestMtime) return;
  lastManifestMtime = mt;
  const next = buildStaticManifest(PUBLIC);
  if (next !== null) STATIC_FILES = next;
}

function detectModel() {
  const candidates = [
    path.join(os.homedir(), '.claude', 'settings.json'),
    path.join(os.homedir(), '.claude', 'settings.local.json'),
  ];
  for (const p of candidates) {
    try {
      const s = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (s.model)        return s.model;
      if (s.defaultModel) return s.defaultModel;
    } catch (_) {}
  }
  return process.env.ANTHROPIC_MODEL || process.env.EGC_MODEL || null;
}

const DETECTED_MODEL = detectModel();

function detectOperator() {
  try { return execSync('git config user.name', { encoding: 'utf8', timeout: 500 }).trim(); } catch (_) {}
  return process.env.USER || process.env.USERNAME || null;
}
const OPERATOR = detectOperator();

// Pricing per 1M tokens — loaded from prices.json (configurable)
const PRICES_PATH = path.join(__dirname, 'prices.json');
const MODEL_PRICES = {};
function loadPrices() {
  try {
    const data = JSON.parse(fs.readFileSync(PRICES_PATH, 'utf8'));
    Object.assign(MODEL_PRICES, data);
  } catch (_) {
    Object.assign(MODEL_PRICES, {
      '_default_claude': { input: 3.00, output: 15.00, cacheRead: 0.30, cacheWrite: 3.75 },
      '_default_gemini': { input: 0.10, output: 0.40,  cacheRead: 0.025, cacheWrite: 0.00 },
      '_default_codex':  { input: 2.50, output: 10.00, cacheRead: 1.25, cacheWrite: 0.00 },
    });
  }
}
loadPrices();
fs.watchFile(PRICES_PATH, () => loadPrices());

// Shared accumulator — fresh state, production logic
const ACC = createAccumulator(MODEL_PRICES);
const { providerState, sessionHistory, getProvider, accumulateEvent, calcCost, CAPABILITIES } = ACC;

// Mark providers offline after 90 s without events
setInterval(() => {
  const now = Date.now();
  for (const p of Object.values(providerState)) {
    if (p.running && p.lastSeen && now - p.lastSeen > 90_000) {
      p.running = false;
    }
  }
}, 15_000);

// ── WebSocket clients ───────────────────────────────────────
const clients = new Set();

// ── HTTP server ─────────────────────────────────────────────
const server = http.createServer((req, res) => {
  // Checked before every route, the token-carrying page and /ops included.
  if (!isLoopbackHost(req.headers.host)) {
    sendJson(res, 403, { error: 'Host not allowed' });
    return;
  }

  // ── POST /ops/<operation> ───────────────────────────────
  // Answered first so it sets its own token-aware CORS headers instead of the
  // permissive any-loopback-port ones the telemetry routes below carry.
  if (handleOps(req, res)) return;

  // CORS is pinned to the panel's own origin: another local web origin gets
  // the canonical origin back, never its own reflected.
  const reqOrigin = req.headers.origin || '';
  res.setHeader('Access-Control-Allow-Origin',
    isPanelOrigin(reqOrigin, PORT) ? reqOrigin : `http://localhost:${PORT}`);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', `Content-Type, ${TOKEN_HEADER}`);
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  if (rejectDataRequest(req, res)) return;

  // ── POST /event ─────────────────────────────────────────
  if (req.method === 'POST' && req.url === '/event') {
    if (rejectEventRequest(req, res, reqOrigin)) {
      req.resume();
      return;
    }
    const chunks = [];
    let currentSize = 0;
    const MAX_SIZE = 256 * 1024; // 256 KB cap
    let exceeded = false;

    // A body that ends mid-chunk, a socket that drops or a stream error never
    // leaves the request hanging (#2140): the 400 goes out while the socket is
    // still open, and a client that already left gets nothing, since nobody is
    // there to read it. Node reports a body cut short as 'aborted' and, on the
    // newer versions, as an 'error' as well; both paths meet here once.
    let bodyRefused = false;
    const refuseBody = () => {
      if (bodyRefused || res.headersSent) return;
      bodyRefused = true;
      if (!req.socket || req.socket.destroyed) return;
      try {
        sendJson(res, 400, { error: 'Malformed request body' });
      } catch { /* the client left while the answer was being written */ }
    };
    req.on('error', refuseBody);
    req.on('aborted', refuseBody);

    req.on('data', d => {
      if (exceeded) return;
      
      currentSize += d.length;
      if (currentSize > MAX_SIZE) {
        exceeded = true;
        res.writeHead(413, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Payload too large' }), () => {
          req.destroy();
        });
        return;
      }
      
      chunks.push(d);
    });

    req.on('end', () => {
      if (exceeded) return;

      const body = Buffer.concat(chunks).toString('utf8');
      let ev;
      try {
        ev = JSON.parse(body);
      } catch (_) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
        return;
      }

      if (!isAcceptedIde(ev?.ide)) {
        sendJson(res, 400, { error: 'Unknown ide' });
        return;
      }

      let accepted;
      try {
        accepted = accumulateEvent(ev);
      } catch {
        sendJson(res, 400, { error: 'Malformed event' });
        return;
      }
      if (accepted) {
        const msg = JSON.stringify(ev);
        for (const ws of clients) { if (ws.readyState === 1) ws.send(msg); }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"ok":true}');
    });
    return;
  }

  // ── GET /capabilities ────────────────────────────────────
  if (req.method === 'GET' && req.url === '/capabilities') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(CAPABILITIES));
    return;
  }

  // ── GET /telemetry ───────────────────────────────────────
  if (req.method === 'GET' && req.url === '/telemetry') {
    const result = {};
    for (const [ide, p] of Object.entries(providerState)) {
      const cap = CAPABILITIES[ide] || {};
      let cost = null;
      if (cap.tokenUsage && cap.cost && p.tokens.input > 0) {
        cost = calcCost(ide, p.tokens, p.lastModel);
      }
      const cs = p.currentSession || null;
      const currentSession = (cap.tokenUsage && cs) ? {
        tokens:    cs.tokens,
        toolCalls: cs.toolCalls,
        startedAt: cs.startedAt,
        totalTokens: cs.tokens.input + cs.tokens.output,
      } : null;

      result[ide] = {
        running:      p.running,
        toolCalls:    p.toolCalls,
        sessions:     p.sessions,
        tokens:       cap.tokenUsage ? p.tokens : null,
        currentSession,
        cost:         (cap.cost && cost !== null) ? cost : null,
        capabilities: cap,
      };
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
    return;
  }

// ── GET /replay/sessions ─────────────────────────────
  if (req.method === 'GET' && req.url === '/replay/sessions') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(ACC.getReplaySessions()));
    return;
  }

  // ── GET /replay/events?id=<sessionId> ────────────────
  if (req.method === 'GET' && req.url.split('?')[0] === '/replay/events') {
    const urlObj = new URL(req.url, 'http://localhost');
    const sessionId = urlObj.searchParams.get('id');
    if (!sessionId) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'missing ?id=' }));
      return;
    }
    const entry = ACC.getReplayEvents(sessionId);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'session not found' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(entry));
    return;
  }

  // ── GET /session-history ───────────────────────────────
if (req.method === 'GET' && req.url === '/session-history') {

  res.writeHead(200, {
    'Content-Type': 'application/json'
  });

  res.end(JSON.stringify(sessionHistory));
  return;
}

  // ── GET /prices ──────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/prices') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(MODEL_PRICES));
    return;
  }

  // ── GET /cost-summary [? range=today|week|month|all] ────────────────
  if (req.method === 'GET' && (req.url === '/cost-summary' || req.url.startsWith('/cost-summary?'))) {
    const urlObj = new URL(req.url, 'http://localhost');
    const range  = urlObj.searchParams.get('range') || 'all';
    const now    = Date.now();
    const CUTOFFS = { today: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };
    const cutoff  = CUTOFFS[range] ? now - CUTOFFS[range] : 0;
    const filtered = cutoff
      ? sessionHistory.filter(s => s.timestamp >= cutoff)
      : sessionHistory;
const byIde = {};

for (const s of filtered) {
  if (!byIde[s.ide]) {
    const cap = CAPABILITIES[s.ide] || {};
    byIde[s.ide] = {
      totalCost: 0,
      totalInputTokens: 0,
      totalOutputTokens: 0,
      sessions: 0,
      costSupported: cap.cost === true,
    };
  }

  byIde[s.ide].totalCost += Number(s.cost) || 0;
byIde[s.ide].totalInputTokens += Number(s.input_tokens) || 0;
byIde[s.ide].totalOutputTokens += Number(s.output_tokens) || 0;
byIde[s.ide].sessions += 1;
}

const totalTokens = Object.values(byIde).reduce(
  (sum, provider) =>
    sum + provider.totalInputTokens + provider.totalOutputTokens,
  0
);

let mostUsedProvider = null;
let maxTokens = -1;

for (const [ide, provider] of Object.entries(byIde)) {
  provider.totalTokens =
    provider.totalInputTokens + provider.totalOutputTokens;

  provider.usagePercentage =
    totalTokens > 0
      ? Number(((provider.totalTokens / totalTokens) * 100).toFixed(1))
      : 0;

 if (provider.totalTokens > 0 && provider.totalTokens > maxTokens) {
  maxTokens = provider.totalTokens;
  mostUsedProvider = ide;
}
}

const grandTotal = Object.values(byIde).reduce(
  (acc, v) => acc + (v.costSupported ? v.totalCost : 0),
  0
);
    res.writeHead(200, { 'Content-Type': 'application/json' });
   res.end(JSON.stringify({ 
  grandTotal,
  totalTokens,
  mostUsedProvider,
  byIde,
  recentSessions: filtered.slice(-50).reverse(),
}));
    return;
  }

  // ── GET /stats ───────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/stats') {
    const cwd       = process.cwd();
    const cwdName   = path.basename(cwd);
    const project   = cwdName === 'dashboard' ? path.basename(path.dirname(cwd)) : cwdName;
    const workspace = cwdName === 'dashboard' ? path.dirname(cwd) : cwd;

    const stats = {
      project,
      workspace,
      model:       DETECTED_MODEL || 'Unknown',
      provider:    'Anthropic',
      serverStart: SERVER_START,
      operator:    OPERATOR,
      decisions: 0, lessons: 0, patterns: 0,
      longTermPct: null, workingPct: null,
    };

    // queryEgcStats is async (shared layer); resolve it then send the response.
    queryEgcStats().then(egcStats => {
      if (egcStats) {
        stats.decisions = egcStats.decisions || 0;
        stats.lessons   = egcStats.lessons   || 0;
        stats.patterns  = egcStats.patterns  || 0;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
    }).catch(() => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(stats));
    });
    return;
  }

  // ── GET /ping ────────────────────────────────────────────
  if (req.method === 'GET' && req.url === '/ping') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ts: Date.now() }));
    return;
  }

  // ── GET /egc-logo.png ────────────────────────────────────
  if (req.method === 'GET' && req.url === '/egc-logo.png') {
    const logo = path.join(__dirname, '..', 'assets', 'images', 'egc-logo.png');
    if (fs.existsSync(logo)) {
      res.writeHead(200, { 'Content-Type': 'image/png' });
      res.end(fs.readFileSync(logo));
    } else {
      res.writeHead(404); res.end();
    }
    return;
  }

  // ── GET /config.json ─────────────────────────────────────
  if (req.method === 'GET' && req.url === '/config.json') {
    if (fs.existsSync(CFG)) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(fs.readFileSync(CFG));
    } else {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end('{"rules":[]}');
    }
    return;
  }

  // ── Static files ─────────────────────────────────────────
  let segment = (req.url === '/' ? '/index.html' : req.url).split('?')[0];
  try { segment = decodeURIComponent(segment); } catch (_) {}
  let filePath = STATIC_FILES.get(segment);
  if (!filePath) {
    // File may have been added after startup; rebuild the manifest (debounced
    // so a burst of misses refreshes at most once per interval).
    refreshStaticManifestIfStale();
    filePath = STATIC_FILES.get(segment);
  }
  if (filePath && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
    const ext = path.extname(filePath);
    const isPage = ext === '.html';
    if (isPage) {
      // A page is the one response that carries the ops token, so it does not
      // get the permissive any-loopback-port header the rest of the routes
      // share: another local web origin must not be able to read the token
      // out of it. /ops would refuse that origin anyway, but the token has no
      // reason to leave this one.
      res.setHeader('Access-Control-Allow-Origin', `http://localhost:${PORT}`);
    }
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    if (isPage) {
      // Inject the configured port so the frontend WebSocket connects to the
      // correct address regardless of what EGC_PORT is set to, and the local
      // token so the pages this server just served are the only clients that
      // can drive POST /ops and read the data routes.
      const html = fs.readFileSync(filePath, 'utf8')
        .replace('</head>',
          `<script>window.__EGC_PORT=${PORT};window.__EGC_OPS_TOKEN=${JSON.stringify(OPS_TOKEN)};</script></head>`);
      res.end(html);
    } else {
      res.end(fs.readFileSync(filePath));
    }
  } else {
    res.writeHead(404); res.end('Not found');
  }
});

// ── WebSocket ────────────────────────────────────────────────
try {
  const { WebSocketServer } = require('ws');
  // Only the panel this server serves may join the live broadcast: the
  // upgrade must carry the panel's own origin, so a page elsewhere in the
  // same browser cannot read commands, paths and URLs off the stream.
  const wss = new WebSocketServer({ server, verifyClient: info => isLoopbackHost(info.req.headers.host) && isPanelOrigin(info.origin, PORT) });
  // ws repeats an error of the HTTP server on the WebSocket server, before
  // the handler of the HTTP server below gets it: with nobody listening
  // here, a port already in use ended the process with a stack trace and
  // the reason was never printed.
  wss.on('error', () => undefined);
  wss.on('connection', ws => {
    clients.add(ws);
    ws.on('close', () => clients.delete(ws));
    ws.on('error', () => clients.delete(ws));
  });
} catch (_) {
  console.error('ws module not found. Run: npm install inside dashboard/');
  process.exit(1);
}

server.listen(PORT, '127.0.0.1', () => {
  console.log(`EGC Dashboard running at http://localhost:${PORT}`);
  if (!OPS.persisted) {
    console.error(`[EGC] Could not write ${OPS.tokenPath} (${OPS.error}).`);
    console.error('[EGC] Doctor actions still work; the token is regenerated on each restart.');
  }
});

server.on('error', err => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} already in use. Is the dashboard already running?`);
  } else {
    console.error(err.message);
  }
  process.exit(1);
});
