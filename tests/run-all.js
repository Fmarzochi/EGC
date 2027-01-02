#!/usr/bin/env node
/**
 * Run all tests
 *
 * Usage: node tests/run-all.js [--durations <file>] [--jobs N] [--report <file>]
 *
 * --durations writes how long each test file took to <file> as JSON and
 * prints the longest file and the wall time 8 workers could reach.
 * --jobs N (or EGC_TEST_JOBS=N when the flag is absent) runs the files the classifier calls independent (see
 * fixtures/test-classifier.js) N at a time, each with a private home and temp
 * folder, then the serial ones alone. A file that fails in the pool is run
 * again alone, and only that second run counts.
 * --report writes the per-file counts to <file> as JSON, so a serial and a
 * parallel run can be compared with fixtures/compare-reports.js.
 * Without any of them the output and the exit code are exactly the same as
 * always.
 */

const { spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { suiteEnv } = require('./fixtures/suite-env');
const { summarizeDurations, formatDurationReport, parseDurationsFlag } = require('./fixtures/run-durations');
const {
  parseJobsFlag,
  parseReportFlag,
  orderLongestFirst,
  runInPrivateEnv,
  runNode,
  didFail,
  runPool,
  startedLine,
  finishedLine
} = require('./fixtures/run-jobs');
const { classifyTestFiles, loadManifest } = require('./fixtures/test-classifier');

const testsDir = __dirname;
const repoRoot = path.resolve(testsDir, '..');
const TEST_GLOB = 'tests/**/*.test.js';

// The variables a tool session sets tell getEGCDir() which tool is in use.
// Tests set the ones they need themselves, so the suite gives the same result
// inside a Claude Code or Antigravity session as in CI. Git runs no automatic
// maintenance under the suite (fixtures/suite-env.js).
const TEST_ENV = suiteEnv(process.env);

function matchesTestGlob(relativePath) {
  const normalized = relativePath.split(path.sep).join('/');
  if (typeof path.matchesGlob === 'function') {
    return path.matchesGlob(normalized, TEST_GLOB);
  }

  return /^tests\/(?:.+\/)?[^/]+\.test\.js$/.test(normalized);
}

function walkFiles(dir, acc = []) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(fullPath, acc);
    } else if (entry.isFile()) {
      acc.push(fullPath);
    }
  }
  return acc;
}

function discoverTestFiles() {
  return walkFiles(testsDir)
    .map(fullPath => path.relative(repoRoot, fullPath))
    .filter(matchesTestGlob)
    .map(repoRelativePath => path.relative(testsDir, path.join(repoRoot, repoRelativePath)))
    .sort();
}

const testFiles = discoverTestFiles();
const durationsFile = parseDurationsFlag(process.argv.slice(2));
const jobs = parseJobsFlag(process.argv.slice(2), process.env);
const reportFile = parseReportFlag(process.argv.slice(2));
const durations = [];
const fileReports = [];

const BOX_W = 58; // inner width between ║ delimiters
const boxLine = s => `║${s.padEnd(BOX_W)}║`;

console.log('╔' + '═'.repeat(BOX_W) + '╗');
console.log(boxLine('                    EGC - Test Suite'));
console.log('╚' + '═'.repeat(BOX_W) + '╝');
console.log();

if (testFiles.length === 0) {
  console.log(`✗ No test files matched ${TEST_GLOB}`);
  process.exit(1);
}

let totalPassed = 0;
let totalFailed = 0;
let totalTests;

function recordResult(displayPath, result) {
  const passedBefore = totalPassed;
  const failedBefore = totalFailed;
  const stdout = result.stdout || '';
  const stderr = result.stderr || '';

  // Show both stdout and stderr so hook warnings are visible
  if (stdout) console.log(stdout);
  if (stderr) console.log(stderr);

  // Test files in this repo report their summary in two different casings:
  // "Passed: N" / "Results: Passed: N, Failed: M" (most files), or
  // "N passed, M failed" (adapter CLI tests like cursor-guardian-adapter.test.js,
  // predating this fix). Falling back to the lowercase form when the first
  // doesn't match means every file's real count is aggregated here, instead
  // of silently contributing 0 to the total the way the lowercase-only files
  // did before -- discovered while adding junie-guardian-adapter.test.js and
  // junie-crusher-adapter.test.js (PR #1081), whose 16 passing assertions
  // never moved this script's own "Total Tests" figure.
  const combined = stdout + stderr;
  const passedMatch = combined.match(/Passed:\s*(\d+)/i) || combined.match(/(\d+)\s+passed\b/i);
  const failedMatch = combined.match(/Failed:\s*(\d+)/i) || combined.match(/(\d+)\s+failed\b/i);

  if (passedMatch) totalPassed += parseInt(passedMatch[1], 10);
  if (failedMatch) totalFailed += parseInt(failedMatch[1], 10);

  if (result.error) {
    console.log(`✗ ${displayPath} failed to start: ${result.error.message}`);
    totalFailed += failedMatch ? 0 : 1;
  } else if (result.status !== 0) {
    console.log(`✗ ${displayPath} exited with status ${result.status}`);
    if (!combined.trim()) {
      console.log(`  [!] Script crashed with no output. Counted as 1 unknown failure.`);
    }
    totalFailed += failedMatch ? 0 : 1;
  }

  fileReports.push({
    file: displayPath,
    passed: totalPassed - passedBefore,
    failed: totalFailed - failedBefore,
    ok: !didFail(result)
  });
}

