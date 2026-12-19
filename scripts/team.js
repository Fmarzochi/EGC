#!/usr/bin/env node

const path = require('node:path');
const crypto = require('node:crypto');
const fs = require('node:fs');

const os = require('node:os');
const readline = require('node:readline');
const { execFileSync, spawnSync } = require('node:child_process');

const { callMcpTool: callMemoryTool } = require('./lib/team-mcp-client');
const { NOT_BUILT, loadRelay } = require('./lib/relay-module');
const { teamConfigPath, readTeamConfig, publishTeamConfigText, writeTeamConfig, makePrivate } = require('./lib/team-config');
const { lastAutosync, clearAutosyncStamp } = require('./lib/team-autosync');

const MEMORY_SERVER_SCRIPT = path.join(__dirname, '..', 'mcp', 'servers', 'egc-memory', 'build', 'index.js');
const TEAM_CONFIG_PATH = teamConfigPath();
// The sync checkout the memory server keeps next to the configuration.
const TEAM_SYNC_DIR = path.join(os.homedir(), '.egc', 'team-sync');
// The longest delay a Node timer takes; a larger one fires at once.
const MAX_TIMER_MS = 2147483647;
// How long one call to the memory server may take; a remote on a slow link
// can be given more through EGC_TEAM_CALL_TIMEOUT_MS (milliseconds).
const MCP_CALL_TIMEOUT_MS = callBudget(process.env.EGC_TEAM_CALL_TIMEOUT_MS, 60000);

// A budget is a whole number of milliseconds, above zero and within what a
// timer can hold; anything else is the default.
function callBudget(raw, fallback) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) return fallback;
  const parsed = Number(raw.trim());
  return parsed > 0 && parsed <= MAX_TIMER_MS ? parsed : fallback;
}
// What a server that took the call and never answered most often waited
// for: a git that stopped to ask something no one could answer inside the
// server. A handshake that never came back is not git's doing.
const GIT_PROMPT_HINT = 'A git remote that asks a question (an unknown host key, a key passphrase, a credential) cannot be answered inside the server: '
  + 'run "git ls-remote <remote>" once in a terminal and answer it there, or give git a key or a credential helper that needs no prompt.';

// Prints the hint after a timeout of the call itself; a server that never
// answered the handshake ran no git.
function printPromptHint(err, print) {
  if (err.isTimeout && err.initialized) print(GIT_PROMPT_HINT);
}

// Resolve absolute git path once at startup to avoid PATH-reliance.
function resolveGitBin() {
  const lookupCmd = process.platform === 'win32' ? 'where' : 'which';
  let output;
  try {
    output = execFileSync(lookupCmd, ['git'], { encoding: 'utf-8', stdio: 'pipe' });
  } catch (err) {
    throw new Error(`git executable not found. Install git and ensure it is on PATH. ${err.message}`, { cause: err });
  }
  const gitPath = output.split('\n').map(s => s.trim()).find(Boolean);
  if (!gitPath || !path.isAbsolute(gitPath)) {
    throw new Error(`git executable not found at an absolute path (got: ${gitPath || 'none'})`);
  }
  return gitPath;
}

const GIT_BIN = resolveGitBin();

function safeGit(args, cwd) {
  return execFileSync(GIT_BIN, args, {
    cwd,
    stdio: 'pipe',
    encoding: 'utf-8',
  }).trim();
}

