#!/bin/bash
# The documented entrypoint is `sh scripts/install.sh`; on systems where sh is
# dash the script re-executes itself under bash, which everything below needs.
# Without bash on the machine it stops here with a plain message instead of
# failing later on the first bash-only construct.
case "${BASH_VERSION:-}" in
  '')
    if command -v bash >/dev/null 2>&1; then
      exec bash "$0" "$@"
    fi
    echo "Error: this installer requires bash; install bash or run it as 'bash scripts/install.sh'." >&2
    exit 1
    ;;
  *) ;;
esac
set -e

# Both of these resolve symlinks (pwd -P). Mixing logical and physical
# paths would break the comparison further down on macOS, where /tmp is a
# symlink to /private/tmp: a repo cloned under /tmp would look like an
# unrelated user project to the installer.
ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd -P)"
# The directory the person ran the installer FROM. Captured here, before the
# first cd (line ~94 already moves to the package root), because the project
# .mcp.json merge near the end must target their project, not the package.
INVOKED_FROM_DIR="$(pwd -P)"

# On Windows via Git Bash/MSYS, $ROOT_DIR is a POSIX-style mount path (e.g.
# /c/Users/x/EGC) that bash and node-run-from-bash understand, but any path
# written into an MCP client's config JSON is read by that client's own
# native Windows node.exe (Claude Desktop, Cursor, etc. are native Windows
# programs, not Git Bash processes) and cannot resolve the /c/... mount
# form. `pwd -W` is MSYS's coreutils extension that prints the Windows-
# native equivalent (C:/Users/x/EGC); use it only for paths destined for a
# written config, never for bash's own cd/test/node invocations below.
case "$(uname -s 2>/dev/null)" in
  MINGW*|MSYS*)
    MCP_ROOT_DIR="$(cd "$ROOT_DIR" && pwd -W)"
    ;;
  *)
    MCP_ROOT_DIR="$ROOT_DIR"
    ;;
esac

# npm strips the root package-lock.json from published tarballs, so a globally
# installed package has no root lockfile (npm already resolved its deps during
# `npm install -g`). The sub-package lockfiles travel via package.json "files",
# so run a pinned `npm ci` wherever a lockfile is present and skip otherwise.
install_deps() {
  if [[ ! -f package-lock.json ]]; then
    return 0
  fi
  if [[ -w . ]]; then
    # The pinned npm ci keeps its lifecycle scripts on purpose: sqlite3's
    # install script is what fetches its prebuilt binary. Under set -e a
    # failure ends the script, so the ERR trap names the directory first.
    trap 'echo "Error: npm ci failed in $(pwd). Re-run with network access, or fix the directory ownership and try again." >&2' ERR
    npm ci --silent
    trap - ERR
    return 0
  fi
  # A read-only directory is the root-owned global npm prefix: `sudo npm
  # install -g @egchq/egc`, then `egc install` as the regular user (the
  # documented Linux flow). npm ci cannot write node_modules here, and with
  # --silent its EACCES used to kill the whole install with a bare exit 243.
  # The published package root already carries every dependency the MCP
  # servers declare, one level up, so confirm that and carry on.
  if node "$ROOT_DIR/scripts/check-mcp-deps.js" "$(pwd)"; then
    echo "  dependencies provided by the package root ($(pwd) is read-only)"
    return 0
  fi
  echo "Error: $(pwd) is not writable and its dependencies are not available from the package root." >&2
  echo "Re-run 'npm install -g @egchq/egc' as the user that owns the npm prefix, or fix the prefix ownership (see docs/installation.md, Permissions)." >&2
  exit 1
}

# Forward --help directly to the Node installer
if [[ "$1" = "--help" || "$1" = "-h" ]]; then
  node "$ROOT_DIR/scripts/install-apply.js" "$@"
  exit $?
fi

echo "EGC install"

# Detect --dry-run flag
DRY_RUN=false
for _arg in "$@"; do
  [[ "$_arg" = "--dry-run" ]] && DRY_RUN=true && break
done

# Mirrors refuseRootUnlessDryRun() in install-apply.js. That guard only runs
# once this script delegates to install-apply.js below, which happens only
# when an install-relevant flag or positional arg is present; a bare `sh
# scripts/install.sh` never delegates and went straight into install_deps,
# npm link, and the MCP server builds below with no root check at all. This
# check sits before every write this script makes, delegating or not.
if [[ "$DRY_RUN" = false && "${EGC_ALLOW_ROOT:-}" != "1" && "$(id -u 2>/dev/null)" = "0" ]]; then
  echo "Error: refusing to install as root." >&2
  echo "Files written as root in your home directory cannot be updated or overwritten by your own account afterwards." >&2
  echo "Run this installer as the regular user. If this is a container provisioned as root by design, set EGC_ALLOW_ROOT=1." >&2
  exit 1
