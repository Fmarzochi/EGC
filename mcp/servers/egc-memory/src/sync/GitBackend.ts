import { simpleGit, SimpleGit } from 'simple-git';
import type { RemoteWithRefs } from 'simple-git';
import path from 'node:path';
import fs from 'node:fs';
import { InitOptions, SyncBackend, SyncConfig, SyncStatus } from './SyncBackend';
import { GIT_ENVIRONMENT_KEYS, gitEnvironment } from './git-env';
import { resolveHome } from '../home';

// The checkout lives under the home the rest of the server resolves, so the
// state it syncs is the state update_state writes, on Windows too.
const SYNC_STATE_DIR = path.join(resolveHome(), '.egc', 'team-sync');

// The first line git gave for a failure, without the "fatal:" prefix.
function gitReason(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const line = message.split('\n').map(part => part.trim()).find(part => part.length > 0) ?? 'unknown error';
  return line.replace(/^fatal:\s*/, '');
}

// The same remote with or without a trailing slash; on Windows, where a
// local path is spelled with either slash, with either slash too.
function sameRemoteUrl(a: string, b: string): boolean {
  const normalize = (url: string) => (process.platform === 'win32' ? url.replace(/\\/g, '/') : url).replace(/\/$/, '');
  return normalize(a) === normalize(b);
}

// The remote an existing checkout follows, as the refusal names it.
function describeFollowed(remotes: RemoteWithRefs[], origin: RemoteWithRefs | undefined): string {
  if (!origin) return remotes.length === 0 ? 'no remote' : `${remotes.map(r => r.name).join(', ')} with no origin`;
  if (sameRemoteUrl(origin.refs.fetch, origin.refs.push)) return origin.refs.fetch;
  return `${origin.refs.fetch} and pushes to ${origin.refs.push}`;
}

// Whether git refused a push because the remote moved on since the pull:
// another machine pushed first. Git says so in its own words; the rejected
// mark alone is not read, since it also stands for refusals that are no
// race (a reference git cannot lock, a shallow update).
export function isPushRace(error: unknown): boolean {
  return /non-fast-forward|fetch first|stale info/i.test(error instanceof Error ? error.message : String(error));
}

// A push another machine won: not a failure of this machine, the next pull
// takes what it pushed and the documents of this machine are staged again.
export class PushRaceError extends Error {
  readonly code = 'EPUSHRACE';

  constructor(cause: unknown) {
    super('Push rejected: another machine pushed first; the next sync pulls its state and carries the documents of this machine again', { cause });
    this.name = 'PushRaceError';
  }
}

export class GitBackend extends SyncBackend {
  private git: SimpleGit;
  private config: SyncConfig | null = null;
  private readonly repoDir: string;
  // The files the pull of init brought, handed to pull() once: a sync runs
  // git a dozen times, each run slow on a loaded Windows runner (#2214), so
  // the remote is not asked twice for the same thing.
  private pulled: string[] | null = null;
  // The checkouts whose commit identity this process has already seen to,
  // with the text of their configuration at the time: a configuration
  // written since (a checkout made anew, by this process or another, a key
  // the person changed) reads differently, and is looked at again. The text
  // and not the file: git writes a new file on every change, and its number
  // can be the one just freed.
  private static readonly identityReady = new Map<string, string>();

  constructor(repoDir?: string) {
    super();
    this.repoDir = repoDir || SYNC_STATE_DIR;
    if (!fs.existsSync(this.repoDir)) {
      fs.mkdirSync(this.repoDir, { recursive: true });
    }
    // simple-git drops every GIT_* variable from the child environment unless
    // it is named here, and treats an ssh command in that environment as a
    // way to run arbitrary commands unless allowed: the three the server
    // sets or forwards are named, and the ssh command is allowed because the
    // server composes it itself, from its own flag and the person's
    // core.sshCommand, never from a remote or from a tool argument.
    this.git = simpleGit({
      baseDir: this.repoDir,
      allowEnvironment: [...GIT_ENVIRONMENT_KEYS],
      unsafe: { allowUnsafeSshCommand: true },
    });
  }

