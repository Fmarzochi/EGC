/**
 * Tests for install.sh wrapper delegation
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { CLI_TIMEOUT_MS, FULL_INSTALL_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'install.sh');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function writeExecutable(filePath, content) {
  fs.writeFileSync(filePath, content, { mode: 0o755 });
}

function runIsolatedInstaller(rootDir, npmRoot, linkLog, homeDir, options = {}) {
  const scriptPath = path.join(rootDir, 'scripts', 'install.sh');
  const binDir = path.join(homeDir, 'bin');

  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.copyFileSync(SCRIPT, scriptPath);
  fs.chmodSync(scriptPath, 0o755);

  for (const server of ['egc-guardian', 'egc-memory']) {
    const buildDir = path.join(rootDir, 'mcp', 'servers', server, 'build');
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(path.join(buildDir, 'index.js'), '');
  }

  fs.mkdirSync(binDir, { recursive: true });
  writeExecutable(path.join(binDir, 'node'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "v20.18.0"; fi
exit 0
`);
  writeExecutable(path.join(binDir, 'npm'), `#!/bin/sh
if [ "$1" = "--version" ]; then echo "10.8.2"; exit 0; fi
if [ "$1" = "root" ] && [ "$2" = "-g" ]; then printf '%s\\n' "$FAKE_NPM_ROOT"; exit 0; fi
if [ "$1" = "link" ]; then printf 'link\\n' >> "$FAKE_NPM_LINK_LOG"; exit 0; fi
exit 0
`);
  writeExecutable(path.join(binDir, 'npx'), '#!/bin/sh\nexit 0\n');
  for (const [name, content] of Object.entries(options.extraBins || {})) {
    writeExecutable(path.join(binDir, name), content);
  }

  const result = spawnSync('bash', [scriptPath, ...(options.args || ['--no-prompt-library'])], {
    cwd: homeDir,
    env: {
      ...process.env,
      HOME: homeDir,
      CI: '1',
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
      FAKE_NPM_ROOT: npmRoot,
      FAKE_NPM_LINK_LOG: linkLog,
      ...(options.extraEnv || {}),
    },
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: CLI_TIMEOUT_MS,
  });

  return { code: result.status, stdout: result.stdout || '', stderr: result.stderr || '' };
}

function run(args = [], options = {}) {
  const env = {
    ...process.env,
    HOME: options.homeDir || process.env.HOME,
  };

  try {
    const stdout = execFileSync('bash', [SCRIPT, ...args], {
      cwd: options.cwd,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: CLI_TIMEOUT_MS,
    });

    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return {
      code: error.status || 1,
      stdout: error.stdout || '',
      stderr: error.stderr || '',
    };
  }
}

function test(name, fn) {
  try {
    fn();
    console.log(`  \u2713 ${name}`);
    return true;
  } catch (error) {
    console.log(`  \u2717 ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

function runTests() {
  console.log('\n=== Testing install.sh ===\n');

  let passed = 0;
  let failed = 0;

  if (process.platform === 'win32') {
    console.log('  - skipped on Windows; install.ps1 covers the native wrapper path');
    console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
    process.exit(0);
  }

  if (test('delegates to the Node installer and preserves dry-run output', () => {
    const homeDir = createTempDir('install-sh-home-');
    const projectDir = createTempDir('install-sh-project-');

    try {
      const result = run(['--target', 'cursor', '--dry-run', 'typescript'], {
        cwd: projectDir,
        homeDir,
      });

      assert.strictEqual(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes('Dry-run install plan'));
      assert.ok(!fs.existsSync(path.join(projectDir, '.cursor', 'hooks.json')));
    } finally {
      cleanup(homeDir);
      cleanup(projectDir);
    }
  })) passed++; else failed++;

  if (test('exposes the corrected Gemini target help text', () => {
    const result = run(['--help']);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.ok(
      result.stdout.includes('egc       (default) - Install EGC into ~/.gemini/'),
      'help text should describe the Gemini target as a full ~/.gemini install surface'
    );
  })) passed++; else failed++;

  if (test('install stays a pinned npm ci with shipped lockfiles (regression #643 + Scorecard #322)', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    const repoRoot = path.join(__dirname, '..', '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));

    // A clean `npm install -g @egchq/egc` + `egc install` unpacks a tarball where
    // npm has stripped the root package-lock.json (its deps are already resolved by
    // the global install). The sub-package lockfiles travel via package.json
    // "files", so install_deps runs a pinned `npm ci` wherever a lockfile is
    // present and never falls back to an unpinned `npm install` (which tripped
    // Scorecard pinned dependencies and Sonar S6505).
    assert.ok(
      /install_deps\s*\(\)\s*\{/.test(script),
      'install.sh must define an install_deps helper'
    );
    assert.ok(/npm ci/.test(script), 'install_deps must install with npm ci');
    assert.ok(
      !/^\s*npm install\b/m.test(script),
      'install.sh must not run npm install (unpinned): use npm ci so supply-chain pinning checks pass'
    );

    // The published package ships build/ but not src/, so the TypeScript build
    // must be guarded by a src/ presence check.
    assert.ok(
      /if\s+\[\[\s+-d\s+src\s+\]\]/.test(script),
      'npm run build must be guarded by an "if [[ -d src ]]" check'
    );

    // The sub-package lockfiles must be published so `npm ci` finds them post-install.
    for (const f of [
      'mcp/servers/egc-guardian/package-lock.json',
      'mcp/servers/egc-memory/package-lock.json'
    ]) {
      assert.ok(pkg.files.includes(f), `package.json "files" must publish ${f}`);
    }
  })) passed++; else failed++;

  if (test('install_deps survives a read-only package directory and never fails silently (#1218 layout)', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    // `sudo npm install -g @egchq/egc` then `egc install` as the user leaves
    // the MCP server directories root-owned: npm ci cannot write there, and
    // with --silent its EACCES killed the whole install with a bare exit 243.
    const helper = /install_deps\(\)\s*\{[\s\S]*?\n\}/.exec(script);
    assert.ok(helper, 'install.sh must define install_deps');
    assert.ok(/\[\[\s+-w\s+\.\s+\]\]/.test(helper[0]), 'install_deps must branch on the directory being writable');
    assert.ok(helper[0].includes('check-mcp-deps.js'), 'a read-only directory must be checked against the package root');
    assert.ok(/^\s{4}npm ci --silent$/m.test(helper[0]), 'the npm ci line stays exactly as on main (lifecycle scripts fetch sqlite3, and the line must not enter the new-code scope)');
    assert.ok(/trap 'echo "Error: npm ci failed in/.test(helper[0]), 'an npm ci failure must name the directory through an ERR trap instead of being swallowed');
    assert.ok(/if \[\[ -w "\$ROOT_DIR" \]\]; then\s*\ncat > "\$ROOT_DIR\/\.mcp\.egc\.json"/.test(script), 'the .mcp.egc.json convenience copy must be guarded by a writability check');
  })) passed++; else failed++;

  if (test('a read-only server directory whose dependencies live one level up installs cleanly', () => {
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      console.log('    - skipped: root ignores directory permissions');
      return;
    }
    const script = fs.readFileSync(SCRIPT, 'utf8');
    const helper = /install_deps\(\)\s*\{[\s\S]*?\n\}/.exec(script)[0];
    const repoRoot = path.join(__dirname, '..', '..');
    const sandbox = fs.mkdtempSync(path.join(repoRoot, '.tmp-install-deps-'));
    try {
      // The dependency lives in the sandbox's own node_modules, one level
      // above the server directory, exactly where the package root keeps it.
      fs.mkdirSync(path.join(sandbox, 'node_modules', 'egc-test-fixture-dep'), { recursive: true });
      fs.writeFileSync(path.join(sandbox, 'node_modules', 'egc-test-fixture-dep', 'package.json'), JSON.stringify({ name: 'egc-test-fixture-dep', version: '1.0.0' }));
      const satisfied = path.join(sandbox, 'satisfied');
      fs.mkdirSync(satisfied);
      fs.writeFileSync(path.join(satisfied, 'package.json'), JSON.stringify({ name: 'satisfied', dependencies: { 'egc-test-fixture-dep': '^1.0.0' } }));
      fs.writeFileSync(path.join(satisfied, 'package-lock.json'), '{}');
      const unsatisfied = path.join(sandbox, 'unsatisfied');
      fs.mkdirSync(unsatisfied);
      fs.writeFileSync(path.join(unsatisfied, 'package.json'), JSON.stringify({ name: 'unsatisfied', dependencies: { 'egc-test-package-that-does-not-exist': '^1.0.0' } }));
      fs.writeFileSync(path.join(unsatisfied, 'package-lock.json'), '{}');
      fs.chmodSync(satisfied, 0o555);
      fs.chmodSync(unsatisfied, 0o555);

      // Paths travel as arguments and environment, never inside the script text.
      const runHelper = (dir) => {
        const res = require('child_process').spawnSync('bash', ['-c', `set -e\n${helper}\ncd "$1"\ninstall_deps`, 'install_deps', dir], {
          encoding: 'utf8',
          env: { ...process.env, ROOT_DIR: repoRoot },
          timeout: CLI_TIMEOUT_MS,
        });
        return { code: res.status, stdout: res.stdout, stderr: res.stderr };
      };
      const ok = runHelper(satisfied);
      assert.strictEqual(ok.code, 0, ok.stderr);
      assert.ok(ok.stdout.includes('dependencies provided by the package root'), ok.stdout);
      const bad = runHelper(unsatisfied);
      assert.strictEqual(bad.code, 1);
      assert.ok(bad.stderr.includes('is not writable and its dependencies are not available'), bad.stderr);
    } finally {
      for (const d of ['satisfied', 'unsatisfied']) {
        try { fs.chmodSync(path.join(sandbox, d), 0o755); } catch { /* absent */ }
      }
      fs.rmSync(sandbox, { recursive: true, force: true });
    }
  })) passed++; else failed++;

  if (test('the server build installs its devDependencies and produces the build under NODE_ENV=production (#1686)', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    const helper = /install_deps\(\)\s*\{[\s\S]*?\n\}/.exec(script)[0];
    const buildBlocks = script.match(/ {2}if \[\[ -d src \]\]; then\n {4}npm_config_include=dev install_deps\n {4}npm run build\n {2}else\n {4}install_deps\n {2}fi\n/g) || [];
    assert.strictEqual(buildBlocks.length, 2, 'egc-guardian and egc-memory both build with their devDependencies and install plainly when there is nothing to build');
    assert.ok(/^\s{4}npm ci --silent$/m.test(helper), 'install_deps keeps its npm ci, lifecycle scripts included, so the sqlite3 install of egc-memory is unchanged');

    const repoRoot = path.join(__dirname, '..', '..');
    const serverRoot = path.join(repoRoot, 'mcp', 'servers', 'egc-guardian');
    const sandbox = createTempDir('egc-install-node-env-production-');
    try {
      const tracked = execFileSync('git', ['ls-files'], { cwd: serverRoot, encoding: 'utf8' }).split('\n').filter(Boolean);
      for (const file of tracked) {
        fs.mkdirSync(path.dirname(path.join(sandbox, file)), { recursive: true });
        fs.copyFileSync(path.join(serverRoot, file), path.join(sandbox, file));
      }
      const startedAt = Date.now();
      const res = spawnSync('bash', ['-c', `set -e\n${helper}\ncd "$1"\n${buildBlocks[0]}`, 'install-build', sandbox], {
        encoding: 'utf8',
        env: { ...process.env, ROOT_DIR: repoRoot, NODE_ENV: 'production' },
        timeout: FULL_INSTALL_TIMEOUT_MS,
      });
      const elapsedMs = Date.now() - startedAt;
      assert.strictEqual(
        res.status,
        0,
        `install-build exited with ${res.status} (signal ${res.signal}) after ${elapsedMs} ms, budget ${FULL_INSTALL_TIMEOUT_MS} ms${process.env.EGC_TEST_POOL ? ' (pooled run)' : ''}\n${res.stdout}\n${res.stderr}`
      );
      assert.ok(fs.existsSync(path.join(sandbox, 'build', 'index.js')), 'the built server exists');
    } finally {
      cleanup(sandbox);
    }
  })) passed++; else failed++;

  if (test('gates on Node 20 and never fakes a config skip', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');

    // The bash Node gate must match package.json "engines" (>=20) and
    // scripts/preinstall.js, not the old >=18 floor that let 18/19 reach the
    // better-sqlite3 and TypeScript build steps.
    assert.ok(
      /"\$NODE_MAJOR"\s*-lt\s+20/.test(script),
      'install.sh must reject Node < 20 to match package.json engines and preinstall.js'
    );
    assert.ok(
      !/"\$NODE_MAJOR"\s*-lt\s+18/.test(script),
      'install.sh must not still gate on the old Node 18 floor'
    );

    // A pre-existing config that is not valid JSON must be skipped with an
    // honest note, never reported as a successful registration. install.sh
    // delegates that to the registration CLI now, so the behavior is
    // exercised there for real: a broken Cursor config in a throwaway HOME
    // must produce a skip note and come back byte-for-byte unchanged.
    const home = createTempDir('egc-install-badjson-');
    // Hermetic on purpose: an empty PATH means no PATH-gated target can
    // fire, so this never touches a real claude/cursor/kiro/codex on the
    // machine running the suite and the output does not vary by host. The
    // only target that opens is the Cursor config seeded below, which is
    // exactly the one under test. process.execPath runs the CLI directly,
    // so node itself does not need to be on PATH.
    const emptyBin = createTempDir('egc-install-nopath-');
    try {
      const cursorConfig = path.join(home, '.cursor', 'mcp.json');
      const broken = '{ "mcpServers": { oops';
      fs.mkdirSync(path.dirname(cursorConfig), { recursive: true });
      fs.writeFileSync(cursorConfig, broken);

      const out = execFileSync(
        process.execPath,
        [path.join(__dirname, '..', '..', 'scripts', 'lib', 'mcp-register-cli.js'), '/tmp/guardian.js', '/tmp/memory.js'],
        { env: { ...process.env, HOME: home, USERPROFILE: home, PATH: emptyBin }, encoding: 'utf8', cwd: home }
      );

      assert.ok(
        /note: skipped Cursor[\s\S]*is not valid JSON/.test(out),
        `an unparseable config must be reported as skipped, got:\n${out}`
      );
      assert.ok(
        !/registered in Cursor/.test(out),
        `an unparseable config must never be reported as registered, got:\n${out}`
      );
      assert.strictEqual(fs.readFileSync(cursorConfig, 'utf8'), broken, 'the broken file must be left untouched');
    } finally {
      cleanup(home);
      cleanup(emptyBin);
    }
  })) passed++; else failed++;

  if (test('MCP config paths are Windows-native under Git Bash, not the POSIX mount form', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');

    // Under Git Bash/MSYS on Windows, $ROOT_DIR is a POSIX mount path
    // (/c/Users/x/EGC) that bash understands but a native Windows MCP
    // client's own node.exe (Claude Desktop, Cursor, etc. run outside Git
    // Bash) cannot resolve. Any path written into an MCP config JSON must
    // use the Windows-native form (`pwd -W`, MSYS's coreutils extension),
    // detected via `uname -s` so Linux/macOS keep using $ROOT_DIR unchanged.
    assert.ok(
      /MINGW\*\|MSYS\*/.test(script),
      'install.sh must detect Git Bash/MSYS via uname -s'
    );
    assert.ok(
      /pwd -W/.test(script),
      'install.sh must compute the Windows-native root via pwd -W on Git Bash'
    );
    assert.ok(
      script.includes('GUARDIAN_BIN="$MCP_ROOT_DIR'),
      'GUARDIAN_BIN must use the Windows-native root, not the POSIX $ROOT_DIR'
    );
    assert.ok(
      script.includes('MEMORY_BIN="$MCP_ROOT_DIR'),
      'MEMORY_BIN must use the Windows-native root, not the POSIX $ROOT_DIR'
    );
    assert.ok(
      script.includes('"$MCP_ROOT_DIR/mcp/servers/egc-guardian/build/index.js"]') &&
      script.includes('"$MCP_ROOT_DIR/mcp/servers/egc-memory/build/index.js"]'),
      '.mcp.egc.json must write the Windows-native root, not the POSIX $ROOT_DIR'
    );
  })) passed++; else failed++;

  if (test('installs the Token Crusher binary shim as a best-effort, non-fatal step', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');

    assert.ok(
      /node "\$ROOT_DIR\/scripts\/crusher-shim\.js" install/.test(script),
      'install.sh must invoke crusher-shim.js install so future downloads get the shim automatically'
    );
    assert.ok(
      /crusher-shim\.js" install \|\|/.test(script),
      'the crusher-shim install call must be wired with a || fallback so a failure never aborts the install'
    );
    // The order of the tail of the install: the registration creates the
    // folders of the tools that were never run and the cognitive bootstrap
    // finds the tools by those folders, and the final doctor comes after the
    // registration and the shim, so its report describes the finished install.
    const registration = script.indexOf('scripts/lib/mcp-register-cli.js');
    const bootstrap = script.indexOf('scripts/bootstrap-cognitive.js');
    const shim = script.indexOf('crusher-shim.js" install');
    const doctor = script.indexOf('node scripts/egc.js doctor');
    assert.ok(
      registration > 0 && bootstrap > registration,
      'install.sh must bootstrap the cognitive protocol after the MCP registration'
    );
    assert.ok(
      shim > 0 && doctor > registration && doctor > shim,
      'install.sh must run the final doctor after the registration and the shim'
    );
  })) passed++; else failed++;

  if (test('ensures telemetry consent upfront before builds (#1730)', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');

    assert.ok(
      /node "\$ROOT_DIR\/scripts\/lib\/telemetry\.js"[\s\S]*?echo "\s+installing root dependencies\.\.\."/.test(script),
      'install.sh must invoke telemetry.js upfront before root dependency installation'
    );
  })) passed++; else failed++;

  if (test('custom-prefix npm install never links into the active npm prefix (#1464)', () => {
    const sandbox = createTempDir('egc-custom-prefix-');
    const homeDir = path.join(sandbox, 'home');
    const npmRoot = path.join(sandbox, 'active-prefix', 'lib', 'node_modules');
    const installedRoot = path.join(sandbox, 'install-prefix', 'lib', 'node_modules', '@egchq', 'egc');
    const sourceRoot = path.join(sandbox, 'source-tree');
    const checkoutRoot = path.join(sandbox, 'checkout-prefix', 'node_modules', '@egchq', 'egc');
    const linkLog = path.join(sandbox, 'npm-link.log');

    fs.mkdirSync(homeDir, { recursive: true });

    try {
      const installed = runIsolatedInstaller(installedRoot, npmRoot, linkLog, homeDir);
      assert.strictEqual(installed.code, 0, installed.stderr);
      assert.ok(
        installed.stdout.includes('egc command already provided by this npm install'),
        installed.stdout
      );
      assert.ok(
        !fs.existsSync(linkLog),
        'an npm-installed package must not call npm link when the active prefix differs'
      );

      const source = runIsolatedInstaller(sourceRoot, npmRoot, linkLog, homeDir);
      assert.strictEqual(source.code, 0, source.stderr);
      assert.ok(
        source.stdout.includes('linking the egc command to this checkout'),
        source.stdout
      );
      assert.strictEqual(
        fs.readFileSync(linkLog, 'utf8'),
        'link\n',
        'a source tree outside node_modules must keep the existing npm link behavior'
      );

      fs.mkdirSync(checkoutRoot, { recursive: true });
      fs.writeFileSync(path.join(checkoutRoot, '.git'), 'gitdir: /tmp/egc-worktree-meta\n');
      const checkout = runIsolatedInstaller(checkoutRoot, npmRoot, linkLog, homeDir);
      assert.strictEqual(checkout.code, 0, checkout.stderr);
      assert.strictEqual(
        fs.readFileSync(linkLog, 'utf8'),
        'link\nlink\n',
        'a git checkout must still link even when its path looks like an npm package'
      );
    } finally {
      cleanup(sandbox);
    }
  })) passed++; else failed++;

  if (test('npm-link guard follows package layout instead of the active npm prefix', () => {
    const script = fs.readFileSync(SCRIPT, 'utf8');
    assert.ok(
      script.includes('"$ROOT_DIR" == */node_modules/@egchq/egc'),
      'install.sh must recognize the published package by its npm layout'
    );
    assert.ok(
      !script.includes('GLOBAL_PKG_DIR="$(npm root -g'),
      'the guard must not compare against whichever npm prefix happens to be active now'
    );
    assert.ok(script.includes('! -e "$ROOT_DIR/.git"'), 'a checkout (.git file or directory) must take precedence over an npm-looking path');
    assert.ok(/npm link --silent/.test(script), 'source trees must still be able to link the egc command');
  })) passed++; else failed++;

  if (test('a bare invocation (no install-relevant args) refuses to run as root', () => {
    const sandbox = createTempDir('egc-install-sh-root-bare-');
    try {
      const binDir = path.join(sandbox, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      writeExecutable(path.join(binDir, 'id'), '#!/bin/sh\n[ "$1" = "-u" ] && echo 0 || echo root\n');
      const result = spawnSync('bash', [SCRIPT], {
        env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}` },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: CLI_TIMEOUT_MS,
      });
      assert.strictEqual(result.status, 1);
      assert.ok(result.stderr.includes('refusing to install as root'), result.stderr);
      // The refusal must land before install_deps (npm ci) ever runs: no
      // "installing root dependencies" line should reach stdout.
      assert.ok(!result.stdout.includes('installing root dependencies'), result.stdout);
    } finally {
      cleanup(sandbox);
    }
  })) passed++; else failed++;

  if (test('--dry-run as root is not refused even with no other install-relevant args', () => {
    const sandbox = createTempDir('egc-install-sh-root-dryrun-');
    try {
      const binDir = path.join(sandbox, 'bin');
      fs.mkdirSync(binDir, { recursive: true });
      writeExecutable(path.join(binDir, 'id'), '#!/bin/sh\n[ "$1" = "-u" ] && echo 0 || echo root\n');
      writeExecutable(path.join(binDir, 'node'), '#!/bin/sh\n[ "$1" = "--version" ] && echo v20.18.0 || true\nexit 0\n');
      writeExecutable(path.join(binDir, 'npm'), '#!/bin/sh\n[ "$1" = "--version" ] && echo 10.8.2 || true\nexit 0\n');
      writeExecutable(path.join(binDir, 'npx'), '#!/bin/sh\nexit 0\n');
      const result = spawnSync('bash', [SCRIPT, '--dry-run'], {
        env: { ...process.env, PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`, CI: '1' },
        encoding: 'utf8',
        stdio: ['pipe', 'pipe', 'pipe'],
        timeout: CLI_TIMEOUT_MS,
      });
      assert.ok(!result.stderr.includes('refusing to install as root'), result.stderr);
    } finally {
      cleanup(sandbox);
    }
  })) passed++; else failed++;

  if (test('EGC_ALLOW_ROOT=1 opts a bare root invocation back in past the refusal', () => {
    // Not --dry-run: this really walks the isolated installer past the
    // root guard, so it must run the same way runIsolatedInstaller's other
    // callers do (a copied script, a sandboxed ROOT_DIR, stubbed-out
    // node/npm/npx) rather than against this repository's real checkout,
    // and the exit code must be asserted rather than only the absence of
    // the refusal message (cubic review, confidence 9: this test used to
    // run npm ci/npm link for real against the live repo and never checked
    // whether the install it triggered actually succeeded).
    const sandbox = createTempDir('egc-install-sh-root-allow-');
    try {
      const rootDir = path.join(sandbox, 'root');
      const homeDir = path.join(sandbox, 'home');
      fs.mkdirSync(rootDir, { recursive: true });
      fs.mkdirSync(homeDir, { recursive: true });
      const npmRoot = path.join(sandbox, 'npm-root');
      const linkLog = path.join(sandbox, 'link.log');
      const result = runIsolatedInstaller(rootDir, npmRoot, linkLog, homeDir, {
        extraBins: { id: '#!/bin/sh\n[ "$1" = "-u" ] && echo 0 || echo root\n' },
        extraEnv: { EGC_ALLOW_ROOT: '1' },
      });
      assert.strictEqual(result.code, 0, result.stderr);
      assert.ok(!result.stderr.includes('refusing to install as root'), result.stderr);
    } finally {
      cleanup(sandbox);
    }
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