function runSerial() {
  for (const testFile of testFiles) {
    const testPath = path.join(testsDir, testFile);
    const displayPath = testFile.split(path.sep).join('/');

    if (!fs.existsSync(testPath)) {
      console.log(`WARNING Skipping ${displayPath} (file not found)`);
      continue;
    }

    console.log(`\n━━━ Running ${displayPath} ━━━`);

    const startedAt = process.hrtime.bigint();
    const result = spawnSync('node', [testPath], {
      encoding: 'utf8',
      env: TEST_ENV,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    durations.push({ file: displayPath, ms: Number((process.hrtime.bigint() - startedAt) / 1000000n) });

    recordResult(displayPath, result);
  }
}

async function runParallel(workers) {
  const displayPaths = testFiles.map(testFile => testFile.split(path.sep).join('/'));
  const pathOf = displayPath => path.join(testsDir, displayPath);
  const classified = classifyTestFiles(displayPaths, displayPath => fs.readFileSync(pathOf(displayPath), 'utf8'), loadManifest());
  const independent = classified.filter(entry => !entry.serial).map(entry => entry.file);
  const serialGroup = classified.filter(entry => entry.serial).map(entry => entry.file);
  const sizeOf = displayPath => fs.statSync(pathOf(displayPath)).size;

  const finalResults = new Map();
  const pooled = orderLongestFirst(independent, sizeOf);
  // Each file is announced when it starts and when it finishes, ahead of the ordered output
  // below, so a lane cancelled while a file hangs names the files that never finished.
  const announce = async (displayPath, run) => {
    console.log(startedLine(displayPath));
    const result = await run();
    console.log(finishedLine(displayPath, result));
    return result;
  };
  const pooledResults = await runPool(pooled, workers, displayPath => announce(displayPath, () => runInPrivateEnv(pathOf(displayPath), TEST_ENV)));
  const rerun = [];
  for (let index = 0; index < pooled.length; index++) {
    const displayPath = pooled[index];
    if (!didFail(pooledResults[index])) {
      finalResults.set(displayPath, pooledResults[index]);
      continue;
    }
    const alone = await announce(displayPath, () => runNode(pathOf(displayPath), TEST_ENV));
    rerun.push({ file: displayPath, passedAlone: !didFail(alone) });
    finalResults.set(displayPath, alone);
  }
  for (const displayPath of serialGroup) {
    finalResults.set(displayPath, await announce(displayPath, () => runNode(pathOf(displayPath), TEST_ENV)));
  }

  for (const displayPath of displayPaths) {
    const result = finalResults.get(displayPath);
    console.log(`\n━━━ Running ${displayPath} ━━━`);
    durations.push({ file: displayPath, ms: result.ms });
    recordResult(displayPath, result);
  }

  console.log(`\nParallel run: ${workers} workers, ${independent.length} files in the pool, ${serialGroup.length} serial`);
  for (const entry of rerun) {
    console.log(entry.passedAlone
      ? `  ✓ ${entry.file} failed in the pool and passed alone (load, not the code)`
      : `  ✗ ${entry.file} failed in the pool and failed alone too (a real failure)`);
  }
}

async function main() {
  if (jobs === null) runSerial();
  else await runParallel(jobs);

  totalTests = totalPassed + totalFailed;

  console.log('\n╔' + '═'.repeat(BOX_W) + '╗');
  console.log(boxLine('                     Final Results'));
  console.log('╠' + '═'.repeat(BOX_W) + '╣');
  console.log(boxLine(`  Total Tests: ${String(totalTests).padStart(4)}`));
  console.log(boxLine(`  Passed:      ${String(totalPassed).padStart(4)}  ✓`));
  console.log(boxLine(`  Failed:      ${String(totalFailed).padStart(4)}  ${totalFailed > 0 ? '✗' : ' '}`));
  console.log('╚' + '═'.repeat(BOX_W) + '╝');

  if (durationsFile) {
    const summary = summarizeDurations(durations);
    fs.writeFileSync(durationsFile, JSON.stringify({ summary, files: durations }, null, 2) + '\n');
    console.log('\n' + formatDurationReport(summary));
    console.log(`  Per-file durations written to ${durationsFile}`);
  }

  if (reportFile) {
    const report = {
      mode: jobs === null ? 'serial' : 'parallel',
      jobs,
      totals: { passed: totalPassed, failed: totalFailed },
      files: fileReports
    };
    fs.writeFileSync(reportFile, JSON.stringify(report, null, 2) + '\n');
    console.log(`  Per-file counts written to ${reportFile}`);
  }

  process.exit(totalFailed > 0 ? 1 : 0);
}

main().catch(error => {
  console.error(error && error.stack ? error.stack : String(error));
  process.exit(1);
});
