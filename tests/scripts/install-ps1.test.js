/**
 * Tests for install.ps1 wrapper delegation
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const { CLI_TIMEOUT_MS, FULL_INSTALL_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'install.ps1');
const BASH_SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'install.sh');
const PACKAGE_JSON = path.join(__dirname, '..', '..', 'package.json');

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(dirPath) {
  fs.rmSync(dirPath, { recursive: true, force: true });
}

function resolvePowerShellCommand() {
  const candidates = process.platform === 'win32'
    ? ['powershell.exe', 'pwsh.exe', 'pwsh']
    : ['pwsh'];

  for (const candidate of candidates) {
    const result = spawnSync(candidate, ['-NoLogo', '-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: CLI_TIMEOUT_MS,
    });

    if (!result.error && result.status === 0) {
      return candidate;
    }
  }

  return null;
}

function describeFailure(error, elapsedMs) {
  const timedOut = error.code === 'ETIMEDOUT';
  const signal = error.signal ?? null;
  return { 
    code: error.status ?? null, 
    stdout: error.stdout || '', 
    stderr: error.stderr || '', 
    timedOut, 
    signal, 
    elapsedMs 
  };
}

function run(powerShellCommand, args = [], options = {}) {
  const env = {
    ...process.env,
    HOME: options.homeDir || process.env.HOME,
    USERPROFILE: options.homeDir || process.env.USERPROFILE,
  };

  const startTime = Date.now();
  try {
    const stdout = execFileSync(powerShellCommand, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, ...args], {
      cwd: options.cwd,
      env,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      // Full-install budget from the shared fixture: a PowerShell dry-run
      // spawns the whole Node planning pipeline, and 30s starved slow
      // Windows runners (the tag-run failure of v1.1.19: pwsh killed by
      // timeout, exit 1 with empty stderr).
      timeout: FULL_INSTALL_TIMEOUT_MS,
    });

    return { code: 0, stdout, stderr: '' };
  } catch (error) {
    return describeFailure(error, Date.now() - startTime);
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

// Drops whole-line comments and <# ... #> blocks, so a name that survives
// is code, not prose about code.
function stripPowerShellComments(source) {
  return source
    .replace(/<#[\s\S]*?#>/g, '')
    .split('\n')
    .filter(line => !/^\s*#/.test(line))
    .join('\n');
}

// Splits a script into its top-level code and one body per function, at any
// depth: a function ends at the first brace written at the indent of its own
// definition, which is how install.ps1 closes every block. Register-McpJson
// sat four spaces deep inside a top-level block, so a column-0 reading would
// have missed it.
function splitPowerShellFunctions(source) {
  const bodies = new Map();
  const topLevel = [];
  const open = [];
  for (const line of stripPowerShellComments(source).split('\n')) {
    const definition = line.match(/^(\s*)function\s+([A-Za-z][A-Za-z0-9-]*)\s*\{/);
    const innermost = open.at(-1);
    if (definition) {
      open.push({ name: definition[2], indent: definition[1] });
      bodies.set(definition[2], []);
    } else if (innermost && line.trimEnd() === `${innermost.indent}}`) {
      open.pop();
    } else {
      (innermost ? bodies.get(innermost.name) : topLevel).push(line);
    }
  }
  return { topLevel: topLevel.join('\n'), bodies };
}

// Walks the call graph from the script's top-level code: a function is live
// when that code names it, directly or through another live function. A
// mention inside a comment, or inside a function nothing reaches, keeps
// nothing alive. Register-McpJson and the Resolve-PhysicalDirectory chain
// stayed in install.ps1 that way after their callers moved to
// scripts/lib/mcp-register.js (#1658).
function findUnreachableFunctions(source) {
  const { topLevel, bodies } = splitPowerShellFunctions(source);
  const mentions = (code, name) => new RegExp(`(^|[^A-Za-z0-9-])${name}([^A-Za-z0-9-]|$)`, 'm').test(code);
  const live = new Set([...bodies.keys()].filter(name => mentions(topLevel, name)));
  const queue = [...live];
  while (queue.length > 0) {
    const code = bodies.get(queue.shift()).join('\n');
    for (const name of bodies.keys()) {
      if (!live.has(name) && mentions(code, name)) {
        live.add(name);
        queue.push(name);
      }
    }
  }
  return [...bodies.keys()].filter(name => !live.has(name));
}

// One helper the top-level code runs, one helper only an unreachable
// function names, one function named only in comments, and one defined
// inside a block that nothing calls: the guard has to report the last
// three and nothing else.
const UNREACHABLE_SAMPLE = [
  'function Used-Helper {',
  '  Write-Host "used"',
  '}',
  'function Orphan-Helper {',
  '  Write-Host "only Orphan-Caller names me"',
  '}',
  'function Orphan-Caller {',
  '  Orphan-Helper',
  '}',
  '<# Orphan-Caller is named in this block comment #>',
  '# and Orphan-Caller again in this line comment',
  'if ($true) {',
  '  function Nested-Orphan {',
  '    Write-Host "defined inside a live block, never called"',
  '  }',
  '  Used-Helper',
  '}',
].join('\n');

function assertEveryFunctionIsReachable(scriptSource) {
  const { bodies } = splitPowerShellFunctions(scriptSource);
  assert.ok(bodies.size > 0, 'could not read any function definition out of install.ps1');
  const unreachable = findUnreachableFunctions(scriptSource);
  assert.deepStrictEqual(unreachable, [], `install.ps1 defines functions its live code never reaches: ${unreachable.join(', ')}`);
}

// install.ps1 used to carry its own merge into the person's MCP config, with
// a ConvertFrom-Json catch that warned and returned; that function went with
// #1658, so the script must not parse anyone's JSON config any more, and the
// guard it used to police lives in the Node writer every entry point shares
// (parseJsonObject in scripts/lib/mcp-register-json-writers.js, covered by
// tests/lib/mcp-register.test.js).
function assertInvalidJsonIsLeftUntouched(scriptSource) {
  assert.ok(
    !scriptSource.includes('ConvertFrom-Json'),
    'install.ps1 must not parse an existing JSON config of its own; the shared CLI does that'
  );
  const writerSource = fs.readFileSync(path.join(__dirname, '..', '..', 'scripts', 'lib', 'mcp-register-json-writers.js'), 'utf8');
  assert.ok(
    writerSource.includes('is not valid JSON - left untouched'),
    'the shared writer must refuse an unparsable existing config and leave it untouched'
  );
}

let passed = 0;
let failed = 0;

function tally(ok) {
  if (ok) passed++;
  else failed++;
}

function runTests() {
  console.log('\n=== Testing install.ps1 ===\n');

  const powerShellCommand = resolvePowerShellCommand();

  if (test('publishes egc-install through the Node installer runtime for cross-platform npm usage', () => {
    const packageJson = JSON.parse(fs.readFileSync(PACKAGE_JSON, 'utf8'));
    assert.strictEqual(packageJson.bin['egc-install'], 'scripts/install-apply.js');
  })) passed++; else failed++;

  const scriptSource = fs.readFileSync(SCRIPT, 'utf8');
  const bashSource = fs.readFileSync(BASH_SCRIPT, 'utf8');

  // Parity checks, not fixed numbers: install.ps1 has drifted from install.sh
  // before (stuck on a Node >= 18 floor and a bare npm install with no
  // lockfile/src guards after install.sh got those fixes). Reading install.sh's
  // actual current value here means the next drift fails CI on its own,
  // instead of silently shipping until someone happens to compare the two
  // files by hand again.
  if (test('Node version floor matches install.sh, not a stale hardcoded value', () => {
    const bashFloor = bashSource.match(/NODE_MAJOR"\s*-lt\s*(\d+)/);
    assert.ok(bashFloor, 'could not read the Node floor out of install.sh');
    const ps1Floor = scriptSource.match(/nodeVersion\s*-lt\s*(\d+)/);
    assert.ok(ps1Floor, 'could not read the Node floor out of install.ps1');
    assert.strictEqual(ps1Floor[1], bashFloor[1], 'install.ps1 Node floor must match install.sh');
  })) passed++; else failed++;

  // A function the script defines and never calls is dead weight that
  // drifts on its own: Register-McpJson stayed behind after its callers
  // moved to scripts/lib/mcp-register.js (#1658). The definition line is
  // excluded from the count, so a name has to appear somewhere else in the
  // script to count as called.
  tally(test('the dead-function guard ignores comments and functions only unreachable code names', () => {
    assert.deepStrictEqual(findUnreachableFunctions(UNREACHABLE_SAMPLE), ['Orphan-Helper', 'Orphan-Caller', 'Nested-Orphan']);
  }));

  tally(test('every function install.ps1 defines is reachable from the script\'s live code (#1658)', () => assertEveryFunctionIsReachable(scriptSource)));

  if (test('prompt-library counts match install.sh and the README catalog numbers', () => {
    const countsOf = (source, label) => {
      const m = source.match(/Install prompt library\? \((\d+) agents, (\d+) skills, (\d+) commands\)/);
      assert.ok(m, `could not read the prompt-library counts out of ${label}`);
      return m.slice(1, 4);
    };
    const ps1Counts = countsOf(scriptSource, 'install.ps1');
    const bashCounts = countsOf(bashSource, 'install.sh');
    assert.deepStrictEqual(ps1Counts, bashCounts, 'install.ps1 counts must match install.sh');
    const readme = fs.readFileSync(path.join(__dirname, '..', '..', 'README.md'), 'utf8');
    const readmeCounts = readme.match(/(\d+) agents, (\d+) skills, and (\d+) commands/);
    assert.ok(readmeCounts, 'could not read the catalog counts out of README.md');
    assert.deepStrictEqual(ps1Counts, readmeCounts.slice(1, 4), 'installer counts must match the README; they sat at 62/228/74 while the README shipped 61/230/77');
  })) passed++; else failed++;

  if (test('prompt-library gate treats redirected stdin as non-interactive and survives a null Read-Host', () => {
    // Through `egc install`, stdin reaches this script as a pipe:
    // [Environment]::UserInteractive stays true there, Read-Host returns
    // $null immediately, and `$null -eq ''` is false in PowerShell, so the
    // ecosystem block used to vanish without a word (Windows report in
    // #1217 left install-state at the previous version).
    const gateLine = scriptSource.match(/\$isInteractive\s*=.*/);
    assert.ok(gateLine, 'could not find the interactivity gate in install.ps1');
    assert.ok(gateLine[0].includes('[Console]::IsInputRedirected'), 'the gate must test IsInputRedirected; UserInteractive alone cannot see a piped stdin');
    assert.ok(!scriptSource.includes('[string]::IsNullOrEmpty($ans)'), 'a null or empty Read-Host answer is the default, no; it must never count as yes');
    assert.ok(scriptSource.includes("$installLibrary = ($ans -eq 'Y' -or $ans -eq 'y')"), 'only an explicit y installs the prompt library');
    assert.ok(scriptSource.includes('skipping the prompt-library step'), 'install.ps1 must announce the skip instead of vanishing silently');
    assert.ok(bashSource.includes('skipping the prompt-library step'), 'install.sh must announce the skip too');
  })) passed++; else failed++;

  if (test('prompt library is opt-in in both installers: default no, --prompt-library and --no-prompt-library honoured', () => {
    for (const [label, source] of [['install.ps1', scriptSource], ['install.sh', bashSource]]) {
      assert.ok(source.includes('Install prompt library? (61 agents, 232 skills, 77 commands) [y/N]'), `${label} must ask with no as the default`);
      assert.ok(!source.includes('[Y/n]'), `${label} must not default to yes anywhere`);
      assert.ok(source.includes('--prompt-library'), `${label} must accept --prompt-library`);
      assert.ok(source.includes('--no-prompt-library'), `${label} must accept --no-prompt-library`);
      assert.ok(source.includes("Run 'egc install --prompt-library' to add it"), `${label} must point the headless skip at the flag`);
    }
    assert.ok(bashSource.includes('_install_ans="${_install_ans:-n}"'), 'install.sh must read an empty answer as no');
    assert.ok(bashSource.includes('PROMPT_LIBRARY=yes ;;'), 'install.sh must turn the flag into a yes without asking');
    assert.ok(bashSource.includes('-t 0 && -z "${CI:-}"'), 'install.sh must not prompt when CI is set, even with a terminal on stdin');
    for (const [label, source] of [['install.ps1', scriptSource], ['install.sh', bashSource]]) {
      assert.ok(source.includes('--prompt-library and --no-prompt-library cannot be combined'), `${label} must refuse the two flags together instead of letting order decide`);
    }
    assert.ok(scriptSource.includes('$installExitCode -ne 0'), 'install.ps1 must stop when the delegated install fails, the way install.sh does under set -e');
  })) passed++; else failed++;

  if (test('probes the native sqlite3 binary EGC actually depends on, as a note rather than a warning', () => {
    assert.ok(!scriptSource.includes('better-sqlite3 native module unavailable'), 'install.ps1 must not warn about better-sqlite3, which EGC no longer uses');
    assert.ok(!/require\('better-sqlite3'\)/.test(scriptSource), 'install.ps1 must not probe better-sqlite3');
    assert.ok(scriptSource.includes('check-native-sqlite.js'), 'install.ps1 must probe sqlite3 through scripts/check-native-sqlite.js');
    assert.ok(bashSource.includes('check-native-sqlite.js'), 'install.sh must run the same probe');
    for (const source of [scriptSource, bashSource]) {
      assert.ok(source.includes('native sqlite3 unavailable on this machine; EGC uses its portable engine'), 'both installers print the same portable-engine note');
    }
  })) passed++; else failed++;

  if (test('installs dependencies via a lockfile-aware helper matching install.sh exactly (no npm install fallback), with devDependencies for the server build even under NODE_ENV=production (#1686)', () => {
    assert.ok(scriptSource.includes('function Install-Deps'), 'should define the lockfile-aware helper');
    assert.ok(scriptSource.includes('Test-Path "package-lock.json"'));
    assert.ok(scriptSource.includes('npm ci --silent'));
    // install.sh's install_deps has no else branch: a global install has
    // already resolved deps, so the no-lockfile case does nothing at all.
    // A "npm install --silent" fallback here would be a real behavioral
    // drift from install.sh, not a harmless equivalent.
    const bareInstallCalls = scriptSource.match(/npm install --silent/g) || [];
    assert.strictEqual(bareInstallCalls.length, 0, 'install.ps1 must not have any npm install fallback; install.sh has none either');
    const helperCalls = scriptSource.match(/^\s*Install-Deps\s*$/gm) || [];
    assert.strictEqual(helperCalls.length, 4, 'the root, the published-package branch of each server, and Install-BuildDeps each call Install-Deps');
    const buildHelper = /function Install-BuildDeps \{[\s\S]*?\n\}/.exec(scriptSource);
    assert.ok(buildHelper, 'should define Install-BuildDeps');
    assert.ok(/\$env:npm_config_include = 'dev'/.test(buildHelper[0]), 'the build step asks npm for devDependencies, which NODE_ENV=production would omit');
    assert.ok(/finally \{\s*\n\s*\$env:npm_config_include = \$previous/.test(buildHelper[0]), 'and restores the setting afterwards');
    const buildBranches = scriptSource.match(/if \(Test-Path "src"\) \{\s*\n\s*Install-BuildDeps\s*\n\s*npm run build\s*\n\s*\} else \{\s*\n\s*Install-Deps\s*\n\s*\}/g) || [];
    assert.strictEqual(buildBranches.length, 2, 'egc-guardian and egc-memory both build with their devDependencies and install plainly when there is nothing to build');
  })) passed++; else failed++;

  if (test('handles a read-only package directory the way install.sh does (dependency check, loud npm ci failure, guarded convenience copy)', () => {
    assert.ok(scriptSource.includes('function Test-DirectoryWritable'), 'install.ps1 must probe directory writability');
    assert.ok(scriptSource.includes('check-mcp-deps.js'), 'a read-only directory must be checked against the package root');
    assert.ok(bashSource.includes('check-mcp-deps.js'), 'install.sh must run the same check');
    assert.ok(/npm ci --silent\s*\n\s*if \(\$LASTEXITCODE -ne 0\)/.test(scriptSource), 'an npm ci failure must be reported, not swallowed');
    assert.ok(scriptSource.includes('dependencies provided by the package root'), 'the read-only note must match install.sh');
    assert.ok(bashSource.includes('dependencies provided by the package root'));
    assert.ok(/if \(Test-DirectoryWritable \$RootDir\) \{\s*\n\s*\$mcpConfig \| Set-Content/.test(scriptSource), 'the .mcp.egc.json copy must be guarded by a writability check');
    assert.ok(scriptSource.includes('skipping the .mcp.egc.json convenience copy'));
    assert.ok(bashSource.includes('skipping the .mcp.egc.json convenience copy'));
  })) passed++; else failed++;

  if (test('an existing MCP config that fails to parse as JSON is left untouched by the one writer that merges into it', () => assertInvalidJsonIsLeftUntouched(scriptSource))) passed++; else failed++;

  if (test('delegates MCP registration to the shared CLI instead of keeping its own copy of the list', () => {
    // Both installers and `egc init` now read one list, so Continue.dev and
    // Zed cannot silently go unregistered on the shell path again, and the
    // Codex TOML escaping this test used to police lives with the writer
    // itself (registerToml/tomlEscape in scripts/lib/mcp-register.js,
    // covered by tests/lib/mcp-register.test.js).
    assert.ok(
      scriptSource.includes('scripts/lib/mcp-register-cli.js'),
      'install.ps1 must register MCP servers through the shared CLI'
    );
    assert.ok(
      !scriptSource.includes('[[mcp_servers]]'),
      'install.ps1 must not carry its own TOML writer any more'
    );
    assert.ok(
      !bashSource.includes('[[mcp_servers]]'),
      'install.sh must not carry its own TOML writer any more'
    );
    // The registration creates the folders of the tools that were never
    // run, and the cognitive bootstrap finds the tools by those folders, so
    // the bootstrap comes after it, as in install.sh.
    const registration = scriptSource.indexOf('scripts/lib/mcp-register-cli.js');
    const bootstrap = scriptSource.indexOf('bootstrap-cognitive.js');
    assert.ok(
      registration > 0 && bootstrap > registration,
      'install.ps1 must bootstrap the cognitive protocol after the MCP registration'
    );
  })) passed++; else failed++;

  if (test('only builds egc-guardian/egc-memory when src/ is present (published tarball has none)', () => {
    const buildGuards = scriptSource.match(/if \(Test-Path "src"\)/g) || [];
    assert.strictEqual(buildGuards.length, 2, 'both guardian and memory builds should be guarded');
    const bashGuards = bashSource.match(/if \[\[ -d src \]\]/g) || [];
    assert.strictEqual(buildGuards.length, bashGuards.length, 'install.ps1 and install.sh should guard the same number of builds');
  })) passed++; else failed++;

  if (test('installs the Token Crusher binary shim as a best-effort, non-fatal step', () => {
    assert.ok(
      scriptSource.includes('$CrusherShim = Join-Path (Join-Path $RootDir "scripts") "crusher-shim.js"'),
      'install.ps1 must invoke crusher-shim.js install so future downloads get the shim automatically'
    );
    assert.ok(
      /try\s*\{\s*node \$CrusherShim install/.test(scriptSource),
      'the crusher-shim install call must be wrapped so a failure never aborts the install'
    );
  })) passed++; else failed++;

  if (test('npm-link guard follows package layout in both installers (#1218, #1464)', () => {
    assert.ok(
      bashSource.includes('"$ROOT_DIR" == */node_modules/@egchq/egc'),
      'install.sh must classify the npm package from its node_modules path'
    );
    assert.ok(
      scriptSource.includes('-not (Test-Path (Join-Path $RootDir ".git"))') &&
      scriptSource.includes('(Split-Path -Leaf $RootDir) -eq "egc"') &&
      scriptSource.includes('(Split-Path -Leaf $ScopeDir) -eq "@egchq"') &&
      scriptSource.includes('(Split-Path -Leaf $NodeModulesDir) -eq "node_modules"'),
      'install.ps1 must classify the same @egchq/egc package layout while preserving checkouts'
    );
    assert.ok(
      !bashSource.includes('GLOBAL_PKG_DIR="$(npm root -g'),
      'install.sh must not use the active global prefix to identify the running package'
    );
    assert.ok(
      !scriptSource.includes('$GlobalNpmRoot = (& npm root -g'),
      'install.ps1 must not use the active global prefix to identify the running package'
    );
    for (const [label, source] of [['install.ps1', scriptSource], ['install.sh', bashSource]]) {
      assert.ok(
        source.includes('already provided by this npm install'),
        `${label} must announce why npm link was skipped`
      );
      assert.ok(/npm link --silent/.test(source), `${label} must still link source trees`);
    }
  })) passed++; else failed++;

  if (test('correctly classifies timeouts, signals, and exit codes in describeFailure', () => {
    const timeoutResult = describeFailure({ code: 'ETIMEDOUT', signal: 'SIGTERM', status: null }, 100);
    assert.strictEqual(timeoutResult.timedOut, true);
    assert.strictEqual(timeoutResult.signal, 'SIGTERM');

    const signalResult = describeFailure({ signal: 'SIGKILL', status: null }, 100);
    assert.strictEqual(signalResult.timedOut, false);
    assert.strictEqual(signalResult.signal, 'SIGKILL');
    assert.strictEqual(signalResult.code, null);

    const codeResult = describeFailure({ status: 2 }, 100);
    assert.strictEqual(codeResult.code, 2);
    assert.strictEqual(codeResult.timedOut, false);
    assert.strictEqual(codeResult.signal, null);
  })) passed++; else failed++;  

  if (!powerShellCommand) {
    console.log('  - skipped delegation test; PowerShell is not available in PATH');
  } else if (test('delegates to the Node installer and preserves dry-run output', () => {
    const homeDir = createTempDir('install-ps1-home-');
    const projectDir = createTempDir('install-ps1-project-');

    try {
      const delegate = () => run(powerShellCommand, ['--target', 'cursor', '--dry-run', 'typescript'], {
        cwd: projectDir,
        homeDir,
      });

      let result = delegate()

      if (result.timedOut || result.signal) {
        const cause = result.timedOut 
          ? `hit the ${FULL_INSTALL_TIMEOUT_MS} ms budget` 
          : `received signal ${result.signal}`;
        console.log(`  - retrying the delegation: the first attempt ${cause} after ${result.elapsedMs} ms`);
        result = delegate();
      }

      assert.ok(!result.timedOut, `the PowerShell dry run exceeded FULL_INSTALL_TIMEOUT_MS on the retry as well: ${result.elapsedMs} ms of ${FULL_INSTALL_TIMEOUT_MS} ms`);
      assert.ok(!result.signal, `the PowerShell dry run was terminated by signal ${result.signal} on the retry after ${result.elapsedMs} ms`);
      assert.strictEqual(result.code, 0, result.stderr);
      assert.ok(result.stdout.includes('Dry-run install plan'));
      assert.ok(!fs.existsSync(path.join(projectDir, '.cursor', 'hooks.json')));
    } finally {
      cleanup(homeDir);
      cleanup(projectDir);
    }
  })) passed++; else failed++;

  if (!powerShellCommand) {
    console.log('  - skipped help text test; PowerShell is not available in PATH');
  } else if (test('exposes the corrected Gemini target help text', () => {
    const result = run(powerShellCommand, ['--help']);
    assert.strictEqual(result.code, 0, result.stderr);
    assert.ok(
      result.stdout.includes('egc       (default) - Install EGC into ~/.gemini/'),
      'help text should describe the Gemini target as a full ~/.gemini install surface'
    );
  })) passed++; else failed++;

  console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
  process.exit(failed > 0 ? 1 : 0);
}

runTests();
