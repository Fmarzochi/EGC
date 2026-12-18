'use strict';

// When spawnSync runs through the Windows shell, the args array is joined
// onto the command line verbatim (windowsVerbatimArguments): no quoting at
// all, so an argument with a space (an install path under Program Files, a
// script handed to node -e) splits into several and cmd.exe runs something
// else. Quote what double quotes actually neutralize in cmd.exe: whitespace,
// quotes, and shell metacharacters. Deliberately NOT % or !: cmd expands
// %var% (and !var! under delayed expansion) even inside double quotes, so
// including them would only pretend a safety this quoting cannot provide.
// Embedded quotes double, the cmd convention. POSIX callers never hit this
// path (shell stays false there).
function quoteForCmdShell(arg) {
  if (!/[\s"^&|<>()]/.test(arg)) return arg;
  return '"' + arg.replaceAll('"', '""') + '"';
}

module.exports = { quoteForCmdShell };