function showHelp() {
  console.log(`
EGC Team Memory: Sync state across teammates

Usage:
  egc team host [--dir <path>] [--branch <branch>] [--no-init] [--no-autosync]
  egc team init --backend <backend> --remote <url> [--branch <branch>] [--key [<hex>]] [--no-autosync]
  egc team invite [--port <n>] [--host <address>] [--no-announce] [--vault-address <host[:port]>]
  egc team join [<host:port>]
  egc team sync
  egc team autosync on|off
  egc team leave
  egc team status

Commands:
  host      Make this machine the vault of the team: a bare git repository under ~/.egc (or --dir),
            the address the other machines use for it over SSH, and the team initialized here against
            it in the same step, key included (--no-init makes the vault and prints the addresses alone)
  init      Configure a sync backend (e.g. git) and a remote URL
  invite    Hand the team to a new machine of yours by a short code: both screens show the same six
            digits, you confirm on both, and the key crosses sealed by the exchange (no key to copy)
  join      Join the team of your other machine by a short code: finds its invitation on the local
            network, or takes its address
  sync      Pull the teammates' sealed state, merge it, and push local state sealed with the team key
  autosync  Turn the sync around the session on or off: a sync when a session starts, before the
            state is read, and one after a response that changed the state (on from init)
  leave     Remove the configuration, the key and the sync checkout of this machine; the state
            files of this machine and the sealed state on the remote stay
  status    Show last sync time, conflict count, the autosync switch and its last run, and health

Options:
  --backend   Sync backend type (default: git)
  --remote    Remote URL for the sync storage
  --key       Team key (64 hex) shared by the member who initialized the team; alone, it asks for the
              key without showing it (nothing in the process list or the shell history); omit it to
              create a new team
  --branch    Git branch to use (default: main)
  --no-autosync  Leave the sync around the session off at init (it is on otherwise)
  --dir       Where egc team host makes the vault (default: ~/.egc/team-vault.git)
  --no-init   egc team host makes the vault and prints the addresses without touching the team of this machine

Examples:
  egc team host                        # this machine is the vault: repository, addresses, team and key
  egc team host --dir /srv/egc-vault.git --no-init
  egc team init --backend git --remote git@github.com:org/egc-memory
  egc team init --backend git --remote git@github.com:org/egc-memory --branch team
  egc team init --backend git --remote git@github.com:org/egc-memory --key   # asks for the key, not shown
  egc team init --backend git --remote git@github.com:org/egc-memory --key <hex> --no-autosync
  egc team invite                      # on a machine of the team
  egc team join                        # on the new machine, same network
  egc team join 192.168.1.50:51234     # where the invitation is not found by itself
  egc team sync
  egc team autosync off
  egc team leave
  egc team status
`);
}

/**
 * One MCP session with the built memory server (scripts/lib/team-mcp-client.js
 * holds the session); a server that is not built ends the command here, since
 * nothing below can run without it.
 */
function callMcpTool(toolName, args) {
  if (!fs.existsSync(MEMORY_SERVER_SCRIPT)) {
    console.error(`Memory server not built. Run "npm run build" in mcp/servers/egc-memory/`);
    process.exit(1);
  }
  return callMemoryTool(toolName, args, { serverScript: MEMORY_SERVER_SCRIPT, timeoutMs: MCP_CALL_TIMEOUT_MS });
}

function optionValue(args, name, fallback) {
  const index = args.indexOf(name);
  return index === -1 ? fallback : args[index + 1];
}

// The key of the team for an init: given on the command line; typed without
// echo when `--key` comes alone, so it reaches neither the process list nor
// the shell history; or made here for a new team, so the config is complete
// even when the memory server cannot be reached right now. A value that is
// not a key ends the command.
async function teamKeyForInit(args) {
  const keyIndex = args.indexOf('--key');
  if (keyIndex === -1) return { teamKey: crypto.randomBytes(32).toString('hex'), provided: false };
  const given = args[keyIndex + 1];
  const asked = given === undefined || given.startsWith('--');
  const teamKey = asked ? (await readHidden('Team key (64 hexadecimal characters, not shown): ')).trim() : given;
  if (!TEAM_KEY_RE.test(teamKey)) {
    console.error(asked
      ? 'Error: the key typed is not 64 hexadecimal characters (the key shared by the member who initialized the team)'
      : 'Error: --key must be followed by 64 hexadecimal characters (the key shared by the member who initialized the team), or given alone to type the key without showing it');
    process.exit(1);
  }
  return { teamKey, provided: true };
}

