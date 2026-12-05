#!/usr/bin/env node
'use strict';

// Cursor's stop hook (.cursor/hooks/stop.js) runs this after
// scripts/hooks/session-end.js. That hook already pushes the Team Brain when
// the team asks for it and a state document changed since the last run (the
// first run pushes whatever is new), the way Claude's Stop hook pushes, so a
// second push from here would only run the same sync twice against the same
// remote. This file keeps the name the installed stop hook calls and answers
// nothing: Cursor never receives a follow-up message from here.
const fs = require('node:fs');

try {
  fs.readFileSync(0, 'utf8');
} catch (_) { // NOSONAR: the payload carries nothing this answer needs
  // keep going
}
process.stdout.write('{}');
