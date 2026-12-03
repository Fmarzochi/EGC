#!/usr/bin/env node
'use strict';

/**
 * The dependency audit the repository runs for itself.
 *
 * Dependabot alerts reach a repository through GitHub's advisory fan-out, and
 * on 23 October 2026 GitHub throttled that fan-out after it saturated alert
 * processing; the advisories of 27 to 30 October (msgpack, @hono/node-server,
 * re2js, pyasn1) produced no alert here while main still carried the
 * vulnerable versions, and each surfaced as a red lane on the next pull
 * request instead. .github/workflows/dependency-audit.yml runs this script on
 * a schedule: npm audit on every lockfile and pip-audit on the Python
 * requirements, one report, and the exit code the workflow turns into an
 * issue. The advisories .github/audit-exceptions.json holds until their review
 * date are named in the report and do not turn it red
 * (scripts/ci/audit-exceptions.js). tests/ci/dependency-audit.test.js covers
 * the report and the verdict.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { DEFAULT_FILE, FILE_LABEL, loadExceptions, judgeNpmAudit, describeHeld, outputOf } = require('./audit-exceptions');

const REPO_ROOT = path.join(__dirname, '..', '..');
const USAGE = 'Usage: node scripts/ci/dependency-audit.js [--report <file>] [--sha <commit>] [--exceptions <file>]';
const EXCEPTIONS_LABEL = `audit exceptions: ${FILE_LABEL}`;

// Every manifest an advisory can turn red: the seven npm lockfiles the
// repository tracks and the hashed Python requirements the Python Tests job
// audits. Every severity counts, as it does for a Dependabot alert, except an
// advisory .github/audit-exceptions.json holds until its review date.
function npmAudit(cwd) {
  const prefix = cwd === '.' ? '' : `${cwd}/`;
  return { label: `npm audit: ${prefix}package-lock.json`, command: 'npm', args: ['audit', '--json'], cwd, json: true };
}

const AUDITS = Object.freeze([
  npmAudit('.'),
  npmAudit('mcp/servers/egc-guardian'),
  npmAudit('mcp/servers/egc-memory'),
  npmAudit('.opencode'),
  npmAudit('dashboard'),
  npmAudit('docker'),
  npmAudit('fuzz'),
  { label: 'pip-audit: tests/requirements.txt', command: 'pip-audit', args: ['-r', 'tests/requirements.txt'], cwd: '.' },
]);

function defaultRunner(audit) {
  const result = spawnSync(audit.command, audit.args, {
    cwd: path.join(REPO_ROOT, audit.cwd),
    encoding: 'utf8',
    shell: process.platform === 'win32',
    env: { ...process.env, NPM_CONFIG_FUND: 'false' },
  });
  if (result.error) return { status: null, output: result.error.message };
  return { status: result.status, output: audit.json ? outputOf(result) : `${result.stdout || ''}${result.stderr || ''}` };
}

// An npm audit is judged by its report against the exceptions whatever its
// exit status, since an audit-level set in an npmrc makes npm exit 0 with
// advisories still listed; a report npm did not write stays red.
function judge(audit, status, output, exceptions) {
  if (!audit.json) {
    return { label: audit.label, ok: status === 0, status, output, held: [], seen: [], npm: false, judged: status === 0 };
  }
  // A run with no exit status was killed or never started: whatever it left
  // on stdout is not a finished report.
  if (status === null) {
    return { label: audit.label, ok: false, status, output: output || 'npm did not finish', held: [], seen: [], npm: true, judged: false };
  }
  // Every severity counts here, info included, as it did for the bare npm
  // audit, so an id npm reports only at info is seen and never called stale.
  const verdict = judgeNpmAudit(output, exceptions, 'info');
  const seen = [...verdict.findings, ...verdict.held];
  return { label: audit.label, ok: verdict.ok, status, output: verdict.output, held: verdict.held, seen, npm: true, judged: verdict.judged };
}

// An id no lockfile reports any more, in an entry that still holds or in one
// that expired, is red too, so the file empties as the packages reach a fixed
// version and an id it keeps cannot hide a later recurrence. It is only told
// when every npm audit was read.
function staleEntries(exceptions, results) {
  const npm = results.filter(result => result.npm);
  if (npm.some(result => !result.judged)) return [];
  const seen = npm.flatMap(result => result.seen);
  const reported = (name, id) => seen.some(item => item.package === name && item.id === id);
  return [...exceptions.active, ...exceptions.expired]
    .map(entry => ({ entry, gone: entry.advisories.filter(id => !reported(entry.package, id)) }))
    .filter(stale => stale.gone.length > 0);
}

function describeStale({ entry, gone }) {
  if (gone.length === entry.advisories.length) {
    return `${entry.package}: no lockfile reports an advisory this entry holds any more; remove the entry`;
  }
  return `${entry.package}: no lockfile reports ${gone.join(', ')} any more; remove ${gone.length === 1 ? 'it' : 'them'} from the entry`;
}

// One entry per audit: ok when the tool exited 0 or every advisory it reports
// is held, red otherwise. A tool that could not run at all (status null)
// counts as red: a missing auditor is not a clean audit.
function runAudits(run = defaultRunner, audits = AUDITS, exceptions = loadExceptions()) {
  const results = audits.map(audit => {
    const { status, output } = run(audit);
    return judge(audit, status, String(output || '').trim(), exceptions);
  });
  const stale = staleEntries(exceptions, results);
  const all = stale.length === 0 ? results : [...results, {
    label: EXCEPTIONS_LABEL,
    ok: false,
    status: 1,
    output: stale.map(describeStale).join('\n'),
    held: [],
  }];
  return { red: all.some(result => !result.ok), results: all };
}

// The fence is one backtick longer than any run inside the output, so advisory
// text from a registry cannot close the block and render as Markdown in the
// issue body.
function codeFence(text) {
  const longest = Math.max(2, ...Array.from(text.matchAll(/`+/g), match => match[0].length));
  return '`'.repeat(longest + 1);
}

function renderReport({ red, results }, sha) {
  const lines = [
    `## Dependency audit on ${sha || 'main'}: ${red ? 'RED' : 'clean'}`,
    '',
  ];
  for (const result of results) {
    lines.push(`### ${result.ok ? 'clean' : 'RED'}: ${result.label}`);
    if (result.ok && result.held && result.held.length > 0) lines.push('', ...describeHeld(result.held));
    if (!result.ok) {
      const body = result.output || `exit status ${result.status}`;
      const fence = codeFence(body);
      lines.push('', `${fence}text`, body, fence);
    }
    lines.push('');
  }
  return `${lines.join('\n').trimEnd()}\n`;
}

function parseArgs(argv) {
  const options = { report: null, sha: '', exceptions: null };
  const flags = { '--report': 'report', '--sha': 'sha', '--exceptions': 'exceptions' };
  for (let index = 0; index < argv.length; index += 1) {
    const key = Object.hasOwn(flags, argv[index]) ? flags[argv[index]] : undefined;
    if (!key) throw new Error(`unknown argument ${argv[index]}. ${USAGE}`);
    const value = argv[index + 1];
    if (!value || value.startsWith('-')) throw new Error(`missing value for ${argv[index]}. ${USAGE}`);
    options[key] = value;
    index += 1;
  }
  return options;
}

function appendIfSet(file, text) {
  if (!file) return;
  fs.appendFileSync(file, text);
}

function main(argv, env = process.env, run = defaultRunner) {
  let options;
  try {
    options = parseArgs(argv);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    return 2;
  }
  let verdict;
  try {
    verdict = runAudits(run, AUDITS, loadExceptions(options.exceptions || DEFAULT_FILE));
  } catch (error) {
    verdict = { red: true, results: [{ label: EXCEPTIONS_LABEL, ok: false, status: null, output: error.message, held: [] }] };
  }
  const report = renderReport(verdict, options.sha || env.GITHUB_SHA);
  process.stdout.write(report);
  if (options.report) fs.writeFileSync(options.report, report);
  appendIfSet(env.GITHUB_STEP_SUMMARY, report);
  appendIfSet(env.GITHUB_OUTPUT, `red=${verdict.red ? 1 : 0}${os.EOL}`);
  return verdict.red ? 1 : 0;
}

if (require.main === module) {
  process.exit(main(process.argv.slice(2)));
}

module.exports = { AUDITS, runAudits, renderReport, parseArgs, main };
