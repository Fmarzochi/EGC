#!/usr/bin/env node
'use strict';

// Cursor's stop hook (https://cursor.com/docs/hooks), at the end of each
// agent loop: the Team Brain sync after the turn, when the team asks for it
// and a state file changed since the last run, the way Claude's Stop hook
// pushes. The outcome goes to the EGC log; the answer is always empty, so
// Cursor never receives a follow-up message from here.

const fs = require('node:fs');

async function main() {
  try {
    fs.readFileSync(0, 'utf8');
  } catch (_) { // NOSONAR: the payload carries nothing the push needs
    // keep going
  }
  try {
    const { autosync } = require('../lib/team-autosync');
    await autosync({ reason: 'session-end', onlyIfStateChanged: true });
  } catch (_) { // NOSONAR: a push that could not run is a log line, never a broken turn
    // keep the empty answer
  }
  process.stdout.write('{}');
}

main().catch(() => {
  process.stdout.write('{}');
  process.exit(0);
});
