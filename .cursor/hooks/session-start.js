#!/usr/bin/env node
// Cursor's sessionStart hook: the EGC runtime restores the project memory,
// pulling the Team Brain first when the team asks for it, and the answer goes
// back to Cursor as additional_context. The answer is JSON and nothing else:
// Cursor reads it, so the payload is never echoed back as the answer.
const { readStdin, runExistingHook, hookEnabled } = require('./adapter');

// The last JSON line the runtime wrote; anything else it printed is not for
// Cursor. No answer means nothing to add.
function answerOf(stdout) {
  const lines = String(stdout || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i].startsWith('{')) continue;
    try {
      JSON.parse(lines[i]);
      return lines[i];
    } catch (_) {
      // not the answer, keep looking
    }
  }
  return '{}';
}

readStdin()
  .then(raw => {
    if (!hookEnabled('session:start', ['minimal', 'standard', 'strict'])) {
      process.stdout.write('{}');
      return;
    }
    const stdout = runExistingHook('cursor-session-start.js', raw || '{}', { capture: true, timeoutMs: 40000 });
    process.stdout.write(answerOf(stdout));
  })
  .catch(() => {
    process.stdout.write('{}');
    process.exit(0);
  });
