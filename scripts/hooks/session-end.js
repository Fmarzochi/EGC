#!/usr/bin/env node
/**
 * Stop Hook (Session End) - Persist learnings during active sessions
 *
 * Cross-platform (Windows, macOS, Linux)
 *
 * Runs on Stop events (after each response). Extracts a meaningful summary
 * from the session transcript (via stdin JSON transcript_path) and updates a
 * session file for cross-session continuity.
 */

const path = require('node:path');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const {
  getSessionsDir,
  getDateString,
  getTimeString,
  getSessionIdShort,
  sanitizeSessionId,
  getProjectName,
  ensureDir,
  readFile,
  writeFile,
  runCommand,
  stripAnsi,
  log
} = require('../lib/utils');
const { readHookStdin } = require('../lib/hook-stdin');
// The Team Brain sync around the session ships with the hooks runtime; an
// install recorded before it existed has no copy until egc repair refreshes
// it, and then the session ends without a sync instead of the hook failing.
let autosync = async (_options) => ({ ran: false, why: 'unavailable' });
let wouldSync = (_options) => false;
try {
  ({ autosync, wouldSync } = require('../lib/team-autosync'));
} catch {
  // an older install without the helper: no sync, no crash
}

const SUMMARY_START_MARKER = '<!-- EGC:SUMMARY:START -->';
const SUMMARY_END_MARKER = '<!-- EGC:SUMMARY:END -->';
const SESSION_SEPARATOR = '\n---\n';

function extractUserMessage(entry) {
  if (entry.type !== 'user' && entry.role !== 'user' && entry.message?.role !== 'user') {
    return '';
  }
  const rawContent = entry.message?.content ?? entry.content;
  let text;
  if (typeof rawContent === 'string') {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    text = rawContent.map(c => c?.text ?? '').join(' ');
  } else {
    text = '';
  }
  return stripAnsi(text).trim();
}

function extractDirectToolUse(entry, toolsUsed, filesModified) {
  if (entry.type !== 'tool_use' && !entry.tool_name) return;
  const toolName = entry.tool_name || entry.name || '';
  if (toolName) toolsUsed.add(toolName);
  const filePath = entry.tool_input?.file_path || entry.input?.file_path || '';
  if (filePath && (toolName === 'Edit' || toolName === 'Write')) {
    filesModified.add(filePath);
  }
}

function extractAssistantBlockToolUse(entry, toolsUsed, filesModified) {
  if (entry.type !== 'assistant' || !Array.isArray(entry.message?.content)) return;
  for (const block of entry.message.content) {
    if (block.type !== 'tool_use') continue;
    const toolName = block.name || '';
    if (toolName) toolsUsed.add(toolName);
    const filePath = block.input?.file_path || '';
    if (filePath && (toolName === 'Edit' || toolName === 'Write')) {
      filesModified.add(filePath);
    }
  }
}

/**
 * Extract a meaningful summary from the session transcript.
 * Reads the JSONL transcript and pulls out key information:
 * - User messages (tasks requested)
 * - Tools used
 * - Files modified
 */
function extractSessionSummary(transcriptPath) {
  const content = readFile(transcriptPath);
  if (!content) return null;

  const lines = content.split('\n').filter(Boolean);
  const userMessages = [];
  const toolsUsed = new Set();
  const filesModified = new Set();
  let parseErrors = 0;

  for (const line of lines) {
    try {
      const entry = JSON.parse(line);

      const userText = extractUserMessage(entry);
      if (userText) {
        userMessages.push(userText.slice(0, 200));
      }

      extractDirectToolUse(entry, toolsUsed, filesModified);
      extractAssistantBlockToolUse(entry, toolsUsed, filesModified);
    } catch {
      parseErrors++;
    }
  }

  if (parseErrors > 0) {
    log(`[SessionEnd] Skipped ${parseErrors}/${lines.length} unparseable transcript lines`);
  }

  if (userMessages.length === 0) return null;

  return {
    userMessages: userMessages.slice(-10),
    toolsUsed: Array.from(toolsUsed).slice(0, 20),
    filesModified: Array.from(filesModified).slice(0, 30),
    totalMessages: userMessages.length
  };
}

let stdinData = '';
readHookStdin(({ raw }) => {
  stdinData = raw;
  runMain();
});

function runMain() {
  main().catch(() => {
    console.error('[SessionEnd] Unexpected error');
    process.exit(1);
  });
}

