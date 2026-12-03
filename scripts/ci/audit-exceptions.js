#!/usr/bin/env node
'use strict';

/**
 * Advisories the npm audits hold back until a fixed version reaches the
 * packages that pull them in.
 *
 * .github/audit-exceptions.json names each advisory by its package and its
 * GHSA id, with the reason it cannot be fixed yet and a review date. Through
 * that date the advisory does not turn an audit red; after it, the entry holds
 * nothing and the audit is red again. An advisory the file does not name, or
 * names under another package, keeps the audit red, and so does a file that
 * does not parse. scripts/ci/dependency-audit.js applies it to every lockfile
 * and the CI security job runs this file on the root lockfile.
 * tests/ci/audit-exceptions.test.js covers the file, the verdict and the job.
 */

const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const REPO_ROOT = path.join(__dirname, '..', '..');
const DEFAULT_FILE = path.join(REPO_ROOT, '.github', 'audit-exceptions.json');
const FILE_LABEL = '.github/audit-exceptions.json';
const SEVERITIES = Object.freeze(['info', 'low', 'moderate', 'high', 'critical']);
const GHSA_ID = /^GHSA(-[0-9a-z]{4}){3}$/;
const GHSA_IN_URL = /GHSA(-[0-9a-z]{4}){3}/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const USAGE = 'Usage: node scripts/ci/audit-exceptions.js [--audit-level <info|low|moderate|high|critical>] [--exceptions <file>] [--list-active]';

function isCalendarDay(text) {
  if (!DAY.test(text)) return false;
  const parsed = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === text;
}

function checkEntry(entry, index) {
  const where = `exceptions[${index}]`;
  if (!entry || typeof entry !== 'object') throw new Error(`${where} must be an object`);
  if (typeof entry.package !== 'string' || !entry.package.trim()) throw new Error(`${where}.package must name a package`);
  if (!Array.isArray(entry.advisories) || entry.advisories.length === 0) throw new Error(`${where}.advisories must list at least one advisory`);
  // find returns undefined both for no match and for a matching hole of a
  // sparse array; findIndex returns -1 only when nothing matches.
  const notGhsa = entry.advisories.findIndex(id => typeof id !== 'string' || !GHSA_ID.test(id));
  if (notGhsa !== -1) throw new Error(`${where}.advisories: ${entry.advisories[notGhsa]} is not a GHSA id`);
  if (typeof entry.reason !== 'string' || !entry.reason.trim()) throw new Error(`${where}.reason must say why the advisories cannot be fixed yet`);
  if (typeof entry.reviewBy !== 'string' || !isCalendarDay(entry.reviewBy)) throw new Error(`${where}.reviewBy must be a date as YYYY-MM-DD`);
  return Object.freeze({ package: entry.package.trim(), advisories: Object.freeze([...entry.advisories]), reason: entry.reason.trim(), reviewBy: entry.reviewBy });
}

// An entry holds through the whole of its review date, counted in UTC.
function parseExceptions(data, today = new Date()) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.exceptions)) throw new Error('the file must hold an "exceptions" array');
  const entries = data.exceptions.map(checkEntry);
  const day = today.toISOString().slice(0, 10);
  return Object.freeze({
    active: entries.filter(entry => entry.reviewBy >= day),
    expired: entries.filter(entry => entry.reviewBy < day),
  });
}

function loadExceptions(file = DEFAULT_FILE, today = new Date()) {
  try {
    return parseExceptions(JSON.parse(fs.readFileSync(file, 'utf8')), today);
  } catch (error) {
    throw new Error(`${file}: ${error.message}`, { cause: error });
  }
}

// The advisory objects sit in the via list of the vulnerable package; the
// strings beside them only point at another entry of the same report.
function advisoriesOf(report) {
  const seen = new Map();
  for (const vulnerability of Object.values(report.vulnerabilities || {})) {
    for (const via of vulnerability.via || []) {
      if (!via || typeof via !== 'object') continue;
      const match = GHSA_IN_URL.exec(String(via.url || ''));
      const id = match ? match[0] : String(via.source);
      const key = `${via.name} ${id}`;
      if (!seen.has(key)) seen.set(key, { package: via.name, id, severity: via.severity, title: via.title, url: via.url });
    }
  }
  return [...seen.values()];
}

function levelIndex(level) {
  const index = SEVERITIES.indexOf(level);
  if (index < 0) throw new Error(`unknown audit level ${level}; use one of ${SEVERITIES.join(', ')}`);
  return index;
}

// A severity npm did not name counts as the highest, never as below the level.
function severityIndex(item) {
  const index = SEVERITIES.indexOf(item.severity);
  return index < 0 ? SEVERITIES.length - 1 : index;
}

function entryFor(entries, item) {
  return entries.find(entry => entry.package === item.package && entry.advisories.includes(item.id));
}

function describeHeld(held) {
  const counts = held.reduce((groups, item) => {
    const key = `${item.package}\n${item.reviewBy}`;
    return { ...groups, [key]: (groups[key] || 0) + 1 };
  }, {});
  return Object.entries(counts).map(([key, count]) => {
    const [name, reviewBy] = key.split('\n');
    return `${count} ${count === 1 ? 'advisory' : 'advisories'} of ${name} held until ${reviewBy} by ${FILE_LABEL}`;
  });
}