  async init(config: SyncConfig, options: InitOptions = {}): Promise<void> {
    this.config = config;
    await this.useNonInteractiveGit();

    this.pulled = null;
    const isRepo = fs.existsSync(path.join(this.repoDir, '.git'));
    if (!isRepo) {
      await this.git.init();
      // Rename default branch (master) to match config branch (e.g. main).
      await this.git.raw(['branch', '-M', config.branch]);
    }
    // One reading of the remotes serves the check of the checkout and the
    // origin it has to have.
    const remotes = await this.git.getRemotes(true);
    if (isRepo) await this.assertCheckoutFollows(config, remotes);
    await this.ensureOriginRemote(config.remote, remotes);
    // A status reads the local checkout only, so it answers while the
    // remote is down.
    if (options.readRemote === false) return;

    await this.ensureGitIdentity();
    // The remote is read once here, so a URL that cannot be reached (a typo,
    // a host key not yet accepted, a missing credential) fails the init
    // instead of becoming a sync that reports nothing moved. The pull made
    // here is the pull of the sync that follows: pull() hands it over once
    // instead of asking the remote again.
    this.pulled = await this.pullOrDiscard(config);
  }

  // An existing checkout was made for one remote and one branch. A config
  // that names another is refused, with what to do, instead of leaving the
  // checkout behind the config: the next sync would pull and push the
  // configured branch against a checkout on another one, or push the old
  // history to the new repository.
  private async assertCheckoutFollows(config: SyncConfig, remotes: RemoteWithRefs[]): Promise<void> {
    const origin = remotes.find(r => r.name === 'origin');
    const followedBranch = await this.currentBranch();
    // A checkout with no remote at all adopts the configured one; a checkout
    // with remotes but no origin, or whose origin fetches from or pushes to
    // another place, is somebody else's and is refused.
    const sameRemote = remotes.length === 0
      || (origin !== undefined && sameRemoteUrl(origin.refs.fetch, config.remote) && sameRemoteUrl(origin.refs.push, config.remote));
    if (sameRemote && followedBranch === config.branch) return;
    throw new Error(
      `The sync checkout at ${this.repoDir} follows ${describeFollowed(remotes, origin)} on branch ${followedBranch}, not ${config.remote} on branch ${config.branch}. ` +
      'Remove that directory (your state under ~/.egc/state is not in it) and run egc team init again.',
    );
  }

  // Every git command from here on runs without a terminal to wait for: a
  // remote that would ask a question fails at once with git's reason, which
  // the sync reports, instead of holding the server until the caller's
  // timeout. The person's own core.sshCommand, read here once, is kept.
  private async useNonInteractiveGit(): Promise<void> {
    // Before the checkout exists a plain lookup would walk up to whatever
    // repository holds the home directory; the person's global setting is
    // what applies then.
    const scope = fs.existsSync(path.join(this.repoDir, '.git')) ? [] : ['--global'];
    let configuredSshCommand: string | null = null;
    try {
      configuredSshCommand = (await this.git.raw(['config', ...scope, '--get', 'core.sshCommand'])).trim() || null;
    } catch {
      // not configured
    }
    this.git = this.git.env(gitEnvironment(process.env, configuredSshCommand));
  }

  private async currentBranch(): Promise<string> {
    try {
      return (await this.git.raw(['symbolic-ref', '--short', 'HEAD'])).trim();
    } catch {
      return 'no branch (detached HEAD)';
    }
  }

  // Whether the configured branch exists on the remote. Throws, naming the
  // remote and git's reason, when the remote cannot be read at all; a
  // repository without the branch yet is simply false.
  private async remoteHasBranch(config: SyncConfig): Promise<boolean> {
    let heads: string;
    try {
      heads = await this.git.listRemote(['--heads', 'origin', config.branch]);
    } catch (error) {
      throw new Error(`The remote ${config.remote} cannot be read: ${gitReason(error)}`, { cause: error });
    }
    return heads.trim().length > 0;
  }

  async pull(): Promise<string[]> {
    if (!this.config) throw new Error('GitBackend not initialized. Call init() first.');

    // The init that read the remote pulled already: that pull is this one.
    if (this.pulled !== null) {
      const files = this.pulled;
      this.pulled = null;
      return files;
    }

    return await this.pullOrDiscard(this.config);
  }

