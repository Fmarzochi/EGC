/**
 * Tests for scripts/lib/mcp-register.js (issue #550)
 *
 * Covers the target list (the retired Gemini CLI and Continue.dev entries
 * stay out of it, whatever directories exist), the JSON/TOML merge
 * behavior, and the registerMcpServers() orchestrator that scripts/init.js
 * delegates to.
 *
 * Run with: node tests/lib/mcp-register.test.js
 */

const assert = require('assert');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');
const { runWithoutConfigHomeVariables } = require('../fixtures/harness-variables');

const yaml = require('js-yaml');
const {
  buildMcpRegistrationTargets,
  registerJson,
  registerToml,
  registerZedContextServers,
  registerOpenCodeMcp,
  openCodeConfigPath,
  registerClaudeCli,
  registerCrushMcp,
  resolveCrushConfigPath,
  registerGooseYaml,
  registerAmpSettings,
  registerMcpServers,
} = require('../../scripts/lib/mcp-register');
const { resolveMinotaurisDataDir, resolveMinotaurisMcpPath } = require('../../scripts/lib/minotauris-paths');

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (err) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${err.message}`);
    return false;
  }
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-register-test-'));
}

const bins = {
  guardianBin: '/fake/mcp/servers/egc-guardian/build/index.js',
  memoryBin: '/fake/mcp/servers/egc-memory/build/index.js',
};

// The orchestrator gates Claude Code on `which claude` and Cursor, Kiro,
// Codex and OpenCode on a PATH probe, none of which read the temp home. With
// the PATH pointed at that empty home, a local run can never reach the real
// tools of the machine running the suite.
function registerIsolated(homeDir, options) {
  const savedPath = process.env.PATH;
  process.env.PATH = homeDir;
  try {
    return registerMcpServers(homeDir, bins, options);
  } finally {
    process.env.PATH = savedPath;
  }
}

// Runs fn against an mcp-register loaded the way it is on a user's machine,
// where @iarna/toml is a devDependency that was never installed: every parse
// path is unavailable and the scan alone has to be right.
function withoutTomlParser(fn) {
  const Module = require('node:module');
  const libDir = path.dirname(require.resolve('../../scripts/lib/mcp-register'));
  const isRegisterModule = key => path.dirname(key) === libDir && path.basename(key).startsWith('mcp-register');
  const cached = Object.keys(require.cache).filter(isRegisterModule).map(key => [key, require.cache[key]]);
  const clear = () => {
    for (const key of Object.keys(require.cache)) if (isRegisterModule(key)) delete require.cache[key];
  };
  const originalLoad = Module._load;
  Module._load = function (request) {
    if (request === '@iarna/toml') {
      const err = new Error("Cannot find module '@iarna/toml'");
      err.code = 'MODULE_NOT_FOUND';
      throw err;
    }
    return originalLoad.apply(this, arguments);
  };
  clear();
  let parserless;
  try {
    parserless = require('../../scripts/lib/mcp-register');
  } finally {
    Module._load = originalLoad;
    clear();
    for (const [key, value] of cached) require.cache[key] = value;
  }
  fn(parserless.registerToml);
}

function runTests() {
  console.log('\n=== Testing scripts/lib/mcp-register.js ===\n');

  let passed = 0;
  let failed = 0;
  const tally = ok => (ok ? passed++ : failed++);

  // ── buildMcpRegistrationTargets ──────────────────────────────────

  (tally(test('the retired tools are not registration targets, even when their directories exist', () => {
    const tmpHome = makeTempDir();
    fs.mkdirSync(path.join(tmpHome, '.continue', 'mcpServers'), { recursive: true });
    const targets = buildMcpRegistrationTargets(tmpHome);
    const names = targets.map(t => t.name);
    assert.ok(!names.includes('Gemini CLI'), 'Gemini CLI was retired in #1279 and must not be registered');
    assert.ok(!names.includes('Continue.dev'), 'Continue.dev was retired in #1279 and must not be registered');
    assert.ok(!targets.some(t => t.format === 'continue-yaml'), 'no target may use the Continue YAML format');
    for (const target of targets) {
      assert.ok(!target.path.startsWith(path.join(tmpHome, '.continue')), `${target.name} must not write under ~/.continue`);
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('Antigravity: the shared config every Antigravity surface reads is a registration target', () => {
    const shared = buildMcpRegistrationTargets('/home/person').find(t => t.name === 'Antigravity');
    assert.ok(shared, 'the CLI, the IDE and Antigravity 2.0 all read ~/.gemini/config/mcp_config.json');
    assert.strictEqual(shared.path, path.join('/home/person', '.gemini', 'config', 'mcp_config.json'));
    assert.strictEqual(shared.format, 'json');
  })));

  (tally(test('Antigravity: the shared config is registered when any Antigravity surface is installed, and not otherwise', () => {
    for (const surface of ['config', 'antigravity', 'antigravity-cli', 'antigravity-ide']) {
      const tmpHome = makeTempDir();
      fs.mkdirSync(path.join(tmpHome, '.gemini', surface), { recursive: true });
      const shared = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Antigravity');
      assert.strictEqual(shared.gate(), true, `~/.gemini/${surface} means Antigravity is installed`);
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
    const bare = makeTempDir();
    fs.mkdirSync(path.join(bare, '.gemini'), { recursive: true });
    const shared = buildMcpRegistrationTargets(bare).find(t => t.name === 'Antigravity');
    assert.strictEqual(shared.gate(), false, 'a bare ~/.gemini with no Antigravity surface is not an Antigravity install');
    fs.rmSync(bare, { recursive: true, force: true });
  })));

  (tally(test('Antigravity: an IDE-only install gets both servers in the shared config, the directory created', () => {
    const tmpHome = makeTempDir();
    fs.mkdirSync(path.join(tmpHome, '.gemini', 'antigravity-ide'), { recursive: true });
    registerIsolated(tmpHome, {});
    const written = JSON.parse(fs.readFileSync(path.join(tmpHome, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
    assert.ok(written.mcpServers['egc-guardian'], 'egc-guardian is registered where the IDE reads it');
    assert.ok(written.mcpServers['egc-memory'], 'egc-memory is registered where the IDE reads it');
    assert.ok(!fs.existsSync(path.join(tmpHome, '.gemini', 'antigravity-cli', 'mcp_config.json')), 'the pre-migration CLI file is only written for a CLI install');
    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('the registration list names the shared Antigravity config first, then the tools the documentation names, in order', () => {
    const targets = buildMcpRegistrationTargets('/home/person');
    assert.deepStrictEqual(targets.map(t => t.name), [
      'Antigravity', 'Antigravity CLI (pre-migration path)', 'Claude Code (user scope)', 'Cursor',
      'Kiro', 'Codex CLI', 'OpenCode', 'Zed', 'Auggie', 'Kimi Code CLI', 'Crush', 'Mistral Vibe', 'Qwen Code', 'Grok Build', 'Kilo Code CLI', 'MiMo Code', 'Pi', 'Droid (Factory)', 'Goose', 'OpenHands', 'Junie', 'GitHub Copilot CLI', 'Warp', 'Amp', 'CodeBuddy', 'Cline CLI', 'Minotauris',
    ]);
  })));

  (tally(test('CodeBuddy: the servers go under mcpServers in the first existing of ~/.codebuddy/.mcp.json, ~/.codebuddy/mcp.json and ~/.codebuddy.json, the documented name when none exists, gated on ~/.codebuddy, on any of those files or on codebuddy on PATH', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const codebuddyBin = path.join(tmpHome, 'codebuddy-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(codebuddyBin, { recursive: true });
      fs.writeFileSync(path.join(codebuddyBin, 'codebuddy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(codebuddyBin, 'codebuddy.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'CodeBuddy');
      assert.ok(absent, 'CodeBuddy must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.codebuddy, no file and no codebuddy on PATH keep the gate closed');
      assert.strictEqual(absent.path, path.join(tmpHome, '.codebuddy', '.mcp.json'), 'with no file yet, the documented name is created');
      process.env.PATH = `${codebuddyBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'CodeBuddy').gate(), true, 'a codebuddy on PATH opens the gate');
      process.env.PATH = emptyBin;
      const legacy = path.join(tmpHome, '.codebuddy.json');
      fs.writeFileSync(legacy, JSON.stringify({ projects: {} }));
      const legacyOnly = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'CodeBuddy');
      assert.strictEqual(legacyOnly.path, legacy, 'the legacy settings file is written when it is the only one');
      assert.strictEqual(legacyOnly.gate(), true, 'the legacy file alone, outside the directory, opens the gate');
      const codebuddyDir = path.join(tmpHome, '.codebuddy');
      fs.mkdirSync(codebuddyDir, { recursive: true });
      fs.writeFileSync(path.join(codebuddyDir, 'mcp.json'), '{}');
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'CodeBuddy').path, path.join(codebuddyDir, 'mcp.json'), 'the deprecated name comes before the legacy file');
      fs.writeFileSync(path.join(codebuddyDir, '.mcp.json'), '{}');
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'CodeBuddy');
      assert.strictEqual(target.path, path.join(codebuddyDir, '.mcp.json'), 'the documented name comes first');
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the ~/.codebuddy directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      assert.deepStrictEqual(JSON.parse(fs.readFileSync(legacy, 'utf8')), { projects: {} }, 'the legacy file is left alone once a documented file exists');
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Cline CLI: the servers go under mcpServers in ~/.cline/data/settings/cline_mcp_settings.json, moved by CLINE_MCP_SETTINGS_PATH, gated on ~/.cline, on the moved file or on cline on PATH', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    const savedSettings = process.env.CLINE_MCP_SETTINGS_PATH;
    try {
      delete process.env.CLINE_MCP_SETTINGS_PATH;
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const clineBin = path.join(tmpHome, 'cline-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(clineBin, { recursive: true });
      fs.writeFileSync(path.join(clineBin, 'cline'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(clineBin, 'cline.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cline CLI');
      assert.ok(absent, 'Cline CLI must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.cline, no moved file and no cline on PATH keep the gate closed');
      assert.strictEqual(absent.path, path.join(tmpHome, '.cline', 'data', 'settings', 'cline_mcp_settings.json'));
      assert.strictEqual(absent.allowedRoot, undefined, 'the default path lands under the home');
      process.env.PATH = `${clineBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cline CLI').gate(), true, 'a cline on PATH opens the gate');
      process.env.PATH = emptyBin;
      process.env.CLINE_MCP_SETTINGS_PATH = path.join(tmpHome, 'elsewhere', 'mcp.json');
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cline CLI').gate(), false, 'a moved path that exists nowhere yet keeps the gate closed');
      fs.mkdirSync(path.join(tmpHome, 'elsewhere'), { recursive: true });
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cline CLI').gate(), true, 'the directory of the moved file opens the gate');
      delete process.env.CLINE_MCP_SETTINGS_PATH;
      fs.mkdirSync(path.join(tmpHome, '.cline'), { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cline CLI');
      assert.strictEqual(target.gate(), true, 'the ~/.cline directory alone opens the gate');
      assert.strictEqual(target.format, 'json');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      process.env.CLINE_MCP_SETTINGS_PATH = '~/cline-settings/mcp.json';
      const moved = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cline CLI');
      assert.strictEqual(moved.path, path.join(tmpHome, 'cline-settings', 'mcp.json'), 'a tilde in the variable expands to the home');
      assert.strictEqual(moved.allowedRoot, path.join(tmpHome, 'cline-settings'), 'the moved file may land in its own directory');
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      if (savedSettings === undefined) delete process.env.CLINE_MCP_SETTINGS_PATH; else process.env.CLINE_MCP_SETTINGS_PATH = savedSettings;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Goose: the servers go under an extensions list in ~/.config/goose/config.yaml, gated on ~/.config/goose or goose on PATH (#1678)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const gooseBin = path.join(tmpHome, 'goose-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(gooseBin, { recursive: true });
      fs.writeFileSync(path.join(gooseBin, 'goose'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(gooseBin, 'goose.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Goose');
      assert.ok(absent, 'Goose must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no config directory and no goose on PATH keep the gate closed');
      process.env.PATH = `${gooseBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Goose').gate(), true, 'a goose on PATH opens the gate');
      process.env.PATH = emptyBin;
      const expectedPath = process.platform === 'win32'
        ? path.join(tmpHome, 'AppData', 'Roaming', 'Block', 'goose', 'config', 'config.yaml')
        : path.join(tmpHome, '.config', 'goose', 'config.yaml');
      fs.mkdirSync(path.dirname(expectedPath), { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Goose');
      assert.strictEqual(target.path, expectedPath);
      assert.strictEqual(target.format, 'goose-yaml');
      assert.strictEqual(target.gate(), true, 'the config directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = yaml.load(fs.readFileSync(target.path, 'utf8'));
      const guardian = written.extensions.find(ext => ext.name === 'egc-guardian');
      const memory = written.extensions.find(ext => ext.name === 'egc-memory');
      assert.deepStrictEqual(guardian.transport, { type: 'stdio', command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(memory.transport, { type: 'stdio', command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(guardian.enabled, true);
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('OpenHands: the servers go under mcpServers in ~/.openhands/mcp.json, gated on ~/.openhands or openhands on PATH (#1678)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const openhandsBin = path.join(tmpHome, 'openhands-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(openhandsBin, { recursive: true });
      fs.writeFileSync(path.join(openhandsBin, 'openhands'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(openhandsBin, 'openhands.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'OpenHands');
      assert.ok(absent, 'OpenHands must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.openhands and no openhands on PATH keep the gate closed');
      process.env.PATH = `${openhandsBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'OpenHands').gate(), true, 'an openhands on PATH opens the gate');
      process.env.PATH = emptyBin;
      const openhandsDir = path.join(tmpHome, '.openhands');
      fs.mkdirSync(openhandsDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'OpenHands');
      assert.strictEqual(target.path, path.join(openhandsDir, 'mcp.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the ~/.openhands directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Goose: registration keeps the person\'s pre-existing provider config and extensions in config.yaml', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const goosePath = path.join(tmpHome, '.config', 'goose', 'config.yaml');
      fs.mkdirSync(require('path').dirname(goosePath), { recursive: true });
      const own = {
        GOOSE_PROVIDER: 'anthropic',
        extensions: [{ name: 'mine', enabled: true, transport: { type: 'stdio', command: 'my-server', args: [] } }],
      };
      fs.writeFileSync(goosePath, yaml.dump(own));
      assert.strictEqual(registerGooseYaml(goosePath, bins), true);
      const written = yaml.load(fs.readFileSync(goosePath, 'utf8'));
      assert.strictEqual(written.GOOSE_PROVIDER, 'anthropic');
      const mine = written.extensions.find(ext => ext.name === 'mine');
      assert.deepStrictEqual(mine.transport, own.extensions[0].transport);
      const guardian = written.extensions.find(ext => ext.name === 'egc-guardian');
      const memory = written.extensions.find(ext => ext.name === 'egc-memory');
      assert.deepStrictEqual(guardian.transport, { type: 'stdio', command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(memory.transport, { type: 'stdio', command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(registerGooseYaml(goosePath, bins), false, 'a second run is idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('OpenHands: registration keeps the person\'s pre-existing mcp.json servers in place', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const openhandsPath = path.join(tmpHome, '.openhands', 'mcp.json');
      fs.mkdirSync(path.dirname(openhandsPath), { recursive: true });
      const own = { mcpServers: { mine: { command: 'my-server' } } };
      fs.writeFileSync(openhandsPath, JSON.stringify(own, null, 2));
      assert.strictEqual(registerJson(openhandsPath, bins), true);
      const written = JSON.parse(fs.readFileSync(openhandsPath, 'utf8'));
      assert.deepStrictEqual(written.mcpServers.mine, own.mcpServers.mine);
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Junie: the servers go under mcpServers in ~/.junie/mcp/mcp.json, gated on ~/.junie or junie on PATH (#1678)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const junieBin = path.join(tmpHome, 'junie-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(junieBin, { recursive: true });
      fs.writeFileSync(path.join(junieBin, 'junie'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(junieBin, 'junie.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Junie');
      assert.ok(absent, 'Junie must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.junie and no junie on PATH keep the gate closed');
      process.env.PATH = `${junieBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Junie').gate(), true, 'a junie on PATH opens the gate');
      process.env.PATH = emptyBin;
      const junieDir = path.join(tmpHome, '.junie');
      fs.mkdirSync(junieDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Junie');
      assert.strictEqual(target.path, path.join(junieDir, 'mcp', 'mcp.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the ~/.junie directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Warp: the servers go under mcpServers in ~/.warp/.mcp.json, gated on ~/.warp, the Linux config directory or warp-terminal on PATH (#1678)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const warpBin = path.join(tmpHome, 'warp-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(warpBin, { recursive: true });
      fs.writeFileSync(path.join(warpBin, 'warp-terminal'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(warpBin, 'warp-terminal.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Warp');
      assert.ok(absent, 'Warp must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no Warp directory and no warp-terminal on PATH keep the gate closed');
      process.env.PATH = `${warpBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Warp').gate(), true, 'a warp-terminal on PATH opens the gate');
      process.env.PATH = emptyBin;
      fs.mkdirSync(path.join(tmpHome, '.config', 'warp-terminal'), { recursive: true });
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Warp').gate(), true, 'the Linux config directory alone opens the gate');
      const warpDir = path.join(tmpHome, '.warp');
      fs.mkdirSync(warpDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Warp');
      assert.strictEqual(target.path, path.join(warpDir, '.mcp.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the ~/.warp directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('GitHub Copilot CLI: the servers go under mcpServers in ~/.copilot/mcp-config.json as local servers with every tool allowed, gated on ~/.copilot or copilot on PATH (#1678)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const copilotBin = path.join(tmpHome, 'copilot-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(copilotBin, { recursive: true });
      fs.writeFileSync(path.join(copilotBin, 'copilot'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(copilotBin, 'copilot.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'GitHub Copilot CLI');
      assert.ok(absent, 'GitHub Copilot CLI must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.copilot and no copilot on PATH keep the gate closed');
      process.env.PATH = `${copilotBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'GitHub Copilot CLI').gate(), true, 'a copilot on PATH opens the gate');
      process.env.PATH = emptyBin;
      const copilotDir = path.join(tmpHome, '.copilot');
      fs.mkdirSync(copilotDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'GitHub Copilot CLI');
      assert.strictEqual(target.path, path.join(copilotDir, 'mcp-config.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the ~/.copilot directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { type: 'local', tools: ['*'], command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { type: 'local', tools: ['*'], command: 'node', args: [bins.memoryBin] });
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Junie: registration keeps the person\'s pre-existing mcp.json servers in place', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const juniePath = path.join(tmpHome, '.junie', 'mcp', 'mcp.json');
      fs.mkdirSync(path.dirname(juniePath), { recursive: true });
      const own = { mcpServers: { Context7: { command: 'npx', args: ['-y', '@upstash/context7-mcp'] } } };
      fs.writeFileSync(juniePath, JSON.stringify(own, null, 2));
      assert.strictEqual(registerJson(juniePath, bins), true);
      const written = JSON.parse(fs.readFileSync(juniePath, 'utf8'));
      assert.deepStrictEqual(written.mcpServers.Context7, own.mcpServers.Context7);
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(registerJson(juniePath, bins), false, 'a second run is idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('GitHub Copilot CLI: registration keeps the person\'s servers and their own keys, and a stale script path is refreshed without losing type or tools', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const copilotPath = path.join(tmpHome, '.copilot', 'mcp-config.json');
      fs.mkdirSync(path.dirname(copilotPath), { recursive: true });
      const stale = path.join(tmpHome, 'gone', 'egc-memory', 'build', 'index.js');
      const own = {
        mcpServers: {
          playwright: { type: 'local', command: 'npx', args: ['@playwright/mcp@latest'], tools: ['*'] },
          'egc-memory': { type: 'local', command: 'node', args: [stale], tools: ['browse'] },
        },
      };
      fs.writeFileSync(copilotPath, JSON.stringify(own, null, 2));
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'GitHub Copilot CLI');
      assert.strictEqual(registerJson(copilotPath, bins, target), true);
      const written = JSON.parse(fs.readFileSync(copilotPath, 'utf8'));
      assert.deepStrictEqual(written.mcpServers.playwright, own.mcpServers.playwright, 'the person\'s server stays as written');
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { type: 'local', tools: ['*'], command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { type: 'local', command: 'node', args: [bins.memoryBin], tools: ['browse'] }, 'the refreshed entry keeps the keys the person set');
      assert.strictEqual(registerJson(copilotPath, bins, target), false, 'a second run is idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Warp: registration keeps the person\'s pre-existing servers, their working_directory included, in place', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const warpPath = path.join(tmpHome, '.warp', '.mcp.json');
      fs.mkdirSync(path.dirname(warpPath), { recursive: true });
      const own = { mcpServers: { filesystem: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '/srv/files'], working_directory: '/srv' } } };
      fs.writeFileSync(warpPath, JSON.stringify(own, null, 2));
      assert.strictEqual(registerJson(warpPath, bins), true);
      const written = JSON.parse(fs.readFileSync(warpPath, 'utf8'));
      assert.deepStrictEqual(written.mcpServers.filesystem, own.mcpServers.filesystem);
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(registerJson(warpPath, bins), false, 'a second run is idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Amp: the servers go under amp.mcpServers in ~/.config/amp/settings.json, gated on ~/.config/amp, ~/.amp or amp on PATH (#1678)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const ampBin = path.join(tmpHome, 'amp-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(ampBin, { recursive: true });
      fs.writeFileSync(path.join(ampBin, 'amp'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(ampBin, 'amp.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Amp');
      assert.ok(absent, 'Amp must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no Amp directory and no amp on PATH keep the gate closed');
      process.env.PATH = `${ampBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Amp').gate(), true, 'an amp on PATH opens the gate');
      process.env.PATH = emptyBin;
      fs.mkdirSync(path.join(tmpHome, '.amp'), { recursive: true });
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Amp').gate(), true, 'the ~/.amp library root alone opens the gate');
      const configDir = path.join(tmpHome, '.config', 'amp');
      fs.mkdirSync(configDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Amp');
      assert.strictEqual(target.path, path.join(configDir, 'settings.json'));
      assert.strictEqual(target.format, 'amp-settings');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written['amp.mcpServers']['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written['amp.mcpServers']['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(written.mcpServers, undefined, 'Amp reads amp.mcpServers, not a bare mcpServers object');
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Amp: registration keeps the person\'s other settings and servers in settings.json', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const settingsPath = path.join(tmpHome, '.config', 'amp', 'settings.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const own = {
        'amp.anthropic.thinking.enabled': true,
        'amp.mcpServers': { playwright: { command: 'npx', args: ['@playwright/mcp@latest'], env: { HEADLESS: '1' } } },
      };
      fs.writeFileSync(settingsPath, JSON.stringify(own, null, 2));
      assert.strictEqual(registerAmpSettings(settingsPath, bins), true);
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.strictEqual(written['amp.anthropic.thinking.enabled'], true);
      assert.deepStrictEqual(written['amp.mcpServers'].playwright, own['amp.mcpServers'].playwright);
      assert.deepStrictEqual(written['amp.mcpServers']['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written['amp.mcpServers']['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(registerAmpSettings(settingsPath, bins), false, 'a second run is idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Amp: a settings.jsonc that is the only settings file is never rewritten, and the message names the two entries to add', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const configDir = path.join(tmpHome, '.config', 'amp');
      fs.mkdirSync(configDir, { recursive: true });
      const jsoncPath = path.join(configDir, 'settings.jsonc');
      const jsonc = '{\n  // my settings\n  "amp.mcpServers": {}\n}\n';
      fs.writeFileSync(jsoncPath, jsonc);
      const settingsPath = path.join(configDir, 'settings.json');
      assert.throws(() => registerAmpSettings(settingsPath, bins), /never rewritten.*egc-guardian.*egc-memory/s);
      assert.ok(!fs.existsSync(settingsPath), 'no settings.json may appear next to the jsonc the person keeps');
      assert.strictEqual(fs.readFileSync(jsoncPath, 'utf8'), jsonc, 'the jsonc stays byte for byte');
      fs.writeFileSync(settingsPath, '{}\n');
      assert.strictEqual(registerAmpSettings(settingsPath, bins), true, 'with a settings.json present the servers go there');
      assert.strictEqual(fs.readFileSync(jsoncPath, 'utf8'), jsonc, 'the jsonc is still untouched');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Goose: rejects a config.yaml whose extensions key is not a list', () => {
    const tmpHome = makeTempDir();
    try {
      const goosePath = path.join(tmpHome, 'config.yaml');
      fs.writeFileSync(goosePath, yaml.dump({ extensions: 'not-a-list' }));
      assert.throws(() => registerGooseYaml(goosePath, bins), /invalid extensions list/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Kilo Code CLI: the gate opens on the config directory or kilo on PATH, an absolute XDG_CONFIG_HOME moves it, a relative one is ignored, and the servers go under mcp in kilo.json (#1496)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = path.join(tmpHome, 'empty-bin');
      const find = () => buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Kilo Code CLI');
      assert.ok(find(), 'Kilo Code CLI must be a registration target');
      assert.strictEqual(find().gate(), false, 'no config directory and no kilo on PATH keep the gate closed');
      const kiloDir = path.join(tmpHome, '.config', 'kilo');
      fs.mkdirSync(kiloDir, { recursive: true });
      const target = find();
      assert.strictEqual(target.path, path.join(kiloDir, 'kilo.json'));
      assert.strictEqual(target.format, 'opencode-mcp', 'Kilo reads the OpenCode mcp shape');
      assert.strictEqual(target.allowedRoot, kiloDir);
      assert.strictEqual(target.gate(), true, 'the config directory alone opens the gate');
      const xdg = path.join(tmpHome, 'xdg');
      process.env.XDG_CONFIG_HOME = xdg;
      const moved = find();
      assert.strictEqual(moved.path, path.join(xdg, 'kilo', 'kilo.json'));
      assert.strictEqual(moved.gate(), false, 'the default directory no longer opens the gate once XDG_CONFIG_HOME points elsewhere');
      fs.mkdirSync(path.join(xdg, 'kilo'), { recursive: true });
      assert.strictEqual(moved.gate(), true, 'the directory XDG_CONFIG_HOME selects opens it');
      process.env.XDG_CONFIG_HOME = path.join('relative', 'config');
      assert.strictEqual(find().path, path.join(kiloDir, 'kilo.json'), 'a relative XDG_CONFIG_HOME is ignored, as the XDG spec asks');
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      delete process.env.XDG_CONFIG_HOME;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Kilo Code CLI: registration keeps the person\'s settings and servers in kilo.json, in the local command-array shape (#1496)', () => {
    const tmpHome = makeTempDir();
    try {
      const configPath = path.join(tmpHome, '.config', 'kilo', 'kilo.json');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const own = { model: 'anthropic/claude-sonnet-4', permission: { bash: 'ask' }, mcp: { mine: { type: 'local', command: ['my-server'] } } };
      fs.writeFileSync(configPath, JSON.stringify(own, null, 2));
      assert.strictEqual(registerOpenCodeMcp(configPath, bins), true);
      const written = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      assert.strictEqual(written.model, own.model);
      assert.deepStrictEqual(written.permission, own.permission);
      assert.deepStrictEqual(written.mcp.mine, own.mcp.mine);
      assert.deepStrictEqual(written.mcp['egc-guardian'], { type: 'local', command: ['node', bins.guardianBin] });
      assert.deepStrictEqual(written.mcp['egc-memory'], { type: 'local', command: ['node', bins.memoryBin] });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Mistral Vibe: the path is config.toml under the data root, the root alone opens the gate, VIBE_HOME moves both, and the format is toml with transport = "stdio" (#1497)', () => {
    const tmpHome = makeTempDir();
    const previous = process.env.VIBE_HOME;
    const previousPath = process.env.PATH;
    try {
      delete process.env.VIBE_HOME;
      // An empty PATH, so a vibe binary on this machine cannot open the gate.
      const emptyBin = path.join(tmpHome, 'empty-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      process.env.PATH = emptyBin;
      const vibeDir = path.join(tmpHome, '.vibe');
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Mistral Vibe');
      assert.ok(absent, 'Mistral Vibe must be a registration target');
      assert.strictEqual(absent.path, path.join(vibeDir, 'config.toml'));
      assert.strictEqual(absent.format, 'toml');
      assert.deepStrictEqual(absent.tomlServerKeys, { transport: 'stdio' });
      assert.strictEqual(absent.gate(), false, 'no data root and no binary: the gate stays closed');
      fs.mkdirSync(vibeDir, { recursive: true });
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Mistral Vibe').gate(), true, 'the data root alone opens the gate');
      const moved = path.join(tmpHome, 'elsewhere', 'vibe');
      process.env.VIBE_HOME = moved;
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Mistral Vibe');
      assert.strictEqual(target.path, path.join(moved, 'config.toml'));
      assert.strictEqual(target.allowedRoot, moved, 'a root outside the home is allowed because VIBE_HOME put it there');
      assert.strictEqual(target.gate(), false, 'under VIBE_HOME the gate reads the moved root, not ~/.vibe');
      fs.mkdirSync(moved, { recursive: true });
      assert.strictEqual(target.gate(), true, 'the moved root opens it');
    } finally {
      if (previous === undefined) delete process.env.VIBE_HOME;
      else process.env.VIBE_HOME = previous;
      process.env.PATH = previousPath;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('registerToml writes the keys a target asks for right after the name, and nothing extra for Codex', () => {
    const tmpHome = makeTempDir();
    try {
      const bins = { guardianBin: '/bins/guardian.js', memoryBin: '/bins/memory.js' };
      const vibe = path.join(tmpHome, 'vibe.toml');
      assert.strictEqual(registerToml(vibe, bins, { tomlServerKeys: { transport: 'stdio' } }), true);
      const written = fs.readFileSync(vibe, 'utf8');
      assert.ok(written.includes('[[mcp_servers]]\nname = "egc-guardian"\ntransport = "stdio"\ncommand = "node"\n'), written);
      assert.ok(written.includes('[[mcp_servers]]\nname = "egc-memory"\ntransport = "stdio"\ncommand = "node"\n'), written);
      assert.strictEqual(registerToml(vibe, bins, { tomlServerKeys: { transport: 'stdio' } }), false, 'both servers already there');
      const codex = path.join(tmpHome, 'codex.toml');
      registerToml(codex, bins);
      assert.ok(!fs.readFileSync(codex, 'utf8').includes('transport'), 'Codex keeps the shape it always had');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Qwen Code: the gate opens on ~/.qwen or qwen on PATH, and the servers go under mcpServers in ~/.qwen/settings.json (#1678)', () => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const qwenBin = path.join(tmpHome, 'qwen-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(qwenBin, { recursive: true });
      fs.writeFileSync(path.join(qwenBin, 'qwen'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(qwenBin, 'qwen.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Qwen Code');
      assert.ok(absent, 'Qwen Code must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.qwen and no qwen on PATH: the gate stays closed');
      process.env.PATH = `${qwenBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Qwen Code').gate(), true, 'a qwen on PATH opens the gate');
      process.env.PATH = emptyBin;
      const qwenDir = path.join(tmpHome, '.qwen');
      fs.mkdirSync(qwenDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Qwen Code');
      assert.strictEqual(target.path, path.join(qwenDir, 'settings.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the settings directory alone opens the gate');
    } finally {
      process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Qwen Code: registration keeps the person\'s settings, hooks and servers in ~/.qwen/settings.json (#1678)', () => {
    const tmpHome = makeTempDir();
    try {
      const settingsPath = path.join(tmpHome, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const own = {
        model: { name: 'qwen3-coder-plus' },
        hooks: { PreToolUse: [{ matcher: 'run_shell_command', hooks: [{ type: 'command', command: 'echo mine' }] }] },
        mcpServers: { mine: { command: 'my-server' } },
      };
      fs.writeFileSync(settingsPath, JSON.stringify(own, null, 2));
      assert.strictEqual(registerJson(settingsPath, bins), true);
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.deepStrictEqual(written.model, own.model);
      assert.deepStrictEqual(written.hooks, own.hooks);
      assert.deepStrictEqual(written.mcpServers.mine, own.mcpServers.mine);
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI registers MCP servers as [mcp_servers.<id>] tables in config.toml', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');
      assert.ok(codexTarget, 'Codex CLI target must exist');
      assert.strictEqual(codexTarget.format, 'toml');
      assert.strictEqual(codexTarget.tomlTables, 'per-server');

      const changed = registerToml(codexPath, bins, codexTarget);
      assert.strictEqual(changed, true);

      const content = fs.readFileSync(codexPath, 'utf8');
      assert.ok(content.includes('[mcp_servers.egc-guardian]'), 'must contain [mcp_servers.egc-guardian]');
      assert.ok(content.includes('[mcp_servers.egc-memory]'), 'must contain [mcp_servers.egc-memory]');
      assert.ok(!content.includes('[[mcp_servers]]'), 'must not use [[mcp_servers]] array of tables');

      let TOML;
      try {
        TOML = require('@iarna/toml');
      } catch (_) {
        // parser skipped
      }
      if (TOML) {
        const parsed = TOML.parse(content);
        assert.strictEqual(typeof parsed.mcp_servers, 'object');
        assert.strictEqual(Array.isArray(parsed.mcp_servers), false);
        assert.strictEqual(parsed.mcp_servers['egc-guardian'].command, 'node');
        assert.deepStrictEqual(parsed.mcp_servers['egc-guardian'].args, [bins.guardianBin]);
        assert.strictEqual(parsed.mcp_servers['egc-memory'].command, 'node');
        assert.deepStrictEqual(parsed.mcp_servers['egc-memory'].args, [bins.memoryBin]);
      }

      // Second run is idempotent
      const secondChanged = registerToml(codexPath, bins, codexTarget);
      assert.strictEqual(secondChanged, false, 'second run must be idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Qwen Code: registerMcpServers dispatches the Qwen target and merges into ~/.qwen/settings.json (#1678)', () => {
    const tmpHome = makeTempDir();
    try {
      const settingsPath = path.join(tmpHome, '.qwen', 'settings.json');
      fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
      const own = { model: { name: 'qwen3-coder-plus' }, hooks: { PreToolUse: [] } };
      fs.writeFileSync(settingsPath, JSON.stringify(own, null, 2));
      const registered = [];
      registerIsolated(tmpHome, { onRegister: target => registered.push(target.name) });
      assert.ok(registered.includes('Qwen Code'), `the Qwen target is registered, got ${registered.join(', ')}`);
      const written = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.deepStrictEqual(written.model, own.model);
      assert.deepStrictEqual(written.hooks, own.hooks);
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Grok Build: config.toml under GROK_HOME (default ~/.grok) as [mcp_servers.<id>] tables, dispatched by registerMcpServers and keeping the keys already there (#1495)', () => {
    const tmpHome = makeTempDir();
    const previous = process.env.GROK_HOME;
    try {
      delete process.env.GROK_HOME;
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Grok Build');
      assert.strictEqual(target.path, path.join(tmpHome, '.grok', 'config.toml'));
      assert.strictEqual(target.allowedRoot, path.join(tmpHome, '.grok'));
      assert.strictEqual(target.format, 'toml');
      assert.strictEqual(target.tomlTables, 'per-server');

      const configPath = path.join(tmpHome, '.grok', 'config.toml');
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, 'model = "grok-build"\n');
      const registered = [];
      registerIsolated(tmpHome, { onRegister: t => registered.push(t.name) });
      assert.ok(registered.includes('Grok Build'), `the Grok target is registered, got ${registered.join(', ')}`);
      const content = fs.readFileSync(configPath, 'utf8');
      assert.ok(content.includes('model = "grok-build"'), 'the existing keys stay');
      assert.ok(content.includes('[mcp_servers.egc-guardian]'));
      assert.ok(content.includes('[mcp_servers.egc-memory]'));
      assert.ok(!content.includes('[[mcp_servers]]'));

      const moved = path.join(tmpHome, 'grok-data');
      process.env.GROK_HOME = moved;
      const relocated = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Grok Build');
      assert.strictEqual(relocated.path, path.join(moved, 'config.toml'));
      assert.strictEqual(relocated.allowedRoot, moved);
    } finally {
      if (previous === undefined) delete process.env.GROK_HOME;
      else process.env.GROK_HOME = previous;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI migrates legacy [[mcp_servers]] array entries to [mcp_servers.<id>] tables', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, 'developer_instructions = "keep this"\n\n[[mcp_servers]]\nname = "egc-guardian"\ncommand = "node"\nargs = ["/old/guardian.js"]\n\n[[mcp_servers]]\nname = "egc-memory"\ncommand = "node"\nargs = ["/old/memory.js"]\n');

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      const changed = registerToml(codexPath, bins, codexTarget);
      assert.strictEqual(changed, true, 'legacy shape must trigger an update');

      const content = fs.readFileSync(codexPath, 'utf8');
      assert.ok(content.includes('developer_instructions = "keep this"'), 'existing keys must be kept');
      assert.ok(content.includes('[mcp_servers.egc-guardian]'), 'must contain [mcp_servers.egc-guardian]');
      assert.ok(content.includes('[mcp_servers.egc-memory]'), 'must contain [mcp_servers.egc-memory]');
      assert.ok(!content.includes('[[mcp_servers]]'), 'must not contain [[mcp_servers]]');

      let TOML;
      try {
        TOML = require('@iarna/toml');
      } catch (_) {
        // parser skipped
      }
      if (TOML) {
        const parsed = TOML.parse(content);
        assert.strictEqual(parsed.developer_instructions, 'keep this');
        assert.strictEqual(parsed.mcp_servers['egc-guardian'].command, 'node');
        assert.deepStrictEqual(parsed.mcp_servers['egc-guardian'].args, [bins.guardianBin]);
      }
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI refuses to migrate when foreign [[mcp_servers]] entry remains, leaving file untouched', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      const original = 'developer_instructions = "keep this"\n\n[[mcp_servers]]\nname = "foreign-server"\ncommand = "node"\nargs = ["/path/server.js"]\n';
      fs.writeFileSync(codexPath, original);

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      assert.throws(
        () => registerToml(codexPath, bins, codexTarget),
        /contains legacy \[\[mcp_servers\]\] entry "foreign-server" - left untouched/
      );
      assert.strictEqual(fs.readFileSync(codexPath, 'utf8'), original, 'file must remain byte-identical');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI removes the nested [mcp_servers.env] table together with the legacy entry it belongs to', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, 'developer_instructions = "keep this"\n\n[[mcp_servers]]\nname = "egc-guardian"\ncommand = "node"\nargs = ["/old/guardian.js"]\n\n[mcp_servers.env]\nNAME = "name-of-env"\nTOKEN = "x"\n\n[[mcp_servers]]\nname = "egc-memory"\ncommand = "node"\nargs = ["/old/memory.js"]\n');

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      assert.strictEqual(registerToml(codexPath, bins, codexTarget), true);

      const content = fs.readFileSync(codexPath, 'utf8');
      assert.ok(!content.includes('[mcp_servers.env]'), 'the child table must leave with its legacy entry');
      assert.ok(!content.includes('TOKEN'), 'no key of the child table may be left behind');
      assert.ok(content.includes('[mcp_servers.egc-guardian]'));
      assert.ok(content.includes('[mcp_servers.egc-memory]'));
      assert.ok(content.includes('developer_instructions = "keep this"'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI names a foreign legacy entry by its own name, not by a key inside its nested table', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      const original = '[[mcp_servers]]\nname = "foreign-server"\ncommand = "node"\n\n[mcp_servers.env]\nname = "not-a-server"\n';
      fs.writeFileSync(codexPath, original);

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      assert.throws(
        () => registerToml(codexPath, bins, codexTarget),
        /entry "foreign-server" - left untouched/
      );
      assert.strictEqual(fs.readFileSync(codexPath, 'utf8'), original, 'file must remain byte-identical');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI ignores a name = "egc-guardian" line written inside a multi-line string of a foreign entry', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      const original = '[[mcp_servers]]\nname = "foreign-server"\ndescription = """\nname = "egc-guardian"\n[[mcp_servers]]\n"""\ncommand = "node"\n';
      fs.writeFileSync(codexPath, original);

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      assert.throws(
        () => registerToml(codexPath, bins, codexTarget),
        /entry "foreign-server" - left untouched/
      );
      assert.strictEqual(fs.readFileSync(codexPath, 'utf8'), original, 'the foreign entry must survive byte for byte');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI removes a child table whose root key is quoted together with its legacy entry', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, '[[mcp_servers]]\nname = "egc-guardian"\ncommand = "node"\n\n["mcp_servers".env]\nTOKEN = "x"\n\n[[mcp_servers]]\nname = "egc-memory"\ncommand = "node"\n');

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      assert.strictEqual(registerToml(codexPath, bins, codexTarget), true);

      const content = fs.readFileSync(codexPath, 'utf8');
      assert.ok(!content.includes('TOKEN'), 'the quoted child table must leave with its legacy entry');
      assert.ok(content.includes('[mcp_servers.egc-guardian]'));
      assert.ok(content.includes('[mcp_servers.egc-memory]'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Codex CLI drops empty mcp_servers = [] inline array before adding tables', () => {
    const tmpHome = makeTempDir();
    try {
      const codexPath = path.join(tmpHome, '.codex', 'config.toml');
      fs.mkdirSync(path.dirname(codexPath), { recursive: true });
      fs.writeFileSync(codexPath, 'developer_instructions = "keep this"\nmcp_servers = []\n');

      const targets = buildMcpRegistrationTargets(tmpHome);
      const codexTarget = targets.find(t => t.name === 'Codex CLI');

      const changed = registerToml(codexPath, bins, codexTarget);
      assert.strictEqual(changed, true);

      const content = fs.readFileSync(codexPath, 'utf8');
      assert.ok(content.includes('[mcp_servers.egc-guardian]'));
      assert.ok(content.includes('[mcp_servers.egc-memory]'));
      assert.ok(!content.includes('mcp_servers = []'));
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('MiMo Code: the servers go under mcp in mimocode.json in the MiMo config directory, gated on it or mimo on PATH (#1498)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const previous = process.env.MIMOCODE_HOME;
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    delete process.env.MIMOCODE_HOME;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const mimoBin = path.join(tmpHome, 'mimo-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(mimoBin, { recursive: true });
      fs.writeFileSync(path.join(mimoBin, 'mimo'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(mimoBin, 'mimo.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'MiMo Code');
      assert.ok(absent, 'MiMo Code must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no config directory and no mimo on PATH keep the gate closed');
      process.env.PATH = `${mimoBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'MiMo Code').gate(), true, 'a mimo on PATH opens the gate');
      process.env.PATH = emptyBin;
      const configDir = path.join(tmpHome, '.config', 'mimocode');
      fs.mkdirSync(configDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'MiMo Code');
      assert.strictEqual(target.path, path.join(configDir, 'mimocode.json'));
      assert.strictEqual(target.format, 'opencode-mcp');
      assert.strictEqual(target.allowedRoot, configDir);
      assert.strictEqual(target.gate(), true, 'the config directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcp['egc-guardian'], { type: 'local', command: ['node', bins.guardianBin] });
      assert.deepStrictEqual(written.mcp['egc-memory'], { type: 'local', command: ['node', bins.memoryBin] });
      process.env.XDG_CONFIG_HOME = path.join('relative', 'config');
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'MiMo Code').path, target.path, 'a relative XDG_CONFIG_HOME is ignored');
      delete process.env.XDG_CONFIG_HOME;
      process.env.MIMOCODE_HOME = path.join(tmpHome, 'mimo-data');
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'MiMo Code').path, path.join(tmpHome, 'mimo-data', 'config', 'mimocode.json'));
    } finally {
      if (previous === undefined) delete process.env.MIMOCODE_HOME; else process.env.MIMOCODE_HOME = previous;
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      delete process.env.XDG_CONFIG_HOME;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Pi: the servers go under mcpServers in mcp.json in the agent directory, gated on it or pi on PATH, moved by PI_CODING_AGENT_DIR (#1499)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const previous = process.env.PI_CODING_AGENT_DIR;
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    delete process.env.PI_CODING_AGENT_DIR;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const piBin = path.join(tmpHome, 'pi-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(piBin, { recursive: true });
      fs.writeFileSync(path.join(piBin, 'pi'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(piBin, 'pi.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Pi');
      assert.ok(absent, 'Pi must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no agent directory and no pi on PATH keep the gate closed');
      process.env.PATH = `${piBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Pi').gate(), true, 'a pi on PATH opens the gate');
      process.env.PATH = emptyBin;
      const agentDir = path.join(tmpHome, '.pi', 'agent');
      fs.mkdirSync(agentDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Pi');
      assert.strictEqual(target.path, path.join(agentDir, 'mcp.json'));
      assert.strictEqual(target.format, 'json', 'Pi reads the standard mcpServers shape');
      assert.strictEqual(target.allowedRoot, agentDir);
      assert.strictEqual(target.gate(), true, 'the agent directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
      process.env.PI_CODING_AGENT_DIR = path.join(tmpHome, 'pi-data');
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Pi').path, path.join(tmpHome, 'pi-data', 'mcp.json'));
    } finally {
      if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = previous;
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Droid (Factory): the servers go under mcpServers in ~/.factory/mcp.json, gated on ~/.factory or droid on PATH (#1493)', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    try {
      const emptyBin = path.join(tmpHome, 'empty-bin');
      const droidBin = path.join(tmpHome, 'droid-bin');
      fs.mkdirSync(emptyBin, { recursive: true });
      fs.mkdirSync(droidBin, { recursive: true });
      fs.writeFileSync(path.join(droidBin, 'droid'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
      fs.writeFileSync(path.join(droidBin, 'droid.CMD'), '@echo off\r\n', { mode: 0o755 });
      process.env.PATHEXT = '.CMD';
      process.env.PATH = emptyBin;
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Droid (Factory)');
      assert.ok(absent, 'Droid must be a registration target');
      assert.strictEqual(absent.gate(), false, 'no ~/.factory and no droid on PATH keep the gate closed');
      process.env.PATH = `${droidBin}${path.delimiter}${emptyBin}`;
      assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Droid (Factory)').gate(), true, 'a droid on PATH opens the gate');
      process.env.PATH = emptyBin;
      const factoryDir = path.join(tmpHome, '.factory');
      fs.mkdirSync(factoryDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Droid (Factory)');
      assert.strictEqual(target.path, path.join(factoryDir, 'mcp.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the ~/.factory directory alone opens the gate');
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Minotauris: the data folder follows the operating system, LOCALAPPDATA on Windows and an absolute XDG_DATA_HOME on Linux, a relative one ignored', () => {
    const home = path.join(path.sep, 'home', 'person');
    const under = (...segments) => path.join(home, ...segments);
    assert.strictEqual(resolveMinotaurisDataDir(home, { platform: 'darwin', env: {} }), under('Library', 'Application Support', 'app.minotauris.desktop'));
    assert.strictEqual(resolveMinotaurisDataDir(home, { platform: 'win32', env: {} }), under('AppData', 'Local', 'app.minotauris.desktop'));
    const localAppData = path.join(path.sep, 'profiles', 'person', 'Local');
    assert.strictEqual(resolveMinotaurisDataDir(home, { platform: 'win32', env: { LOCALAPPDATA: localAppData } }), path.join(localAppData, 'app.minotauris.desktop'));
    assert.strictEqual(resolveMinotaurisDataDir(home, { platform: 'linux', env: {} }), under('.local', 'share', 'app.minotauris.desktop'));
    const dataHome = path.join(path.sep, 'data', 'person');
    assert.strictEqual(resolveMinotaurisDataDir(home, { platform: 'linux', env: { XDG_DATA_HOME: dataHome } }), path.join(dataHome, 'app.minotauris.desktop'));
    assert.strictEqual(resolveMinotaurisDataDir(home, { platform: 'linux', env: { XDG_DATA_HOME: 'relative/data' } }), under('.local', 'share', 'app.minotauris.desktop'));
    assert.strictEqual(resolveMinotaurisMcpPath(home, { platform: 'linux', env: {} }), under('.local', 'share', 'app.minotauris.desktop', 'runtime', 'mcp.json'));
  })));

  (tally(test('Minotauris: the servers go under mcpServers in runtime/mcp.json under the app data folder, each naming transport stdio, gated on that folder alone, and a second run changes nothing', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    const savedPath = process.env.PATH;
    try {
      process.env.PATH = tmpHome;
      const dataDir = resolveMinotaurisDataDir(tmpHome);
      const absent = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Minotauris');
      assert.ok(absent, 'Minotauris must be a registration target');
      assert.strictEqual(absent.gate(), false, 'without the data folder the gate stays closed');
      fs.mkdirSync(dataDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Minotauris');
      assert.strictEqual(target.path, path.join(dataDir, 'runtime', 'mcp.json'));
      assert.strictEqual(target.format, 'json', 'Minotauris reads the standard mcpServers shape');
      assert.strictEqual(target.allowedRoot, dataDir);
      assert.deepStrictEqual(target.jsonServerKeys, { transport: 'stdio' });
      assert.strictEqual(target.gate(), true, 'the data folder alone opens the gate');
      const registered = [];
      registerIsolated(tmpHome, { onRegister: t => registered.push(t.name) });
      assert.ok(registered.includes('Minotauris'), 'the orchestrator writes the Minotauris file');
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { transport: 'stdio', command: 'node', args: [bins.guardianBin] });
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { transport: 'stdio', command: 'node', args: [bins.memoryBin] });
      assert.strictEqual(registerJson(target.path, bins, target), false, 'a second run is idempotent');
    } finally {
      if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Minotauris: registration keeps the servers the person added, refreshes a stale script path of ours without losing the transport, and gives the transport to an entry of ours that lacks it without touching its other keys', () => runWithoutConfigHomeVariables(() => {
    const tmpHome = makeTempDir();
    try {
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Minotauris');
      fs.mkdirSync(path.dirname(target.path), { recursive: true });
      const own = {
        mcpServers: {
          docs: { transport: 'streamable-http', url: 'https://docs.example.test/mcp' },
          'egc-guardian': { transport: 'stdio', command: 'node', args: [path.join(tmpHome, 'gone', 'mcp', 'servers', 'egc-guardian', 'build', 'index.js')] },
          'egc-memory': { command: 'node', args: [bins.memoryBin], env: { EGC_LOG_LEVEL: 'warn' } },
        },
      };
      fs.writeFileSync(target.path, JSON.stringify(own, null, 2));
      assert.strictEqual(registerJson(target.path, bins, target), true);
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcpServers.docs, own.mcpServers.docs, 'a server of the person is left as it was');
      assert.deepStrictEqual(written.mcpServers['egc-guardian'], { transport: 'stdio', command: 'node', args: [bins.guardianBin] }, 'our stale path is refreshed and the transport kept');
      assert.deepStrictEqual(written.mcpServers['egc-memory'], { transport: 'stdio', command: 'node', args: [bins.memoryBin], env: { EGC_LOG_LEVEL: 'warn' } }, 'an entry of ours without the transport gains it and keeps its env');
      assert.strictEqual(registerJson(target.path, bins, target), false, 'a second run is idempotent');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }))));

  (tally(test('Auggie: the gate opens on the ~/.augment directory, and the path is settings.json under it', () => {
    const tmpHome = makeTempDir();
    try {
      const augmentDir = path.join(tmpHome, '.augment');
      fs.mkdirSync(augmentDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Auggie');
      assert.ok(target, 'Auggie must be a registration target');
      assert.strictEqual(target.path, path.join(augmentDir, 'settings.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the config directory alone opens the gate');
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Kimi Code CLI: the gate opens on the ~/.kimi-code directory, and the path is mcp.json under it', () => {
    const tmpHome = makeTempDir();
    const savedKimi = process.env.KIMI_CODE_HOME;
    delete process.env.KIMI_CODE_HOME;
    try {
      const kimiDir = path.join(tmpHome, '.kimi-code');
      fs.mkdirSync(kimiDir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Kimi Code CLI');
      assert.ok(target, 'Kimi Code CLI must be a registration target');
      assert.strictEqual(target.path, path.join(kimiDir, 'mcp.json'));
      assert.strictEqual(target.format, 'json');
      assert.strictEqual(target.gate(), true, 'the config directory alone opens the gate');
    } finally {
      if (savedKimi === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = savedKimi;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Kimi Code CLI: the gate returns a boolean when neither the directory nor the binary is present', () => {
    const tmpHome = makeTempDir();
    const savedKimi = process.env.KIMI_CODE_HOME;
    delete process.env.KIMI_CODE_HOME;
    try {
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Kimi Code CLI');
      assert.strictEqual(fs.existsSync(path.join(tmpHome, '.kimi-code')), false, 'sanity: no kimi-code directory in a fresh home');
      assert.strictEqual(typeof target.gate(), 'boolean', 'the gate returns a boolean, it never throws');
    } finally {
      if (savedKimi === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = savedKimi;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Kimi Code CLI: KIMI_CODE_HOME redirects both the mcp.json path and the gate directory', () => {
    const tmpHome = makeTempDir();
    const customRoot = path.join(tmpHome, 'custom-kimi');
    const savedKimi = process.env.KIMI_CODE_HOME;
    process.env.KIMI_CODE_HOME = customRoot;
    try {
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Kimi Code CLI');
      assert.strictEqual(target.path, path.join(customRoot, 'mcp.json'), 'the mcp.json path follows KIMI_CODE_HOME');
      fs.mkdirSync(customRoot, { recursive: true });
      const reloaded = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Kimi Code CLI');
      assert.strictEqual(reloaded.gate(), true, 'the KIMI_CODE_HOME directory opens the gate');
    } finally {
      if (savedKimi === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = savedKimi;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('Kimi Code CLI: an install writes egc-guardian and egc-memory into the .kimi-code mcp.json', () => {
    const tmpHome = makeTempDir();
    const savedKimi = process.env.KIMI_CODE_HOME;
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.KIMI_CODE_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      fs.mkdirSync(path.join(tmpHome, '.kimi-code'), { recursive: true });
      registerIsolated(tmpHome, {});
      const written = JSON.parse(fs.readFileSync(path.join(tmpHome, '.kimi-code', 'mcp.json'), 'utf8'));
      assert.ok(written.mcpServers['egc-guardian'], 'egc-guardian is registered where Kimi Code CLI reads it');
      assert.ok(written.mcpServers['egc-memory'], 'egc-memory is registered where Kimi Code CLI reads it');
    } finally {
      if (savedKimi === undefined) delete process.env.KIMI_CODE_HOME;
      else process.env.KIMI_CODE_HOME = savedKimi;
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: a fresh install gets opencode.json with both servers under mcp in OpenCode\'s own shape', () => {
    const tmpHome = makeTempDir();
    // CI runners export XDG_CONFIG_HOME; the temp home must be the directory read.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'OpenCode');
      assert.strictEqual(target.path, path.join(dir, 'opencode.json'), 'the documented file name is used when creating');
      assert.strictEqual(target.format, 'opencode-mcp');
      assert.strictEqual(target.gate(), true, 'the config directory alone opens the gate');

      assert.strictEqual(registerOpenCodeMcp(target.path, bins), true);
      const written = JSON.parse(fs.readFileSync(target.path, 'utf8'));
      assert.deepStrictEqual(written.mcp['egc-guardian'], { type: 'local', command: ['node', bins.guardianBin] });
      assert.deepStrictEqual(written.mcp['egc-memory'], { type: 'local', command: ['node', bins.memoryBin] });
      assert.strictEqual(written.mcpServers, undefined, 'the key OpenCode never reads must not be written');
      assert.strictEqual(registerOpenCodeMcp(target.path, bins), false, 'a second run is a no-op');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: an existing opencode.json keeps its other servers and keys', () => {
    const tmpHome = makeTempDir();
    // CI runners export XDG_CONFIG_HOME; the temp home must be the directory read.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'opencode.json');
      fs.writeFileSync(file, JSON.stringify({
        $schema: 'https://opencode.ai/config.json',
        model: 'anthropic/claude',
        mcp: { 'my-server': { type: 'remote', url: 'https://example.invalid/mcp' } },
      }, null, 2));
      assert.strictEqual(openCodeConfigPath(tmpHome), file);
      assert.strictEqual(registerOpenCodeMcp(file, bins), true);
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(written.$schema, 'https://opencode.ai/config.json');
      assert.strictEqual(written.model, 'anthropic/claude');
      assert.deepStrictEqual(written.mcp['my-server'], { type: 'remote', url: 'https://example.invalid/mcp' });
      assert.strictEqual(written.mcp['egc-guardian'].type, 'local');
      assert.strictEqual(written.mcp['egc-memory'].command[1], bins.memoryBin);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: a legacy config.json written by an older EGC is used, and its dead mcpServers block is retired', () => {
    const tmpHome = makeTempDir();
    // CI runners export XDG_CONFIG_HOME; the temp home must be the directory read.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const legacy = path.join(dir, 'config.json');
      fs.writeFileSync(legacy, JSON.stringify({
        mcpServers: {
          'egc-guardian': { command: 'node', args: [bins.guardianBin] },
          'egc-memory': { command: 'node', args: [bins.memoryBin] },
        },
      }, null, 2));
      assert.strictEqual(openCodeConfigPath(tmpHome), legacy, 'only the legacy file exists, so it is the one edited');
      assert.strictEqual(registerOpenCodeMcp(legacy, bins), true);
      const written = JSON.parse(fs.readFileSync(legacy, 'utf8'));
      assert.strictEqual(written.mcpServers, undefined, 'the block OpenCode never read is gone');
      assert.deepStrictEqual(Object.keys(written.mcp).sort(), ['egc-guardian', 'egc-memory']);
      assert.ok(!fs.existsSync(path.join(dir, 'opencode.json')), 'no second file is created next to the legacy one');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: a foreign mcpServers block keeps its own entries, only ours are removed', () => {
    const tmpHome = makeTempDir();
    // CI runners export XDG_CONFIG_HOME; the temp home must be the directory read.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'opencode.json');
      fs.writeFileSync(file, JSON.stringify({
        mcpServers: { theirs: { command: 'x' }, 'egc-guardian': { command: 'node', args: ['old'] } },
        mcp: { 'egc-memory': { type: 'local', command: ['node', '/kept/by/hand'] } },
      }));
      assert.strictEqual(registerOpenCodeMcp(file, bins), true);
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.deepStrictEqual(written.mcpServers, { theirs: { command: 'x' } }, 'a block with other entries is not ours to delete');
      assert.deepStrictEqual(written.mcp['egc-memory'].command, ['node', '/kept/by/hand'], 'an entry the person already has is never overwritten');
      assert.strictEqual(written.mcp['egc-guardian'].command[1], bins.guardianBin);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: with both files present, opencode.json gets the servers and the legacy config.json loses only our stale block', () => {
    const tmpHome = makeTempDir();
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const documented = path.join(dir, 'opencode.json');
      const legacy = path.join(dir, 'config.json');
      fs.writeFileSync(documented, JSON.stringify({ model: 'anthropic/claude' }));
      fs.writeFileSync(legacy, JSON.stringify({
        theme: 'dark',
        mcpServers: { theirs: { command: 'x' }, 'egc-guardian': { command: 'node', args: ['old'] }, 'egc-memory': { command: 'node', args: ['old'] } },
      }));
      assert.strictEqual(openCodeConfigPath(tmpHome), documented, 'the documented file wins when both exist');
      assert.strictEqual(registerOpenCodeMcp(documented, bins), true);
      const written = JSON.parse(fs.readFileSync(documented, 'utf8'));
      assert.deepStrictEqual(Object.keys(written.mcp).sort(), ['egc-guardian', 'egc-memory']);
      const sibling = JSON.parse(fs.readFileSync(legacy, 'utf8'));
      assert.strictEqual(sibling.theme, 'dark', 'the rest of the legacy file is untouched');
      assert.deepStrictEqual(sibling.mcpServers, { theirs: { command: 'x' } }, 'only our stale entries leave the legacy file');
      assert.strictEqual(registerOpenCodeMcp(documented, bins), false, 'nothing left to do in either file');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: an unparsable legacy config.json next to opencode.json is left alone', () => {
    const tmpHome = makeTempDir();
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const documented = path.join(dir, 'opencode.json');
      const legacy = path.join(dir, 'config.json');
      fs.writeFileSync(documented, '{}');
      fs.writeFileSync(legacy, '{ not json');
      assert.strictEqual(registerOpenCodeMcp(documented, bins), true, 'the documented file is still registered into');
      assert.strictEqual(fs.readFileSync(legacy, 'utf8'), '{ not json', 'the broken legacy file is not touched');
      assert.ok(JSON.parse(fs.readFileSync(documented, 'utf8')).mcp['egc-guardian']);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: an entry the person set to null is theirs and is not replaced', () => {
    const tmpHome = makeTempDir();
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'opencode.json');
      fs.writeFileSync(file, JSON.stringify({ mcp: { 'egc-guardian': null } }));
      assert.strictEqual(registerOpenCodeMcp(file, bins), true, 'egc-memory is still added');
      const written = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.strictEqual(written.mcp['egc-guardian'], null, 'the null entry stays as set');
      assert.strictEqual(written.mcp['egc-memory'].type, 'local');
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: invalid mcp containers are refused and the file is left untouched', () => {
    const tmpHome = makeTempDir();
    // CI runners export XDG_CONFIG_HOME; the temp home must be the directory read.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    try {
      const dir = path.join(tmpHome, '.config', 'opencode');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'opencode.json');
      const original = JSON.stringify({ mcp: ['not', 'an', 'object'] });
      fs.writeFileSync(file, original);
      assert.throws(() => registerOpenCodeMcp(file, bins), /invalid mcp object/);
      assert.strictEqual(fs.readFileSync(file, 'utf8'), original);
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: the same gate on every platform, no AppData target, PATH opens it for a never-launched install', () => {
    const tmpHome = makeTempDir();
    const binDir = makeTempDir();
    // A PATH holding only an empty directory: the machine running the tests
    // may have a real opencode installed, and the closed-gate assertion
    // must not depend on that.
    const emptyBinDir = makeTempDir();
    const savedPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
    const savedPath = process.env.PATH;
    const savedPathExt = process.env.PATHEXT;
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;
    process.env.PATHEXT = '.CMD';
    fs.writeFileSync(path.join(binDir, 'opencode.CMD'), '@echo off\r\n', { mode: 0o755 });
    fs.writeFileSync(path.join(binDir, 'opencode'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    try {
      for (const platform of ['win32', 'linux', 'darwin']) {
        Object.defineProperty(process, 'platform', { value: platform, configurable: true });
        process.env.PATH = emptyBinDir;
        const targets = buildMcpRegistrationTargets(tmpHome);
        assert.strictEqual(targets.filter(t => t.name.startsWith('OpenCode')).length, 1, `${platform}: one OpenCode target only`);
        const target = targets.find(t => t.name === 'OpenCode');
        assert.strictEqual(target.path, path.join(tmpHome, '.config', 'opencode', 'opencode.json'), `${platform}: OpenCode reads the same directory everywhere`);
        assert.strictEqual(target.gate(), false, `${platform}: no directory and no binary keeps the gate closed`);
        process.env.PATH = `${binDir}${path.delimiter}${emptyBinDir}`;
        assert.strictEqual(buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'OpenCode').gate(), true, `${platform}: a PATH-visible opencode opens the gate`);
      }
    } finally {
      if (savedPlatform) Object.defineProperty(process, 'platform', savedPlatform);
      process.env.PATH = savedPath;
      if (savedPathExt === undefined) delete process.env.PATHEXT; else process.env.PATHEXT = savedPathExt;
      if (savedXdg !== undefined) process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
      fs.rmSync(emptyBinDir, { recursive: true, force: true });
    }
  })));

  (tally(test('OpenCode: XDG_CONFIG_HOME moves the directory, matching OpenCode\'s own resolution', () => {
    const tmpHome = makeTempDir();
    const xdg = makeTempDir();
    const savedXdg = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = xdg;
    try {
      assert.strictEqual(openCodeConfigPath(tmpHome), path.join(xdg, 'opencode', 'opencode.json'));
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(xdg, { recursive: true, force: true });
    }
  })));


  (tally(test('a tool present on PATH but not yet configured is still registered', () => {
    // Someone who installed Cursor and has not launched it owns no ~/.cursor
    // yet; an existence-only gate would skip them, which is exactly what the
    // shell installers used to prevent with their own `command -v` checks.
    const tmpHome = makeTempDir();
    const binDir = makeTempDir();
    const savedPath = process.env.PATH;
    // Windows only recognizes a PATHEXT extension as executable, so an
    // extension-less stand-in would make this assert nothing there.
    const binName = process.platform === 'win32' ? 'cursor.cmd' : 'cursor';
    fs.writeFileSync(path.join(binDir, binName), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
    try {
      const target = buildMcpRegistrationTargets(tmpHome).find(t => t.name === 'Cursor');
      assert.strictEqual(fs.existsSync(path.join(tmpHome, '.cursor')), false, 'precondition: no config directory');
      assert.strictEqual(target.gate(), true, 'the binary on PATH must be enough to register');
    } finally {
      process.env.PATH = savedPath;
      fs.rmSync(tmpHome, { recursive: true, force: true });
      fs.rmSync(binDir, { recursive: true, force: true });
    }
  })));

  // ── registerClaudeCli (Claude Code user scope via the CLI) ────────

  (tally(test('quoteForCmdShell quotes cmd-sensitive arguments and leaves plain ones untouched', () => {
    const { quoteForCmdShell } = require('../../scripts/lib/mcp-register');
    assert.strictEqual(quoteForCmdShell('plain-arg'), 'plain-arg');
    assert.strictEqual(
      quoteForCmdShell(String.raw`C:\Users\First Last\egc\build\index.js`),
      String.raw`"C:\Users\First Last\egc\build\index.js"`,
      'a path with a space must be quoted or cmd.exe splits it into two arguments'
    );
    assert.strictEqual(quoteForCmdShell('has"quote'), '"has""quote"', 'embedded quotes double, the cmd convention');
    assert.strictEqual(quoteForCmdShell(''), '""', 'an empty argument stays an argument on the line');
    assert.strictEqual(
      quoteForCmdShell('C:\\Program Files\\egc\\'),
      '"C:\\Program Files\\egc\\\\"',
      'a trailing backslash is doubled, or it escapes the closing quote'
    );
    assert.strictEqual(quoteForCmdShell('C:\\no space\\'), '"C:\\no space\\\\"');
    assert.strictEqual(quoteForCmdShell('plain\\'), 'plain\\', 'no quoting, no doubling');
    assert.strictEqual(
      quoteForCmdShell('a\\"b'),
      '"a\\\\""b"',
      'a backslash before an embedded quote is doubled, or the runtime eats the quote'
    );
    assert.strictEqual(quoteForCmdShell('a\\\\"b c'), '"a\\\\\\\\""b c"', 'every backslash of the run before the quote doubles');
    assert.strictEqual(quoteForCmdShell('a\\b c'), '"a\\b c"', 'a backslash before an ordinary character stays single');
    assert.strictEqual(quoteForCmdShell('C:\\Program Files\\nodejs\\npm.cmd'), '"C:\\Program Files\\nodejs\\npm.cmd"');
    assert.strictEqual(
      quoteForCmdShell('C:\\pct%path%\\index.js'),
      'C:\\pct%path%\\index.js',
      'percent is not a quoting trigger: cmd expands %var% even inside quotes, so quoting would only fake safety'
    );
  })));

  (tally(test('no target points at claude_desktop_config.json (dead-file regression)', () => {
    const targets = buildMcpRegistrationTargets('/home/person');
    for (const target of targets) {
      assert.ok(
        !String(target.path).includes('claude_desktop_config.json'),
        `${target.name} must not point at claude_desktop_config.json - Claude Code never reads it`
      );
    }
  })));

  if (process.platform !== 'win32') {
    // A fake `claude` CLI on PATH: logs every invocation, and `mcp get`
    // exits with FAKE_GET_STATUS (1 = not registered) so each scenario can
    // steer the handler without a real Claude Code install.
    const makeFakeClaude = (binDir) => {
      const logPath = path.join(binDir, 'calls.log');
      const fake = path.join(binDir, 'claude');
      fs.writeFileSync(fake, [
        '#!/usr/bin/env node',
        "const fs = require('node:fs');",
        String.raw`fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(process.argv.slice(2)) + '\n');`,
        "if (process.argv[2] === 'mcp' && process.argv[3] === 'get') process.exit(Number(process.env.FAKE_GET_STATUS || 1));",
        "if (process.argv[2] === 'mcp' && process.argv[3] === 'add') { if (Number(process.env.FAKE_ADD_STATUS || 0) !== 0) { process.stderr.write('add refused by fake CLI\\n'); } process.exit(Number(process.env.FAKE_ADD_STATUS || 0)); }",
        'process.exit(0);',
        '',
      ].join('\n'));
      fs.chmodSync(fake, 0o755);
      return logPath;
    };

    const withFakeClaude = (getStatus, fn) => {
      const binDir = makeTempDir();
      const logPath = makeFakeClaude(binDir);
      const savedPath = process.env.PATH;
      const savedLog = process.env.FAKE_CLAUDE_LOG;
      const savedStatus = process.env.FAKE_GET_STATUS;
      process.env.PATH = `${binDir}${path.delimiter}${savedPath}`;
      process.env.FAKE_CLAUDE_LOG = logPath;
      process.env.FAKE_GET_STATUS = getStatus;
      try {
        fn(logPath);
      } finally {
        process.env.PATH = savedPath;
        if (savedLog === undefined) delete process.env.FAKE_CLAUDE_LOG; else process.env.FAKE_CLAUDE_LOG = savedLog;
        if (savedStatus === undefined) delete process.env.FAKE_GET_STATUS; else process.env.FAKE_GET_STATUS = savedStatus;
        fs.rmSync(binDir, { recursive: true, force: true });
      }
    };

    (tally(test('registerClaudeCli adds both servers in user scope when none are registered', () => {
      withFakeClaude('1', (logPath) => {
        const changed = registerClaudeCli('/ignored', bins);
        assert.strictEqual(changed, true);
        const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        const adds = calls.filter(call => call[1] === 'add');
        assert.deepStrictEqual(adds, [
          ['mcp', 'add', '-s', 'user', 'egc-guardian', '--', 'node', bins.guardianBin],
          ['mcp', 'add', '-s', 'user', 'egc-memory', '--', 'node', bins.memoryBin],
        ]);
      });
    })));

    (tally(test('registerClaudeCli is a silent no-op when both servers are already registered', () => {
      withFakeClaude('0', (logPath) => {
        const changed = registerClaudeCli('/ignored', bins);
        assert.strictEqual(changed, false);
        const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
        assert.strictEqual(calls.filter(call => call[1] === 'add').length, 0, 'must not re-add registered servers');
      });
    })));

    (tally(test('the shell branch delivers intact argv end to end (quoting exercised through a real shell)', () => {
      withFakeClaude('1', (logPath) => {
        // Forcing the shell branch on POSIX runs the exact quoting path the
        // Windows .cmd flow uses; /bin/sh applies the same double-quote
        // grouping rules this code relies on for whitespace, so a path with
        // spaces must still arrive as ONE argv element in the fake CLI.
        const dispatch = require('../../scripts/lib/crusher/shim-dispatch');
        const originalNeedsShell = dispatch.needsShellOnWindows;
        dispatch.needsShellOnWindows = () => true;
        const spacedBins = {
          guardianBin: '/fake dir with space/egc-guardian/build/index.js',
          memoryBin: '/fake dir with space/egc-memory/build/index.js',
        };
        try {
          const changed = registerClaudeCli('/ignored', spacedBins);
          assert.strictEqual(changed, true);
          const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
          const adds = calls.filter(call => call[1] === 'add');
          assert.deepStrictEqual(adds, [
            ['mcp', 'add', '-s', 'user', 'egc-guardian', '--', 'node', spacedBins.guardianBin],
            ['mcp', 'add', '-s', 'user', 'egc-memory', '--', 'node', spacedBins.memoryBin],
          ], 'every argument must survive the shell hop unsplit and unquoted');
        } finally {
          dispatch.needsShellOnWindows = originalNeedsShell;
        }
      });
    })));

    (tally(test('behind a .cmd shim the package script runs with node, so cmd.exe never expands a % in a path', () => {
      withFakeClaude('1', (logPath) => {
        const dispatch = require('../../scripts/lib/crusher/shim-dispatch');
        const originalNeedsShell = dispatch.needsShellOnWindows;
        dispatch.needsShellOnWindows = () => true;
        const binDir = path.dirname(logPath);
        const script = path.join(binDir, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js');
        fs.mkdirSync(path.dirname(script), { recursive: true });
        fs.writeFileSync(script, fs.readFileSync(path.join(binDir, 'claude'), 'utf8').replace('JSON.stringify(process.argv.slice(2))', "JSON.stringify(['script', ...process.argv.slice(2)])"));
        const percentBins = {
          guardianBin: '/home/100%USERNAME%dir/egc-guardian/build/index.js',
          memoryBin: '/home/100%USERNAME%dir/egc-memory/build/index.js',
        };
        try {
          assert.strictEqual(registerClaudeCli('/ignored', percentBins), true);
          const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line));
          assert.deepStrictEqual(calls.filter(call => call.includes('add')), [
            ['script', 'mcp', 'add', '-s', 'user', 'egc-guardian', '--', 'node', percentBins.guardianBin],
            ['script', 'mcp', 'add', '-s', 'user', 'egc-memory', '--', 'node', percentBins.memoryBin],
          ], 'the package script runs, with every argument as it is');
        } finally {
          dispatch.needsShellOnWindows = originalNeedsShell;
        }
      });
    })));

    (tally(test('without a script to run directly, a % or ! that cmd.exe would expand stops the add and says how to add it by hand', () => {
      withFakeClaude('1', (logPath) => {
        const dispatch = require('../../scripts/lib/crusher/shim-dispatch');
        const originalNeedsShell = dispatch.needsShellOnWindows;
        dispatch.needsShellOnWindows = () => true;
        try {
          for (const dir of ['/home/100%USERNAME%dir', '/home/wow!dir']) {
            const risky = { guardianBin: `${dir}/egc-guardian/build/index.js`, memoryBin: `${dir}/egc-memory/build/index.js` };
            assert.throws(() => registerClaudeCli('/ignored', risky), error => {
              assert.match(error.message, /cmd\.exe would expand/);
              assert.ok(error.message.includes(`"egc-guardian": ${JSON.stringify({ type: 'stdio', command: 'node', args: [risky.guardianBin] })}`), error.message);
              assert.ok(error.message.includes(`"egc-memory": ${JSON.stringify({ type: 'stdio', command: 'node', args: [risky.memoryBin] })}`), error.message);
              assert.ok(error.message.includes(`"mcpServers" in ${path.join(os.homedir(), '.claude.json')}`), error.message);
              assert.ok(!error.message.includes('claude mcp add'), 'the way by hand never goes back through claude.cmd');
              return true;
            });
          }
          const calls = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : [];
          assert.strictEqual(calls.filter(call => call[1] === 'add').length, 0, 'nothing is added with a path cmd.exe would change');
          assert.strictEqual(registerClaudeCli('/ignored', bins), true, 'a path without them still goes through the shell');
        } finally {
          dispatch.needsShellOnWindows = originalNeedsShell;
        }
      });
    })));

    (tally(test('without a script to run directly, the server cmd.exe would not change is still added and only the other is left by hand', () => {
      withFakeClaude('1', (logPath) => {
        const dispatch = require('../../scripts/lib/crusher/shim-dispatch');
        const originalNeedsShell = dispatch.needsShellOnWindows;
        dispatch.needsShellOnWindows = () => true;
        const mixed = { guardianBin: bins.guardianBin, memoryBin: '/home/100%USERNAME%dir/egc-memory/build/index.js' };
        try {
          assert.throws(() => registerClaudeCli('/ignored', mixed), error => {
            assert.ok(error.message.includes(`"egc-memory": ${JSON.stringify({ type: 'stdio', command: 'node', args: [mixed.memoryBin] })}`), error.message);
            assert.ok(!error.message.includes('"egc-guardian"'), error.message);
            return true;
          });
          const adds = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(line => JSON.parse(line)).filter(call => call[1] === 'add');
          assert.deepStrictEqual(adds.map(call => call[4]), ['egc-guardian'], 'the guardian is registered before the memory is refused');
        } finally {
          dispatch.needsShellOnWindows = originalNeedsShell;
        }
      });
    })));

    (tally(test('without a script to run directly, a Claude CLI path that cmd.exe would expand is never run', () => {
      const binDir = path.join(makeTempDir(), '100%USERNAME%dir');
      fs.mkdirSync(binDir);
      const logPath = makeFakeClaude(binDir);
      const saved = { PATH: process.env.PATH, FAKE_CLAUDE_LOG: process.env.FAKE_CLAUDE_LOG, FAKE_GET_STATUS: process.env.FAKE_GET_STATUS };
      const dispatch = require('../../scripts/lib/crusher/shim-dispatch');
      const originalNeedsShell = dispatch.needsShellOnWindows;
      dispatch.needsShellOnWindows = () => true;
      process.env.PATH = `${binDir}${path.delimiter}${saved.PATH}`;
      process.env.FAKE_CLAUDE_LOG = logPath;
      process.env.FAKE_GET_STATUS = '1';
      try {
        assert.throws(() => registerClaudeCli('/ignored', bins), error => {
          assert.ok(error.message.includes(`cmd.exe would expand the % or ! in '${path.join(binDir, 'claude')}'`), error.message);
          for (const [name, bin] of [['egc-guardian', bins.guardianBin], ['egc-memory', bins.memoryBin]]) {
            assert.ok(error.message.includes(`"${name}": ${JSON.stringify({ type: 'stdio', command: 'node', args: [bin] })}`), error.message);
          }
          return true;
        });
        assert.ok(!fs.existsSync(logPath), 'the CLI never runs through cmd.exe with a path it would change');
      } finally {
        dispatch.needsShellOnWindows = originalNeedsShell;
        for (const [key, value] of Object.entries(saved)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
        fs.rmSync(path.dirname(binDir), { recursive: true, force: true });
      }
    })));

    (tally(test('registerClaudeCli throws when the CLI refuses an add, so init warns instead of reporting success', () => {
      withFakeClaude('1', () => {
        const savedAdd = process.env.FAKE_ADD_STATUS;
        process.env.FAKE_ADD_STATUS = '2';
        try {
          assert.throws(
            () => registerClaudeCli('/ignored', bins),
            /claude mcp add egc-guardian failed: add refused by fake CLI/
          );
        } finally {
          if (savedAdd === undefined) delete process.env.FAKE_ADD_STATUS; else process.env.FAKE_ADD_STATUS = savedAdd;
        }
      });
    })));

    (tally(test('Claude Code gate follows the claude CLI presence on PATH', () => {
      withFakeClaude('1', () => {
        const targets = buildMcpRegistrationTargets('/home/person');
        const target = targets.find(t => t.name === 'Claude Code (user scope)');
        assert.strictEqual(target.gate(), true, 'gate must open when the CLI is on PATH');
      });
      const savedPath = process.env.PATH;
      const emptyDir = makeTempDir();
      process.env.PATH = emptyDir;
      try {
        const targets = buildMcpRegistrationTargets('/home/person');
        const target = targets.find(t => t.name === 'Claude Code (user scope)');
        assert.strictEqual(target.gate(), false, 'gate must close when no CLI exists');
      } finally {
        process.env.PATH = savedPath;
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    })));
  }

  // ── registerJson (generic - used by Cursor, Claude, Gemini, Kiro, etc.) ──

  (tally(test('registerJson creates a fresh file with both mcp servers', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.cursor', 'mcp.json');
    const changed = registerJson(target, bins);

    assert.strictEqual(changed, true);
    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.deepStrictEqual(written.mcpServers['egc-guardian'], { command: 'node', args: [bins.guardianBin] });
    assert.deepStrictEqual(written.mcpServers['egc-memory'], { command: 'node', args: [bins.memoryBin] });

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson preserves unrelated existing mcpServers entries', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'mcp.json');
    fs.writeFileSync(target, JSON.stringify({
      mcpServers: { 'some-other-server': { command: 'npx', args: ['-y', 'other'] } },
    }, null, 2));

    registerJson(target, bins);

    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(written.mcpServers['some-other-server'], 'pre-existing unrelated server should survive the merge');
    assert.ok(written.mcpServers['egc-guardian'], 'egc-guardian should be added');
    assert.ok(written.mcpServers['egc-memory'], 'egc-memory should be added');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson is idempotent: second run reports no change', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.cursor', 'mcp.json');

    const firstRun = registerJson(target, bins);
    const secondRun = registerJson(target, bins);

    assert.strictEqual(firstRun, true, 'first run should report a change');
    assert.strictEqual(secondRun, false, 'second run should report no change (already registered)');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson throws (not returns false) on unparseable existing content', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'mcp.json');
    fs.writeFileSync(target, 'not valid json {{{');

    // Throwing (rather than quietly returning false) matters: false is
    // also the return value for "already fully registered, nothing to do",
    // and the orchestrator needs to tell those two apart to know whether
    // to warn.
    assert.throws(() => registerJson(target, bins), /not valid JSON/);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), 'not valid json {{{', 'existing content should be untouched, not clobbered');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson treats a 0-byte empty file as an empty object and adds both servers', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'mcp_config.json');
    fs.writeFileSync(target, '');

    const changed = registerJson(target, bins);
    assert.strictEqual(changed, true);
    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(written.mcpServers['egc-guardian']);
    assert.ok(written.mcpServers['egc-memory']);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson treats a whitespace-only file as an empty object and adds both servers', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.gemini', 'config');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'mcp_config.json');
    fs.writeFileSync(target, '   \n\t  ');

    const changed = registerJson(target, bins);
    assert.strictEqual(changed, true);
    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(written.mcpServers['egc-guardian']);
    assert.ok(written.mcpServers['egc-memory']);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson throws on invalid root shape (array or primitive) to protect user data', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'mcp.json');

    // Every JSON value that is not an object: an array, and each primitive,
    // including the falsy ones (0, "", false, null) that a truthiness check
    // alone would let through.
    for (const content of ['[1, 2, 3]', '42', '0', '"hello"', '""', 'true', 'false', 'null']) {
      fs.writeFileSync(target, content);
      assert.throws(() => registerJson(target, bins), /not a valid MCP config object/, `root ${content} must be refused`);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), content, `invalid root ${content} must be left untouched`);
    }

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerJson throws on invalid mcpServers shape (array or primitive) to protect user data', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, 'mcp.json');

    for (const mcpServers of [[1, 2, 3], 42, 0, 'x', '', true, false]) {
      const content = JSON.stringify({ mcpServers });
      fs.writeFileSync(target, content);
      assert.throws(() => registerJson(target, bins), /invalid mcpServers object/, `mcpServers ${content} must be refused`);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), content, `invalid mcpServers ${content} must be left untouched`);
    }

    // null is the one non-object the merge accepts: it means "no servers yet".
    fs.writeFileSync(target, JSON.stringify({ mcpServers: null }));
    assert.strictEqual(registerJson(target, bins), true);
    const written = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(written.mcpServers['egc-guardian'] && written.mcpServers['egc-memory'], 'a null mcpServers is replaced by both servers');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  // ── registerToml (unchanged behavior, guards against regressions) ──

  (tally(test('registerToml appends both mcp_servers blocks to a fresh file', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');

    const changed = registerToml(target, bins);

    assert.strictEqual(changed, true);
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(content.includes('name = "egc-guardian"'));
    assert.ok(content.includes('name = "egc-memory"'));

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml escapes backslashes in Windows-style bin paths', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
    const winPath = 'C:\\Users\\person\\egc\\mcp\\servers\\egc-guardian\\build\\index.js';

    registerToml(target, { guardianBin: winPath, memoryBin: bins.memoryBin });

    const content = fs.readFileSync(target, 'utf8');
    // "\U" is reserved in TOML for an 8-hex-digit Unicode escape - a raw,
    // unescaped backslash from a Windows path breaks the string the moment
    // it's followed by a hex-ish character (as "\Users" would be here).
    assert.ok(
      content.includes('C:\\\\Users\\\\person\\\\egc\\\\mcp\\\\servers\\\\egc-guardian\\\\build\\\\index.js'),
      'backslashes should be doubled for a valid TOML basic string'
    );

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml output (including Windows paths) parses with a real TOML parser', () => {
    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (skipped: @iarna/toml not installed)');
      return;
    }

    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
    const winPath = 'C:\\Users\\person\\egc-guardian\\index.js';

    registerToml(target, { guardianBin: winPath, memoryBin: bins.memoryBin });

    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    const guardianEntry = parsed.mcp_servers.find(s => s.name === 'egc-guardian');
    assert.strictEqual(guardianEntry.args[0], winPath, 'path should round-trip exactly through a real TOML parser');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml escapes double quotes so a POSIX path with a quote stays valid TOML', () => {
    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (skipped: @iarna/toml not installed)');
      return;
    }

    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');
    // A double quote is illegal in a Windows path but legal in a POSIX
    // directory name; unescaped it terminates the TOML basic string early and
    // corrupts the file, the same class of bug as an unescaped backslash.
    const quotedPath = '/home/person/we"rd/egc-guardian/index.js';

    registerToml(target, { guardianBin: quotedPath, memoryBin: bins.memoryBin });

    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    const guardianEntry = parsed.mcp_servers.find(s => s.name === 'egc-guardian');
    assert.strictEqual(guardianEntry.args[0], quotedPath, 'a path containing a double quote should round-trip exactly');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml keeps a path with a line break or another control character one valid string', () => {
    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (skipped: @iarna/toml not installed, nothing to verify with)');
      return;
    }

    // A line break is as legal in a POSIX directory name as a double quote,
    // and a basic string cannot hold one raw. The written file is checked
    // with the module holding the parser and without it, as on a user's
    // machine where only the escaping stands between the path and the file.
    const controlPath = '/home/person/line\nbreak\r\ttab\b\f\u0001\u001f\u007f\u0085/egc-guardian/index.js';
    const tmpHome = makeTempDir();

    const roundTrips = (label, register) => {
      const target = path.join(tmpHome, label, 'config.toml');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, 'model = "o3"\n');

      assert.strictEqual(register(target, { guardianBin: controlPath, memoryBin: bins.memoryBin }), true, label);

      const content = fs.readFileSync(target, 'utf8');
      assert.ok(
        content.includes(String.raw`args = ["/home/person/line\nbreak\r\ttab\b\f\u0001\u001F\u007F\u0085/egc-guardian/index.js"]`),
        `${label}: every control character must be written as its escape, on the line of the entry`
      );
      const parsed = TOML.parse(content);
      assert.deepStrictEqual(Object.keys(parsed).sort(), ['mcp_servers', 'model'], `${label}: only the two tables may be added`);
      assert.strictEqual(parsed.mcp_servers.length, 2, label);
      const guardianEntry = parsed.mcp_servers.find(s => s.name === 'egc-guardian');
      assert.strictEqual(guardianEntry.args[0], controlPath, `${label}: the path must round-trip exactly`);
    };

    roundTrips('with-parser', registerToml);
    withoutTomlParser((parserlessRegisterToml) => roundTrips('no-parser', parserlessRegisterToml));

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml restores a commented-out entry instead of treating it as already registered (audit EGC-128)', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A plain substring check for '"egc-guardian"' would match this
    // commented-out line and wrongly conclude the server is registered.
    fs.writeFileSync(
      target,
      '# [[mcp_servers]]\n# name = "egc-guardian"\n# command = "node"\n# args = ["/old/path.js"]\n'
    );

    const changed = registerToml(target, bins);

    assert.strictEqual(changed, true, 'should re-register egc-guardian since the only entry is commented out');
    const content = fs.readFileSync(target, 'utf8');
    const activeLines = content
      .split('\n')
      .filter(line => !line.trim().startsWith('#'));
    assert.ok(
      activeLines.some(line => line.includes('name = "egc-guardian"')),
      'an active (uncommented) egc-guardian entry should now exist'
    );

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml treats an existing active entry as already registered (no duplicate)', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    registerToml(target, bins);
    const firstWrite = fs.readFileSync(target, 'utf8');

    const changed = registerToml(target, bins);

    assert.strictEqual(changed, false, 'should be a no-op the second time');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), firstWrite, 'should not duplicate the entries');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml drops an empty inline mcp_servers array before appending (what `vibe mcp remove` leaves behind)', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.vibe', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Byte-for-byte what Mistral Vibe writes after `vibe mcp add x` followed
    // by `vibe mcp remove x`. Appending [[mcp_servers]] to this without
    // dropping the inline array first makes the file invalid TOML, and Vibe
    // then refuses to start at all.
    fs.writeFileSync(target, 'theme = "auto"\nmcp_servers = []\n');

    const changed = registerToml(target, bins);

    assert.strictEqual(changed, true);
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(!/^\s*mcp_servers\s*=\s*\[/m.test(content), 'the empty inline array must be gone');
    assert.ok(content.includes('theme = "auto"'), 'unrelated keys must survive');
    assert.ok(content.includes('name = "egc-guardian"'));
    assert.ok(content.includes('name = "egc-memory"'));

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    const parsed = TOML.parse(content);
    assert.strictEqual(parsed.mcp_servers.length, 2, 'the result must be valid TOML holding both servers');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml leaves a non-empty inline mcp_servers array untouched rather than corrupting it', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.vibe', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Entries the person wrote by hand: appending would break the file, and
    // rewriting the array would mean re-serializing their own configuration.
    // Throwing keeps "could not write" distinguishable from "nothing to do",
    // the same contract registerJson uses for a file it cannot merge into.
    const original = 'theme = "auto"\nmcp_servers = [ { name = "mine", command = "node" } ]\n';
    fs.writeFileSync(target, original);

    assert.throws(() => registerToml(target, bins), /inline array - left untouched/);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), original, 'the file must be byte-identical');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml still appends normally when mcp_servers is already an array of tables', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The shape registerToml itself writes: [[mcp_servers]] tables append
    // cleanly, so the new guard must not treat this as an inline array.
    fs.writeFileSync(target, '[[mcp_servers]]\nname = "other"\ncommand = "node"\nargs = ["/x.js"]\n');

    const changed = registerToml(target, bins);

    assert.strictEqual(changed, true);
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(content.includes('name = "other"'), 'the existing entry must survive');
    assert.ok(content.includes('name = "egc-guardian"'));
    assert.ok(content.includes('name = "egc-memory"'));

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml only reads the root table, so an mcp_servers under a [table] header is left alone', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // TOML offers no way back to the root table: this key belongs to
    // [profile], and deleting the line would silently drop
    // profile.mcp_servers along with it.
    fs.writeFileSync(target, 'theme = "auto"\n\n[profile]\nmcp_servers = []\n');

    const changed = registerToml(target, bins);
    assert.strictEqual(changed, true);

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    assert.deepStrictEqual(parsed.profile.mcp_servers, [], 'the table key must survive untouched');
    assert.strictEqual(parsed.mcp_servers.length, 2, 'our two tables are appended at the root');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml ignores a closing bracket that sits inside a comment', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Valid TOML for an empty array. Taking the `]` in the comment as the
    // end would remove only the first line and leave an orphan `]` behind,
    // which is not valid TOML either.
    fs.writeFileSync(target, 'mcp_servers = [ # ]\n]\n');

    const changed = registerToml(target, bins);
    assert.strictEqual(changed, true);

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    assert.strictEqual(parsed.mcp_servers.length, 2, 'both lines of the empty array are gone and the file parses');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml recognises the quoted spellings of the mcp_servers key', () => {
    const tmpHome = makeTempDir();
    // "mcp_servers" and 'mcp_servers' name the same root key as the bare
    // spelling; missing either leaves the file invalid after the append.
    const spellings = [['basic', '"mcp_servers"'], ['literal', "'mcp_servers'"]];
    for (const [label, spelling] of spellings) {
      const target = path.join(tmpHome, label, 'config.toml');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, `${spelling} = []\n`);

      assert.strictEqual(registerToml(target, bins), true, `${spelling} should be handled`);
      const content = fs.readFileSync(target, 'utf8');
      assert.ok(!content.includes(`${spelling} = []`), `${spelling} should be dropped like the bare key`);
      assert.ok(content.includes('name = "egc-guardian"'));
      assert.ok(content.includes('name = "egc-memory"'));
    }
    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml does not cut a line out of a multi-line string', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Inside """ this line is text, not a key: removing it would corrupt
    // the person's own note.
    fs.writeFileSync(target, 'note = """\nmcp_servers = []\n"""\n');

    const changed = registerToml(target, bins);
    assert.strictEqual(changed, true);

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(parsed.note.includes('mcp_servers = []'), 'the string content must be untouched');
    assert.strictEqual(parsed.mcp_servers.length, 2);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml is a silent no-op when an inline array already holds both servers', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.vibe', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The shape someone actually writes after following the error message:
    // each entry carries args, and that inner `]` ends a line-based scan
    // early, hiding every entry after it. The check has to come from a real
    // parse, which is what tomlHasActiveServer does.
    const original = 'mcp_servers = [ { name = "egc-guardian", command = "node", args = ["/a/index.js"] }, '
      + '{ name = "egc-memory", command = "node", args = ["/b/index.js"] } ]\n';
    fs.writeFileSync(target, original);

    assert.strictEqual(registerToml(target, bins), false, 'nothing left to do');
    assert.strictEqual(fs.readFileSync(target, 'utf8'), original, 'the file must be byte-identical');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml does not mistake a delimiter inside a comment for a multi-line string', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A comment may mention the multi-line delimiter without opening a
    // string. Counting it would put the scan inside a string it never
    // entered, so the empty array below would be missed and the append
    // would break the file.
    fs.writeFileSync(target, '# notes use """ for long text\nmcp_servers = []\n');

    const changed = registerToml(target, bins);
    assert.strictEqual(changed, true);
    const content = fs.readFileSync(target, 'utf8');
    assert.ok(content.includes('# notes use'), 'the comment must survive');

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    assert.strictEqual(TOML.parse(content).mcp_servers.length, 2, 'the result must be valid TOML');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml refuses to write a file the scan would have broken', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // `[3]` on its own line looks like a table header, so the scan stops
    // before the empty array and the append would produce invalid TOML. A
    // line-based scan will always have a corner like this one, so what
    // actually protects the file is parsing the result before writing it.
    const original = 'matrix = [\n  [1, 2],\n  [3]\n]\nmcp_servers = []\n';
    fs.writeFileSync(target, original);

    try {
      require('@iarna/toml');
    } catch (_) {
      console.log('    (skipped: @iarna/toml not installed, nothing to parse with)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }

    assert.throws(() => registerToml(target, bins), /could not be updated without breaking it/);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), original, 'the file must be byte-identical');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml refuses rather than act on a delimiter it read inside a single-line string', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // The `'''` here is content of a basic string and opens nothing, but the
    // scan reads it as opening a multi-line string and skips the rest of the
    // file, so the empty array below is never dropped. Refusing is the right
    // outcome: the install does less, and the config still starts the tool.
    const original = 'note = "Here is \'\'\'"\nmcp_servers = []\n';
    fs.writeFileSync(target, original);

    try {
      require('@iarna/toml');
    } catch (_) {
      console.log('    (skipped: @iarna/toml not installed, nothing to compare with)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }

    assert.throws(() => registerToml(target, bins), /could not be updated without breaking it/);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), original, 'the file must be byte-identical');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml keeps a `"""` inside a `\'\'\'` string as content, not as a delimiter', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // Only the delimiter that opened a string closes it. Counting both kinds
    // would end this string at the inner `"""`, putting the scan back outside
    // and letting it cut the next line out of the person's own note - and the
    // result would still parse, so parsing alone would not catch it.
    fs.writeFileSync(target, "note = '''\nHere is a \"\"\" inside\nmcp_servers = []\n'''\n");

    const changed = registerToml(target, bins);
    assert.strictEqual(changed, true);

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(parsed.note.includes('mcp_servers = []'), 'the string content must be untouched');
    assert.strictEqual(parsed.mcp_servers.length, 2);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerToml recognises a table header whose key is quoted and holds any character', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    // A table may be named after anything once the key is quoted. Missing
    // this as a header lets the scan walk into the table and remove a key
    // that is not the root one - and the result still parses.
    fs.writeFileSync(target, '["github.com/x"]\nmcp_servers = []\n');

    const changed = registerToml(target, bins);
    assert.strictEqual(changed, true);

    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (parse check skipped: @iarna/toml not installed)');
      fs.rmSync(tmpHome, { recursive: true, force: true });
      return;
    }
    const parsed = TOML.parse(fs.readFileSync(target, 'utf8'));
    assert.deepStrictEqual(parsed['github.com/x'].mcp_servers, [], 'the table key must survive untouched');
    assert.strictEqual(parsed.mcp_servers.length, 2, 'our two tables are appended at the root');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('the scan alone gets the string and the quoted table right, with no parser to fall back on', () => {
    // @iarna/toml is a devDependency that never ships, so on a user's machine
    // the parse comparison cannot run and the scan is the only thing standing
    // between an install and a damaged config. Both cases above are checked
    // again with the parser taken away from the module under test.
    let TOML;
    try {
      TOML = require('@iarna/toml');
    } catch (_) {
      console.log('    (skipped: @iarna/toml not installed, nothing to verify with)');
      return;
    }

    withoutTomlParser((parserlessRegisterToml) => {
      const tmpHome = makeTempDir();

      const stringTarget = path.join(tmpHome, 'string', 'config.toml');
      fs.mkdirSync(path.dirname(stringTarget), { recursive: true });
      fs.writeFileSync(stringTarget, "note = '''\nHere is a \"\"\" inside\nmcp_servers = []\n'''\n");
      assert.strictEqual(parserlessRegisterToml(stringTarget, bins), true);
      const stringParsed = TOML.parse(fs.readFileSync(stringTarget, 'utf8'));
      assert.ok(stringParsed.note.includes('mcp_servers = []'), 'the string content must survive without a parser');
      assert.strictEqual(stringParsed.mcp_servers.length, 2);

      const tableTarget = path.join(tmpHome, 'table', 'config.toml');
      fs.mkdirSync(path.dirname(tableTarget), { recursive: true });
      fs.writeFileSync(tableTarget, '["github.com/x"]\nmcp_servers = []\n');
      assert.strictEqual(parserlessRegisterToml(tableTarget, bins), true);
      const tableParsed = TOML.parse(fs.readFileSync(tableTarget, 'utf8'));
      assert.deepStrictEqual(tableParsed['github.com/x'].mcp_servers, [], 'the table key must survive without a parser');
      assert.strictEqual(tableParsed.mcp_servers.length, 2);

      fs.rmSync(tmpHome, { recursive: true, force: true });
    });
  })));

  (tally(test('registerToml does not take a comment naming both servers as proof they are registered', () => {
    const tmpHome = makeTempDir();
    // Only a parse can confirm an entry. Without one tomlHasActiveServer
    // falls back to a substring search over the whole file, and a comment
    // is not an array entry: taking it as one would have the install report
    // nothing to do while neither server is actually registered.
    const original = 'mcp_servers = [{ name = "other" }] # "egc-guardian" "egc-memory"\n';

    const refuses = (label, register) => {
      const target = path.join(tmpHome, label, 'config.toml');
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, original);
      assert.throws(() => register(target, bins), /inline array - left untouched/, label);
      assert.strictEqual(fs.readFileSync(target, 'utf8'), original, `${label}: the file must be byte-identical`);
    };

    refuses('with-parser', registerToml);
    withoutTomlParser((parserlessRegisterToml) => refuses('no-parser', parserlessRegisterToml));

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  // ── registerZedContextServers ───────────────────────────────────

  (tally(test('registerZedContextServers keeps a Windows bin path valid JSON (backslash escape)', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.config', 'zed', 'settings.json');
    const winPath = 'C:\\Users\\person\\egc\\mcp\\servers\\egc-guardian\\build\\index.js';

    // Substituting the raw Windows path into the JSON template unescaped makes
    // "\U" an invalid JSON escape, so JSON.parse would throw before the file
    // could ever be written.
    const changed = registerZedContextServers(target, { guardianBin: winPath, memoryBin: bins.memoryBin });
    assert.strictEqual(changed, true, 'should register on a fresh settings file');

    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.strictEqual(parsed.context_servers['egc-guardian'].command, 'node', 'command should be "node"');
    assert.strictEqual(
      parsed.context_servers['egc-guardian'].args[0],
      winPath,
      'the Windows path should round-trip exactly through JSON.parse'
    );

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerZedContextServers keeps a POSIX path with a double quote valid JSON', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.config', 'zed', 'settings.json');
    // A double quote is legal in a POSIX directory name; unescaped it would
    // terminate the JSON string early and corrupt the template.
    const quotedPath = '/home/person/we"rd/egc-guardian/index.js';

    registerZedContextServers(target, { guardianBin: quotedPath, memoryBin: bins.memoryBin });

    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.strictEqual(parsed.context_servers['egc-guardian'].command, 'node');
    assert.strictEqual(parsed.context_servers['egc-guardian'].args[0], quotedPath, 'a path with a double quote should round-trip exactly');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerZedContextServers treats a 0-byte empty file as an empty object and adds servers', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.config', 'zed', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '');

    const changed = registerZedContextServers(target, bins);
    assert.strictEqual(changed, true);
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(parsed.context_servers['egc-guardian']);
    assert.ok(parsed.context_servers['egc-memory']);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerZedContextServers treats a whitespace-only file as an empty object and adds servers', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.config', 'zed', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '  \n\t  ');

    const changed = registerZedContextServers(target, bins);
    assert.strictEqual(changed, true);
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(parsed.context_servers['egc-guardian']);
    assert.ok(parsed.context_servers['egc-memory']);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerZedContextServers throws on invalid settings root or context_servers shape to protect user data', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.config', 'zed', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, '[1, 2, 3]');

    assert.throws(() => registerZedContextServers(target, bins), /not a valid settings object/);
    assert.strictEqual(fs.readFileSync(target, 'utf8'), '[1, 2, 3]', 'invalid root file must be left untouched');

    fs.writeFileSync(target, JSON.stringify({ context_servers: [1, 2, 3] }));
    assert.throws(() => registerZedContextServers(target, bins), /invalid context_servers object/);

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerZedContextServers migrates legacy nested command: {path, args} shape to modern shape', () => {
    const tmpHome = makeTempDir();
    const target = path.join(tmpHome, '.config', 'zed', 'settings.json');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify({
      context_servers: {
        'egc-guardian': {
          command: {
            path: 'node',
            args: ['/old/path/guardian.js'],
            env: {},
          },
          settings: {},
        },
      },
    }, null, 2));

    const changed = registerZedContextServers(target, bins);
    assert.strictEqual(changed, true, 'legacy shape must trigger an update');
    const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.strictEqual(parsed.context_servers['egc-guardian'].command, 'node');
    assert.deepStrictEqual(parsed.context_servers['egc-guardian'].args, [bins.guardianBin]);
    assert.strictEqual(parsed.context_servers['egc-guardian'].settings, undefined);
    assert.strictEqual(parsed.context_servers['egc-memory'].command, 'node');
    assert.deepStrictEqual(parsed.context_servers['egc-memory'].args, [bins.memoryBin]);

    // Second run should be a no-op
    const secondChanged = registerZedContextServers(target, bins);
    assert.strictEqual(secondChanged, false, 'second run must be idempotent');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  // ── registerMcpServers orchestrator ─────────────────────────────

  (tally(test('registerMcpServers in dry-run mode writes nothing', () => {
    const tmpHome = makeTempDir();
    fs.mkdirSync(path.join(tmpHome, '.kiro'));

    const skipped = [];
    registerIsolated(tmpHome, {
      dryRun: true,
      onSkip: (target) => skipped.push(target.name),
    });

    assert.ok(skipped.includes('Kiro'));
    assert.ok(!fs.existsSync(path.join(tmpHome, '.kiro', 'settings')), 'dry-run must not write any files');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  // Regression guard for the P1 fix: onRegister must never fire when
  // nothing was actually written. A gated target (Cursor) whose existing
  // config is unparseable should report through onWarn instead, and the
  // file must be left alone rather than overwritten.
  (tally(test('registerMcpServers calls onWarn (not onRegister) when an existing JSON target is broken', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'mcp.json'), 'not valid json {{{');

    const registered = [];
    const warned = [];
    registerIsolated(tmpHome, {
      dryRun: false,
      onRegister: (target) => registered.push(target.name),
      onWarn: (target) => warned.push(target.name),
    });

    assert.ok(!registered.includes('Cursor'), 'onRegister must not fire when nothing was written');
    assert.ok(warned.includes('Cursor'), 'onWarn should fire so the failure is not silent');
    assert.strictEqual(
      fs.readFileSync(path.join(dir, 'mcp.json'), 'utf8'),
      'not valid json {{{',
      'broken file must be left untouched, not overwritten'
    );

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  // The other side of the same fix: a target that's already fully
  // registered is a legitimate no-op, not a failure, and must stay
  // silent - re-running `egc init` on an already-set-up machine shouldn't
  // print a warning for every tool that's already correctly configured.
  (tally(test('registerMcpServers stays silent (no onRegister, no onWarn) on an already-registered target', () => {
    const tmpHome = makeTempDir();
    const dir = path.join(tmpHome, '.cursor');
    fs.mkdirSync(dir, { recursive: true });
    // Pre-register by calling registerJson directly, simulating a second
    // `egc init` run on a machine that's already set up.
    registerJson(path.join(dir, 'mcp.json'), bins);
    // CI runners export XDG_CONFIG_HOME; the OpenCode gate must read the temp home.
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;

    const registered = [];
    const warned = [];
    const unchanged = [];
    try {
      registerIsolated(tmpHome, {
        dryRun: false,
        onRegister: (target) => registered.push(target.name),
        onWarn: (target) => warned.push(target.name),
        onUnchanged: (target) => unchanged.push(target.name),
      });
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
    }

    assert.ok(!registered.includes('Cursor'), 'nothing changed, so onRegister should not fire again');
    assert.ok(!warned.includes('Cursor'), 'an already-registered target is not an error and should not warn');
    assert.ok(unchanged.includes('Cursor'), 'the caller is told the target was already registered');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  (tally(test('registerMcpServers reports a fresh target through onRegister only, never onUnchanged', () => {
    const tmpHome = makeTempDir();
    fs.mkdirSync(path.join(tmpHome, '.cursor'), { recursive: true });
    const savedXdg = process.env.XDG_CONFIG_HOME;
    delete process.env.XDG_CONFIG_HOME;

    const registered = [];
    const unchanged = [];
    try {
      registerIsolated(tmpHome, {
        dryRun: false,
        onRegister: (target) => registered.push(target.name),
        onUnchanged: (target) => unchanged.push(target.name),
      });
    } finally {
      if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
    }

    assert.ok(registered.includes('Cursor'), 'a fresh target is registered');
    assert.ok(!unchanged.includes('Cursor'), 'a target that was just written is not reported as unchanged');

    fs.rmSync(tmpHome, { recursive: true, force: true });
  })));

  // ── configs reached through links ──────────────────────────────────
  // A config kept in a dotfiles folder and linked into place is written
  // where the link leads, as long as that stays under the home folder (or
  // the XDG config folder); anywhere else the config is left untouched.

  if (process.platform !== 'win32') {
    const registerWithoutXdg = (homeDir) => {
      const outcome = { registered: [], warned: [] };
      const savedXdg = process.env.XDG_CONFIG_HOME;
      delete process.env.XDG_CONFIG_HOME;
      try {
        registerIsolated(homeDir, {
          onRegister: (target) => outcome.registered.push(target.name),
          onWarn: (target, err) => outcome.warned.push(`${target.name}: ${err.message}`),
        });
      } finally {
        if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
      }
      return outcome;
    };
    const warnedFor = (outcome, name) => outcome.warned.some(line => line.startsWith(`${name}:`) && line.includes('left untouched'));
    const makeLayout = () => {
      const base = makeTempDir();
      const home = path.join(base, 'home');
      const outside = path.join(base, 'outside');
      fs.mkdirSync(home);
      fs.mkdirSync(outside);
      return { base, home, outside };
    };

    (tally(test('a config whose link leads outside the home is left untouched, destination included', () => {
      const { base, home, outside } = makeLayout();
      try {
        fs.mkdirSync(path.join(home, '.cursor'));
        const destination = path.join(outside, 'mcp.json');
        fs.writeFileSync(destination, '{"keep":true}\n');
        const link = path.join(home, '.cursor', 'mcp.json');
        fs.symlinkSync(destination, link);

        const outcome = registerWithoutXdg(home);

        assert.ok(!outcome.registered.includes('Cursor'), 'nothing is registered through the link');
        assert.ok(warnedFor(outcome, 'Cursor'), `the skip is reported: ${outcome.warned.join(' | ')}`);
        assert.strictEqual(fs.readFileSync(destination, 'utf8'), '{"keep":true}\n');
        assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself stays in place');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a config folder whose link leads outside the home gets nothing created behind it', () => {
      const { base, home, outside } = makeLayout();
      try {
        fs.symlinkSync(outside, path.join(home, '.kiro'), 'dir');

        const outcome = registerWithoutXdg(home);

        assert.ok(!outcome.registered.includes('Kiro'), 'nothing is registered through the linked folder');
        assert.ok(warnedFor(outcome, 'Kiro'), `the skip is reported: ${outcome.warned.join(' | ')}`);
        assert.deepStrictEqual(fs.readdirSync(outside), [], 'the folder behind the link stays empty');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a config link to a missing file outside the home does not create that file', () => {
      const { base, home, outside } = makeLayout();
      try {
        fs.mkdirSync(path.join(home, '.cursor'));
        const destination = path.join(outside, 'missing.json');
        fs.symlinkSync(destination, path.join(home, '.cursor', 'mcp.json'));

        const outcome = registerWithoutXdg(home);

        assert.ok(warnedFor(outcome, 'Cursor'), `the skip is reported: ${outcome.warned.join(' | ')}`);
        assert.ok(!fs.existsSync(destination), 'the missing file is not created');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a relative config link is followed from the folder it really sits in', () => {
      const { base, home, outside } = makeLayout();
      try {
        fs.symlinkSync(outside, path.join(home, '.cursor'), 'dir');
        fs.symlinkSync(path.join('..', 'escaped.json'), path.join(outside, 'mcp.json'));

        const outcome = registerWithoutXdg(home);

        assert.ok(warnedFor(outcome, 'Cursor'), `the skip is reported: ${outcome.warned.join(' | ')}`);
        assert.ok(!fs.existsSync(path.join(base, 'escaped.json')), 'nothing is created where the link really leads');
        assert.ok(!fs.existsSync(path.join(home, 'escaped.json')));
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a config linked from a dotfiles folder under the home is registered through the link', () => {
      const { base, home } = makeLayout();
      try {
        const dotfile = path.join(home, 'dotfiles', 'cursor', 'mcp.json');
        fs.mkdirSync(path.dirname(dotfile), { recursive: true });
        fs.writeFileSync(dotfile, '{}\n');
        fs.mkdirSync(path.join(home, '.cursor'));
        const link = path.join(home, '.cursor', 'mcp.json');
        fs.symlinkSync(path.join('..', 'dotfiles', 'cursor', 'mcp.json'), link);

        const outcome = registerWithoutXdg(home);

        assert.ok(outcome.registered.includes('Cursor'), `registered through the link: ${outcome.warned.join(' | ')}`);
        assert.ok(JSON.parse(fs.readFileSync(dotfile, 'utf8')).mcpServers['egc-guardian'], 'the dotfile holds the servers');
        assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself stays in place');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a config folder linked from a dotfiles folder under the home is registered through the link', () => {
      const { base, home } = makeLayout();
      try {
        fs.mkdirSync(path.join(home, 'dotfiles', 'zed'), { recursive: true });
        fs.mkdirSync(path.join(home, '.config'));
        fs.symlinkSync(path.join('..', 'dotfiles', 'zed'), path.join(home, '.config', 'zed'), 'dir');

        const outcome = registerWithoutXdg(home);

        assert.ok(outcome.registered.includes('Zed'), `registered through the linked folder: ${outcome.warned.join(' | ')}`);
        const settings = JSON.parse(fs.readFileSync(path.join(home, 'dotfiles', 'zed', 'settings.json'), 'utf8'));
        assert.ok(settings.context_servers['egc-guardian'], 'the dotfiles folder holds the servers');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a config link to a missing file under the home creates that file', () => {
      const { base, home } = makeLayout();
      try {
        fs.mkdirSync(path.join(home, 'dotfiles'));
        fs.mkdirSync(path.join(home, '.cursor'));
        fs.symlinkSync(path.join('..', 'dotfiles', 'cursor-mcp.json'), path.join(home, '.cursor', 'mcp.json'));

        const outcome = registerWithoutXdg(home);

        assert.ok(outcome.registered.includes('Cursor'), `registered through the link: ${outcome.warned.join(' | ')}`);
        const created = JSON.parse(fs.readFileSync(path.join(home, 'dotfiles', 'cursor-mcp.json'), 'utf8'));
        assert.ok(created.mcpServers['egc-memory'], 'the file the link names holds the servers');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('a home folder reached through a link still registers', () => {
      const { base, outside } = makeLayout();
      try {
        fs.mkdirSync(path.join(outside, '.cursor'));
        const linkedHome = path.join(base, 'linked-home');
        fs.symlinkSync(outside, linkedHome, 'dir');

        const outcome = registerWithoutXdg(linkedHome);

        assert.ok(outcome.registered.includes('Cursor'), `registered under the linked home: ${outcome.warned.join(' | ')}`);
        assert.ok(fs.existsSync(path.join(outside, '.cursor', 'mcp.json')));
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('OpenCode: an XDG config folder outside the home still registers', () => {
      const { base, home, outside } = makeLayout();
      const savedXdg = process.env.XDG_CONFIG_HOME;
      try {
        fs.mkdirSync(path.join(outside, 'opencode'));
        process.env.XDG_CONFIG_HOME = outside;
        const registered = [];
        registerIsolated(home, { onRegister: (target) => registered.push(target.name) });

        assert.ok(registered.includes('OpenCode'));
        const config = JSON.parse(fs.readFileSync(path.join(outside, 'opencode', 'opencode.json'), 'utf8'));
        assert.ok(config.mcp['egc-guardian']);
      } finally {
        if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('OpenCode: a legacy config.json that is a link is left alone', () => {
      const { base, home, outside } = makeLayout();
      try {
        const dir = path.join(home, '.config', 'opencode');
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, 'opencode.json'), '{}\n');
        const legacy = path.join(outside, 'legacy.json');
        const legacyContent = JSON.stringify({ mcpServers: { 'egc-guardian': { command: 'node' } } }) + '\n';
        fs.writeFileSync(legacy, legacyContent);
        fs.symlinkSync(legacy, path.join(dir, 'config.json'));

        registerOpenCodeMcp(path.join(dir, 'opencode.json'), bins);

        assert.strictEqual(fs.readFileSync(legacy, 'utf8'), legacyContent);
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('OpenCode: a lone legacy config.json linked from under the home is registered through the link', () => {
      const { base, home } = makeLayout();
      try {
        const dotfile = path.join(home, 'dotfiles', 'opencode-config.json');
        fs.mkdirSync(path.dirname(dotfile));
        fs.writeFileSync(dotfile, '{}\n');
        const dir = path.join(home, '.config', 'opencode');
        fs.mkdirSync(dir, { recursive: true });
        const link = path.join(dir, 'config.json');
        fs.symlinkSync(path.join('..', '..', 'dotfiles', 'opencode-config.json'), link);

        const outcome = registerWithoutXdg(home);

        assert.ok(outcome.registered.includes('OpenCode'), `registered through the link: ${outcome.warned.join(' | ')}`);
        assert.ok(JSON.parse(fs.readFileSync(dotfile, 'utf8')).mcp['egc-guardian'], 'the dotfile holds the servers');
        assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself stays in place');
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    const runRegisterCli = (projectDir, homeDir) => {
      const env = { ...process.env, HOME: homeDir, USERPROFILE: homeDir, PATH: homeDir };
      delete env.XDG_CONFIG_HOME;
      return spawnSync(process.execPath, [path.join(__dirname, '..', '..', 'scripts', 'lib', 'mcp-register-cli.js'), bins.guardianBin, bins.memoryBin], {
        cwd: projectDir,
        env,
        encoding: 'utf8',
        timeout: CLI_TIMEOUT_MS,
      });
    };

    (tally(test('installer CLI: a project .mcp.json whose link leads outside the project is left untouched', () => {
      const { base, home, outside } = makeLayout();
      try {
        const project = path.join(base, 'project');
        fs.mkdirSync(project);
        const destination = path.join(outside, 'other.json');
        fs.writeFileSync(destination, '{"keep":true}\n');
        fs.symlinkSync(destination, path.join(project, '.mcp.json'));

        const result = runRegisterCli(project, home);

        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.strictEqual(fs.readFileSync(destination, 'utf8'), '{"keep":true}\n');
        assert.ok(result.stdout.includes('skipped project .mcp.json'), result.stdout);
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));

    (tally(test('installer CLI: a project .mcp.json linked inside the project is registered', () => {
      const { base, home } = makeLayout();
      try {
        const project = path.join(base, 'project');
        const inner = path.join(project, 'config', 'mcp.json');
        fs.mkdirSync(path.dirname(inner), { recursive: true });
        fs.writeFileSync(inner, '{}\n');
        fs.symlinkSync(path.join('config', 'mcp.json'), path.join(project, '.mcp.json'));

        const result = runRegisterCli(project, home);

        assert.ifError(result.error);
        assert.strictEqual(result.status, 0, result.stderr);
        assert.ok(result.stdout.includes('registered in Claude Code (project .mcp.json)'), result.stdout);
        assert.ok(JSON.parse(fs.readFileSync(inner, 'utf8')).mcpServers['egc-guardian']);
      } finally {
        fs.rmSync(base, { recursive: true, force: true });
      }
    })));
  }

  // ── configs are replaced in one step ───────────────────────────────
  // A config is written to a temporary file beside it and renamed over it,
  // so a write cut short leaves the previous file whole.

  const interruptWrites = (fn) => {
    const realWriteFileSync = fs.writeFileSync;
    fs.writeFileSync = (target, data, ...rest) => {
      realWriteFileSync(target, String(data).slice(0, 5), ...rest);
      throw new Error('simulated interruption');
    };
    try {
      return fn();
    } finally {
      fs.writeFileSync = realWriteFileSync;
    }
  };

  (tally(test('a JSON write that fails part way leaves the previous config whole and nothing beside it', () => {
    const tmp = makeTempDir();
    try {
      const configPath = path.join(tmp, 'mcp.json');
      const previous = JSON.stringify({ mcpServers: { mine: { command: 'node', args: ['mine.js'] } } }, null, 2) + '\n';
      fs.writeFileSync(configPath, previous);

      assert.throws(() => interruptWrites(() => registerJson(configPath, bins)), /simulated interruption/);

      assert.strictEqual(fs.readFileSync(configPath, 'utf8'), previous);
      assert.deepStrictEqual(fs.readdirSync(tmp), ['mcp.json']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  })));

  (tally(test('a TOML write that fails part way leaves the previous config whole and nothing beside it', () => {
    const tmp = makeTempDir();
    try {
      const configPath = path.join(tmp, 'config.toml');
      const previous = 'model = "gpt-5"\n';
      fs.writeFileSync(configPath, previous);

      assert.throws(() => interruptWrites(() => registerToml(configPath, bins)), /simulated interruption/);

      assert.strictEqual(fs.readFileSync(configPath, 'utf8'), previous);
      assert.deepStrictEqual(fs.readdirSync(tmp), ['config.toml']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  })));

  (tally(test('a config that cannot be renamed over, like one mounted on its own, is written in place', () => {
    const tmp = makeTempDir();
    const realRenameSync = fs.renameSync;
    try {
      const configPath = path.join(tmp, 'mcp.json');
      fs.writeFileSync(configPath, '{}\n');
      fs.renameSync = () => {
        throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
      };

      assert.strictEqual(registerJson(configPath, bins), true);

      fs.renameSync = realRenameSync;
      assert.ok(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers['egc-guardian']);
      assert.deepStrictEqual(fs.readdirSync(tmp), ['mcp.json']);
    } finally {
      fs.renameSync = realRenameSync;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  })));

  if (process.platform !== 'win32') {
    (tally(test('a config is replaced, so a hard link to it elsewhere keeps the previous content', () => {
      const tmp = makeTempDir();
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.writeFileSync(configPath, '{}\n');
        fs.mkdirSync(path.join(tmp, 'elsewhere'));
        const other = path.join(tmp, 'elsewhere', 'kept.json');
        fs.linkSync(configPath, other);

        assert.strictEqual(registerJson(configPath, bins), true);

        assert.strictEqual(fs.readFileSync(other, 'utf8'), '{}\n');
        assert.ok(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers['egc-guardian']);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    // Folder and file permissions do not bind root, so these two only mean
    // something for a regular user.
    if (process.getuid?.() !== 0) {
      (tally(test('a config in a folder that refuses new files is updated in place', () => {
        const tmp = makeTempDir();
        const folder = path.join(tmp, 'locked');
        try {
          fs.mkdirSync(folder);
          const configPath = path.join(folder, 'mcp.json');
          fs.writeFileSync(configPath, '{}\n');
          fs.chmodSync(folder, 0o555);

          assert.strictEqual(registerJson(configPath, bins), true);

          assert.ok(JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers['egc-guardian']);
          assert.deepStrictEqual(fs.readdirSync(folder), ['mcp.json']);
        } finally {
          fs.chmodSync(folder, 0o755);
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      })));

      (tally(test('a config its owner made read-only is left as it is', () => {
        const tmp = makeTempDir();
        const configPath = path.join(tmp, 'mcp.json');
        try {
          fs.writeFileSync(configPath, '{}\n');
          fs.chmodSync(configPath, 0o444);

          assert.throws(() => registerJson(configPath, bins), /EACCES/);

          assert.strictEqual(fs.readFileSync(configPath, 'utf8'), '{}\n');
          assert.deepStrictEqual(fs.readdirSync(tmp), ['mcp.json']);
        } finally {
          fs.chmodSync(configPath, 0o644);
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      })));
    }

    const refuseRenames = () => {
      throw Object.assign(new Error('EBUSY: resource busy or locked, rename'), { code: 'EBUSY' });
    };

    (tally(test('a new config written in place is readable by its owner only', () => {
      const tmp = makeTempDir();
      const realRenameSync = fs.renameSync;
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.renameSync = refuseRenames;

        registerJson(configPath, bins);

        fs.renameSync = realRenameSync;
        assert.strictEqual(fs.statSync(configPath).mode & 0o777, 0o600);
      } finally {
        fs.renameSync = realRenameSync;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('a config written in place reaches the disk too', () => {
      const tmp = makeTempDir();
      const realRenameSync = fs.renameSync;
      const realFsyncSync = fs.fsyncSync;
      const synced = [];
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.writeFileSync(configPath, '{}\n');
        const inode = fs.statSync(configPath).ino;
        fs.renameSync = refuseRenames;
        fs.fsyncSync = (fd) => { synced.push(fs.fstatSync(fd).ino); return realFsyncSync(fd); };

        registerJson(configPath, bins);

        assert.ok(synced.includes(inode), 'the config itself was synced after the write in place');
      } finally {
        fs.renameSync = realRenameSync;
        fs.fsyncSync = realFsyncSync;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('an existing config keeps its permission bits', () => {
      const tmp = makeTempDir();
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.writeFileSync(configPath, '{}\n');
        fs.chmodSync(configPath, 0o640);

        registerJson(configPath, bins);

        assert.strictEqual(fs.statSync(configPath).mode & 0o777, 0o640);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('a new config is readable by its owner only', () => {
      const tmp = makeTempDir();
      try {
        const configPath = path.join(tmp, 'settings', 'mcp.json');

        registerJson(configPath, bins);

        assert.strictEqual(fs.statSync(configPath).mode & 0o777, 0o600);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('a config linked from a dotfiles folder is replaced where the link leads, the link kept', () => {
      const tmp = makeTempDir();
      try {
        const dotfiles = path.join(tmp, 'dotfiles');
        fs.mkdirSync(dotfiles);
        const dotfile = path.join(dotfiles, 'mcp.json');
        fs.writeFileSync(dotfile, '{}\n');
        const link = path.join(tmp, 'mcp.json');
        fs.symlinkSync(path.join('dotfiles', 'mcp.json'), link);

        registerJson(link, bins);

        assert.ok(fs.lstatSync(link).isSymbolicLink(), 'the link itself stays in place');
        assert.ok(JSON.parse(fs.readFileSync(dotfile, 'utf8')).mcpServers['egc-guardian']);
        assert.deepStrictEqual(fs.readdirSync(dotfiles), ['mcp.json']);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('the new content reaches the disk before it replaces the config, and the folder after', () => {
      const tmp = makeTempDir();
      const realFsyncSync = fs.fsyncSync;
      const realRenameSync = fs.renameSync;
      const steps = [];
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.writeFileSync(configPath, '{}\n');
        fs.fsyncSync = (fd) => {
          steps.push(fs.fstatSync(fd).isDirectory() ? 'fsync folder' : 'fsync file');
          return realFsyncSync(fd);
        };
        fs.renameSync = (from, to) => { steps.push('rename'); return realRenameSync(from, to); };

        registerJson(configPath, bins);

        assert.deepStrictEqual(steps, ['fsync file', 'rename', 'fsync folder']);
      } finally {
        fs.fsyncSync = realFsyncSync;
        fs.renameSync = realRenameSync;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('run as a regular user, the owner of a config is left alone', () => {
      const tmp = makeTempDir();
      const realGetuid = process.getuid;
      const realFchownSync = fs.fchownSync;
      const owners = [];
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.writeFileSync(configPath, '{}\n');
        process.getuid = () => 1000;
        fs.fchownSync = (fd, uid, gid) => { owners.push([uid, gid]); };

        registerJson(configPath, bins);

        assert.deepStrictEqual(owners, []);
      } finally {
        process.getuid = realGetuid;
        fs.fchownSync = realFchownSync;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));

    (tally(test('run as root, a config keeps the owner it had', () => {
      const tmp = makeTempDir();
      const realGetuid = process.getuid;
      const realFchownSync = fs.fchownSync;
      const owners = [];
      try {
        const configPath = path.join(tmp, 'mcp.json');
        fs.writeFileSync(configPath, '{}\n');
        const before = fs.statSync(configPath);
        process.getuid = () => 0;
        fs.fchownSync = (fd, uid, gid) => { owners.push([uid, gid]); };

        registerJson(configPath, bins);

        assert.deepStrictEqual(owners, [[before.uid, before.gid]]);
      } finally {
        process.getuid = realGetuid;
        fs.fchownSync = realFchownSync;
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    })));
  }

  // ── Crush MCP Registration ───────────────────────────────────────

  (tally(test('resolveCrushConfigPath honors default, XDG_CONFIG_HOME, and CRUSH_GLOBAL_CONFIG', () => {
    const tmpHome = makeTempDir();
    const origCrush = process.env.CRUSH_GLOBAL_CONFIG;
    const origXdg = process.env.XDG_CONFIG_HOME;
    const origLocalApp = process.env.LOCALAPPDATA;

    try {
      delete process.env.CRUSH_GLOBAL_CONFIG;
      delete process.env.XDG_CONFIG_HOME;
      delete process.env.LOCALAPPDATA;
      assert.strictEqual(resolveCrushConfigPath(tmpHome), path.join(tmpHome, '.config', 'crush', 'crush.json'));

      // %LOCALAPPDATA%\crush is Crush's data config only; the global
      // crush.json stays under ~/.config/crush on Windows too.
      process.env.LOCALAPPDATA = path.join(tmpHome, 'custom-localappdata');
      assert.strictEqual(resolveCrushConfigPath(tmpHome), path.join(tmpHome, '.config', 'crush', 'crush.json'));
      delete process.env.LOCALAPPDATA;

      process.env.XDG_CONFIG_HOME = path.join(tmpHome, 'custom-xdg');
      assert.strictEqual(resolveCrushConfigPath(tmpHome), path.join(tmpHome, 'custom-xdg', 'crush', 'crush.json'));

      // Crush joins crush.json onto the override whatever its name.
      process.env.CRUSH_GLOBAL_CONFIG = path.join(tmpHome, 'custom-crush.json');
      assert.strictEqual(resolveCrushConfigPath(tmpHome), path.join(tmpHome, 'custom-crush.json', 'crush.json'));

      process.env.CRUSH_GLOBAL_CONFIG = path.join(tmpHome, 'custom-dir');
      assert.strictEqual(resolveCrushConfigPath(tmpHome), path.join(tmpHome, 'custom-dir', 'crush.json'));
    } finally {
      if (origCrush !== undefined) process.env.CRUSH_GLOBAL_CONFIG = origCrush; else delete process.env.CRUSH_GLOBAL_CONFIG;
      if (origXdg !== undefined) process.env.XDG_CONFIG_HOME = origXdg; else delete process.env.XDG_CONFIG_HOME;
      if (origLocalApp !== undefined) process.env.LOCALAPPDATA = origLocalApp; else delete process.env.LOCALAPPDATA;
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  })));

    (tally(test('Crush: registers egc-guardian and egc-memory into crush.json under mcp key', () => {
      const tmpHome = makeTempDir();
      const crushConfig = path.join(tmpHome, 'crush.json');
      fs.writeFileSync(crushConfig, JSON.stringify({ other: 'setting' }, null, 2));

      const registered = registerCrushMcp(crushConfig, bins);
      assert.strictEqual(registered, true);

      const parsed = JSON.parse(fs.readFileSync(crushConfig, 'utf8'));
      assert.strictEqual(parsed.other, 'setting');
      assert.deepStrictEqual(parsed.mcp['egc-guardian'], {
        type: 'stdio',
        command: 'node',
        args: [bins.guardianBin],
      });
      assert.deepStrictEqual(parsed.mcp['egc-memory'], {
        type: 'stdio',
        command: 'node',
        args: [bins.memoryBin],
      });

      // Idempotency: second run returns false
      const secondRun = registerCrushMcp(crushConfig, bins);
      assert.strictEqual(secondRun, false);

      fs.rmSync(tmpHome, { recursive: true, force: true });
    })));

    (tally(test('Crush: preserves existing mcp servers and does not overwrite', () => {
      const tmpHome = makeTempDir();
      const crushConfig = path.join(tmpHome, 'crush.json');
      fs.writeFileSync(crushConfig, JSON.stringify({
        mcp: {
          custom: { type: 'stdio', command: 'custom-mcp' },
          'egc-guardian': { type: 'stdio', command: 'existing', args: ['existing-arg'] },
        },
      }, null, 2));

      const registered = registerCrushMcp(crushConfig, bins);
      assert.strictEqual(registered, true);

      const parsed = JSON.parse(fs.readFileSync(crushConfig, 'utf8'));
      assert.deepStrictEqual(parsed.mcp.custom, { type: 'stdio', command: 'custom-mcp' });
      assert.deepStrictEqual(parsed.mcp['egc-guardian'], {
        type: 'stdio',
        command: 'existing',
        args: ['existing-arg'],
      });
      assert.deepStrictEqual(parsed.mcp['egc-memory'], {
        type: 'stdio',
        command: 'node',
        args: [bins.memoryBin],
      });

      fs.rmSync(tmpHome, { recursive: true, force: true });
    })));

    (tally(test('Crush: throws on invalid JSON or invalid mcp object', () => {
      const tmpHome = makeTempDir();
      const invalidJson = path.join(tmpHome, 'invalid.json');
      fs.writeFileSync(invalidJson, 'not-json');
      assert.throws(() => registerCrushMcp(invalidJson, bins), /is not valid JSON/);

      const invalidMcp = path.join(tmpHome, 'invalid-mcp.json');
      fs.writeFileSync(invalidMcp, JSON.stringify({ mcp: 'not-an-object' }));
      assert.throws(() => registerCrushMcp(invalidMcp, bins), /invalid mcp object/);

      fs.rmSync(tmpHome, { recursive: true, force: true });
    })));

    (tally(test('@iarna/toml is a runtime dependency, not a devDependency (D31 C29)', () => {
      // scripts/codex/merge-mcp-config.js, merge-codex-config.js and
      // scripts/lib/mcp-register.js all require it at runtime (Codex TOML
      // config merging), so `npm ci --omit=dev` must still install it.
      const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package.json'), 'utf-8'));
      assert.ok(pkg.dependencies['@iarna/toml'], 'must be listed in "dependencies"');
      assert.ok(!pkg.devDependencies['@iarna/toml'], 'must not also be listed in "devDependencies"');
    })));

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

// The temporary homes decide every config path: an inherited
// XDG_CONFIG_HOME or CRUSH_GLOBAL_CONFIG would point the registration at the
// real crush.json of the machine running the suite. Cases about those
// variables set them on their own.
runWithoutConfigHomeVariables(runTests);