function getSessionMetadata() {
  const branchResult = runCommand('git rev-parse --abbrev-ref HEAD');

  return {
    project: getProjectName() || 'unknown',
    branch: branchResult.success ? branchResult.output : 'unknown',
    worktree: process.cwd()
  };
}

function extractHeaderField(header, label) {
  const match = new RegExp(String.raw`\*\*${escapeRegExp(label)}:\*\*\s*(.+)$`, 'm').exec(header);
  return match ? match[1].trim() : null;
}

function buildSessionHeader(today, currentTime, metadata, existingContent = '') {
  const headingMatch = existingContent.match(/^#\s+.+$/m); // NOSONAR: superlinear risk accepted: input is repo-owned or local state content, never network-controlled
  const heading = headingMatch ? headingMatch[0] : `# Session: ${today}`;
  const date = extractHeaderField(existingContent, 'Date') || today;
  const started = extractHeaderField(existingContent, 'Started') || currentTime;
  const commits = Array.isArray(metadata.commits) ? metadata.commits : [];

  return [
    heading,
    `**Date:** ${date}`,
    `**Started:** ${started}`,
    `**Last Updated:** ${currentTime}`,
    `**Project:** ${metadata.project}`,
    `**Branch:** ${metadata.branch}`,
    `**Worktree:** ${metadata.worktree}`,
    ...(commits.length > 0 ? ['**Commits:**', ...commits.map(line => `- ${line}`)] : []),
    ''
  ].join('\n');
}

const MAX_SESSION_COMMITS = 30;
// The two git calls of the commit list and the Team Brain sync that follows
// the save share this budget, well inside the 30 seconds the hook runner
// gives the whole hook. A loaded machine (a CI runner on Windows, a disk
// being scanned) can take seconds for a log over every branch, and a call
// cut short leaves the list empty.
const SESSION_COMMITS_GIT_BUDGET_MS = 15000;
// Less than this left of the budget and the sync is not started: the MCP
// handshake alone takes longer, and a sync cut short does nothing.
const MIN_AUTOSYNC_BUDGET_MS = 2000;
// S4036: prefer fixed git locations over a PATH lookup, as check-state-leak.js
// does; the bare name is the last resort for layouts like nix or portable Git.
const GIT_BIN = [
  '/usr/bin/git',
  '/usr/local/bin/git',
  '/opt/homebrew/bin/git',
  String.raw`C:\Program Files\Git\cmd\git.exe`,
].find(candidate => fs.existsSync(candidate)) || 'git';
const SESSION_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const SESSION_TIME_PATTERN = /^\d{2}:\d{2}$/;

// The session start recorded in an existing header, or null when it is
// missing or not in the shape this hook writes.
function sessionStartOf(content) {
  const date = extractHeaderField(content, 'Date');
  const started = extractHeaderField(content, 'Started');
  return date && started && SESSION_DATE_PATTERN.test(date) && SESSION_TIME_PATTERN.test(started)
    ? { date, started }
    : null;
}

// The commits the person made in this repository since the session started
// (the header's Date and Started, local time), on every branch, without
// merges or other authors, so the next session knows what was delivered.
// --since reads the commit date, which a rebase or an amend renews, so work
// authored before the session is dropped by its author date as well. git
// runs with separate arguments and the email as a fixed string; any failure
// (no git, not a repository, a call that ran out of time) leaves the list
// empty and says so on stderr, so a lost list can be traced.
function getSessionCommits(start, deadline = Date.now() + SESSION_COMMITS_GIT_BUDGET_MS) {
  const git = args => execFileSync(GIT_BIN, args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: Math.max(1, deadline - Date.now())
  }).trim();
  const startSeconds = new Date(`${start.date}T${start.started}:00`).getTime() / 1000;
  try {
    const email = git(['config', 'user.email']);
    if (!email) return [];
    const output = git([
      'log', '--all', '--no-merges', '--fixed-strings',
      `--since=${start.date} ${start.started}`,
      `--author=<${email}>`,
      '-n', String(MAX_SESSION_COMMITS),
      '--format=%at %h %s'
    ]);
    return output
      .split('\n')
      .map(line => /^(\d+) (.+)$/.exec(line))
      .filter(match => match && Number(match[1]) >= startSeconds)
      .map(match => match[2]);
  } catch (error) {
    process.stderr.write(`[SessionEnd] commit list skipped: ${gitFailureReason(error)}\n`);
    return [];
  }
}