fi

# The prompt library (agents, skills, commands, rules) is opt-in: the bare
# install sets up the engine and asks about the library only at an
# interactive terminal, default no. --prompt-library adds it without
# asking; --no-prompt-library skips the question (CI, provisioning).
PROMPT_LIBRARY=""
_library_failed=false
for _arg in "$@"; do
  case "$_arg" in
    --prompt-library)
      if [[ "$PROMPT_LIBRARY" = no ]]; then echo "Error: --prompt-library and --no-prompt-library cannot be combined" >&2; exit 1; fi
      PROMPT_LIBRARY=yes ;;
    --no-prompt-library)
      if [[ "$PROMPT_LIBRARY" = yes ]]; then echo "Error: --prompt-library and --no-prompt-library cannot be combined" >&2; exit 1; fi
      PROMPT_LIBRARY=no ;;
    *) ;;
  esac
done

# Detect whether we'll delegate to the Node installer below (install-apply.js
# configures the commit-privacy filter itself, so this script must skip its
# own copy of that step when delegating -- otherwise it runs twice).
_has_install_args=false
for _arg in "$@"; do
  case "$_arg" in
    --target|--profile|--modules|--config|--with|--without|--dry-run|--json) _has_install_args=true; break ;;
    *) ;;
  esac
  # positional arg = language/component
  case "$_arg" in -*) ;; *) _has_install_args=true; break ;; esac
done

