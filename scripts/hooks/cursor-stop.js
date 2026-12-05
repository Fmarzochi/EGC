#!/usr/bin/env node
'use strict';

// Cursor's stop hook (.cursor/hooks/stop.js) calls this name, behind its own
// stop:team-brain gate: the Team Brain push after the turn is the shared one
// of team-sync-stop.js (the answer goes out first, then the sync runs when
// the team asks for it, whatever is new on the first run, then only when a
// state document changed since the last run). session-end.js, which the same
// stop hook runs for the session record, leaves the push to this file when
// the payload comes from the Cursor adapter, so one gate controls one push.
require('./team-sync-stop.js');
