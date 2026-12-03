# Troubleshooting

## `EACCES: permission denied` on macOS

**Symptom:** `npm install -g @egchq/egc` fails with:

```
npm error code EACCES
npm error syscall mkdir
npm error path /usr/local/lib/node_modules/@egchq
npm error errno -13
```

**Cause:** Node.js was installed system-wide (via the official installer or Homebrew) and npm cannot write to `/usr/local/lib/node_modules` without root access.

**Fix:** Use a Node version manager so Node lives under your home directory and global installs work without `sudo`.

With [nvm](https://github.com/nvm-sh/nvm):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
# restart your terminal, then:
nvm install --lts
nvm use --lts
npm install -g @egchq/egc
```

With [fnm](https://github.com/Schniz/fnm) (faster):

```bash
brew install fnm
# Add to ~/.zshrc or ~/.bash_profile, then restart your terminal:
eval "$(fnm env --use-on-cd)"
fnm install --lts
fnm use lts-latest
npm install -g @egchq/egc
```

If you prefer not to change your Node installation, the alternative is to [configure a custom npm global prefix](https://docs.npmjs.com/resolving-eacces-permissions-errors-when-installing-packages-globally) under your home directory.

---

## `EBUSY: resource busy or locked` during `npm install -g` on Windows

**Symptom:** `npm install -g @egchq/egc@latest` fails while EGC is already installed:

```
npm error code EBUSY
npm error syscall rename
npm error path C:\Users\<you>\AppData\Roaming\npm\node_modules\@egchq\egc\dashboard
npm error errno -4082
npm error EBUSY: resource busy or locked, rename '...\@egchq\egc\dashboard' -> '...\@egchq\.egc-XXXXXXXX\dashboard'
```

**Cause:** npm upgrades a global package by renaming the old package folder aside before unpacking the new one. Windows refuses to rename a folder while any process holds a file inside it. The usual holders are an AI tool that is running the EGC MCP servers (`egc-memory` and `egc-guardian` live inside that package) and a terminal where an EGC hook is running.

**Fix:** close the AI tools and terminals that run EGC, then run the install again:

```powershell
npm install -g @egchq/egc@latest
egc auto-update
egc doctor
```

If the lock does not clear, a reboot releases it. Nothing needs to be uninstalled first: `egc auto-update` reinstalls the new version into every managed target and `egc doctor` confirms the result.

---

## `running scripts is disabled on this system` in Windows PowerShell

**Symptom:** on a desktop Windows, in Windows PowerShell 5.1, the first command of either install path stops before EGC runs:

```
npm : File C:\Program Files\nodejs\npm.ps1 cannot be loaded because running scripts is disabled on
this system. For more information, see about_Execution_Policies at https:/go.microsoft.com/fwlink/?LinkID=135170.
```

```
.\scripts\install.ps1 : File C:\Users\<you>\EGC\scripts\install.ps1 cannot be loaded because running scripts is disabled
on this system.
```

After an install made another way, `egc` itself gives the same message for `...\npm\egc.ps1`.

**Cause:** Windows PowerShell on a desktop Windows ships with the `Restricted` execution policy, which refuses every `.ps1` file. Node.js puts an `npm.ps1` next to `npm.cmd`, npm puts an `egc.ps1` next to `egc.cmd`, and PowerShell picks the `.ps1` first. PowerShell 7 defaults to `RemoteSigned` and cmd has no execution policy, so neither shows this.

**Fix:** either of these, with no administrator rights.

Call the `.cmd` twins, which the execution policy does not govern, and lift the policy for one run of the clone's installer:

```powershell
npm.cmd install -g @egchq/egc
egc.cmd install
```

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
```

Then keep calling `egc.cmd` in Windows PowerShell (`egc.cmd init`, `egc.cmd doctor`). Both were run end to end on a fresh Windows VM under `Restricted` for #1379, with `egc doctor` at `errors=0`.

Or allow local scripts for your own account once, after which `npm`, `egc` and `install.ps1` run as written:

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

`RemoteSigned` runs the scripts on your disk and still refuses unsigned ones downloaded from the internet; see Microsoft's [about_Execution_Policies](https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_execution_policies).

---

## `egc doctor` says some state files are plain text

**Symptom:** the doctor report ends with a `State files` section:

```
State files:
  WARNING: 3 of 41 state files under /home/<you>/.egc/state are plain text:
    /home/<you>/.egc/state/Projetos--demo.md (last write 2026-06-10T05:32:05.652Z)
    ...
```

**Cause:** EGC has encrypted state at rest since 1.1.6, but three kinds of file were left in plain text: files written before that release, files the EGC hooks saved before 1.1.18 (the compaction snapshot and the mined memory were written without encrypting), and files an AI tool wrote straight to disk because it had no `egc-memory` server registered and followed the old protocol text to the path. The memory server reads all of them and encrypts a file the next time it saves it, but a file for a project or branch that is never opened again stays plain, readable by anything running on the machine.

**Fix:** encrypt them in place with the maintenance script. The doctor prints the exact command, with the absolute path of the script inside the installed package, right under the list; on Linux it looks like this:

```bash
node '/usr/lib/node_modules/@egchq/egc/scripts/maintenance/encrypt-plaintext-state.js'
```

Run it as printed: without `--apply` it is a dry run that lists what it would encrypt and writes nothing. Review the list, then run the same command with `--apply` at the end. Each file is encrypted with the same key the server uses, proven to decrypt back in memory before anything is written, rewritten atomically with its integrity sidecar, and read back from disk before it counts; if that read-back or the sidecar fails, the plain content is put back and the file is reported as failed. A file that stopped being a plain regular file in between (already encrypted by the server, replaced by something else) is skipped and reported. Run `egc doctor` again: the section is gone. If a tool wrote one of those files by hand, also run `egc init` in that project so the tool gets the memory server instead of the filesystem.

---

## `egc doctor` reports an MCP registration or a server that does not answer

**Symptom:** the doctor report has an `MCP registrations` or `MCP servers` section with an `[ERROR]` line, and the run exits 1:

```text
MCP registrations:
  - [OK] Cursor (~/.cursor/mcp.json): registered
  - [WARNING] Codex CLI (~/.codex/config.toml): no config with the EGC servers yet (run egc init)
MCP servers:
  - [ERROR] egc-memory at ~/.egc/runtime/.../egc-memory/build/index.js: registered path does not exist (run egc init after an update)
  - [OK] egc-guardian at ...: answers tools/list (12 tools) (registered in Cursor)
```

**Cause:** the doctor lists every supported tool whose directory exists in your home and reads the config that tool loads its MCP servers from. A tool reported as `not registered here` or `no config with the EGC servers yet` is installed but does not know one or both of `egc-guardian` and `egc-memory`; both are warnings and do not change the exit code. `config not readable` means the file could not be read or parsed (usually a hand edit) and is an error. It then starts every server the registrations point at and asks for `tools/list`: `registered path does not exist` means the registration points at a build an update removed, `exited with code N` means the server crashed on start (the stderr tail follows), `no answer within N ms` means it started but did not finish the handshake and the `tools/list` reply in time.

**Fix:** `egc init` registers the two servers in every tool it detects and rewrites a registration that points at an old path. For a server that exits or does not answer, run the printed path with `node` by hand and read its stderr; a missing build in a dev checkout is `npm run build` in `mcp/servers/egc-guardian` and `mcp/servers/egc-memory`. A slow machine can raise the wait with `EGC_DOCTOR_PROBE_TIMEOUT_MS` (8000 by default).

A hook that EGC wrote into a tool's settings and that is no longer there is reported in the same run as `[error] missing-hook-entries`; the text report gives the count and `egc doctor --json` lists each event and file in `issue.paths`. `egc repair` puts it back.

## `egc doctor` reports a Guardian hook that lets a call through

**Symptom:** the doctor report has a `Guardian hooks` section with an `[ERROR]` line, and the run exits 1:

```text
Guardian hook scripts (each run with a call the Guardian always refuses; the Amp and OpenCode plugins are not probed):
  - [OK] claude-home: bash-hook-dispatcher.js refuses the command "rm -rf /" (exit 2) (~/.claude/scripts/hooks/bash-hook-dispatcher.js)
  - [ERROR] codex-home: pre-bash-guardian-validate.js let the command "rm -rf /" through, which the Guardian always refuses (exit 1): Error: Cannot find module './pre-bash-guardian-script-files' (~/.codex/scripts/hooks/pre-bash-guardian-validate.js)
Hook summary: probed=2, refusing=1, errors=1
```

**Cause:** the doctor runs every Guardian hook script an install recorded (the Guardian of Amp and OpenCode runs as a plugin inside the tool and is not probed), with a destructive command (or, for the write validator, a write to `~/.ssh/id_rsa`) in the event shape that tool sends, and reads the answer the way the tool does. The hook only judges the call; nothing runs it. Only the Guardian's own refusal counts: a refusal by another hook in the chain (the Fact-Forcing Gate, the verification gate) means the Guardian is off or never ran, and is an error too. A hook that crashes or exits 1 is the dangerous case in most tools: they treat that as a hook error, not a refusal, and run the command, so the entry sits in the config and protects nothing. Vibe is the exception: EGC installs its Guardian hook strict, so a crash there denies every call and the tool is blocked instead of unprotected; either way the hook is broken. `Cannot find module` means a script was updated without a file it now requires; `the script the hook entry runs is not there` means it was removed; an exit 0 with no refusal usually means the hook could not find the Guardian CLI from where it was copied.

**Fix:** `egc auto-update` reinstalls every managed target from the current package with the arguments it was installed with, files new since that install included. `egc repair` does the same for a module it already installs by copy. Then run `egc doctor` again.

## OpenCode stops responding on every request after installing EGC

Installs made with EGC 1.1.21 or earlier copied the whole `egc-universal` package into `~/.config/opencode/` (on Windows `%USERPROFILE%\.config\opencode\`). OpenCode imports every file under `tools/` and `plugins/` in that directory when it starts, the copied TypeScript sources fail to load, and every prompt dies before an answer comes back (#1396). The same copy left a `package.json` there, which makes OpenCode's own background dependency install fail, and replaced your `opencode.json` with EGC's.

**Fix:** update EGC and run `egc install --target opencode --profile full` (or `egc auto-update`). The installer removes the package files it wrote earlier and reports each one as `retired file`; `egc install --target opencode --dry-run` lists them first under `Files to retire`. Your `opencode.json` is left as it is: if EGC overwrote it, restore your own model, permission and plugin settings by hand.

**Without updating:** inside `~/.config/opencode/`, remove `tools/`, `dist/`, `plugins/egc-hooks.ts`, `plugins/index.ts`, `plugins/lib/`, `index.ts`, `package.json`, `package-lock.json`, `tsconfig.json`, `.npmignore`, `README.md` and `MIGRATION.md`; keep `plugins/opencode-egc-plugin.js`, `commands/`, `instructions/`, `prompts/`, `skills/`, `scripts/`, `hooks/` and `egc/`.

## OpenCode 2 logs `failed to load plugin` for `opencode-egc-plugin.js`

The OpenCode log (`~/.local/share/opencode/log/opencode.log`, on Windows `%USERPROFILE%\.local\share\opencode\log\opencode.log`) shows `PluginModule.LoadError: Plugin must export a default definition with an id and an effect or setup function` for `plugins/opencode-egc-plugin.js`, on every start and every `opencode reload`. OpenCode 2 reads a plugin through a default export with an `id` and a `setup` function; the plugin EGC 1.1.23 installs only has the named export of the OpenCode 1 API, so OpenCode 2 refuses it before any of its code runs (#2093). The two MCP servers keep working, so the only visible effect is that line: the Guardian, the Token Crusher and the session memory restore are not active inside OpenCode.

**Fix:** update EGC and run `egc auto-update` (or `egc install --target opencode --profile full`). The plugin now serves both APIs from the same file: OpenCode 2 loads it through `setup`, OpenCode 1.18.29 and newer through the `server` entrypoint. Start OpenCode again (or `opencode reload`) and the line is gone. Releases of OpenCode 1 older than 1.18.29 call every export as a function and do not load the new file; update OpenCode.

## On OpenCode 2 the Guardian and the Token Crusher do nothing, or every command and write is refused

With the plugin loaded, a destructive command ran untouched and `egc run` never wrapped a noisy one, while a write to a protected path ended in `EGC Guardian could not validate this write, so it was not made: the validator stopped with exit code 1`, and from then on every command and write was refused (#2107). OpenCode 2 names its command tool `shell`, which the plugin did not judge, and inside OpenCode the plugin runs under Bun, where `process.execPath` is the `opencode` binary and not Node, so the validator could not start.

**Fix:** update EGC and run `egc auto-update`. The plugin judges `shell` and `bash` alike, and the Guardian runs under the `node` found on an absolute `PATH` entry. While you repair an install, the plugin now honors the same flags as the other tools: `EGC_DISABLED_HOOKS=pre:bash:guardian-validate` lifts the command gate, `pre:edit-write:guardian-validate` the write gate, `pre:bash:crusher-rewrite` turns the rewrite off, and `EGC_HOOK_PROFILE=minimal` keeps the Guardian without the Crusher. Set them in the environment OpenCode starts from.

## `egc team sync` says the memory server did not answer

The message reads `team sync needs the memory server (The memory server did not answer team_sync within 60 s; the server wrote: ...)`. The server started and took the call; something inside it never came back, and the lines after `the server wrote:` are the last thing it logged. When it reads `did not answer the handshake before team_sync` instead, the server never got to the call: it stopped while starting, before any git ran, and the logged lines and `~/.egc/logs/` say where.

With a server from before v1.1.24 the usual cause is `git`: the server reaches the remote with your own git and ssh, and a remote that asks a question (an unknown host key, a key with a passphrase, a credential for https) has nobody to answer inside the server. On Windows the ssh that Git for Windows bundles reads its keys and `known_hosts` from the home directory the server runs under, which is not always the one your terminal uses. Since v1.1.24 the server runs git with prompts off and ssh in batch mode by default, so such a remote fails at once with git's reason instead: `The remote <url> cannot be read: Host key verification failed` or `Permission denied (publickey)`. The one exception is an ssh command of your own in the environment (`GIT_SSH_COMMAND` or `GIT_SSH`), which the server forwards as you set it and which can still ask; a `core.sshCommand` in your git config is kept too, with the batch flag added after it. Either way the fix is the same: run `git ls-remote <remote>` once in a terminal, answer what it asks (accept the host key, or set up a key without a passphrase, an ssh agent or a credential helper), and run `egc team sync` again.

A timeout on a current server with no prompt in play points elsewhere: a remote on a slow link or a large history. The budget is 60 seconds; `EGC_TEAM_CALL_TIMEOUT_MS` (milliseconds) raises it for that machine. A server that exits instead reads `The memory server exited with code <n> before answering team_sync; the server wrote: ...`, and the logged line names the cause (most often a store it could not open); `~/.egc/logs/` keeps the full log.

## `Refusing to write through a symbolic link` during `egc install` or `egc auto-update`

The installer never writes through a link below a target root: a link at the destination, or a linked directory above it, stops the install before anything changes. Two cases look the same and are handled differently.

**A link EGC made.** Machines set up before 10 June 2026 have the Antigravity CLI skills as links, one per skill under `~/.gemini/antigravity-cli/skills/`, each pointing into `~/.gemini/skills/egc/`, the copy EGC installed for the Gemini home. The skills now install under `~/.gemini/config/skills/` (#1786), so those links are no longer at a path EGC writes: the installer removes each one that points into `~/.gemini/skills/egc/`, whether it still resolves or not, reported as `removed legacy link` in the output (`egc install --dry-run` lists them first, under `Legacy links to remove`), and never touches what the link pointed at (#1789). It recognises those links by place and target only, not by who made them: a link of your own at that place, pointing into `~/.gemini/skills/egc/`, is removed the same way, and a link reached through a linked `antigravity-cli` or `skills/egc` folder is never touched. A link EGC made at a path it still writes is migrated as before (#1400): removed and replaced by the real files, reported as `migrated legacy link`. Nothing to do beyond running the install again.

**Any other link.** A link that resolves anywhere else, a link at the destination itself, or a dangling link keeps the refusal. The installer does not know who made it, so it leaves it alone. Remove the link yourself (or point the install elsewhere) and run the install again.

## Node.js version conflict with mise / asdf (multiple Node installations)

**Symptom:** `egc auto-update` fails with a confusing git error, or `egc` reports version issues even though it is already up to date. Common when using [mise](https://mise.jdx.dev) or [asdf](https://asdf-vm.com) with multiple Node versions.

**Cause:** EGC was installed globally under one Node version (e.g. 24), but a project's `.tool-versions` activates a different version (e.g. 20). The two global installs each have their own copy of EGC, and they can disagree about where EGC's files came from.

**Fix:** Keep EGC in a single Node version: the one that is active outside of any project directory.

```bash
# 1. Check which Node version is your system default
node --version        # outside any project dir

# 2. Remove EGC from the other Node version (replace 20.x.x with the version to clean)
/path/to/mise/installs/node/20.x.x/bin/npm uninstall -g @egchq/egc

# 3. Reinstall from the correct version
npm install -g @egchq/egc@latest
```

With mise, you can also align the project's `.tool-versions` with your global Node to avoid the split:

```bash
# In the project directory, update .tool-versions to match your global Node
echo "nodejs $(node --version | tr -d v)" > .tool-versions
```

**Verification:** After fixing, run `egc doctor`. It should report no errors.

---

## `EGC requires Node.js 20 or later`

**Symptom:** Running `egc` prints:

```
EGC requires Node.js 20 or later (found: v18.x.x).
Update with:  mise install node@lts  OR  nvm install --lts  OR  https://nodejs.org
```

**Cause:** The active Node.js version is below the minimum required by EGC.

**Fix:** Install or activate Node.js 20 or later:

```bash
# With mise
mise install node@lts
mise use -g node@lts

# With nvm
nvm install --lts
nvm use --lts

# With fnm
fnm install --lts
fnm use lts-latest
```

Then re-run `egc`.

---

## `egc-memory` fails to start because `state.db-wal` holds uncheckpointed write-ahead data

**Symptom:** `egc doctor` (or an AI client starting the MCP server) reports that `egc-memory` exited before answering `tools/list`:

```text
- [ERROR] egc-memory at .../mcp/servers/egc-memory/build/index.js: exited with code 1 before answering:
  "msg":"Fatal startup error","error":"Error: ~/.egc/memory/state.db-wal holds 939392 bytes of write-ahead data that the portable engine cannot read; open the database once with a working native sqlite3 so it is checkpointed, or restore a clean copy, before using the portable engine."
```

**Cause:** A previous run (such as a dev checkout built against a native SQLite binding or an interrupted session) left uncheckpointed frames in `state.db-wal` alongside `state.db`. When EGC switches to or runs with the portable SQLite engine (for example after moving from a source checkout to the global `npm` install on Windows), the portable engine refuses to open a database with a non-empty WAL file so it does not silently discard uncheckpointed writes.

**Fix:** Stop any AI client or `egc-memory` process using this store before you touch the files, and keep them stopped until the checkpoint is done. Back up `~/.egc/memory/` (`state.db`, `state.db-wal`, and `state.db-shm` if present), then checkpoint and truncate the WAL once with a native SQLite engine; confirm `state.db-wal` and `state.db-shm` are `0` bytes or absent before running `egc doctor` again. Resume the clients only after that.

Using the `sqlite3` CLI on Linux/macOS:

```bash
sqlite3 "$HOME/.egc/memory/state.db" "PRAGMA wal_checkpoint(TRUNCATE);"
```

In PowerShell on Windows, with the `sqlite3` CLI on `PATH`, resolve the home directory the way `egc-memory` does (`HOME`, then `USERPROFILE`); the automatic `$HOME` variable of PowerShell always points at `USERPROFILE`:

```powershell
$egcHome = if ($env:HOME) { $env:HOME } else { $env:USERPROFILE }
sqlite3 (Join-Path $egcHome '.egc\memory\state.db') "PRAGMA wal_checkpoint(TRUNCATE);"
```

If the `sqlite3` CLI is not on `PATH` (common on Windows, and on minimal Linux images), use Python's built-in `sqlite3` module instead.

On Linux/macOS:

```bash
python3 -c "import os, sqlite3, pathlib; home = os.environ.get('HOME') or os.environ.get('USERPROFILE') or str(pathlib.Path.home()); p = pathlib.Path(home) / '.egc/memory/state.db'; c = sqlite3.connect(p); print(c.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()); c.close()"
```

On Windows (PowerShell):

```powershell
python -c "import os, sqlite3, pathlib; home = os.environ.get('HOME') or os.environ.get('USERPROFILE') or str(pathlib.Path.home()); p = pathlib.Path(home) / '.egc/memory/state.db'; c = sqlite3.connect(p); print(c.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchall()); c.close()"
```

Once `state.db-wal` is flushed (`0` bytes or removed on close), run `egc doctor` to verify `egc-memory` answers `tools/list`, then reload any already-running AI client (for example `opencode reload` in OpenCode) so it spawns a fresh MCP server process. If the WAL file is corrupted and cannot be checkpointed, move `state.db-wal` and `state.db-shm` out of `~/.egc/memory/` (keep them with the backup) and restore `state.db` from a clean backup instead, because the portable engine refuses any non-empty sidecar.