async function handleInit(args) {
  const backend = optionValue(args, '--backend', 'git');
  const remote = optionValue(args, '--remote', null);
  const branch = optionValue(args, '--branch', 'main');
  // The remote is checked before any prompt: a missing option is told at
  // once, not after the person typed a key.
  if (!remote) {
    console.error('Error: --remote is required for team init');
    process.exit(1);
  }
  const { teamKey, provided } = await teamKeyForInit(args);

  // On from init: the sync around the session is what a team of machines is
  // for; --no-autosync leaves it off on a machine that syncs by hand.
  const autosync = !args.includes('--no-autosync');
  const config = autosync ? { backend, remote, branch, teamKey, autosync } : { backend, remote, branch, teamKey };
  // The configuration this command found, put back when the server refuses
  // the init: a sync must not run with a remote or a branch the checkout
  // does not follow.
  const previous = fs.existsSync(TEAM_CONFIG_PATH) ? fs.readFileSync(TEAM_CONFIG_PATH) : null;

  writeTeamConfig(config);
  const report = () => {
    console.log(`Team initialized:
  Backend: ${backend}
  Remote:  ${displayRemote(remote)}
  Branch:  ${branch}
  Autosync: ${autosync ? 'on' : 'off'}
  Config:  ${TEAM_CONFIG_PATH}`);
    if (!provided) {
      console.log(`Team key (share it out of band; teammates join with --key):\n  ${teamKey}`);
    }
  };

  // The switch on top of whatever the server wrote: the server writes the
  // configuration it was given, without it, whether it answered or timed
  // out after writing. The record of the last automatic run belongs to the
  // team before, so it goes.
  const settle = () => {
    if (autosync) writeTeamConfig({ ...(readTeamConfig() ?? config), autosync: true });
    clearAutosyncStamp();
  };

  // Now try to connect and set up via MCP tool.
  try {
    const result = await callMcpTool('team_init', { backend, remote, branch, team_key: teamKey });
    settle();
    report();
    if (result) {
      console.log('Sync backend configured successfully.');
    }
  } catch (err) {
    // A refusal by the server (a remote it cannot read, a checkout that
    // follows another remote or branch) is a failure of the init itself,
    // not of the server being away: the configuration goes back to what it
    // was, and the cause has to be fixed before anything can sync.
    if (err.isToolError) {
      restoreTeamConfig(previous);
      console.error(`Error: ${err.message}`);
      console.error(previous === null ? 'No configuration was written.' : 'The previous configuration was kept.');
      process.exit(1);
    }
    settle();
    report();
    console.log(`Note: Memory server setup returned: ${err.message}`);
    printPromptHint(err, console.log);
    console.log('The config file is saved. Run "egc team sync" to start syncing.');
  }
}

// `egc team host`: this machine becomes the vault of the team. A bare git
// repository is made under the home (or at --dir) on the branch named, and
// the addresses are printed: the path for this machine and the SSH address
// the other machines use (they reach this one over SSH, with a key of theirs
// authorized here). When this machine has no team yet, the team is
// initialized here against the vault in the same command, key included, so
// the first machine is done in one step; --no-init leaves that out. A vault
// already there is kept as it is and its addresses are printed again.
async function handleHost(args) {
  const dirOption = optionWithValue(args, '--dir');
  const branchOption = optionWithValue(args, '--branch');
  const dir = path.resolve(dirOption.value ?? path.join(os.homedir(), '.egc', 'team-vault.git'));
  const state = vaultState(dir);
  if (state === 'other') {
    console.error(`Error: ${dir} exists and is neither empty nor a bare git repository. Choose another place with --dir.`);
    process.exit(1);
  }
  const branch = hostBranch(dir, state, branchOption.value);
  if (state === 'absent') makeVault(dir, branch);
  // An invitation comes from a machine that is in the team: this one, once
  // the init below ran or when it was in a team already, not with --no-init
  // on a machine without one.
  const noInit = args.includes('--no-init');
  printVault(dir, branch, { alreadyThere: state === 'bare', teamHere: !noInit || fs.existsSync(TEAM_CONFIG_PATH) });
  if (noInit) return;
  await initTeamHere(dir, branch, args.includes('--no-autosync'));
}

// The branch of the vault: the one asked for, the one a vault already there
// is on, or main. A name git refuses is refused here, before anything is
// made, and a vault already there is not moved to another branch.
function hostBranch(dir, state, asked) {
  if (asked !== null && !isBranchName(asked)) {
    console.error(`Error: "${asked}" is not a branch name git accepts.`);
    process.exit(1);
  }
  const current = state === 'bare' ? vaultBranch(dir) : null;
  if (current !== null && asked !== null && asked !== current) {
    console.error(`Error: the vault at ${dir} is on branch ${current}, not ${asked}. Run without --branch to use it as it is, or choose another place with --dir.`);
    process.exit(1);
  }
  return asked ?? current ?? 'main';
}

// The bare repository, kept to the account as ~/.egc is: the names in the
// vault say which repositories and branches the person works on.
function makeVault(dir, branch) {
  // The parents are made as the system makes them; only the vault is kept
  // to the account.
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.mkdirSync(dir, { mode: 0o700 });
  }
  if (!makePrivate(dir, 0o700, { directory: true })) {
    console.error(`Note: the vault at ${dir} could not be kept to your account (the permissions were not taken); check them by hand.`);
  }
  safeGit(['init', '--bare', '-q'], dir);
  safeGit(['symbolic-ref', 'HEAD', `refs/heads/${branch}`], dir);
}

