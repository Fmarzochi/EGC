'use strict';

/**
 * A stand-in for a tool a hook runs (a formatter, gofmt, ruff, npx): a shell
 * script that records its own path and its arguments to the file
 * FAKE_TOOL_LOG names, one per line with an empty line after the call,
 * prints FAKE_TOOL_STDOUT when it is set, and exits with FAKE_TOOL_EXIT
 * (0 unless set). POSIX only: the suites that use it skip on Windows.
 */

const fs = require('fs');
const path = require('path');

const SCRIPT = [
  '#!/bin/sh',
  'printf "%s\\n" "$0" "$@" >> "$FAKE_TOOL_LOG"',
  'printf "\\n" >> "$FAKE_TOOL_LOG"',
  'if [ -n "$FAKE_TOOL_STDOUT" ]; then printf "%s\\n" "$FAKE_TOOL_STDOUT"; fi',
  'exit "${FAKE_TOOL_EXIT:-0}"',
  '',
].join('\n');

// Writes the stand-in as `name` under `dir`, executable by its owner alone,
// and returns its path.
function writeFakeTool(dir, name) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, SCRIPT, { mode: 0o700 });
  return file;
}

// The calls recorded in a log: one array per call, the path of the tool
// first and its arguments after it.
function readCalls(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, 'utf8')
    .split('\n\n')
    .map(block => block.split('\n').filter(Boolean))
    .filter(call => call.length > 0);
}

module.exports = { writeFakeTool, readCalls };