  // The pull of the branch, which sets the checkout to the remote and so
  // discards the leftovers of an interrupted sync with it; a remote without
  // the branch yet has nothing to pull, and only the leftovers are discarded.
  // A remote that cannot be read is an error the caller reports.
  private async pullOrDiscard(config: SyncConfig): Promise<string[]> {
    if (await this.remoteHasBranch(config)) return this.pullBranch(config);
    await this.discardLeftovers();
    return [];
  }

  // Uncommitted leftovers of an interrupted sync are discarded.
  private async discardLeftovers(): Promise<void> {
    try {
      await this.git.reset(['--hard']);
    } catch {
      // Empty repo on first sync.
    }
  }

  // The branch pulled into the checkout; answers the files the pull changed,
  // read from the commits themselves: the summary git prints is cut to the
  // width of a terminal and says nothing for a pull into an empty checkout.
  // The remote is the shared history and the checkout its transport: the
  // documents of this machine in it come from its local state and its
  // records at each sync, and the sealed documents of the other machines
  // stay as they came. A commit here that never reached the remote (a push
  // another machine won first, a network that dropped) is not merged with
  // the remote, which git cannot do for sealed documents and would stop
  // every sync after it with a conflict: the checkout is set to the remote,
  // and the staging that follows carries the documents of this machine
  // again. The files the pull changed are those the remote changed since
  // the last pull: read from the last commit the checkout and the remote
  // shared to the commit the fetch brought, so a commit of this checkout
  // that never left does not count as pulled, and a fetch cut short before
  // its pull (the remote branch of the checkout moved, the checkout not
  // yet) counts what it brought.
  private async pullBranch(config: SyncConfig): Promise<string[]> {
    const head = await this.headCommit();
    await this.git.fetch('origin', config.branch);
    await this.git.reset(['--hard', 'FETCH_HEAD']);
    const after = await this.headCommit();
    if (after === null) return [];
    const before = head === null ? null : await this.sharedCommit(head, after);
    if (after === before) return [];
    // Paths as they are: without this, git quotes a path with a letter
    // outside ASCII and writes its bytes as octal escapes.
    const listing = before === null
      ? await this.git.raw(['-c', 'core.quotepath=false', 'ls-tree', '-r', '--name-only', after])
      : await this.git.raw(['-c', 'core.quotepath=false', 'diff', '--name-only', before, after]);
    return listing.split('\n').filter(Boolean);
  }

  // The commit the checkout is at, or null before the first one: with
  // --quiet git says nothing for a HEAD without a commit, so a failure with
  // a reason is another kind of failure and is thrown.
  private headCommit(): Promise<string | null> {
    return this.commitOf('HEAD');
  }

  // The commit of the remote branch as the last fetch left it, or null
  // before the first fetch.
  // The last commit two commits share, or null when their histories have
  // none (a remote made again from nothing).
  private async sharedCommit(one: string, other: string): Promise<string | null> {
    try {
      return (await this.git.raw(['merge-base', one, other])).trim() || null;
    } catch {
      return null;
    }
  }

  private async commitOf(ref: string): Promise<string | null> {
    try {
      return (await this.git.raw(['rev-parse', '--verify', '--quiet', ref])).trim() || null;
    } catch (error) {
      if (gitReason(error) === 'unknown error') return null;
      throw error;
    }
  }

  async push(): Promise<boolean> {
    if (!this.config) throw new Error('GitBackend not initialized. Call init() first.');
    // A pull asked for after this push reads the remote again.
    this.pulled = null;

    // State files are staged by TeamSync as sealed team envelopes before
    // push() runs; the raw (personally encrypted) files never enter the repo.
    // The memory database under ~/.egc/memory never leaves the machine as a
    // file: its lessons, decisions and working memory travel as sealed
    // records under records/, staged by TeamSync, and the session bus stays
    // home. Earlier versions mirrored the database here in the clear, so a
    // memory/ tree in the checkout is retired and the commit below removes
    // it from the shared repository. History already pushed is rewritten by
    // hand, if at all.
    GitBackend.retireMirroredMemory(this.repoDir);

    // Add, commit, and push.
    await this.git.add('-A');
    const staged = await this.git.diff(['--cached', '--name-only']);
    if (!staged.trim()) {
      return false;
    }

    // A push after an init that did not read the remote gets the identity here.
    await this.ensureGitIdentity();
    const author = process.env.USER || process.env.USERNAME || 'unknown';
    await this.git.commit(`sync: team memory update from ${author}`);
    try {
      await this.git.push('origin', this.config.branch);
    } catch (error) {
      if (isPushRace(error)) throw new PushRaceError(error);
      // Push failed, maybe no upstream. Try setting upstream.
      try {
        await this.git.push(['--set-upstream', 'origin', this.config.branch]);
      } catch (error_) {
        if (isPushRace(error_)) throw new PushRaceError(error_);
        throw new Error(`Push failed after setting upstream: ${String(error_)}`, { cause: error_ });
      }
    }
    return true;
  }