# Node.js version check. Keep this floor in lockstep with package.json "engines"
# and scripts/preinstall.js, which both require Node 20; a lower gate here would
# let 18/19 reach the better-sqlite3 build and the TypeScript build steps below.
NODE_VERSION=$(node --version 2>/dev/null || echo "v0")
NODE_MAJOR=${NODE_VERSION#v}
NODE_MAJOR=${NODE_MAJOR%%.*}
if [[ "$NODE_MAJOR" -lt 20 ]]; then
  echo "Error: Node.js >= 20 is required (found: $(node --version 2>/dev/null || echo 'not found'))" >&2
  exit 1
fi
echo "  node $(node --version)"

if ! command -v npm >/dev/null 2>&1; then
  echo "Error: npm not found. Install Node.js >= 20 (https://nodejs.org)" >&2
  exit 1
fi
echo "  npm $(npm --version)"

if ! command -v npx >/dev/null 2>&1; then
  echo "Error: npx not found. Install Node.js >= 20 (https://nodejs.org)" >&2
  exit 1
fi

# Optional dependency hints (non-blocking)
if ! command -v uv >/dev/null 2>&1; then
  echo "  Optional dependency not found: uv"
  echo "    Required only for Jira and omega-memory MCP servers."
  echo "    Core EGC installation is unaffected. Install: https://docs.astral.sh/uv/"
fi
if ! command -v python3 >/dev/null 2>&1; then
  echo "  note: python3 not found: evalview MCP server requires it"
fi

if [[ "$DRY_RUN" = false ]]; then
  # Anonymous telemetry: prompt upfront if consent not yet recorded,
  # matching `egc install` ordering and avoiding confusion with the
  # prompt-library prompt at the end (#1730). Only prompt in interactive
  # terminals so headless runs (CI, Docker, pipes) do not permanently write 'no'.
  if [[ -t 0 && -z "${CI:-}" ]]; then
    node "$ROOT_DIR/scripts/lib/telemetry.js" || true
  fi

  # Root dependencies (sqlite3 etc.)
  echo "  installing root dependencies..."
  cd "$ROOT_DIR"
  install_deps
  # The native sqlite3 binary is a prebuilt download; when it cannot load
  # here, EGC runs on its portable engine, so say so once and carry on.
  if ! node "$ROOT_DIR/scripts/check-native-sqlite.js" 2>/dev/null; then
    echo "  note: native sqlite3 unavailable on this machine; EGC uses its portable engine (search falls back to substring matching)."
  fi

  # Point the "egc" command at this checkout, so the "egc doctor" the message
  # at the end of this script tells the user to run (and anything else they
  # type afterward) targets the code that was just installed rather than a
  # stale prior global install left on PATH from an earlier npm publish.
  #
  # A tree already installed by npm must never be linked again just because
  # the active npm prefix changed after it was installed (#1464). The package
  # layout is the stable fact: npm installs @egchq/egc under
  # node_modules/@egchq/egc whatever prefix owns that node_modules tree.
  # A checkout or unpacked source tree stays on the link path so it can
  # outrank a stale egc command left on PATH.
  if [[ ! -e "$ROOT_DIR/.git" && "$ROOT_DIR" == */node_modules/@egchq/egc ]]; then
    echo "  egc command already provided by this npm install"
  else
    echo "  linking the egc command to this checkout..."
    npm link --silent 2>/dev/null || echo "  note: npm link failed (no permission to the global npm prefix?). Run 'npm link' manually, or use 'node scripts/egc.js <command>' from this checkout."
  fi

  # egc-guardian
  echo "  building egc-guardian..."
  GUARDIAN_DIR="$ROOT_DIR/mcp/servers/egc-guardian"
  if [[ ! -d "$GUARDIAN_DIR" ]]; then
    echo "Error: $GUARDIAN_DIR not found" >&2
    exit 1
  fi
  cd "$GUARDIAN_DIR"
  # The published package ships build/ but not src/, so only (re)build from a
  # git checkout where the TypeScript sources are present.
  if [[ -d src ]]; then
    npm_config_include=dev install_deps
    npm run build
  else
    install_deps
  fi

  # egc-memory
  echo "  building egc-memory..."
  MEMORY_DIR="$ROOT_DIR/mcp/servers/egc-memory"
  if [[ ! -d "$MEMORY_DIR" ]]; then
    echo "Error: $MEMORY_DIR not found" >&2
    exit 1
  fi
  cd "$MEMORY_DIR"
  # Published package ships build/ but not src/; only build from a checkout.
  if [[ -d src ]]; then
    npm_config_include=dev install_deps
    npm run build
  else
    install_deps
  fi

  # Initialize database and local directories
  echo "  initializing database..."
  cd "$ROOT_DIR"
  node scripts/bootstrap-state-db.js

  # README promises memory "never gets committed to git" unconditionally,
  # but only `egc init` configured the filter that keeps that promise --
  # this quick-start script (the README's own documented command) never
  # did (2026-08-01 audit finding). Best-effort: must not fail the install.
  # Skipped when delegating to install-apply.js below (--target/--profile/etc.
  # present): that path runs this same setup itself, so running it here too
  # would configure the filter twice (cubic review, PR #1122).
  if [[ "$_has_install_args" != true ]]; then
    node - "$ROOT_DIR" <<'NODEEOF' || echo "  note: commit-privacy filter setup failed (non-fatal)"
const [, , rootDir] = process.argv;
const { applyCommitPrivacyFilterCli } = require(rootDir + '/scripts/lib/memory-filters');
applyCommitPrivacyFilterCli({
  projectDir: process.cwd(),
  scriptPath: rootDir + '/scripts/check-state-leak.js',
  log: m => console.log('  ' + m),
});
NODEEOF
  fi
fi

# Delegate to Node installer only when install-relevant args are present
cd "$ROOT_DIR"
if [[ "$_has_install_args" = true ]]; then
  node scripts/install-apply.js "$@"
fi

[[ "$DRY_RUN" = true ]] && exit 0

# Write harness config template
# The harness config is a convenience copy inside the package directory;
# a read-only global prefix cannot take it and does not need it (egc init
# registers the servers from the install-state), so skip with a note.
if [[ -w "$ROOT_DIR" ]]; then
cat > "$ROOT_DIR/.mcp.egc.json" <<EOF
{
  "mcpServers": {
    "egc-guardian": {
      "command": "node",
      "args": ["$MCP_ROOT_DIR/mcp/servers/egc-guardian/build/index.js"]
    },
    "egc-memory": {
      "command": "node",
      "args": ["$MCP_ROOT_DIR/mcp/servers/egc-memory/build/index.js"]
    }
  }
}
EOF
  echo "  harness config written to .mcp.egc.json"
else
  echo "  note: $ROOT_DIR is read-only; skipping the .mcp.egc.json convenience copy"
fi

# Verify MCP server builds exist
if [[ ! -f "$ROOT_DIR/mcp/servers/egc-guardian/build/index.js" ]]; then
  echo "Error: egc-guardian build missing: run 'cd mcp/servers/egc-guardian && npm run build'" >&2
  exit 1
fi
echo "  ✓ egc-guardian build verified"

if [[ ! -f "$ROOT_DIR/mcp/servers/egc-memory/build/index.js" ]]; then
  echo "Error: egc-memory build missing: run 'cd mcp/servers/egc-memory && npm run build'" >&2
  exit 1
fi
echo "  ✓ egc-memory build verified"

# Prompt library: opt-in. The question is asked only at an interactive
# terminal and defaults to no; --prompt-library answers yes without asking
# and --no-prompt-library skips the question. A headless run (CI, piped
# stdin) skips it with a note, mirroring the Windows installer.
_install_ans="n"
if [[ "$DRY_RUN" = false ]]; then
  if [[ "$PROMPT_LIBRARY" = yes ]]; then
    _install_ans="y"
  elif [[ "$PROMPT_LIBRARY" = no ]]; then
    echo "  prompt library skipped (--no-prompt-library). Run 'egc install --prompt-library' to add it later."
  elif [[ -t 0 && -z "${CI:-}" ]]; then
    printf "\n  Install prompt library? (61 agents, 232 skills, 77 commands) [y/N] "
    read -r _install_ans
    _install_ans="${_install_ans:-n}"
  else
    echo "  note: non-interactive session; skipping the prompt-library step. Run 'egc install --prompt-library' to add it."
  fi
fi
if [[ "$_install_ans" = "Y" || "$_install_ans" = "y" ]]; then
  # One detection list for every tool, shared with the Windows installer:
  # scripts/lib/install/prompt-library.js applies the full profile to each
  # detected home target and runs the remaining per-tool shell scripts.
  # A tool that did not get the library is reported at the end and turns the
  # exit status non-zero, after the engine steps below have all run.
  node "$ROOT_DIR/scripts/install-prompt-library.js" || _library_failed=true
fi

# ── MCP auto-registration ─────────────────────────────────────────────────────

GUARDIAN_BIN="$MCP_ROOT_DIR/mcp/servers/egc-guardian/build/index.js"
MEMORY_BIN="$MCP_ROOT_DIR/mcp/servers/egc-memory/build/index.js"

set +e
echo "  registering MCP servers..."

# One registration list for every entry point. This block used to be a
# hand-written copy of scripts/lib/mcp-register.js, and the copies had
# drifted: Continue.dev and Zed were never registered by the shell
# installers at all, so installing through the shell wired up fewer tools
# than `egc init` did on the same machine. The project .mcp.json is passed
# in because only the shell knows the directory the person invoked it from.
# Claude Code is part of that same list (registered through its own CLI, in
# user scope), so there is no separate call for it here any more. The
# subshell runs the CLI from the directory the person invoked the installer
# in, which is how a project .mcp.json there gets picked up: the script
# itself cd'd to the package root long ago.
(cd "$INVOKED_FROM_DIR" && node "$ROOT_DIR/scripts/lib/mcp-register-cli.js" "$GUARDIAN_BIN" "$MEMORY_BIN")

set -e

# The cognitive protocol comes after the registration: the registration is
# what creates the configuration of a tool that is on PATH but has never been
# run (Claude Code through its own CLI, OpenCode), and the bootstrap finds the
# tools by those folders. Before this order a first install registered the
# servers and only the second run wrote the protocol.
echo "  bootstrapping cognitive protocol..."
node "$ROOT_DIR/scripts/bootstrap-cognitive.js"

# Install git pre-commit hook in a clone (strips egc:state blocks before
# commits), through the helper install.ps1 runs as well.
if [[ "$DRY_RUN" = false ]]; then
  node "$ROOT_DIR/scripts/lib/git-pre-commit-install.js"
fi

# Token Crusher PATH-level binary shim (git, npm, gh, ...). Best-effort: a
# failure here (permission, unsupported shell config, ...) must never abort
# an otherwise successful install. Skipped in --dry-run, same as the rest of
# this section.
if [[ "$DRY_RUN" = false ]]; then
  echo ""
  echo "Installing Token Crusher binary shim..."
  node "$ROOT_DIR/scripts/crusher-shim.js" install || echo "  note: crusher-shim install failed (non-fatal). Run 'node scripts/crusher-shim.js install' manually to retry."
fi

# Final validation, after everything this install writes (registration,
# protocol, shim), so the report describes the install that just finished.
# `egc doctor` exits 1 on warnings, not just errors (by design, for
# standalone and CI use): under this script's `set -e` an untreated non-zero
# exit would abort the lines below on any warning, however minor. This is a
# status report, not a gate: never let it be fatal to the install.
echo ""
node scripts/egc.js doctor --repo-root "$ROOT_DIR" || true

echo ""
echo "Installation complete."
if [[ "$_has_install_args" = false ]]; then
  # The README promises a live dashboard right after installation. The
  # launch/skip decision lives in exactly one place, shouldAutoLaunch()
  # inside the wrapper, so the shell never second-guesses it; the wrapper
  # prints the headless message itself when it declines. (No --dry-run
  # branch here: a dry run exits long before this point.)
  node "$ROOT_DIR/scripts/lib/dashboard-launch-cli.js" "$ROOT_DIR" || true
fi
echo "Re-check anytime with 'egc doctor'."
if [[ "$_library_failed" = true ]]; then
  echo "  prompt library: one or more detected tools did not get it (see the notes above)." >&2
  exit 1
fi