function printVault(dir, branch, { alreadyThere, teamHere }) {
  const branchFlag = branch === 'main' ? '' : ` --branch ${quoteArgument(branch)}`;
  const others = remoteForOthers(dir);
  const invitation = teamHere ? ', or egc team join from an invitation of this machine (egc team invite)' : '';
  console.log(`Team vault on this machine${alreadyThere ? ' (already there)' : ''}:
  Vault:   ${dir}
  Branch:  ${branch}
  Here:    egc team init --backend git --remote ${quoteArgument(dir)}${branchFlag}
  Others:  egc team init --backend git --remote ${quoteArgument(others.remote)}${branchFlag} --key
           (the key typed, not shown)${invitation}
${others.note}`);
}

// The team of this machine, initialized against the vault unless the machine
// is in a team already; a configuration that cannot be read is said as
// such, and left for the person.
async function initTeamHere(dir, branch, noAutosync) {
  if (fs.existsSync(TEAM_CONFIG_PATH)) {
    const config = readTeamConfig();
    if (!config) {
      console.error(`Error: ${TEAM_CONFIG_PATH} is not a readable team configuration. The vault is ready; inspect or repair that file by hand before this machine joins it.`);
      process.exit(1);
    }
    console.log(`This machine is already in a team (remote: ${displayRemote(config.remote || 'none')}): the vault is ready and the team was left as it is.`);
    return;
  }
  const initArgs = ['--backend', 'git', '--remote', dir, '--branch', branch];
  if (noAutosync) initArgs.push('--no-autosync');
  await handleInit(initArgs);
}

// An option that takes a value: the value, or null when the option is not
// given. An option given without one (the last word, or followed by another
// option) ends the command, so a typo never makes a vault under a directory
// named after a flag.
function optionWithValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return { value: null };
  const value = args[index + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`Error: ${name} needs a value.`);
    process.exit(1);
  }
  return { value };
}

// What sits at the place of the vault: nothing or an empty directory, a bare
// git repository (judged on that directory alone, never on a repository
// above it), or something else (a file, a link to nowhere, a directory with
// files in it).
function vaultState(dir) {
  const stat = fs.statSync(dir, { throwIfNoEntry: false });
  if (stat === undefined) {
    // Nothing at the path, or a link to nowhere: only the first can hold the vault.
    return fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined ? 'absent' : 'other';
  }
  if (!stat.isDirectory()) return 'other';
  if (fs.readdirSync(dir).length === 0) return 'absent';
  try {
    return safeGit(['--git-dir', '.', 'rev-parse', '--is-bare-repository'], dir) === 'true' ? 'bare' : 'other';
  } catch (_) {
    return 'other';
  }
}

// The branch a vault is on, from its HEAD.
function vaultBranch(dir) {
  try {
    return safeGit(['--git-dir', '.', 'symbolic-ref', '--short', 'HEAD'], dir) || 'main';
  } catch (_) {
    return 'main';
  }
}

// Whether git takes the name as the name of a branch.
function isBranchName(name) {
  if (!name || name.startsWith('-')) return false;
  return spawnSync(GIT_BIN, ['check-ref-format', `refs/heads/${name}`], { stdio: 'ignore' }).status === 0;
}

// The remote the other machines use for a vault on this one. A network share
// on Windows (\\server\share\...) is opened by the machines as a path;
// anything else is reached over SSH, with the account, the host (the name of
// this machine, or an address another machine reaches it by, with a port
// after a colon when SSH is not on 22) and the absolute path (a Windows path
// keeps its drive after the slash, the way git reads it), each part encoded
// for a URL.
function remoteForOthers(dir, host = os.hostname()) {
  if (isNetworkShare(dir)) {
    return { remote: dir, note: 'The other machines open the share by that path, so it has to be reachable from each of them under the same name.' };
  }
  const account = accountName();
  const shownHost = sshHostPart(host);
  const posixPath = process.platform === 'win32' ? `/${dir.replaceAll('\\', '/')}` : dir;
  const encodedPath = posixPath.split('/').map(part => encodeURIComponent(part).replace(/%3A/gi, ':')).join('/');
  return {
    remote: `ssh://${encodeURIComponent(account)}@${shownHost}${encodedPath}`,
    note: `The other machines reach this one over SSH: an SSH server running here, a key of theirs authorized for ${account}, and git installed here. Away from home, this machine has to be reachable: the SSH port forwarded on your router, with the address of your home in place of ${host} (an IPv6 address in brackets) and the forwarded port after it (:<port>) when it is not 22, or the address of a VPN you already have; a vault on a git host is reachable from anywhere with nothing to open.`,
  };
}

