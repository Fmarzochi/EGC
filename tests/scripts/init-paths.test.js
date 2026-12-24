'use strict';

/**
 * Tests for the paths of scripts/init.js the sandboxed runs never take: the
 * help, a Node too old, a package whose MCP builds are missing, a cognitive
 * bootstrap that fails, every status the state store script can report, a
 * doctor whose result cannot be read, a doctor that finds errors and the
 * repair that follows, and the three closing lines. EGC_INIT_ROOT points
 * init at a scratch package whose scripts are small stand-ins driven by
 * environment variables; the home is a scratch directory with no tool in
 * it, so the registration and the filter steps skip.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { CLI_TIMEOUT_MS } = require('../fixtures/subprocess-timeouts');

const ROOT = path.join(__dirname, '..', '..');
const INIT = path.join(ROOT, 'scripts', 'init.js');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-init-paths-'));
const HOME = path.join(TMP, 'home');
const PROJECT = path.join(TMP, 'project');
const FAKE_ROOT = path.join(TMP, 'package');
// The only folder on the PATH of the runs: it holds node alone, so no tool
// of this machine is found through its binary (the folder of node is where
// npm puts the global commands too).
const BIN = path.join(TMP, 'bin');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(BIN, { recursive: true });
if (process.platform === 'win32') {
  fs.writeFileSync(path.join(BIN, 'node.cmd'), `@"${process.execPath}" %*\r\n`);
} else {
  // A runner that denies links gets a copy of the executable instead.
  try {
    fs.symlinkSync(process.execPath, path.join(BIN, 'node'));
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
    fs.copyFileSync(process.execPath, path.join(BIN, 'node'));
    fs.chmodSync(path.join(BIN, 'node'), 0o700);
  }
}
fs.mkdirSync(PROJECT, { recursive: true });

let passed = 0;
let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    passed++;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    failed++;
  }
}

// The stand-in scripts of the scratch package. Each reads one variable and
// prints what the real script would print in that case.
const STAND_INS = {
  'bootstrap-cognitive.js': `
    const mode = process.env.FAKE_BOOTSTRAP || 'quiet';
    if (mode === 'fail') { console.log('[cognitive] claude: could not write'); console.error('permission denied on the instruction file'); process.exit(2); }
  `,
  'bootstrap-state-db.js': `
    const mode = process.env.FAKE_STATEDB || 'ok';
    if (mode === 'ok') console.error('[bootstrap-state-db] OK /scratch/state.db (3 migrations)');
    else if (mode === 'warning') console.error('[bootstrap-state-db] WARNING: state store could not be initialized.');
    else if (mode === 'failed') console.error('[bootstrap-state-db] FAILED: the disk is full');
    else if (mode === 'crash') { console.error('something unexpected'); process.exit(1); }
  `,
  'doctor.js': `
    const fs = require('node:fs');
    const path = require('node:path');
    const mode = process.env.FAKE_DOCTOR || 'ok';
    const counter = path.join(__dirname, 'doctor-calls');
    const calls = fs.existsSync(counter) ? Number(fs.readFileSync(counter, 'utf8')) + 1 : 1;
    fs.writeFileSync(counter, String(calls));
    const ok = { results: [{ adapter: { id: 'claude-home', target: 'claude' }, status: 'ok', issues: [] }] };
    const broken = { results: [{ adapter: { id: 'claude-home', target: 'claude' }, status: 'error', issues: [{ code: 'missing-managed-files', message: 'two managed files are missing' }] }] };
    const warned = { results: [{ adapter: { id: 'claude-home', target: 'claude' }, status: 'warning', issues: [{ code: 'repo-version-mismatch', message: 'Recorded repo version 1.1.24 differs from current repo version 1.1.25' }] }] };
    if (mode === 'garbage') { console.log('not a report'); process.exit(0); }
    if (mode === 'warning') { console.log(JSON.stringify(warned)); process.exit(0); }
    if (mode === 'error-then-ok') { console.log(JSON.stringify(calls === 1 ? broken : ok)); process.exit(calls === 1 ? 1 : 0); }
    if (mode === 'error-stays') { console.log(JSON.stringify(broken)); process.exit(1); }
    if (mode === 'error-then-garbage') { if (calls === 1) { console.log(JSON.stringify(broken)); process.exit(1); } console.log('gone'); process.exit(0); }
    console.log(JSON.stringify(ok));
  `,
  'repair.js': `
    const mode = process.env.FAKE_REPAIR || 'ok';
    if (mode === 'garbage') { console.error('repair blew up'); process.exit(1); }
    if (mode === 'failed') { console.log(JSON.stringify({ results: [{ adapter: { id: 'claude-home' }, status: 'error', repairedPaths: [], unrepairable: ['a file'] }] })); process.exit(0); }
    console.log(JSON.stringify({ results: [{ adapter: { id: 'claude-home' }, status: 'repaired', repairedPaths: ['one', 'two'] }] }));
  `,
  'check-state-leak.js': 'process.exit(0);',
};

function makePackage({ builds = true } = {}) {
  fs.rmSync(FAKE_ROOT, { recursive: true, force: true });
  fs.mkdirSync(path.join(FAKE_ROOT, 'scripts'), { recursive: true });
  for (const [name, body] of Object.entries(STAND_INS)) {
    fs.writeFileSync(path.join(FAKE_ROOT, 'scripts', name), `'use strict';\n${body}\n`);
  }
  if (builds) {
    for (const server of ['egc-guardian', 'egc-memory']) {
      const build = path.join(FAKE_ROOT, 'mcp', 'servers', server, 'build');
      fs.mkdirSync(build, { recursive: true });
      fs.writeFileSync(path.join(build, 'index.js'), '// stand-in build\n');
    }
  }
}

// init run against the scratch package, with a scratch home and no TTY; the
// count of doctor calls starts from zero for every run.
function init(args, env = {}, nodeArgs = []) {
  fs.rmSync(path.join(FAKE_ROOT, 'scripts', 'doctor-calls'), { force: true });
  // The runners of GitHub export XDG_CONFIG_HOME, which would send the
  // registration of some tools outside the scratch home; it is pinned inside
  // it. The PATH is the folder with node alone: the registration sees
  // exactly the folders the test puts in the scratch home.
  const child = { ...process.env, HOME, USERPROFILE: HOME, XDG_CONFIG_HOME: path.join(HOME, '.config'), CI: '1', EGC_INIT_ROOT: FAKE_ROOT, ...env };
  for (const key of Object.keys(child)) if (/^path$/i.test(key)) delete child[key];
  child.PATH = BIN;
  delete child.EGC_DIR;
  const result = spawnSync(process.execPath, [...nodeArgs, INIT, ...args], { cwd: PROJECT, env: child, encoding: 'utf8', timeout: CLI_TIMEOUT_MS });
  if (result.error) throw result.error;
  return { code: result.status, out: result.stdout, err: result.stderr };
}

console.log('\n=== Testing the paths of egc init ===\n');

try {
  makePackage();

  test('--help and -h print the usage and exit 0 before any check', () => {
    for (const flag of ['--help', '-h']) {
      const { code, out } = init([flag]);
      assert.strictEqual(code, 0, out);
      assert.match(out, /egc init: first-run bootstrap/);
      assert.match(out, /--mcp-only {4}Register MCP servers only; skip protocol injection/);
      assert.ok(!out.includes('Installation complete'), 'the help is all it prints');
    }
  });

  test('a Node older than 20 is refused with the download link, and Node 18 is told it reached its end', () => {
    const preload = path.join(TMP, 'old-node.js');
    fs.writeFileSync(preload, "Object.defineProperty(process.versions, 'node', { value: process.env.FAKE_NODE, configurable: true, writable: true });\n");
    const eighteen = init(['--yes'], { FAKE_NODE: '18.20.0' }, ['-r', preload]);
    assert.strictEqual(eighteen.code, 1);
    assert.match(eighteen.err, /Error: Node.js 20 or later is required \(found: v\d+/);
    assert.match(eighteen.err, /Node 18 reached end-of-life in March 2025/);
    assert.match(eighteen.err, /Update Node.js: https:\/\/nodejs.org\/en\/download/);
    const sixteen = init(['--yes'], { FAKE_NODE: '16.0.0' }, ['-r', preload]);
    assert.strictEqual(sixteen.code, 1);
    assert.ok(!sixteen.err.includes('end-of-life'), 'the end-of-life note is for Node 18 only');
  });

  test('a package whose MCP builds are missing stops with the two servers named, and a dry run says it would build them', () => {
    makePackage({ builds: false });
    const { code, err } = init(['--yes']);
    assert.strictEqual(code, 1);
    assert.match(err, /Error: MCP server build missing: egc-guardian, egc-memory/);
    assert.match(err, /If you installed via git clone, run: sh scripts\/install.sh/);
    const dry = init(['--dry-run']);
    assert.strictEqual(dry.code, 0, dry.err);
    assert.match(dry.out, /\[dry-run\] would build MCP servers: egc-guardian, egc-memory/);
    assert.match(dry.out, /Installation complete\./);
    makePackage();
  });

  test('a cognitive bootstrap that fails ends init with its status and the lines it printed', () => {
    const { code, out } = init(['--yes'], { FAKE_BOOTSTRAP: 'fail' });
    assert.strictEqual(code, 2);
    assert.match(out, /cognitive protocol {2}the bootstrap did not finish/);
    assert.match(out, /\[cognitive\] claude: could not write/);
    assert.match(out, /permission denied on the instruction file/);
    assert.match(out, /MCP registration/, 'the registration runs before the bootstrap, so a tool that was never run has its folder when the protocol is written');
    assert.ok(!out.includes('state store'), 'nothing runs after the failed bootstrap: the state store step is not reached');
  });

  test('--mcp-only skips the cognitive protocol, and the registration reports no tool, then the tools whose folders exist, then the same tools unchanged', () => {
    const none = init(['--mcp-only', '--yes']);
    assert.strictEqual(none.code, 0, none.err);
    assert.match(none.out, /- {2}cognitive protocol {2}\(skipped with --mcp-only\)/);
    assert.match(none.out, /- {2}MCP registration {2}\(no supported tool detected\)/, `with no tool on the PATH and none in the home, nothing is registered:\n${none.out}`);
    // Cursor and Zed are detected by a folder in the home alone, on every platform.
    fs.mkdirSync(path.join(HOME, '.cursor'), { recursive: true });
    fs.mkdirSync(path.join(HOME, '.config', 'zed'), { recursive: true });
    const only = init(['--mcp-only', '--yes']);
    assert.strictEqual(only.code, 0, only.err);
    assert.match(only.out, /✓ {2}MCP registration {2}registered in Cursor and Zed/, `the two tools whose folders exist are registered:\n${only.out}`);
    assert.match(only.out, /Cursor {2}/, 'each tool is listed with the file it wrote');
    assert.ok(fs.existsSync(path.join(HOME, '.cursor', 'mcp.json')), 'the Cursor file was written in the scratch home');
    const quiet = init(['--yes']);
    assert.strictEqual(quiet.code, 0, quiet.err);
    assert.match(quiet.out, /- {2}cognitive protocol {2}\(no supported tool detected\)/, 'a quiet bootstrap reports no supported tool');
    assert.match(quiet.out, /✓ {2}MCP registration {2}2 tools already registered/, `a second run finds the two unchanged:\n${quiet.out}`);
  });

  test('the memory line reads what the state store script reported: ready with its migrations, a warning, a failure, or nothing', () => {
    const ok = init(['--yes']);
    assert.match(ok.out, /✓ {2}memory {2}state store ready \(3 migrations\); loads on your first session/);
    const warning = init(['--yes'], { FAKE_STATEDB: 'warning' });
    assert.match(warning.out, /! {2}memory {2}state store could not be initialized; hook-level memory persistence stays off until egc init succeeds/);
    const failed = init(['--yes'], { FAKE_STATEDB: 'failed' });
    assert.match(failed.out, /! {2}memory {2}state store failed to initialize: the disk is full/);
    const silent = init(['--yes'], { FAKE_STATEDB: 'silent' });
    assert.match(silent.out, /! {2}memory {2}state store bootstrap returned no status; details: egc doctor/);
    const crash = init(['--yes'], { FAKE_STATEDB: 'crash' });
    assert.match(crash.out, /! {2}memory {2}state store bootstrap did not finish; details: egc doctor/);
    assert.match(crash.out, /something unexpected/, 'the lines the script printed are shown as details');
  });

  test('a doctor result that cannot be read is reported as such, and the run ends on the error line', () => {
    const { code, out } = init(['--yes'], { FAKE_DOCTOR: 'garbage' });
    assert.strictEqual(code, 0, out);
    assert.match(out, /✗ {2}install check {2}the doctor result could not be read/);
    assert.match(out, /Details: egc doctor/);
    assert.match(out, /Installation finished with 1 error\. Run the commands above/);
  });

  test('a doctor that finds errors is followed by a repair and a second check, and the run ends complete when the second check is clean', () => {
    const { code, out } = init(['--yes'], { FAKE_DOCTOR: 'error-then-ok' });
    assert.strictEqual(code, 0, out);
    assert.match(out, /! {2}install check {2}0 of 1 targets healthy, 1 with errors; repairing\.\.\./);
    assert.match(out, /repairing 1 target\.\.\./);
    assert.match(out, /✓ {2}repair {2}/);
    assert.match(out, /checking again \(egc doctor\)\.\.\./);
    assert.match(out, /✓ {2}install check {2}1 target healthy/);
    assert.match(out, /Installation complete\./);
    assert.strictEqual(fs.readFileSync(path.join(FAKE_ROOT, 'scripts', 'doctor-calls'), 'utf8'), '2', 'the doctor ran twice');
  });

  test('a repair that does not finish, or that leaves a target unrepairable, is said, and a target still broken ends the run with its command', () => {
    const blown = init(['--yes'], { FAKE_DOCTOR: 'error-stays', FAKE_REPAIR: 'garbage' });
    assert.strictEqual(blown.code, 0, blown.out);
    assert.match(blown.out, /! {2}repair {2}did not finish: repair blew up/);
    assert.match(blown.out, /✗ {2}install check {2}0 of 1 targets healthy, 1 still broken after automatic repair/);
    assert.match(blown.out, /claude-home {2}two managed files are missing/);
    assert.match(blown.out, /Run: egc install --target claude --profile full/);
    assert.match(blown.out, /Installation finished with 1 error\./);
    const left = init(['--yes'], { FAKE_DOCTOR: 'error-stays', FAKE_REPAIR: 'failed' });
    assert.match(left.out, /! {2}repair {2}/, 'a repair with something unrepairable is a warning line');
    const gone = init(['--yes'], { FAKE_DOCTOR: 'error-then-garbage' });
    assert.match(gone.out, /✗ {2}install check {2}the doctor result could not be read/, 'a second check that cannot be read is reported like the first');
  });

  test('a doctor with warnings ends the run complete with the count of warnings and the repair command', () => {
    const { code, out } = init(['--yes'], { FAKE_DOCTOR: 'warning' });
    assert.strictEqual(code, 0, out);
    assert.match(out, /! {2}install check {2}0 of 1 targets healthy, 1 need an update/);
    assert.match(out, /claude-home {2}recorded version 1\.1\.24, current 1\.1\.25/);
    assert.match(out, /Run: egc repair/);
    assert.match(out, /Installation complete with 1 warning\./);
  });

  test('a dry run with --mcp-only prints the plan of every step and writes nothing to the home', () => {
    const before = fs.readdirSync(HOME);
    const { code, out } = init(['--dry-run', '--mcp-only']);
    assert.strictEqual(code, 0, out);
    assert.match(out, /dry-run mode -- no files will be written/);
    assert.match(out, /mcp-only mode -- cognitive bootstrap will be skipped/);
    assert.match(out, /\[dry-run\] detecting tools\.\.\./);
    assert.match(out, /\[dry-run\] would initialize the state store and report the memory status/);
    assert.match(out, /\[dry-run\] would report the token crusher status/);
    assert.match(out, /\[dry-run\] would run: egc doctor/);
    assert.deepStrictEqual(fs.readdirSync(HOME), before, 'the home is untouched');
  });
} finally {
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
