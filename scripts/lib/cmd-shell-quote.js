'use strict';

// When spawnSync runs through the Windows shell, the args array is joined
// onto the command line verbatim (windowsVerbatimArguments): no quoting at
// all, so an argument with a space (an install path under Program Files, a
// script handed to node -e) splits into several and cmd.exe runs something
// else. Quote what double quotes actually neutralize in cmd.exe: whitespace,
// quotes, and shell metacharacters. Deliberately NOT % or !: cmd expands
// %var% (and !var! under delayed expansion) even inside double quotes, so
// including them would only pretend a safety this quoting cannot provide.
// Embedded quotes double, the cmd convention, which the C runtime of the
// program reads back as one quote while cmd.exe stays inside the quoted
// region. An empty argument is kept as an empty pair of quotes, since an
// empty token on the line is no argument at all. A run of backslashes right
// before a quote, embedded or closing, is doubled: the runtime reads a
// backslash before a quote as an escape, so an undoubled run would eat the
// quote and the argument would run into the next. POSIX callers never hit
// this path (shell stays false there).
function quoteForCmdShell(arg) {
  if (arg === '') return '""';
  if (!/[\s"^&|<>()]/.test(arg)) return arg;
  let out = '';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes++;
      continue;
    }
    out += ch === '"' ? '\\'.repeat(backslashes * 2) + '""' : '\\'.repeat(backslashes) + ch;
    backslashes = 0;
  }
  return '"' + out + '\\'.repeat(backslashes * 2) + '"';
}

module.exports = { quoteForCmdShell };