// A Windows network share, in either form of its slashes (\\\\server\\share or
// //server/share): a path the other machines open under the same name.
function isNetworkShare(dir) {
  return process.platform === 'win32' && /^[\\/]{2}/.test(dir);
}

// The host part of an SSH URL from an address as the person gives it: a name
// or an IPv4 address, with its port after a colon when there is one, as it
// is; an IPv6 address in brackets, unless it already came in brackets (with
// or without a port after them).
function sshHostPart(address) {
  if (address.startsWith('[')) return address;
  return address.split(':').length > 2 ? `[${address}]` : address;
}

// Whether the remote of the team is a vault on this machine: an absolute path
// here, which another machine cannot open as it is; a URL or a Windows
// network share is reachable from the others.
function isVaultOnThisMachine(remote) {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(remote)) return false;
  return !isNetworkShare(remote) && path.isAbsolute(remote);
}

// An address the other machines reach this one by, as --vault-address takes
// it: a host name or address, with a port after a colon when SSH is not on
// 22; nothing else (no path, no account, no spaces).
function isVaultAddress(value) {
  return /^(\[[0-9a-f:.]+\](:\d{1,5})?|[0-9a-f:.]+|[^\s/@[\]:-][^\s/@[\]:]*(:\d{1,5})?)$/i.test(value);
}

// The account of this session, or a placeholder when the system cannot tell
// (a container with an account number and no name).
function accountName() {
  try {
    return os.userInfo().username;
  } catch (_) {
    return 'you';
  }
}

