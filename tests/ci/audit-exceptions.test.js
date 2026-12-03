#!/usr/bin/env node
/**
 * The advisories the npm audits hold back until a fixed version reaches the
 * packages that pull them in: the file that lists them, the verdict over an
 * npm audit report, the command the CI security job runs, and the job itself.
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const yaml = require('js-yaml');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT_PATH = path.join(ROOT, 'scripts', 'ci', 'audit-exceptions.js');
const EXCEPTIONS_PATH = path.join(ROOT, '.github', 'audit-exceptions.json');
const SECURITY_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'reusable-security-audit.yml');
const REVIEW_WORKFLOW_PATH = path.join(ROOT, '.github', 'workflows', 'dependency-review.yml');

const { parseExceptions, loadExceptions, advisoriesOf, judgeNpmAudit, describeHeld, outputOf, parseArgs, main } = require(SCRIPT_PATH);

function test(name, fn) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    return true;
  } catch (error) {
    console.log(`  ✗ ${name}`);
    console.log(`    Error: ${error.message}`);
    return false;
  }
}

const TODAY = new Date('2026-12-03T12:00:00Z');
const TAR_IDS = ['GHSA-25mm-r35j-6hgm', 'GHSA-mhqm-9wj8-w7r4'];

function tarEntry(overrides = {}) {
  return { package: 'tar', advisories: [...TAR_IDS], reason: 'fixed only in tar 8; the packages that pull tar 7 in have no release on it yet', reviewBy: '2026-12-31', ...overrides };
}

function advisory(name, id, severity = 'high', title = `${name} advisory`) {
  return { source: 1, name, dependency: name, title, url: `https://github.com/advisories/${id}`, severity, range: '<8.0.0' };
}

function npmReport(vulnerabilities) {
  return JSON.stringify({ auditReportVersion: 2, vulnerabilities, metadata: { vulnerabilities: {} } });
}

const TAR_REPORT = npmReport({
  tar: { name: 'tar', severity: 'high', isDirect: false, via: TAR_IDS.map(id => advisory('tar', id)), effects: ['sqlite3'] },
  sqlite3: { name: 'sqlite3', severity: 'high', isDirect: true, via: ['tar'], effects: [] },
});

let passed = 0;
let failed = 0;
const tally = ok => { if (ok) passed += 1; else failed += 1; };

console.log('\n=== Testing scripts/ci/audit-exceptions.js ===\n');

tally(test('an entry holds through the end of its review date and no longer after it', () => {
  const data = { exceptions: [tarEntry(), tarEntry({ package: 'old', reviewBy: '2026-12-02' })] };
  const exceptions = parseExceptions(data, TODAY);
  assert.deepStrictEqual(exceptions.active.map(entry => entry.package), ['tar']);
  assert.deepStrictEqual(exceptions.expired.map(entry => entry.package), ['old']);
  const lastDay = parseExceptions({ exceptions: [tarEntry({ reviewBy: '2026-12-03' })] }, new Date('2026-12-03T23:59:59Z'));
  assert.strictEqual(lastDay.active.length, 1, 'the review date itself still holds');
}));

tally(test('a file the audit cannot trust is refused instead of read as holding nothing', () => {
  const refuse = (data, pattern) => assert.throws(() => parseExceptions(data, TODAY), pattern);
  refuse(null, /exceptions/);
  refuse({}, /exceptions/);
  refuse({ exceptions: {} }, /exceptions/);
  refuse({ exceptions: [tarEntry({ package: '' })] }, /package/);
  refuse({ exceptions: [tarEntry({ advisories: [] })] }, /advisories/);
  refuse({ exceptions: [tarEntry({ advisories: ['CVE-2026-1'] })] }, /GHSA/);
  refuse({ exceptions: [tarEntry({ reason: '  ' })] }, /reason/);
  refuse({ exceptions: [tarEntry({ reviewBy: '2026-02-30' })] }, /reviewBy/);
  refuse({ exceptions: [tarEntry({ reviewBy: '31/12/2026' })] }, /reviewBy/);
  refuse({ exceptions: [tarEntry({ advisories: [TAR_IDS[0], undefined] })] }, /GHSA/);
  const sparse = [TAR_IDS[0]];
  sparse[2] = TAR_IDS[1];
  refuse({ exceptions: [tarEntry({ advisories: sparse })] }, /GHSA/);
}));

tally(test('a package name with spaces around it is kept trimmed, so it still matches the package npm names', () => {
  const exceptions = parseExceptions({ exceptions: [tarEntry({ package: ' tar ' })] }, TODAY);
  assert.strictEqual(exceptions.active[0].package, 'tar');
  assert.strictEqual(judgeNpmAudit(TAR_REPORT, exceptions).ok, true);
}));

tally(test('loadExceptions reads the file it is given and names it in its error', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-audit-exceptions-'));
  try {
    const file = path.join(dir, 'audit-exceptions.json');
    fs.writeFileSync(file, JSON.stringify({ exceptions: [tarEntry()] }));
    assert.strictEqual(loadExceptions(file, TODAY).active.length, 1);
    fs.writeFileSync(file, '{ not json');
    assert.throws(() => loadExceptions(file, TODAY), new RegExp(path.basename(file)));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

tally(test('the advisories of a report are the objects of each via, once each, with the id taken from the url', () => {
  const list = advisoriesOf(JSON.parse(TAR_REPORT));
  assert.deepStrictEqual(list.map(item => `${item.package} ${item.id}`), TAR_IDS.map(id => `tar ${id}`));
  assert.ok(list.every(item => item.severity === 'high' && item.url === `https://github.com/advisories/${item.id}`));
}));

tally(test('a report whose every advisory an entry names is clean, and says what it held and until when', () => {
  const verdict = judgeNpmAudit(TAR_REPORT, parseExceptions({ exceptions: [tarEntry()] }, TODAY));
  assert.strictEqual(verdict.ok, true);
  assert.strictEqual(verdict.judged, true);
  assert.strictEqual(verdict.findings.length, 0);
  assert.strictEqual(verdict.held.length, 2);
  assert.match(describeHeld(verdict.held).join('\n'), /2 advisories of tar held until 2026-12-31/);
}));

tally(test('an advisory the entry does not name keeps the report red and is listed with its link', () => {
  const report = npmReport({
    tar: { name: 'tar', severity: 'high', via: [...TAR_IDS.map(id => advisory('tar', id)), advisory('tar', 'GHSA-2222-3333-4444', 'high', 'a new one')] },
  });
  const verdict = judgeNpmAudit(report, parseExceptions({ exceptions: [tarEntry()] }, TODAY));
  assert.strictEqual(verdict.ok, false);
  assert.deepStrictEqual(verdict.findings.map(item => item.id), ['GHSA-2222-3333-4444']);
  assert.match(verdict.output, /tar \(high\): a new one https:\/\/github\.com\/advisories\/GHSA-2222-3333-4444/);
  assert.match(verdict.output, /2 advisories of tar held until 2026-12-31/);
}));

tally(test('an id the entry names under another package does not hold', () => {
  const report = npmReport({ minimatch: { name: 'minimatch', severity: 'high', via: [advisory('minimatch', TAR_IDS[0])] } });
  const verdict = judgeNpmAudit(report, parseExceptions({ exceptions: [tarEntry()] }, TODAY));
  assert.strictEqual(verdict.ok, false);
  assert.strictEqual(verdict.held.length, 0);
}));

tally(test('an expired entry holds nothing and the finding says the entry expired', () => {
  const verdict = judgeNpmAudit(TAR_REPORT, parseExceptions({ exceptions: [tarEntry({ reviewBy: '2026-12-01' })] }, TODAY));
  assert.strictEqual(verdict.ok, false);
  assert.strictEqual(verdict.findings.length, 2);
  assert.match(verdict.output, /exception expired on 2026-12-01/);
}));

tally(test('the audit level leaves out what is below it, and every severity counts by default', () => {
  const report = npmReport({ ws: { name: 'ws', severity: 'moderate', via: [advisory('ws', 'GHSA-5555-6666-7777', 'moderate')] } });
  const none = parseExceptions({ exceptions: [] }, TODAY);
  assert.strictEqual(judgeNpmAudit(report, none, 'high').ok, true);
  assert.strictEqual(judgeNpmAudit(report, none).ok, false);
  assert.throws(() => judgeNpmAudit(report, none, 'severe'), /audit level/);
}));

tally(test('a report that is not npm audit JSON, or carries an npm error, is red with its own text', () => {
  const none = parseExceptions({ exceptions: [] }, TODAY);
  const plain = judgeNpmAudit('npm ERR! network request failed', none);
  assert.strictEqual(plain.ok, false);
  assert.strictEqual(plain.judged, false);
  assert.strictEqual(plain.output, 'npm ERR! network request failed');
  const errored = judgeNpmAudit(JSON.stringify({ error: { code: 'ENOLOCK', summary: 'no lockfile' } }), none);
  assert.strictEqual(errored.ok, false);
  assert.strictEqual(errored.judged, false);
  assert.match(errored.output, /ENOLOCK/);
}));

tally(test('a report in a shape this script does not know is never read as clean', () => {
  const none = parseExceptions({ exceptions: [tarEntry()] }, TODAY);
  const unjudged = text => {
    const verdict = judgeNpmAudit(text, none);
    assert.deepStrictEqual([verdict.ok, verdict.judged], [false, false], text);
  };
  unjudged(JSON.stringify({ auditReportVersion: 3, vulnerabilities: {} }));
  unjudged(JSON.stringify({ vulnerabilities: {} }));
  unjudged(JSON.stringify({ auditReportVersion: 2, vulnerabilities: [] }));
  unjudged(JSON.stringify({ auditReportVersion: 2, vulnerabilities: { tar: null } }));
  unjudged(JSON.stringify({ auditReportVersion: 2, vulnerabilities: { sqlite3: { name: 'sqlite3', severity: 'high', via: ['tar'] } } }));
}));

tally(test('the output of an npm run is its stdout, or its stderr when stdout is empty, so a failure keeps its message', () => {
  assert.strictEqual(outputOf({ stdout: '{"a":1}', stderr: 'npm warn something' }), '{"a":1}');
  assert.strictEqual(outputOf({ stdout: '  \n', stderr: 'npm error code EUSAGE' }), 'npm error code EUSAGE');
  assert.strictEqual(outputOf({}), '');
}));

tally(test('a clean npm report is clean', () => {
  const verdict = judgeNpmAudit(npmReport({}), parseExceptions({ exceptions: [] }, TODAY));
  assert.deepStrictEqual([verdict.ok, verdict.judged, verdict.findings.length, verdict.held.length], [true, true, 0, 0]);
}));

tally(test('parseArgs reads --audit-level, --exceptions and --list-active and refuses anything else', () => {
  assert.deepStrictEqual(parseArgs([]), { level: 'low', exceptions: null, listActive: false });
  assert.deepStrictEqual(parseArgs(['--audit-level', 'high', '--exceptions', 'x.json']), { level: 'high', exceptions: 'x.json', listActive: false });
  assert.deepStrictEqual(parseArgs(['--list-active', '--exceptions', 'x.json']), { level: 'low', exceptions: 'x.json', listActive: true });
  assert.throws(() => parseArgs(['--audit-level', 'severe']), /audit level/);
  assert.throws(() => parseArgs(['--bogus']), /unknown argument --bogus/);
  assert.throws(() => parseArgs(['constructor', 'x']), /unknown argument constructor/, 'a name the flags object inherits is not a flag');
  assert.throws(() => parseArgs(['--exceptions']), /missing value for --exceptions/);
  assert.throws(() => parseArgs(['--exceptions', '']), /missing value for --exceptions/, 'an empty value does not fall back to the default file');
}));

tally(test('main runs npm audit --json, exits 0 when every advisory is held and 1 when one is not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-audit-exceptions-'));
  const write = process.stdout.write;
  try {
    const file = path.join(dir, 'audit-exceptions.json');
    fs.writeFileSync(file, JSON.stringify({ exceptions: [tarEntry()] }));
    const calls = [];
    const run = args => { calls.push(args); return { status: 1, output: TAR_REPORT }; };
    process.stdout.write = () => true;
    assert.strictEqual(main(['--audit-level', 'high', '--exceptions', file], run, TODAY), 0);
    assert.deepStrictEqual(calls[0], ['audit', '--json']);
    fs.writeFileSync(file, JSON.stringify({ exceptions: [tarEntry({ advisories: [TAR_IDS[0]] })] }));
    assert.strictEqual(main(['--exceptions', file], run, TODAY), 1);
    fs.writeFileSync(file, JSON.stringify({ exceptions: [] }));
    const killed = () => ({ status: null, output: npmReport({}) });
    assert.strictEqual(main(['--exceptions', file], killed, TODAY), 1, 'an npm audit killed by a signal is red even with a report that reads clean');
    fs.writeFileSync(file, 'broken');
    assert.strictEqual(main(['--exceptions', file], run, TODAY), 1, 'an unreadable exceptions file is red');
    assert.strictEqual(main(['--nope'], run, TODAY), 2);
  } finally {
    process.stdout.write = write;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

tally(test('--list-active prints the ids of the entries that still hold, joined by commas, without running npm audit', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'egc-audit-exceptions-'));
  const write = process.stdout.write;
  const writeError = process.stderr.write;
  const printed = [];
  try {
    const file = path.join(dir, 'audit-exceptions.json');
    const lapsed = tarEntry({ package: 'old', advisories: ['GHSA-2222-3333-4444'], reviewBy: '2026-12-01' });
    fs.writeFileSync(file, JSON.stringify({ exceptions: [tarEntry(), lapsed] }));
    const run = () => { throw new Error('npm audit must not run'); };
    process.stdout.write = chunk => { printed.push(String(chunk)); return true; };
    assert.strictEqual(main(['--list-active', '--exceptions', file], run, TODAY), 0);
    assert.strictEqual(printed.join(''), `${TAR_IDS.join(',')}\n`);
    printed.length = 0;
    fs.writeFileSync(file, JSON.stringify({ exceptions: [lapsed] }));
    assert.strictEqual(main(['--list-active', '--exceptions', file], run, TODAY), 0);
    assert.strictEqual(printed.join(''), '\n', 'nothing holds, so nothing is allowed');
    printed.length = 0;
    fs.writeFileSync(file, 'broken');
    process.stderr.write = () => true;
    assert.strictEqual(main(['--list-active', '--exceptions', file], run, TODAY), 1, 'an unreadable file fails the step instead of allowing nothing quietly');
    assert.strictEqual(printed.join(''), '', 'the error goes to stderr, so it can never be read as the list');
  } finally {
    process.stdout.write = write;
    process.stderr.write = writeError;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}));

console.log('\n=== Testing .github/audit-exceptions.json ===\n');

tally(test('the committed file parses, and every entry gives its reason and a review date', () => {
  const data = JSON.parse(fs.readFileSync(EXCEPTIONS_PATH, 'utf8'));
  const exceptions = parseExceptions(data);
  for (const entry of [...exceptions.active, ...exceptions.expired]) {
    assert.ok(entry.reason.length >= 40, `${entry.package}: the reason says why the advisories cannot be fixed yet`);
    const dashes = new RegExp(`[${String.fromCharCode(0x2013, 0x2014)}]`);
    assert.ok(!dashes.test(entry.reason), `${entry.package}: no dashes in the reason`);
  }
}));

console.log('\n=== Testing .github/workflows/reusable-security-audit.yml ===\n');

tally(test('the CI security job judges the root lockfile through the exceptions at the high level', () => {
  const workflow = yaml.load(fs.readFileSync(SECURITY_WORKFLOW_PATH, 'utf8'));
  const runs = workflow.jobs.audit.steps.map(step => step.run || '').join('\n');
  assert.match(runs, /node scripts\/ci\/audit-exceptions\.js --audit-level high/);
  assert.ok(!/npm audit --audit-level/.test(runs), 'the bare npm audit would ignore the exceptions');
}));

console.log('\n=== Testing .github/workflows/dependency-review.yml ===\n');

tally(test('the dependency review allows only the advisories the exceptions still hold, read from the same file', () => {
  const workflow = yaml.load(fs.readFileSync(REVIEW_WORKFLOW_PATH, 'utf8'));
  const steps = workflow.jobs['dependency-review'].steps;
  const held = steps.find(step => /node scripts\/ci\/audit-exceptions\.js --list-active/.test(step.run || ''));
  assert.ok(held && held.id, 'a step with an id lists the active advisories');
  assert.match(held.run, /^ghsas=\$\(node scripts\/ci\/audit-exceptions\.js --list-active\)$/m, 'the list is assigned on its own line, so a failing script fails the step under bash -e');
  assert.match(held.run, /^echo "ghsas=\$ghsas" >> "\$GITHUB_OUTPUT"$/m, 'the step writes the ghsas output the review reads');
  const review = steps.find(step => /actions\/dependency-review-action@/.test(step.uses || ''));
  assert.ok(review, 'the review step');
  assert.strictEqual(review.with && review.with['allow-ghsas'], `\${{ steps.${held.id}.outputs.ghsas }}`);
  assert.ok(steps.indexOf(held) < steps.indexOf(review), 'the list comes before the review');
}));

console.log(`\nResults: Passed: ${passed}, Failed: ${failed}`);
process.exit(failed > 0 ? 1 : 0);
