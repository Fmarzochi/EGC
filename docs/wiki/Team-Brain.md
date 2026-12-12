# Team-Brain

The Team Brain keeps your EGC memory in step across your own machines. A vault you own carries the record: a bare git repository that `egc team host` makes on a machine of yours, or a private repository on your git host. A central you run (`egc mesh serve`) adds the real time between the open sessions of your machines. Everything that leaves a machine is sealed with a key only your machines hold. No EGC server is involved.

The full guide, with real command output, the five places the vault and the central can live, and troubleshooting, is [docs/TEAM-BRAIN.md](https://github.com/Fmarzochi/EGC/blob/main/docs/TEAM-BRAIN.md). This page is the short version.

## Commands

| Command | What it does |
|---|---|
| `egc team host [--dir <path>] [--branch <name>] [--no-init]` | Makes the vault on this machine (a bare repository under `~/.egc`), prints the path this machine uses and the SSH address the others use, and initializes the team here in the same step. |
| `egc team init --backend git --remote <url> [--branch <name>] [--no-autosync]` | Configures this machine against a vault and makes a new team key, printed once. |
| `egc team init --backend git --remote <url> --key` | Joins this machine to an existing team. The key is typed, not shown, so it reaches neither the process list nor the shell history; `--key <64 hex>` on the command line still works, for a script. |
| `egc team invite` / `egc team join [<host:port>]` | Pairs a new machine by a short code: both screens show the same six digits, and the team configuration crosses sealed only after a yes on both. On the same network the invitation is found by itself; elsewhere, `join` takes any address the new machine can reach, a routed network, a port forwarded on your router or a VPN you already have included. |
| `egc team sync` | Pulls the sealed state, merges it section by section, and pushes this machine's state. |
| `egc team autosync on` / `egc team autosync off` | Turns the sync around the session on or off. On from init (`--no-autosync` leaves it off). |
| `egc team status` | Shows the last commit time, uncommitted changes, the remote, the autosync switch and its last run. |
| `egc team leave` | Removes the configuration (with the key) and the sync checkout of this machine; the state files of the machine and the sealed state on the vault stay. |
| `egc mesh serve [--install]` | Runs the central on this machine (port 47470), or installs it as a service of your session; `--uninstall` removes it. |
| `egc mesh connect [<address>]` | Points this machine at the central. With no address it finds the central of your team on the home network; `nats://<host>:4222` uses a NATS server you already have. |
| `egc mesh find` / `egc mesh label <name>` / `egc mesh status` / `egc mesh disconnect` | Lists the centrals announced on the network, names this machine for the others, shows the bridge and the machines online, forgets the central. |

The same operations exist as the MCP tools `team_init`, `team_sync` and `team_status`. `egc doctor` ends with a `Team` block (the remote without any credential it carries, the key, the last sync, the autosync switch, whether the remote answers) and a `Mesh` block (the central, the bridge, the machines seen, the warnings that keep the bridge off). With autosync on, every sync the hooks attempt leaves one line in `~/.egc/logs/team-autosync.log`, and nothing about it reaches the chat.

Before a document leaves, three checks keep it on the machine: what looks like a credential (a private key block, an AWS access key id in its `AKIA` or temporary `ASIA` form, a GitHub, Slack or Google token, an Anthropic or OpenAI key, a JSON web token, or an assignment of a name such as `password`, `secret`, `token`, `api_key` or `client_secret` to a quoted value of eight characters or more or a bare one of twelve or more, with `=` or `:`) is refused with a warning that names it, a document above 256 KiB is refused, and one push carries at most 4 MiB of changed documents. A memory record (a lesson, a decision, a working memory entry) that holds what looks like a credential, or is above 64 KiB, stays on the machine the same way, and the sync says so.

## What travels and what stays

- Travels, sealed with the team key: the project state documents under `~/.egc/state/`, the user-wide memory (`~/.egc/global/state.md`), and the lessons, the decisions and the working memory, one sealed record per row, merged by id on the other machines (a lesson reinforced on two machines keeps the higher confidence, an expired working memory entry never travels, and a record refused on the way out, by its shape or its size, stays on its machine). With a central, the state document also travels through the mesh at once, sealed the same way; the git vault stays the record the machines reconcile against.
- Stays on the machine: the SQLite store as a file (the session bus in it), the machine's own encryption and integrity keys, the integrity sidecars next to the state documents, the logs.
- The team key lives in `~/.egc/team.json` on each machine, readable by you alone (a POSIX mode, an ACL on Windows). If every copy is lost, start a new team.
- A vault used with EGC 1.1.23 or earlier may still hold, in its history, the memory store those versions committed in the clear and the sidecars they pushed. Rewrite that history or move the team to a new repository.

## Two machines in four steps

1. On the machine that stays on: `egc team host` (or `egc team init --backend git --remote <url>` against a private repository on your git host). Note the key only if you will type it on a machine the pairing cannot reach.
2. On the first machine: `egc team sync`.
3. On the second machine, on the same network: `egc team invite` on the first, `egc team join` on the second, the same six digits on both screens, yes on both. The digits are a check, not a proof: digits that differ mean the two machines did not make the same exchange (something may stand between them), and the same digits make an intermediary unlikely, not impossible. Over an address the new machine can reach (a routed network, a port of your router, a VPN you already have): `egc team join <host:port>`, the address `egc team invite` prints. With no direct connection between the two: `egc team init --backend git --remote <url> --key`, the key typed.
4. On the second machine: `egc team sync`. The state of the first machine arrives.

For the real time, run `egc mesh serve --install` on the machine that stays on and `egc mesh connect` on the others. `session_peers` then lists the sessions of your other machines, `session_send` reaches them within a second, `claim_path` refuses a path a session there holds, and a write of memory on one machine is told to the others at once: a session parked in `session_wait` wakes then, a busy session reads the notice at its next turn. Away from home, the memory keeps syncing through the vault when the vault is on a git host, or wherever the machine that holds it is reachable; the real time needs a central the machine can reach (a server of yours, or a port of your router forwarded to the machine at home, behind `wss://` where the path is not trusted), and no VPN is required.

## How two copies are merged

When both machines changed the same document, the sync merges them section by section, as `update_state` does: the context and the next steps of the copy with the later `updated:` time, the union of the decisions, the things to avoid and the preferences with the additions of each machine kept and the caps applied after the union, and the header of the leading copy, whose `machine:` line names the machine that wrote it. An entry one machine dropped stays out of the merge with a stale copy while its retired mark is kept (thirty days, forty marks at most), unless a machine adds it again. `forget_state` turns a document into the mark of its deletion, which travels like any document and wins over the older copies; a later `update_state` starts the memory anew.

## Limits to know

- A project is matched across machines by the remote that names it, the usable `upstream` of a fork or else its `origin`, so the same repository under different folders is one project and a fork shares the memory of its original. A directory without a remote is matched by the last two segments of its path ([#2063](https://github.com/Fmarzochi/EGC/issues/2063)).
- The vault carries a marker of its team key (`TEAM`, an HMAC under a derived key, never the key itself). `egc team init` and `egc team sync` refuse a key that does not match it: the check runs after the pull, so the sync checkout under `~/.egc/team-sync/` holds what the remote has, while nothing is merged into your state, written there or pushed.
- A remote that cannot be read stops `egc team init` and `egc team sync` with the reason git gave and exit 1. Check it with `git ls-remote <url>`.
- `init` with another `--branch` or `--remote` on a machine that already has a checkout is refused, and the configuration goes back to what it was. Delete `~/.egc/team-sync/` first (your state is not in it) and run `init` again.
- The signature proves that the holder of the team key wrote a file, not which machine; the `machine:` line is a label, not a proof ([#2056](https://github.com/Fmarzochi/EGC/issues/2056)).
- With autosync on, a session start waits on the remote, up to 15 seconds on one that does not answer. Turn it off on a machine that is often offline and sync by hand there.
- A NATS server keeps nothing for a machine that is off; the central keeps a box for it up to a day, and the git vault carries the state either way.
- The only backend is git.