// A value in a command line printed to be copied: quoted unless every
// character is one the shell takes as it is, so a space, a quote or a
// character the shell would act on (&, ;, |, $) stays part of the argument.
// A Windows path cannot hold a quote and its backslashes stay as they are
// inside double quotes; elsewhere the JSON form escapes a quote and a
// backslash the way the shell reads them back, and the dollar and the
// backtick, which the shell would still expand, are escaped too.
function quoteArgument(value) {
  if (/^[A-Za-z0-9_.,:@%+=/-]+$/.test(value)) return value;
  return process.platform === 'win32' ? `"${value}"` : JSON.stringify(value).replace(/[$`]/g, String.raw`\$&`);
}

// Puts back the team configuration a refused init found: the file as it
// was, or none when there was none.
function restoreTeamConfig(previous) {
  if (previous === null) {
    fs.rmSync(TEAM_CONFIG_PATH, { force: true });
    return;
  }
  publishTeamConfigText(previous);
}

// The switch of the sync around the session, in the configuration file
// where the rest of the team lives: the hooks read it on every session.
function handleAutosync(args) {
  const value = args[1];
  if (value !== 'on' && value !== 'off') {
    console.error('Error: egc team autosync takes "on" or "off"');
    process.exit(1);
  }
  const config = readTeamConfig();
  if (!config) {
    console.error('Error: Team not initialized. Run "egc team init" first.');
    process.exit(1);
  }
  const rest = { ...config };
  delete rest.autosync;
  writeTeamConfig(value === 'on' ? { ...rest, autosync: true } : rest);
  console.log(`Autosync: ${value}`);
  console.log(value === 'on'
    ? 'The state syncs when a session starts, before it is read, and after a response that changed it. The outcome of each run is in ~/.egc/logs/team-autosync.log.'
    : 'Nothing syncs by itself; run "egc team sync".');
}

// The autosync line of the status: the switch, and the last run when there
// was one.
function printAutosyncStatus(config) {
  const last = lastAutosync();
  let run = '';
  if (last?.lastRun) {
    const outcome = last.ok ? 'ok' : 'failed';
    run = ` (last run ${last.lastRun}, ${last.reason}, ${outcome}: ${last.detail})`;
  }
  console.log(`Autosync: ${config.autosync === true ? 'on' : 'off'}${run}`);
}

// The remote as the CLI shows it: a credential embedded in the URL is
// masked, and the raw value is only ever handed to git.
function displayRemote(remote) {
  try {
    const url = new URL(remote);
    if (!url.username && !url.password) return remote;
    url.username = '***';
    url.password = '';
    return url.toString();
  } catch {
    return remote;
  }
}

// Leaves the team on this machine: the configuration (with the key) and the
// sync checkout go, the state files of this machine stay, and the sealed
// state on the remote stays for the other machines. init --key joins again.
// A file that is not a readable configuration is refused, like every other
// team command refuses it, never removed.
function handleLeave() {
  if (!fs.existsSync(TEAM_CONFIG_PATH)) {
    console.error('Error: Team not initialized. Nothing to leave.');
    process.exit(1);
  }
  const config = readTeamConfig();
  if (!config) {
    console.error(`Error: ${TEAM_CONFIG_PATH} is not a readable team configuration. Nothing was removed; inspect the file before removing it by hand.`);
    process.exit(1);
  }
  fs.rmSync(TEAM_CONFIG_PATH, { force: true });
  fs.rmSync(TEAM_SYNC_DIR, { recursive: true, force: true });
  clearAutosyncStamp();
  const remote = typeof config.remote === 'string' && config.remote ? displayRemote(config.remote) : '<remote>';
  const branch = typeof config.branch === 'string' && config.branch ? ` --branch ${config.branch}` : '';
  console.log(`Left the team:
  Removed: ${TEAM_CONFIG_PATH} (the configuration and the key of this machine)
  Removed: ${TEAM_SYNC_DIR} (the sync checkout)
  Kept:    the state files of this machine under ~/.egc/state, and the sealed state on ${remote}
To join again: egc team init --backend ${config.backend ?? 'git'} --remote ${remote}${branch} --key <team key>`);
}

const TEAM_KEY_RE = /^[0-9a-f]{64}$/i;

// The team key typed without echo: it reaches neither the process list nor
// the shell history. A terminal is read key by key in raw mode; a piped
// stdin gives its first line.
function readHidden(prompt) {
  const input = process.stdin;
  process.stderr.write(prompt);
  return new Promise((resolve, reject) => {
    let typed = '';
    // The terminal is put back (echo on) whichever way the read ends: a
    // line, the end of the input, or an error of the input.
    const restore = () => {
      input.removeListener('data', onData);
      input.removeListener('end', onEnd);
      input.removeListener('error', onError);
      if (input.isTTY) input.setRawMode(false);
      input.pause();
      if (typeof input.unref === 'function') input.unref();
      process.stderr.write('\n');
    };
    const finish = value => {
      restore();
      resolve(value);
    };
    const onError = error => {
      restore();
      reject(error);
    };
    const onEnd = () => finish(typed);
    const onData = chunk => {
      for (const char of chunk) {
        if (char === '\u0003') {
          finish('');
          process.exit(130);
        }
        if (char === '\r' || char === '\n') {
          finish(typed);
          return;
        }
        if (char === '\u007f' || char === '\b') typed = typed.slice(0, -1);
        else typed += char;
      }
    };
    input.setEncoding('utf8');
    if (input.isTTY) input.setRawMode(true);
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('error', onError);
    input.resume();
  });
}

// The person, asked on this screen whether the other one shows the same code.
function askSameCode(pairing) {
  return code => new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    let answered = false;
    const settle = yes => {
      if (answered) return;
      answered = true;
      rl.close();
      // A piped stdin would keep the process alive after the answer.
      if (typeof process.stdin.unref === 'function') process.stdin.unref();
      resolve(yes);
    };
    // The input ending before an answer (a closed pipe, Ctrl-D) is a no:
    // nothing waits on the network budget for a question nobody will answer.
    rl.on('close', () => settle(false));
    rl.question(`\nCode: ${pairing.formatCode(code)}\nThe same six digits on the other screen? [y/N] `, answer => settle(/^y(?:es)?$/i.test(answer.trim())));
  });
}

// Whether the configuration is a whole team to hand over: the sync settings
// as strings and a key of the right shape. A damaged one is refused before
// the invitation, not by the other machine after the codes were compared.
function isTransferableTeam(team) {
  return Boolean(team) && typeof team.backend === 'string' && typeof team.remote === 'string' && typeof team.branch === 'string' && TEAM_KEY_RE.test(team.teamKey ?? '');
}

function loadPairing() {
  const pairing = loadRelay('pairing');
  if (!pairing) {
    console.error(NOT_BUILT.trim());
    process.exit(1);
  }
  return pairing;
}

async function handleInvite(args) {
  const pairing = loadPairing();
  const team = readTeamConfig();
  if (!team || !TEAM_KEY_RE.test(team.teamKey ?? '')) {
    console.error('No team on this machine: run `egc team init` first, or join the team of your other machine with `egc team join`.');
    process.exit(1);
  }
  if (!isTransferableTeam(team)) {
    console.error(`The team configuration of this machine (${TEAM_CONFIG_PATH}) is missing its backend, remote or branch, so it cannot be handed over: run \`egc team init\` again with the same key, then invite.`);
    process.exit(1);
  }
  const port = Number(optionValue(args, '--port', '0'));
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('Error: --port takes a number from 0 to 65535');
    process.exit(1);
  }
  const central = loadRelay('mesh-config')?.readMeshConfig()?.central ?? null;
  // A vault on this machine is a path here: the new machine is handed the
  // SSH address of it, the way `egc team host` prints it for the others, by
  // the address it reached this machine on, or by the one given with
  // --vault-address when it comes through a forwarded port or a VPN.
  const vaultAddress = optionValue(args, '--vault-address', '');
  if (vaultAddress && !isVaultAddress(vaultAddress)) {
    console.error('Error: --vault-address takes a host name or address, with a port after a colon when SSH is not on 22 (an IPv6 address in brackets before the port)');
    process.exit(1);
  }
  if (vaultAddress && !isVaultOnThisMachine(team.remote)) {
    console.error(`Error: --vault-address names where the other machines reach a vault on this machine, and the team of this machine syncs with ${displayRemote(team.remote)}, not with a vault here`);
    process.exit(1);
  }
  const remoteForJoiner = isVaultOnThisMachine(team.remote) ? address => remoteForOthers(team.remote, vaultAddress || address).remote : undefined;
  const outcome = await pairing.invite({
    team,
    central,
    remoteForJoiner,
    port,
    host: optionValue(args, '--host', '0.0.0.0'),
    announce: !args.includes('--no-announce'),
    confirm: askSameCode(pairing),
    onReady: info => {
      // An IPv6 address goes in brackets before the port, as join reads it.
      const shown = address => (address.includes(':') && !address.startsWith('[') ? `[${address}]` : address);
      const where = info.addresses.length > 0 ? info.addresses.map(address => `${shown(address)}:${info.port}`).join('  or  ') : `<this machine>:${info.port}`;
      const found = info.announced ? '\n  egc team join                 (finds this machine on the local network)' : '';
      console.log(`Waiting for your other machine (5 min). On it, run:${found}\n  egc team join ${where}`);
    },
  });
  if (!outcome.paired) {
    console.error(`Not paired: ${outcome.reason}`);
    process.exit(1);
  }
  console.log('Your other machine joined the team. Its sessions sync from here on; on it, `egc team sync` pulls the state now.');
}