// Why a git call of the commit list failed: the time budget, git's own first
// line of diagnostics (not a repository, bad config), or its exit status.
// Never the command line, which carries the email.
function gitFailureReason(error) {
  if (error?.code === 'ETIMEDOUT') {
    return `git took longer than ${SESSION_COMMITS_GIT_BUDGET_MS}ms`;
  }
  const diagnostic = String(error?.stderr || '').split('\n').find(line => line.trim());
  if (diagnostic) return diagnostic.trim();
  if (typeof error?.status === 'number') return `git exited with status ${error.status}`;
  return String(error?.code || 'git failed');
}

function mergeSessionHeader(content, today, currentTime, metadata) {
  const separatorIndex = content.indexOf(SESSION_SEPARATOR);
  if (separatorIndex === -1) {
    return null;
  }

  const existingHeader = content.slice(0, separatorIndex);
  const body = content.slice(separatorIndex + SESSION_SEPARATOR.length);
  const nextHeader = buildSessionHeader(today, currentTime, metadata, existingHeader);
  return `${nextHeader}${SESSION_SEPARATOR}${body}`;
}

function resolveTranscriptPath(stdin) {
  // Parse stdin JSON to get transcript_path; fall back to env var on missing,
  // empty, or non-string values as well as on malformed JSON.
  try {
    const input = JSON.parse(stdin);
    if (input && typeof input.transcript_path === 'string' && input.transcript_path.length > 0) {
      return input.transcript_path;
    }
  } catch {
    // Malformed stdin: fall through to the env-var fallback below.
  }
  const envPath = process.env.GEMINI_TRANSCRIPT_PATH;
  return typeof envPath === 'string' && envPath.length > 0 ? envPath : null;
}

function resolveShortId(transcriptPath) {
  // Derive shortId from transcript_path UUID when available, using the SAME
  // last-8-chars convention as getSessionIdShort(sessionId.slice(-8)). This keeps
  // backward compatibility for normal sessions (the derived shortId matches what
  // getSessionIdShort() would have produced from the same UUID), while making
  // every session map to a unique filename based on its own transcript UUID.
  //
  // Without this, a parent session and any `egc -p ...` subprocess spawned by
  // another Stop hook share the project-name fallback filename, and the subprocess
  // overwrites the parent's summary. See issue #1494 for full repro details.
  if (transcriptPath) {
    const m = path.basename(transcriptPath).match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
    if (m) {
      return sanitizeSessionId(m[1].slice(-8).toLowerCase());
    }
  }
  return getSessionIdShort();
}

function injectSummaryIntoContent(updatedContent, summary) {
  const summaryBlock = buildSummaryBlock(summary);
  if (updatedContent.includes(SUMMARY_START_MARKER) && updatedContent.includes(SUMMARY_END_MARKER)) {
    return updatedContent.replace(
      new RegExp(String.raw`${escapeRegExp(SUMMARY_START_MARKER)}[\s\S]*?${escapeRegExp(SUMMARY_END_MARKER)}`),
      summaryBlock
    );
  }
  // Migration path for files created before summary markers existed.
  return updatedContent.replace(
    /## (?:Session Summary|Current State)[\s\S]*$/,
    `${summaryBlock}\n\n### Notes for Next Session\n-\n\n### Context to Load\n\`\`\`\n[relevant files]\n\`\`\`\n`
  );
}

function updateExistingSession(sessionFile, today, currentTime, sessionMetadata, summary, deadline) {
  const existing = readFile(sessionFile);
  let updatedContent = existing;

  if (existing) {
    const start = sessionStartOf(existing);
    const metadata = start ? { ...sessionMetadata, commits: getSessionCommits(start, deadline) } : sessionMetadata;
    const merged = mergeSessionHeader(existing, today, currentTime, metadata);
    if (merged) {
      updatedContent = merged;
    } else {
      log('[SessionEnd] Failed to normalize session file header');
    }
  }

  if (summary && updatedContent) {
    updatedContent = injectSummaryIntoContent(updatedContent, summary);
  }

  if (updatedContent) writeFile(sessionFile, updatedContent);
  log('[SessionEnd] Updated session file');
}

