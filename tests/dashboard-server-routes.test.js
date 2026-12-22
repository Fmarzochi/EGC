'use strict';
/**
 * The data routes of dashboard/server.js with something to show: the
 * telemetry of a provider with tokens and a cost beside one without, the
 * replay of a session by its id, the cost summary over the sessions that
 * ended, the stats with the model of the settings, the rules file when the
 * dashboard has one, and the sweep that marks a provider offline after
 * ninety seconds of silence. The server runs through the shared harness,
 * on a port of its own, with a home of its own.
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const {
  SANDBOX_HOME,
  dashboardToken,
  withDashboardServer,
  requestDashboard,
  getWithToken,
  eventHeaders,
} = require('./fixtures/dashboard-server-harness');

const DASHBOARD = path.join(__dirname, '..', 'dashboard');

const post = (port, event) => requestDashboard(port, { body: JSON.stringify(event), headers: eventHeaders() });

async function getJson(port, reqPath) {
  const res = await getWithToken(port, reqPath, dashboardToken());
  assert.equal(res.status, 200, `${reqPath}: ${res.body}`);
  return JSON.parse(res.body);
}

test('the telemetry carries the tokens and the cost of a provider that reports them, and none for one that does not', () => withDashboardServer(async port => {
  await post(port, { ide: 'claude', event: 'pre_tool', model: 'claude-sonnet-4-6', usage: { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 200, cache_creation_input_tokens: 100 } });
  await post(port, { ide: 'codex', event: 'pre_tool' });
  const telemetry = await getJson(port, '/telemetry');
  assert.equal(telemetry.claude.running, true);
  assert.equal(telemetry.claude.toolCalls, 1);
  assert.equal(telemetry.claude.sessions, 1);
  assert.deepEqual(telemetry.claude.tokens, { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100 });
  assert.ok(telemetry.claude.cost > 0, 'a provider with a price and tokens has a cost');
  assert.equal(telemetry.claude.currentSession, null);
  assert.equal(telemetry.claude.capabilities.cost, true);
  assert.equal(telemetry.codex.tokens, null, 'a provider without token usage shows none');
  assert.equal(telemetry.codex.cost, null);
}));

test('the replay of a session is served by its id, and an unknown id is 404', () => withDashboardServer(async port => {
  await post(port, { ide: 'claude', event: 'pre_tool', tool: 'Edit', file: '/work/a.js', session_id: 'replay-route' });
  const found = await getJson(port, '/replay/events?id=replay-route');
  assert.equal(found.id, 'replay-route');
  assert.equal(found.events.length, 1);
  assert.equal(found.events[0].file, '/work/a.js');
  const missing = await getWithToken(port, '/replay/events?id=nobody', dashboardToken());
  assert.equal(missing.status, 404);
  assert.equal(JSON.parse(missing.body).error, 'session not found');
}));

test('the cost summary adds the sessions that ended by provider, counts the cost where it is supported, names the most used provider, and filters by range', () => withDashboardServer(async port => {
  await post(port, { ide: 'claude', event: 'session_end', model: 'claude-sonnet-4-6', session_id: 'c1', usage: { input_tokens: 2000, output_tokens: 1000 } });
  await post(port, { ide: 'gemini', event: 'session_end', model: 'gemini-2.0-flash', session_id: 'g1', usage: { input_tokens: 500, output_tokens: 100 } });
  await post(port, { ide: 'codex', event: 'session_end', session_id: 'x1' });
  const all = await getJson(port, '/cost-summary');
  assert.equal(all.byIde.claude.sessions, 1);
  assert.equal(all.byIde.claude.costSupported, true);
  assert.equal(all.byIde.claude.totalTokens, 3000);
  assert.equal(all.byIde.gemini.costSupported, false);
  assert.equal(all.byIde.gemini.totalCost, 0, 'a provider whose cost is not supported adds none');
  assert.equal(all.byIde.codex.totalTokens, 0);
  assert.equal(all.byIde.codex.usagePercentage, 0);
  assert.equal(all.totalTokens, 3600);
  assert.equal(all.mostUsedProvider, 'claude');
  assert.equal(all.byIde.claude.usagePercentage, 83.3);
  assert.ok(all.grandTotal > 0, 'the grand total counts the provider whose cost is supported');
  assert.equal(all.grandTotal, all.byIde.claude.totalCost);
  assert.equal(all.recentSessions.length, 3);
  assert.equal(all.recentSessions[0].id, 'x1', 'the most recent session comes first');
  const today = await getJson(port, '/cost-summary?range=today');
  assert.equal(today.recentSessions.length, 3, 'sessions of this moment fall within today');
  assert.equal(today.mostUsedProvider, 'claude');
  const sessions = await getJson(port, '/replay/sessions');
  assert.equal(sessions.length, 3);
  const history = await getJson(port, '/session-history');
  assert.equal(history.length, 3);
}));

test('the stats name the model of the settings when the settings give it as defaultModel', async () => {
  const settingsDir = path.join(SANDBOX_HOME, '.claude');
  fs.mkdirSync(settingsDir, { recursive: true });
  fs.writeFileSync(path.join(settingsDir, 'settings.json'), JSON.stringify({ defaultModel: 'model-of-the-settings' }));
  try {
    await withDashboardServer(async port => {
      const stats = await getJson(port, '/stats');
      assert.equal(stats.model, 'model-of-the-settings');
      assert.equal(stats.provider, 'Anthropic');
      assert.equal(typeof stats.decisions, 'number');
      assert.equal(typeof stats.serverStart, 'number');
    });
  } finally {
    fs.rmSync(settingsDir, { recursive: true, force: true });
  }
});

test('the rules file is served as it is when the dashboard has one', async () => {
  // The repository ships no rules file, a machine may keep one: whatever
  // was there comes back once the case has run.
  const rules = path.join(DASHBOARD, 'config.json');
  const before = fs.existsSync(rules) ? fs.readFileSync(rules) : null;
  fs.writeFileSync(rules, JSON.stringify({ rules: [{ id: 'r1', pattern: 'rm -rf' }] }));
  try {
    await withDashboardServer(async port => {
      const res = await requestDashboard(port, { method: 'GET', path: '/config.json' });
      assert.equal(res.status, 200);
      assert.deepEqual(JSON.parse(res.body), { rules: [{ id: 'r1', pattern: 'rm -rf' }] });
    });
  } finally {
    if (before === null) fs.rmSync(rules, { force: true });
    else fs.writeFileSync(rules, before);
  }
});

test('a provider silent for more than ninety seconds is marked offline by the sweep', () => withDashboardServer(async (port, { runIntervals }) => {
  await post(port, { ide: 'claude', event: 'pre_tool' });
  const before = await getJson(port, '/telemetry');
  assert.equal(before.claude.running, true);
  const realNow = Date.now;
  Date.now = () => realNow() + 100_000;
  try {
    runIntervals();
  } finally {
    Date.now = realNow;
  }
  const after = await getJson(port, '/telemetry');
  assert.equal(after.claude.running, false, 'ninety seconds of silence mark the provider offline');
}));