async function handleJoin(args) {
  const pairing = loadPairing();
  const existing = readTeamConfig();
  if (existing && TEAM_KEY_RE.test(existing.teamKey ?? '')) {
    console.error(`This machine already has a team (${displayRemote(existing.remote)}): run \`egc team leave\` first to join another.`);
    process.exit(1);
  }
  // A configuration that is there but does not read as a team is not
  // written over: it may be damaged team data the person wants back.
  if (fs.existsSync(TEAM_CONFIG_PATH)) {
    console.error(`This machine has a team configuration that cannot be read as a team (${TEAM_CONFIG_PATH}): look at it and repair it, or move the file aside yourself, before joining. Nothing here writes over it.`);
    process.exit(1);
  }
  const address = args[1] && !args[1].startsWith('--') ? args[1] : undefined;
  if (!address) console.log('Looking for an invitation on the local network (3 s). On your other machine, run `egc team invite`.');
  const outcome = await pairing.join({ address, confirm: askSameCode(pairing) });
  if (!outcome.paired) {
    console.error(`Not joined: ${outcome.reason}`);
    process.exit(1);
  }
  console.log(`Joined the team:
  Remote:  ${displayRemote(outcome.team.remote)}
  Branch:  ${outcome.team.branch}
  Central: ${outcome.central ?? 'none yet (egc mesh connect when there is one)'}
  Config:  ${TEAM_CONFIG_PATH}
Run \`egc team sync\` to pull the state of your other machines now; the sessions sync by themselves from here on.`);
}

