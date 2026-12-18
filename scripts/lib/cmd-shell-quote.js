'use strict';

// When spawnSync runs through the Windows shell, the args array is joined
// onto the command line verbatim (windowsVerbatimArguments): no quoting at
// all, so an argument with a space (an install path under Program Files, a
// script handed to node -e) splits into several and cmd.exe runs something
// else. Quote what double quotes actually neutralize in cmd.exe: whitespace,
// quotes, and shell metacharacters. Deliberately NOT % or !: cmd expands
// %var% (and !var! under delayed expansion) even inside double quotes, so
// including them would only pretend a safety this quoting cannot provide.
// Embedded quotes double, the cmd convention. An empty argument is kept as
// an empty pair of quotes, since an empty token on the line is no argument
// at all; a run of backslashes at the end is doubled before the closing
// quote, since a backslash right before a quote escapes it and the argument
// would swallow the quote and run into the next. POSIX callers never hit
// this path (shell stays false there).
function quoteForCmdShell(arg) {
  if (arg === '') return '""';
  if (!/[\s"^&|<>()]/.test(arg)) return arg;
  let end = arg.length;
  while (end > 0 && arg[end - 1] === '\\') end--;
  const tail = '\\'.repeat((arg.length - end) * 2);
  return '"' + arg.slice(0, end).replaceAll('"', '""') + tail + '"';
}

module.exports = { quoteForCmdShell };
