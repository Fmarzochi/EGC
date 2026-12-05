#!/usr/bin/env node
'use strict';

// Cursor's sessionStart hook (https://cursor.com/docs/hooks). Cursor names
// the project by its workspace roots and reads the answer's
// additional_context into the conversation; the shared adapter syncs the
// Team Brain when the team asks for it, restores the state and emits
// telemetry, as it does for Claude and OpenCode.

const fs = require('node:fs');

function readPayload() {
  try {
    const parsed = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch (_) { // NOSONAR: a missing or malformed payload starts the session without context
    // fall through to the empty payload
  }
  return {};
}

// The first workspace root is the project; a project hook runs from the
// project root, so the working directory stands in when there is none.
function workspaceRoot(payload) {
  const roots = Array.isArray(payload.workspace_roots) ? payload.workspace_roots : [];
  return roots.find(root => typeof root === 'string' && root.length > 0) || process.cwd();
}

function sessionId(payload) {
  for (const value of [payload.session_id, payload.conversation_id]) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

async function main() {
  const payload = readPayload();
  let restored = { host: 'cursor', context: '' };
  try {
    const { runSessionStartAdapter } = require('../lib/session-start-adapter');
    restored = await runSessionStartAdapter({
      host: 'cursor',
      input: { cwd: workspaceRoot(payload), session_id: sessionId(payload), hook_event_name: 'SessionStart' },
    });
  } catch (_) { // NOSONAR: never block Cursor session startup
    // Keep the empty fallback above.
  }

  const context = typeof restored.context === 'string' ? restored.context : '';
  process.stdout.write(JSON.stringify(context ? { additional_context: context } : {}));
}

// Fail open: a startup that cannot restore the context still lets the
// session begin.
main().catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