async function handleSync() {
  const config = readTeamConfig();
  if (!config) {
    console.error('Error: Team not initialized. Run "egc team init" first.');
    process.exit(1);
  }

  console.log('Syncing team memory...');
  let response;
  try {
    response = await callMcpTool('team_sync', {});
  } catch (err) {
    // State leaves this machine only sealed by the memory server; the old
    // direct git fallback pushed the state directory in the clear.
    console.error(`Error: team sync needs the memory server (${err.message}). Run "egc doctor" and try again.`);
    printPromptHint(err, console.error);
    process.exit(1);
  }

  // The tool answers { success, result }, where result carries the counts and
  // the errors of the run; anything else is not a completed sync.
  const result = response?.result ?? {};
  const errors = Array.isArray(result.errors) ? result.errors : [];
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const failed = response?.success !== true || errors.length > 0;
  console.log(failed ? 'Sync did not complete:' : 'Sync complete:');
  if (result.pulledCount !== undefined) console.log(`  Pulled: ${result.pulledCount} files`);
  if (result.pushedCount !== undefined) console.log(`  Pushed: ${result.pushedCount} commits`);
  if (result.rejectedCount !== undefined && result.rejectedCount > 0) {
    console.log(`  Rejected: ${result.rejectedCount} files (not verified team envelopes)`);
  }
  if (result.conflictCount !== undefined && result.conflictCount > 0) {
    console.log(`  Conflicts: ${result.conflictCount} (resolve manually in ~/.egc/team-sync/)`);
  }
  for (const warning of warnings) {
    console.log(`  Warning: ${warning}`);
  }
  for (const error of errors) {
    console.error(`  Error: ${error}`);
  }
  if (failed) process.exit(1);
}

function printFallbackStatus(config) {
  console.log(`Backend: ${config.backend}`);
  console.log(`Remote:  ${config.remote}`);
  console.log(`Branch:  ${config.branch}`);
  const syncDir = path.join(os.homedir(), '.egc', 'team-sync');
  const isRepo = fs.existsSync(path.join(syncDir, '.git'));
  console.log(`Repo:    ${isRepo ? 'initialized' : 'not initialized'}`);
  if (isRepo) {
    try {
      const log = safeGit(['log', '-1', '--format=%ai'], syncDir);
      if (log) console.log(`Last commit: ${log}`);
    } catch {
      // no commits yet
    }
  }
}

async function handleStatus() {
  const config = readTeamConfig();
  if (!config) {
    console.error('Error: Team not initialized. Run "egc team init" first.');
    process.exit(1);
  }

  try {
    // The tool answers { success, status }, where status carries the fields.
    const status = (await callMcpTool('team_status', {}))?.status ?? {};
    if (status.lastSyncTime) console.log(`Last sync: ${status.lastSyncTime}`);
    if (status.hasUncommittedChanges !== undefined) console.log(`Uncommitted changes: ${status.hasUncommittedChanges}`);
    if (status.conflictCount !== undefined && status.conflictCount > 0) console.log(`Conflicts: ${status.conflictCount}`);
    console.log(`Remote: ${status.remoteUrl || config.remote}`);
  } catch {
    printFallbackStatus(config);
  }
  printAutosyncStatus(config);
}

async function main() {
  // egc.js already strips the "team" command word before spawning this script,
  // so argv is ["node", "team.js", ...subcommandArgs]; slice(2) keeps them.
  const args = process.argv.slice(2);
  const firstArg = args[0];

  if (!firstArg || firstArg === '--help' || firstArg === '-h') {
    showHelp();
    process.exit(0);
  }

  switch (firstArg) {
    case 'host':
      await handleHost(args);
      break;

    case 'init':
      await handleInit(args);
      break;

    case 'invite':
      await handleInvite(args);
      break;

    case 'join':
      await handleJoin(args);
      break;

    case 'sync':
      await handleSync();
      break;

    case 'autosync':
      handleAutosync(args);
      break;

    case 'leave':
      handleLeave();
      break;

    case 'status':
      await handleStatus();
      break;

    default:
      console.error(`Unknown team subcommand: ${firstArg}`);
      showHelp();
      process.exit(1);
  }
}

main().catch(err => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