function describeFinding(item, expired) {
  const lapsed = entryFor(expired, item);
  const note = lapsed ? ` (exception expired on ${lapsed.reviewBy})` : '';
  return `${item.package} (${item.severity}): ${item.title} ${item.url}${note}`;
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// Only the report npm 7 and later write (auditReportVersion 2: an object of
// vulnerabilities, each with a via list) is read; any other shape could hide
// an advisory where this script does not look, so it is not judged.
function isKnownReport(report) {
  if (!report || typeof report !== 'object' || report.error || report.auditReportVersion !== 2) return false;
  const { vulnerabilities } = report;
  if (!vulnerabilities || typeof vulnerabilities !== 'object' || Array.isArray(vulnerabilities)) return false;
  return Object.values(vulnerabilities).every(entry => entry && typeof entry === 'object' && Array.isArray(entry.via));
}

// Text that is not npm audit JSON, JSON that carries an npm error or a report
// with vulnerabilities but no advisory in them cannot be judged: it stays red
// with its own text, as an auditor that failed does.
function judgeNpmAudit(text, exceptions, level = 'low') {
  const minimum = levelIndex(level);
  const report = parseJson(text);
  const unjudged = { ok: false, judged: false, findings: [], held: [], output: text };
  if (!isKnownReport(report)) return unjudged;
  const advisories = advisoriesOf(report);
  if (advisories.length === 0 && Object.keys(report.vulnerabilities).length > 0) return unjudged;
  const relevant = advisories
    .filter(item => severityIndex(item) >= minimum)
    .map(item => ({ item, entry: entryFor(exceptions.active, item) }));
  const held = relevant.filter(pair => pair.entry).map(pair => ({ ...pair.item, reviewBy: pair.entry.reviewBy }));
  const findings = relevant.filter(pair => !pair.entry).map(pair => pair.item);
  const output = [...findings.map(item => describeFinding(item, exceptions.expired)), ...describeHeld(held)].join('\n');
  return { ok: findings.length === 0, judged: true, findings, held, output };
}

function parseArgs(argv) {
  const options = { level: 'low', exceptions: null, listActive: false };
  const flags = { '--audit-level': 'level', '--exceptions': 'exceptions' };
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--list-active') {
      options.listActive = true;
      continue;
    }
    const key = Object.hasOwn(flags, argv[index]) ? flags[argv[index]] : undefined;
    if (!key) throw new Error(`unknown argument ${argv[index]}. ${USAGE}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('-')) throw new Error(`missing value for ${argv[index]}. ${USAGE}`);
    options[key] = value;
    index += 1;
  }
  levelIndex(options.level);
  return options;
}

const NPM_AUDIT = Object.freeze({ command: 'npm', args: Object.freeze(['audit', '--json']) });

// The report is on stdout; stderr carries only warnings then, and becomes the
// output when stdout is empty, so a failure keeps its own message.
function outputOf(result) {
  const stdout = result.stdout || '';
  return stdout.trim() ? stdout : result.stderr || '';
}

function runNpmAudit(args) {
  const result = spawnSync(NPM_AUDIT.command, args, {
    cwd: process.cwd(),
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, NPM_CONFIG_FUND: 'false' },
  });
  if (result.error) return { status: null, output: result.error.message };
  return { status: result.status, output: outputOf(result) };
}

function main(argv, run = runNpmAudit, today = new Date()) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  let exceptions;
  try {
    exceptions = loadExceptions(options.exceptions || DEFAULT_FILE, today);
  } catch (error) {
    // In list mode stdout is the allow list itself, so the error must never
    // reach it.
    const stream = options.listActive ? process.stderr : process.stdout;
    stream.write(`npm audit: RED, the exceptions cannot be read: ${error.message}\n`);
    return 1;
  }
  // The dependency review takes this list as its allow-ghsas input, so the
  // advisories it lets through are the ones the audits hold, and only until
  // the same review date.
  if (options.listActive) {
    process.stdout.write(`${exceptions.active.flatMap(entry => entry.advisories).join(',')}\n`);
    return 0;
  }
  const { status, output } = run([...NPM_AUDIT.args]);
  // A run with no exit status was killed or never started: whatever it left
  // on stdout is not a finished report.
  if (status === null) {
    process.stdout.write(`npm audit (${options.level} and above): RED, npm did not finish\n${String(output || '').trim()}\n`);
    return 1;
  }
  const verdict = judgeNpmAudit(String(output || '').trim(), exceptions, options.level);
  const heading = `npm audit (${options.level} and above): ${verdict.ok ? 'clean' : 'RED'}`;
  const lines = verdict.output ? [heading, verdict.output] : [heading];
  process.stdout.write(`${lines.join('\n')}\n`);
  return verdict.ok ? 0 : 1;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { SEVERITIES, DEFAULT_FILE, FILE_LABEL, parseExceptions, loadExceptions, advisoriesOf, judgeNpmAudit, describeHeld, outputOf, parseArgs, main };