function createNewSession(sessionFile, today, currentTime, sessionMetadata, summary) {
  const summarySection = summary
    ? `${buildSummaryBlock(summary)}\n\n### Notes for Next Session\n-\n\n### Context to Load\n\`\`\`\n[relevant files]\n\`\`\``
    : `## Current State\n\n[Session context goes here]\n\n### Completed\n- [ ]\n\n### In Progress\n- [ ]\n\n### Notes for Next Session\n-\n\n### Context to Load\n\`\`\`\n[relevant files]\n\`\`\``;

  const template = `${buildSessionHeader(today, currentTime, sessionMetadata)}${SESSION_SEPARATOR}${summarySection}\n`;
  writeFile(sessionFile, template);
  log('[SessionEnd] Created session file');
}

// The Cursor adapter marks the payload it hands over (`_cursor`), and Cursor's
// stop hook runs cursor-stop.js for the Team Brain push behind a gate of its
// own, so this hook leaves the push to it there: one gate, one push.
function pushBelongsToHost(stdin) {
  try {
    const input = JSON.parse(stdin);
    return Boolean(input && typeof input === 'object' && input._cursor);
  } catch {
    return false;
  }
}

// The Team Brain sync after the state is saved, inside what is left of the
// hook's budget, only when the team configuration asks for it and a state
// file changed since the last run. A sync that fails or has no budget is
// said once on stderr; the session ends either way, and the outcome is in
// the EGC log.
async function syncTeamState(deadline) {
  const budgetMs = deadline - Date.now();
  if (budgetMs < MIN_AUTOSYNC_BUDGET_MS) {
    // Nothing is started and nothing is recorded, so the next hook with a
    // budget still sees the state as changed and runs the sync.
    if (wouldSync({ onlyIfStateChanged: true })) log('[SessionEnd] team autosync did not complete: no budget left after the commit list');
    return;
  }
  const outcome = await autosync({ reason: 'session-end', onlyIfStateChanged: true, budgetMs });
  if (outcome.ran && !outcome.ok) log(`[SessionEnd] team autosync did not complete: ${outcome.detail}`);
}

async function main() {
  const deadline = Date.now() + SESSION_COMMITS_GIT_BUDGET_MS;
  const transcriptPath = resolveTranscriptPath(stdinData);
  const sessionsDir = getSessionsDir();
  const today = getDateString();
  const shortId = resolveShortId(transcriptPath);
  const sessionFile = path.join(sessionsDir, `${today}-${shortId}-session.tmp`);
  const sessionMetadata = getSessionMetadata();

  ensureDir(sessionsDir);

  const currentTime = getTimeString();

  let summary = null;
  if (transcriptPath) {
    if (fs.existsSync(transcriptPath)) {
      summary = extractSessionSummary(transcriptPath);
    } else {
      log('[SessionEnd] Transcript not found');
    }
  }

  if (fs.existsSync(sessionFile)) {
    updateExistingSession(sessionFile, today, currentTime, sessionMetadata, summary, deadline);
  } else {
    createNewSession(sessionFile, today, currentTime, sessionMetadata, summary);
  }

  if (!pushBelongsToHost(stdinData)) await syncTeamState(deadline);
  process.exit(0);
}

function buildSummarySection(summary) {
  let section = '## Session Summary\n\n';

  // Tasks (from user messages: collapse newlines and escape backticks to prevent markdown breaks)
  section += '### Tasks\n';
  for (const msg of summary.userMessages) {
    section += `- ${msg.replaceAll('\\', '\\\\').replaceAll('\n', ' ').replaceAll('`', '\\`')}\n`;
  }
  section += '\n';

  // Files modified
  if (summary.filesModified.length > 0) {
    section += '### Files Modified\n';
    for (const f of summary.filesModified) {
      section += `- ${f.replaceAll('\\', '\\\\').replaceAll('`', '\\`')}\n`;
    }
    section += '\n';
  }

  // Tools used
  if (summary.toolsUsed.length > 0) {
    section += `### Tools Used\n${summary.toolsUsed.map(t => t.replaceAll('\\', '\\\\').replaceAll('`', '\\`')).join(', ')}\n\n`;
  }

  section += `### Stats\n- Total user messages: ${summary.totalMessages}\n`;

  return section;
}

function buildSummaryBlock(summary) {
  return `${SUMMARY_START_MARKER}\n${buildSummarySection(summary).trim()}\n${SUMMARY_END_MARKER}`;
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}