  async status(): Promise<SyncStatus> {
    if (!this.config) throw new Error('GitBackend not initialized. Call init() first.');

    const isRepo = fs.existsSync(path.join(this.repoDir, '.git'));
    if (!isRepo) {
      return {
        lastSyncTime: null,
        hasUncommittedChanges: false,
        conflictCount: 0,
        remoteUrl: this.config.remote,
      };
    }

    let lastSyncTime: string | null = null;
    try {
      const log = await this.git.log({ maxCount: 1 });
      if (log.latest) {
        lastSyncTime = log.latest.date;
      }
    } catch {
      // No commits yet.
    }

    // One status answers both: what is not committed and what is in conflict.
    let hasUncommittedChanges = false;
    let conflictCount = 0;
    try {
      const gitStatus = await this.git.status();
      hasUncommittedChanges = gitStatus.files.length > 0;
      conflictCount = gitStatus.conflicted.length;
    } catch {
      // a checkout git cannot read answers as clean
    }

    return {
      lastSyncTime,
      hasUncommittedChanges,
      conflictCount,
      remoteUrl: this.config.remote,
    };
  }

  destroy(): Promise<void> {
    this.config = null;
    return Promise.resolve();
  }

  // The configuration of the checkout as it reads now, or nothing when it
  // cannot be read: a small file, read without running git.
  private configText(): string {
    try {
      return fs.readFileSync(path.join(this.repoDir, '.git', 'config'), 'utf8');
    } catch {
      return '';
    }
  }

  // The identity the commits of the checkout carry (a merge of the pull, the
  // commit of the push): a key without a value is written, a key the person
  // set is kept. A checkout seen to by this process, whose configuration has
  // not changed since, is not asked again.
  private async ensureGitIdentity(): Promise<void> {
    const seen = GitBackend.identityReady.get(this.repoDir);
    const current = this.configText();
    if (seen !== undefined && current !== '' && seen === current) return;
    let configured = '';
    try {
      configured = await this.git.raw(['config', '--local', '--get-regexp', String.raw`^user\.(name|email)$`]);
    } catch {
      // neither is set yet
    }
    const name = process.env.USER || process.env.USERNAME || 'egc';
    if (!/^user\.email \S/m.test(configured)) await this.git.addConfig('user.email', `${name}@egc.local`, false, 'local');
    if (!/^user\.name \S/m.test(configured)) await this.git.addConfig('user.name', name, false, 'local');
    GitBackend.identityReady.set(this.repoDir, this.configText());
  }

  private async ensureOriginRemote(remoteUrl: string, remotes: RemoteWithRefs[]): Promise<void> {
    const origin = remotes.find(r => r.name === 'origin');
    if (!origin) {
      try {
        await this.git.addRemote('origin', remoteUrl);
      } catch (error) {
        // An init running at the same moment may have added it first: the
        // remotes are read again, and only an origin still missing is an error.
        const now = await this.git.getRemotes(true);
        if (!now.some(r => r.name === 'origin')) throw error;
      }
    } else if (origin.refs.fetch !== remoteUrl) {
      await this.git.remote(['set-url', 'origin', remoteUrl]);
    }
  }

  // The checkout entries an earlier version filled with the raw memory
  // database: the mirrored tree, and the temporaries an interrupted mirror
  // left beside it (it copied into a sibling, then swapped by renames).
  private static retireMirroredMemory(repoDir: string): void {
    const leftovers = fs.readdirSync(repoDir).filter(entry => (
      entry === 'memory' || entry.startsWith('.tmp-sync-memory-') || entry.startsWith('.tmp-old-memory-')
    ));
    for (const entry of leftovers) {
      fs.rmSync(path.join(repoDir, entry), { recursive: true, force: true });
    }
  }
}
