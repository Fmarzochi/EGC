import crypto from 'node:crypto';
import path from 'node:path';

import os from 'node:os';
import fs from 'node:fs';
import { SyncBackend } from './SyncBackend';
import { GitBackend } from './GitBackend';
import type { SyncConfig, SyncStatus, SyncResult } from './SyncBackend';
import type { Database } from 'sqlite';
import { RECORDS_DIR, collectRecords, machineLabel, mergeRecords, stageRecords } from './records';
import { isEncrypted, loadOrCreateEncKey, readPrivateKeyFile, readStateFile, writeStateFile } from '../encryption';
import { loadOrCreateKey as loadOrCreateIntegrityKey, writeHmac } from '../integrity';
import { branchStateKey, memoizedProbes, projectIdentity, projectSlug } from '../branch-state';
import type { PathProbes } from '../branch-state';
import { TEAM_MARKER_FILE, generateTeamKey, markerMatches, openEnvelope, parseTeamKey, sealEnvelope, teamKeyMarker } from './envelope';
import { canonicalForm, mergeStateDocuments } from './merge-sections';
import { ACL_WARNING, makePrivate } from './private-path';
import { withTeamSyncLock } from './sync-lock';
import { globalStateFilePath } from '../global-state';
import { resolveHome } from '../home';

// The integrity sidecar next to a state document is a per-machine value,
// made with ~/.egc/integrity.key: it never travels, and a merged document
// gets one written anew here, as update_state writes it.
const SIDECAR_SUFFIX = '.hmac';
function isSidecar(filePath: string): boolean {
  return filePath.endsWith(SIDECAR_SUFFIX);
}

// Every path of this machine comes from the home the rest of the server
// resolves (HOME, then USERPROFILE, then the OS): the state the sync reads
// is the state update_state writes, on Windows too. The path is exported
// for the mesh central, which names it when the file is damaged.
export const TEAM_CONFIG_PATH = path.join(resolveHome(), '.egc', 'team.json');

// What never leaves the machine, whatever the document says: a credential
// pasted into the state is refused on the way out, and the person is told
// which document and what it looked like. The shapes are the common forms
// of keys and tokens; a document that trips one stays on this machine until
// it is rewritten, and the version pushed before, if any, stays on the remote.
const SECRET_SHAPES: ReadonlyArray<{ label: string; pattern: RegExp }> = [
  { label: 'a private key block', pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'an AWS access key id', pattern: /\bA(?:KIA|SIA)[0-9A-Z]{16}\b/ },
  { label: 'a GitHub token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,})\b/ },
  { label: 'a Slack token', pattern: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/ },
  { label: 'a Google API key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/ },
  { label: 'an Anthropic or OpenAI key', pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{32,}\b/ },
  { label: 'a JSON web token', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/ },
];

// A credential assignment: one of the usual names, whole as a word, then
// `=` or `:` and a value, quoted of eight characters or more or bare of
// twelve or more. The names are a list, not one regular expression, so each
// is checked as a word of its own.
const CREDENTIAL_NAMES = [
  'api_key', 'api-key', 'apikey',
  'client_secret', 'client-secret', 'clientsecret',
  'access_token', 'access-token', 'accesstoken',
  'auth_token', 'auth-token', 'authtoken',
  'refresh_token', 'refresh-token', 'refreshtoken',
  'secret', 'password', 'passwd', 'token',
];
const ASSIGNED_VALUE = /^\s*[:=]\s*(?:"[^"\n]{8,}"|'[^'\n]{8,}'|[^\s"']{12,})/;
const WORD_CHARACTER = /[a-z0-9_]/;

function isWordAt(lower: string, start: number, end: number): boolean {
  const before = start === 0 || !WORD_CHARACTER.test(lower[start - 1]);
  const after = end === lower.length || !WORD_CHARACTER.test(lower[end]);
  return before && after;
}

function hasCredentialAssignment(text: string): boolean {
  const lower = text.toLowerCase();
  for (const name of CREDENTIAL_NAMES) {
    for (let at = lower.indexOf(name); at !== -1; at = lower.indexOf(name, at + name.length)) {
      const end = at + name.length;
      if (isWordAt(lower, at, end) && ASSIGNED_VALUE.test(text.slice(end))) return true;
    }
  }
  return false;
}

export function secretShapeIn(text: string): string | null {
  for (const shape of SECRET_SHAPES) {
    if (shape.pattern.test(text)) return shape.label;
  }
  return hasCredentialAssignment(text) ? 'a credential assignment' : null;
}

// How much one document, and one push, may carry: the state is prose about
// a project, not a dump. A document above its cap is refused with its size;
// once a push reaches its cap the documents left are refused too and go out
// with the next push, since a document already on the remote as it is costs
// a push nothing.
export const MAX_DOCUMENT_BYTES = 256 * 1024;
export const MAX_PUSH_BYTES = 4 * 1024 * 1024;
export interface StagingLimits { documentBytes: number; pushBytes: number }
export interface StagingRefusal { path: string; reason: string }
const DEFAULT_LIMITS: StagingLimits = { documentBytes: MAX_DOCUMENT_BYTES, pushBytes: MAX_PUSH_BYTES };

const BACKEND_REGISTRY: Record<string, new () => SyncBackend> = {
  git: GitBackend,
};

export function getTeamConfig(): SyncConfig | null {
  if (!fs.existsSync(TEAM_CONFIG_PATH)) return null;
  try {
    const raw = fs.readFileSync(TEAM_CONFIG_PATH, 'utf-8');
    return JSON.parse(raw) as SyncConfig;
  } catch {
    return null;
  }
}

// The config carries the team key, so it is private to the user: the POSIX
// mode where modes exist, an ACL for the user alone on Windows. Answers
// whether the file and its directory ended private; on Windows a protection
// that failed is also said on stderr, the log channel of the server, since
// the write itself goes on.
export function writeTeamConfig(config: SyncConfig): boolean {
  const egcDir = path.join(resolveHome(), '.egc');
  fs.mkdirSync(egcDir, { recursive: true, mode: 0o700 });
  const privateDir = makePrivate(egcDir, 0o700, { directory: true });
  // Written next to its place and renamed over it, so an interrupted write
  // never leaves a truncated config that would look like a missing team.
  const temporary = `${TEAM_CONFIG_PATH}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  // Created exclusively, so a path someone planted there is refused instead
  // of reused with whatever list it carries.
  fs.writeFileSync(temporary, JSON.stringify(config, null, 2), { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  const privateFile = makePrivate(temporary, 0o600);
  fs.renameSync(temporary, TEAM_CONFIG_PATH);
  const isPrivate = privateDir && privateFile;
  if (!isPrivate && process.platform === 'win32') process.stderr.write(`${ACL_WARNING}\n`);
  return isPrivate;
}

// The init and the sync take the one lock of the team sync on this machine:
// the checkout is one, and git runs in it for one of them at a time.
export function teamInit(backend: string, remote: string, branch: string = 'main', teamKey?: string): Promise<SyncConfig> {
  return withTeamSyncLock(() => runTeamInit(backend, remote, branch, teamKey));
}

async function runTeamInit(backend: string, remote: string, branch: string, teamKey?: string): Promise<SyncConfig> {
  const BackendClass = BACKEND_REGISTRY[backend];
  if (!BackendClass) {
    throw new Error(`Unknown sync backend: "${backend}". Supported backends: ${Object.keys(BACKEND_REGISTRY).join(', ')}`);
  }
  // The first member generates the team key; the others join with the same
  // key (64 hex characters) shared out of band.
  if (teamKey !== undefined && !parseTeamKey(teamKey)) {
    throw new Error('The team key must be 64 hexadecimal characters (32 bytes).');
  }
  const config: SyncConfig = { backend, remote, branch, teamKey: teamKey ?? generateTeamKey() };
  const instance = new BackendClass();
  try {
    await instance.init(config);
    // The init pulled the remote: a repository that already names its team
    // refuses a key that is not that team's before any configuration is
    // written, whether the key was given or made here for a new team, and a
    // repository from before the marker that already holds state asks the
    // key to open one of its files, as the sync would.
    const judged = judgeTeamKey(SYNC_CHECKOUT_DIR, SYNC_TREE_DIRS, parseTeamKey(config.teamKey) as Buffer, remote, { requireProofWithoutMarker: true });
    if (judged.verdict === 'wrong') throw new Error(judged.message);
    writeTeamConfig(config);
    return config;
  } finally {
    await instance.destroy();
  }
}

// The records of the other machines, merged by id into the store of this
// server; nothing to do for a sync that runs without a store.
async function mergeTeamRecords(teamKey: Buffer, result: SyncResult): Promise<string[]> {
  if (!recordsSource) return [];
  const records = await mergeRecords(recordsSource.db, SYNC_RECORDS_DIR, teamKey, { enqueue: recordsSource.enqueue, root: SYNC_CHECKOUT_DIR });
  result.recordsMerged = records.merged;
  for (const refused of [...records.rejected, ...records.unopened]) {
    result.errors.push(`Rejected sync record (not a verified team record for its path, or above the size one record may carry): ${RECORDS_DIR}/${refused}`);
  }
  return records.expired;
}

// The reason a backend did not start, as one line: the first line of what
// it said (the launcher of git attaches a stack to a failure to spawn it),
// and a plain sentence when git itself is missing on this machine, where the
// state documents still travel through the mesh while the lessons, the
// decisions and the working memory wait for a machine with git.
export function initFailureReason(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  const first = message.split('\n').map(line => line.trim()).find(line => line.length > 0) ?? 'unknown error';
  if (/spawn git ENOENT/.test(first)) {
    return 'git is not installed on this machine, so the vault is not synced; the state documents still travel through the mesh, and the lessons, decisions and working memory wait for a machine with git';
  }
  return first.replace(/^Error:\s*/, '');
}

export function teamSync(): Promise<SyncResult> {
  return withTeamSyncLock(runTeamSync);
}

async function runTeamSync(): Promise<SyncResult> {
  const config = getTeamConfig();
  if (!config) {
    throw new Error('Team not initialized. Run `egc team init --backend git --remote <url>` first.');
  }

  const BackendClass = BACKEND_REGISTRY[config.backend];
  if (!BackendClass) {
    throw new Error(`Configured backend "${config.backend}" is not available.`);
  }

  const result: SyncResult = {
    pulledCount: 0,
    pushedCount: 0,
    conflictCount: 0,
    rejectedCount: 0,
    errors: [],
    warnings: [],
  };
  const teamKey = parseTeamKey(config.teamKey);
  if (!teamKey) {
    result.errors.push('Team key missing or invalid in team.json: run team init again (with the shared key to join an existing team). Nothing was synced.');
    return result;
  }
  const personalKey = loadOrCreateEncKey();
  const instance = new BackendClass();
  try {
    // A missing or unreachable remote must degrade to an offline no-op with
    // a reported error, never an exception that takes the MCP server down.
    try {
      await instance.init(config);
    } catch (err) {
      result.errors.push(`Sync backend init failed: ${initFailureReason(err)}`);
      return result;
    }

    // The pull, the merge and the push, once; a push another machine won
    // between this pull and this push is pulled, merged and pushed again,
    // once more, so the two machines syncing within the same half minute
    // both end with everything on the remote.
    if (await pullMergePush(instance, config, teamKey, personalKey, result) === 'raced') {
      // The second pass pulls and merges on top of the first: the counts of
      // the first are kept aside and added to what the second counts (a
      // second pass stopped before its pull counts nothing of its own), and
      // a diagnostic the two passes both gave is said once.
      const firstPass = { pulled: result.pulledCount, recordsMerged: result.recordsMerged };
      result.pulledCount = 0;
      result.recordsMerged = undefined;
      const secondPass = await pullMergePush(instance, config, teamKey, personalKey, result);
      result.warnings.push(secondPass === 'stopped'
        ? 'Another machine pushed first: the sync run again stopped before pushing (the reason is among the errors).'
        : 'Another machine pushed first: its state was pulled and the sync ran again.');
      if (secondPass === 'raced') {
        result.errors.push('Push failed: another machine pushed first twice in a row; the next sync carries the documents of this machine.');
      }
      result.pulledCount += firstPass.pulled;
      if (firstPass.recordsMerged !== undefined || result.recordsMerged !== undefined) {
        result.recordsMerged = (result.recordsMerged ?? 0) + (firstPass.recordsMerged ?? 0);
      }
      result.errors = [...new Set(result.errors)];
      result.warnings = [...new Set(result.warnings)];
    }
  } finally {
    await instance.destroy();
  }

  return result;
}

// One pass of a sync: the pull, the merge into the local state and the push
// of the sealed state. 'stopped' when the pull failed or the key is not the
// team's (the reason is in the result), 'raced' when another machine pushed
// between the pull and the push, 'done' otherwise.
async function pullMergePush(instance: SyncBackend, config: SyncConfig, teamKey: Buffer, personalKey: Buffer, result: SyncResult): Promise<'done' | 'raced' | 'stopped'> {
  // Step 1: Pull remote changes.
  try {
    const changedFiles = await instance.pull();
    result.pulledCount = changedFiles.length;
    result.conflictCount = 0; // the pull sets the checkout to the remote, so nothing is left in conflict
  } catch (err) {
    // Nothing is merged or pushed over a pull that failed: the sync is an
    // offline no-op with the error reported.
    result.errors.push(`Pull failed: ${String(err)}`);
    return 'stopped';
  }

  // The marker of the team key, before anything is merged, written locally
  // or pushed: a key that is not the team's stops here, a damaged marker
  // (the key opens the state files the marker disowns) is said and
  // rewritten with the push below, a repository without one keeps the rule
  // of the opened files.
  const judged = judgeTeamKey(SYNC_CHECKOUT_DIR, SYNC_TREE_DIRS, teamKey, config.remote);
  if (judged.verdict === 'wrong') {
    result.errors.push(judged.message);
    return 'stopped';
  }
  if (judged.verdict === 'damaged') result.warnings.push(judged.message);

  // Step 2: Merge into local state; only verified team envelopes count.
  const integrityKey = loadOrCreateIntegrityKey();
  const merges: TreeMerge[] = SYNC_TREES.map(tree => ({ tree, outcome: mergeTeamStateFrom(tree.sync, tree.local, teamKey, personalKey, integrityKey) }));
  const merge = combineMerges(merges);
  const refused = [...merge.rejected, ...merge.unopened];
  result.rejectedCount = refused.length;
  for (const rejected of refused) {
    result.errors.push(`Rejected sync file (not a verified team envelope for its path): ${rejected}`);
  }
  for (const unreadable of merge.unreadable) {
    result.errors.push(`Local state file could not be decrypted and was left untouched: ${unreadable}`);
  }
  const expiredRecords = await mergeTeamRecords(teamKey, result);
  // Step 3: Stage local state as sealed envelopes and push. A key that
  // opened none of the files on the remote is not shown to be the team's
  // key, and a push with it would put envelopes the teammates cannot open
  // over theirs, so nothing leaves until the key is right.
  if (keyNotProven(merge)) {
    result.errors.push(keyNotProvenMessage(merge.unopened.length));
    return 'done';
  }
  return pushSealedState(instance, teamKey, personalKey, merges, result, expiredRecords);
}

export async function teamStatus(): Promise<SyncStatus> {
  const config = getTeamConfig();
  if (!config) {
    throw new Error('Team not initialized. Run `egc team init --backend git --remote <url>` first.');
  }

  const BackendClass = BACKEND_REGISTRY[config.backend];
  if (!BackendClass) {
    throw new Error(`Configured backend "${config.backend}" is not available.`);
  }

  const instance = new BackendClass();
  try {
    // The status describes the local checkout, so it must answer while the
    // remote is down: the remote is not read here.
    await instance.init(config, { readRemote: false });
    return await instance.status();
  } finally {
    await instance.destroy();
  }
}

const SYNC_CHECKOUT_DIR = path.join(resolveHome(), '.egc', 'team-sync');
const SYNC_STATE_DIR = path.join(SYNC_CHECKOUT_DIR, 'state');
const LOCAL_STATE_DIR = path.join(resolveHome(), '.egc', 'state');

// The trees the sync carries, each sealed and merged document by document:
// the project states, and the user-wide memory update_state writes with
// scope "global" (the directory of the file global-state names), which one
// person's machines share as they share the rest.
interface SyncTree { label: string; sync: string; local: string }
const SYNC_TREES: readonly SyncTree[] = [
  { label: 'state', sync: SYNC_STATE_DIR, local: LOCAL_STATE_DIR },
  { label: 'global', sync: path.join(SYNC_CHECKOUT_DIR, 'global'), local: path.dirname(globalStateFilePath()) },
];
const SYNC_TREE_DIRS: readonly string[] = SYNC_TREES.map(tree => tree.sync);
type TreeMerge = { tree: SyncTree; outcome: TeamMergeOutcome };

// The memory store of the server that runs the sync: with it, the lessons,
// the decisions and the working memory travel as sealed records next to the
// state, one file per record under records/; a sync run without a store
// carries the state alone.
interface RecordsSource { db: Database; enqueue?: <T>(work: () => Promise<T>) => Promise<T> }
let recordsSource: RecordsSource | null = null;
const SYNC_RECORDS_DIR = path.join(SYNC_CHECKOUT_DIR, RECORDS_DIR);

export function registerRecordsSource(source: RecordsSource | null): void {
  recordsSource = source;
}

// The merges of every tree as one outcome; a path outside the project
// states is named with its tree, so a message says which file it was.
function combineMerges(merges: readonly TreeMerge[]): TeamMergeOutcome {
  const combined: TeamMergeOutcome = { opened: 0, merged: 0, rejected: [], unopened: [], unreadable: [] };
  for (const { tree, outcome } of merges) {
    const named = (relativePath: string): string => (tree.sync === SYNC_STATE_DIR ? relativePath : `${tree.label}/${relativePath}`);
    combined.opened += outcome.opened;
    combined.merged += outcome.merged;
    combined.rejected.push(...outcome.rejected.map(named));
    combined.unopened.push(...outcome.unopened.map(named));
    combined.unreadable.push(...outcome.unreadable.map(named));
  }
  return combined;
}

function keyNotProven(merge: TeamMergeOutcome): boolean {
  return merge.opened === 0 && merge.unopened.length > 0;
}

export type MarkerState = 'absent' | 'match' | 'mismatch';

// The remote as a message shows it: a credential a URL carries (user:token@
// after the scheme) never reaches the terminal or a log. A remote that is
// not a URL (the scp form, a local path) has no credential and stands as it is.
export function redactRemote(remote: string): string {
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    return remote;
  }
  if (!url.username && !url.password) return remote;
  url.username = '';
  url.password = '';
  return url.toString();
}

// What the TEAM marker of the checkout says about a key: absent when there
// is no entry at all (a repository from before the marker, or still empty),
// a match for the key of its team, a mismatch for any other text and for
// anything that is not a regular file (a link, a pipe, a directory). The
// entry is opened without following a link and without blocking, and read
// only once it is known to be a regular file.
export function readMarkerState(checkoutDir: string, teamKey: Buffer): MarkerState {
  const file = path.join(checkoutDir, TEAM_MARKER_FILE);
  if (isLink(file)) return 'mismatch';
  let descriptor: number;
  try {
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'mismatch';
  }
  try {
    if (!fs.fstatSync(descriptor).isFile()) return 'mismatch';
    return markerMatches(fs.readFileSync(descriptor, 'utf-8'), teamKey) ? 'match' : 'mismatch';
  } catch {
    return 'mismatch';
  } finally {
    fs.closeSync(descriptor);
  }
}

// Writes the marker of this key at the root of the checkout, through a
// temporary created exclusively and renamed over the marker: a link planted
// or replaced at the marker is never written through, and the marker is
// never seen half written.
export function writeTeamMarker(checkoutDir: string, teamKey: Buffer): void {
  const file = path.join(checkoutDir, TEAM_MARKER_FILE);
  fs.mkdirSync(checkoutDir, { recursive: true });
  const temporary = path.join(checkoutDir, `.${TEAM_MARKER_FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  const descriptor = fs.openSync(temporary, 'wx', 0o644);
  try {
    fs.writeSync(descriptor, `${teamKeyMarker(teamKey)}\n`);
  } finally {
    fs.closeSync(descriptor);
  }
  try {
    // Whatever sits at the marker and is not a regular file (a link, a
    // directory, a pipe) is no marker and gives way; a regular file is
    // replaced by the rename itself.
    if (!isRegularFile(file)) fs.rmSync(file, { recursive: true, force: true });
    fs.renameSync(temporary, file);
  } catch (err) {
    removeSyncFile(temporary);
    throw err;
  }
}

function isRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

// One sync tree or several (the project states and the global memory): the
// key is judged against every document the repository holds.
type SyncTreeDirs = string | readonly string[];

function treeDirsOf(dirs: SyncTreeDirs): readonly string[] {
  return typeof dirs === 'string' ? [dirs] : dirs;
}

// The state files of a sync tree a key could open: regular documents that
// are not hidden, none when the tree is missing or sits behind a link, the
// same guard the merge applies before it walks the tree.
function stateFilesOfTree(syncStateDir: string): string[] {
  if (linkedDirectoryTowards(syncStateDir) || !fs.existsSync(syncStateDir)) return [];
  return walkEntries(syncStateDir).files.filter(file => isStateDocument(file) && !isHiddenEntry(file, syncStateDir));
}

function stateFilesOf(dirs: SyncTreeDirs): { dir: string; file: string }[] {
  return treeDirsOf(dirs).flatMap(dir => stateFilesOfTree(dir).map(file => ({ dir, file })));
}

// Whether the key opens at least one envelope of the sync trees, reading
// only: the proof the marker rule falls back on when the marker disagrees,
// and the proof an init asks of a repository from before the marker.
export function keyOpensAny(dirs: SyncTreeDirs, teamKey: Buffer): boolean {
  return stateFilesOf(dirs).some(({ dir, file }) => {
    try {
      return openEnvelope(fs.readFileSync(file, 'utf-8'), teamKey, path.relative(dir, file)) !== null;
    } catch {
      return false;
    }
  });
}

export interface TeamKeyJudgement {
  verdict: 'ok' | 'damaged' | 'wrong';
  message?: string;
}

export interface TeamKeyJudgementOptions {
  // An init has no merge to fall back on: a repository without a marker
  // that already holds state proves the key by opening one file, before
  // any configuration is written; an empty repository takes any key, since
  // it starts the team.
  requireProofWithoutMarker?: boolean;
}

// The verdict on a key once the checkout holds the remote: ok when the
// marker matches or is absent, damaged when it disagrees but the key opens
// the state files (the marker was not written by this key, the files were),
// wrong when it disagrees and the key opens none.
export function judgeTeamKey(checkoutDir: string, syncStateDir: SyncTreeDirs, teamKey: Buffer, remote: string, options: TeamKeyJudgementOptions = {}): TeamKeyJudgement {
  const shownRemote = redactRemote(remote);
  const marker = readMarkerState(checkoutDir, teamKey);
  if (marker === 'match') return { verdict: 'ok' };
  if (marker === 'absent') {
    if (options.requireProofWithoutMarker && stateFilesOf(syncStateDir).length > 0 && !keyOpensAny(syncStateDir, teamKey)) {
      return {
        verdict: 'wrong',
        message: `This key opens none of the state files of ${shownRemote}, a repository from before the ${TEAM_MARKER_FILE} marker: it is not the key of that team. Join with the key of the team, or use an empty repository for a new one.`,
      };
    }
    return { verdict: 'ok' };
  }
  if (keyOpensAny(syncStateDir, teamKey)) {
    return {
      verdict: 'damaged',
      message: `The ${TEAM_MARKER_FILE} marker of ${shownRemote} did not match this key, but the key opens the state files of the repository: the marker was damaged and is written again with this sync.`,
    };
  }
  return {
    verdict: 'wrong',
    message: `This key is not the key of the team that uses ${shownRemote}: the ${TEAM_MARKER_FILE} marker of the repository was written with another key, and this key opens none of its state files. Join with the key of that team, or use an empty repository for a new one.`,
  };
}

function keyNotProvenMessage(count: number): string {
  const files = count === 1 ? 'the one state file' : `any of the ${count} state files`;
  return `This team key opened none of the remote state (${files}), so nothing was pushed and the shared state was left as it was. If the key is wrong, run egc team init again with the key of the team; if the key is right, the files on the remote are damaged and have to be removed from the repository by hand.`;
}

async function pushSealedState(instance: SyncBackend, teamKey: Buffer, personalKey: Buffer, merges: readonly TreeMerge[], result: SyncResult, expiredRecords: readonly string[] = []): Promise<'done' | 'raced'> {
  try {
    // One push carries every tree, so the cap of a push is shared by them.
    const ledger: StagingLedger = { stagedBytes: 0 };
    for (const { tree, outcome } of merges) {
      const refusals: StagingRefusal[] = [];
      stageTeamState(tree.local, tree.sync, teamKey, personalKey, new Set(outcome.unopened), refusals, DEFAULT_LIMITS, ledger);
      for (const refusal of refusals) {
        result.warnings.push(`Not pushed: ${tree.label}/${refusal.path} ${refusal.reason}. Rewrite that document on this machine (update_state rewrites it) and sync again; the version pushed before, if any, stays on the remote.`);
      }
    }
    // The records of this machine, one sealed file each, in the same push
    // and under its cap; the verified records the merge found expired leave
    // the tree with it.
    if (recordsSource) {
      const staging = stageRecords(await collectRecords(recordsSource.db, machineLabel() ?? 'this machine'), SYNC_RECORDS_DIR, teamKey, {
        secretShape: secretShapeIn,
        root: SYNC_CHECKOUT_DIR,
        push: { pushBytes: DEFAULT_LIMITS.pushBytes, ledger },
        expired: expiredRecords,
      });
      result.recordsStaged = staging.staged;
      for (const refusal of staging.refused) {
        result.warnings.push(`Not pushed: ${RECORDS_DIR}/${refusal.path} ${refusal.reason}.`);
      }
    }
    // The key is the team's here (it opened a file, or the repository holds
    // no state yet): a repository without the marker, or with a damaged
    // one, gets the marker of this key in the same push.
    if (readMarkerState(SYNC_CHECKOUT_DIR, teamKey) !== 'match') writeTeamMarker(SYNC_CHECKOUT_DIR, teamKey);
    if (await instance.push()) result.pushedCount = 1;
  } catch (err) {
    // A push another machine won is the caller's to repeat; any other
    // failure is reported here.
    if ((err as { code?: string } | null)?.code === 'EPUSHRACE') return 'raced';
    result.errors.push(`Push failed: ${String(err)}`);
  }
  return 'done';
}

export interface TeamMergeOutcome {
  // Envelopes that opened with the team key, written to local state or not.
  opened: number;
  merged: number;
  // Links and paths that go through a link: never state, removed from the checkout.
  rejected: string[];
  // Files that did not open with the team key: left where they are.
  unopened: string[];
  unreadable: string[];
}

// Regular files and links under a directory, links kept apart: a link in
// the shared repository or at a local state path is never followed.
function walkEntries(dir: string): { files: string[]; links: string[] } {
  const found: { files: string[]; links: string[] } = { files: [], links: [] };
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      found.links.push(fullPath);
    } else if (entry.isDirectory()) {
      const nested = walkEntries(fullPath);
      found.files.push(...nested.files);
      found.links.push(...nested.links);
    } else if (entry.isFile()) {
      found.files.push(fullPath);
    }
  }
  return found;
}

export function isLink(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

// Whether any directory between `root` (exclusive) and `filePath`
// (exclusive) is a link: a write there would land elsewhere.
export function hasLinkedAncestor(filePath: string, root: string): boolean {
  let probe = path.dirname(filePath);
  const top = path.resolve(root);
  while (probe !== top && probe.startsWith(top + path.sep)) {
    if (isLink(probe)) return true;
    probe = path.dirname(probe);
  }
  return false;
}

// The roots below which every directory of ours must be real: the home
// directory and the temporary directory (where tests place their trees).
// Above them the system's own layout (a linked /tmp, say) is not ours to judge.
function trustedRoots(): string[] {
  return [...new Set([resolveHome(), os.homedir(), os.tmpdir()].map(root => path.resolve(root)))];
}

// The prefix every descendant of `root` starts with; a root that is the
// filesystem root already ends with the separator.
function descendantPrefix(root: string): string {
  return root.endsWith(path.sep) ? root : root + path.sep;
}


// The first directory between a trusted root (exclusive) and `dir`
// (inclusive) that is a link, or null when the whole chain is real.
export function linkedDirectoryTowards(dir: string): string | null {
  const resolved = path.resolve(dir);
  const root = trustedRoots().find(candidate => resolved.startsWith(descendantPrefix(candidate)));

  if (!root) return isLink(resolved) ? resolved : null;
  let probe = resolved;
  while (probe !== root) {
    if (isLink(probe)) return probe;
    probe = path.dirname(probe);
  }
  return null;
}

function removeSyncFile(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // a file that cannot be removed is still refused for local state
  }
}

// Every sync file must open as a team envelope (right key, intact signature)
// before it can touch local state; anything else is reported and skipped.
// Local files are read and written through the personal key, so the merge
// compares plaintext timestamps and the result stays encrypted at rest.
type LegacyDocument = { file: string; content: string };
type MergeContext = { syncStateDir: string; localStateDir: string; teamKey: Buffer; personalKey: Buffer; integrityKey: Buffer | null; outcome: TeamMergeOutcome; legacy: Map<string, LegacyDocument> };

// The local document as it stands, or null when it must not be touched
// (a link, or a file that does not open with the personal key).
function currentLocal(localFile: string, relativePath: string, context: MergeContext): { content: string; legacyPlaintext: boolean } | null {
  if (isLink(localFile) || hasLinkedAncestor(localFile, context.localStateDir)) {
    context.outcome.rejected.push(`${relativePath} (local path goes through a link)`);
    return null;
  }
  if (!fs.existsSync(localFile)) return { content: '', legacyPlaintext: false };
  try {
    const raw = fs.readFileSync(localFile);
    return { content: readStateFile(localFile, context.personalKey), legacyPlaintext: !isEncrypted(raw) };
  } catch {
    // A local file that does not open with the personal key (rotated key,
    // damaged bytes) is left exactly as it is.
    context.outcome.unreadable.push(relativePath);
    return null;
  }
}

// A local document the merge leaves as it is may carry a sidecar older
// versions left unusable: missing, or the encrypted bytes an earlier merge
// wrote in its place. Such a sidecar is written anew with the key of this
// machine. A well-formed sidecar that does not match is left alone, since
// that mismatch is the tamper signal get_state reports.
function repairSidecar(localFile: string, content: string, integrityKey: Buffer | null): void {
  if (!integrityKey || !content) return;
  // Read without following a link and without blocking on a FIFO, from a
  // regular private file only: anything else at the path is not a sidecar,
  // and the write below replaces it instead of reading or writing through it.
  let existing: string | null;
  try {
    existing = readPrivateKeyFile(`${localFile}${SIDECAR_SUFFIX}`).trim();
  } catch {
    existing = null;
  }
  if (existing !== null && /^[0-9a-f]{64}$/.test(existing)) return;
  writeHmac(localFile, content, integrityKey);
}

function mergeOneSyncFile(syncFile: string, context: MergeContext): void {
  const relativePath = path.relative(context.syncStateDir, syncFile);
  const remoteContent = openEnvelope(fs.readFileSync(syncFile, 'utf-8'), context.teamKey, relativePath);
  if (remoteContent === null) {
    // Refused for local state and left where it is: a file this key cannot
    // open was sealed by a team this machine may not belong to, or is
    // damaged, and neither is for this machine to remove from the shared
    // repository.
    context.outcome.unopened.push(relativePath);
    return;
  }
  context.outcome.opened += 1;
  const localFile = path.join(context.localStateDir, relativePath);
  const local = currentLocal(localFile, relativePath, context);
  if (local === null) return;
  // A keyed document that arrives before this machine wrote one merges with
  // the document an earlier version keyed by the path, which would otherwise
  // be shadowed unread; the result lands under the key, the legacy file stays.
  const legacy = local.content ? undefined : context.legacy.get(relativePath);
  const localContent = legacy ? legacy.content : local.content;
  const merged = localContent ? mergeStateDocuments(localContent, remoteContent) : remoteContent;
  // When the remote changes nothing in the document, the local file is left
  // as it is, whatever layout an earlier version gave it.
  const unchanged = local.content !== '' && (merged === local.content || merged === canonicalForm(local.content));
  if (unchanged && !local.legacyPlaintext) {
    repairSidecar(localFile, local.content, context.integrityKey);
    return;
  }
  fs.mkdirSync(path.dirname(localFile), { recursive: true });
  writeStateFile(localFile, merged, context.personalKey);
  if (context.integrityKey) writeHmac(localFile, merged, context.integrityKey);
  context.outcome.merged += 1;
}

export function mergeTeamStateFrom(syncStateDir: string, localStateDir: string, teamKey: Buffer, personalKey: Buffer, integrityKey: Buffer | null = null): TeamMergeOutcome {
  const outcome: TeamMergeOutcome = { opened: 0, merged: 0, rejected: [], unopened: [], unreadable: [] };
  // The state tree of the repository must be a real directory: a link there
  // (dangling or not) would make the merge read, reject and remove whatever
  // it points at.
  const linkedSync = linkedDirectoryTowards(syncStateDir);
  if (linkedSync) {
    outcome.rejected.push(`state (the sync tree is a link at ${linkedSync})`);
    if (linkedSync === path.resolve(syncStateDir)) removeSyncFile(syncStateDir);
    return outcome;
  }
  if (!fs.existsSync(syncStateDir)) return outcome;
  // The local tree and every directory above it must be real too, or the
  // merge would write wherever a link points.
  const linkedLocal = linkedDirectoryTowards(localStateDir);
  if (linkedLocal) {
    outcome.rejected.push(`local state (the local tree is a link at ${linkedLocal})`);
    return outcome;
  }
  fs.mkdirSync(localStateDir, { recursive: true });


  const entries = walkEntries(syncStateDir);
  // A link in the repository is refused and removed, so it is neither
  // followed here nor pushed back to the team.
  for (const link of entries.links) {
    outcome.rejected.push(path.relative(syncStateDir, link));
    removeSyncFile(link);
  }
  // A sidecar an earlier version pushed has no meaning on any other
  // machine, and neither has a hidden file (the markers the hooks keep
  // next to the state): both are retired from the shared tree and never
  // written locally.
  for (const stray of entries.files.filter(file => isSidecar(file) || isHiddenEntry(file, syncStateDir))) removeSyncFile(stray);
  const context: MergeContext = { syncStateDir, localStateDir, teamKey, personalKey, integrityKey, outcome, legacy: indexLegacyDocuments(localStateDir, personalKey, memoizedProbes()) };
  for (const syncFile of entries.files.filter(file => isStateDocument(file) && !isHiddenEntry(file, syncStateDir))) mergeOneSyncFile(syncFile, context);
  // A team sync never removes a local state file: a file absent from the
  // sync repo may be one this machine created and has not pushed yet, and
  // deleting it would be silent, unrecoverable memory loss. A deletion
  // propagates as a document of its own, the mark forget_state writes, which
  // the merge above takes as the newer copy and the machine keeps.
  return outcome;
}

type DocumentHeader = { project: string | null; branch: string | null };

// The project and the branch a state document was written for, from its
// header.
function documentHeader(plaintext: string): DocumentHeader {
  const header: DocumentHeader = { project: null, branch: null };
  for (const line of plaintext.split(/\r?\n/, 16)) {
    if (line.startsWith('## ')) break;
    if (line.startsWith('project:')) header.project = line.slice('project:'.length).trim() || null;
    if (line.startsWith('branch:')) header.branch = line.slice('branch:'.length).trim() || null;
  }
  return header;
}

const HASHED_DOCUMENT_NAME = /--[0-9a-f]{64}\.md$/;

// The name a legacy document takes under the key: the hashed name of the
// branch its header records, the only name the current version reads and
// writes for a branch, so the documents of both versions meet. Without a
// branch in the header, a name that is already hashed is kept and the
// `<branch>.md` of the versions before the hash is hashed from its stem. A
// detached document keeps its name, the commit.
function keyedDocumentName(fileName: string, branch: string | null): string {
  if (fileName.startsWith('detached--')) return fileName;
  if (branch) return `${branchStateKey(branch)}.md`;
  if (HASHED_DOCUMENT_NAME.test(fileName)) return fileName;
  const fromName = fileName.endsWith('.md') ? fileName.slice(0, -3) : fileName;
  return `${branchStateKey(fromName)}.md`;
}

// The keyed path a document of the versions before the remote identity
// (under the slug of the project path, or the flat file of the project) is
// shared under, when this machine still has the repository; null for any
// other document, the document a fork wrote under its own address included:
// that one is shared as it is, since a clone of the fork that has not named
// the upstream reads it there, and the fork keeps it one with the document
// of the original at every write. A flat document, which predates branches,
// becomes the document of the branch its header records or of the default
// branch. The header is trusted only as far as projectIdentity trusts a
// path: a repository under the home or the temp directory, read through the
// same checks as HEAD, and the key it yields is a sanitized name and a hash,
// so a header can name no path outside the state directories. A holder of
// the team key can still learn, by naming a path, the key of a repository
// this machine has there; the signature per member of #2056 is what closes
// that.
function legacySharedPath(relativePath: string, plaintext: string, probes: PathProbes): string | null {
  const { project, branch } = documentHeader(plaintext);
  if (!project) return null;
  const segments = relativePath.split(path.sep);
  const slug = projectSlug(project);
  const isLegacyDir = segments.length === 2 && segments[0] === slug;
  const isLegacyFlat = segments.length === 1 && segments[0] === `${slug}.md`;
  if (!isLegacyDir && !isLegacyFlat) return null;
  const identity = projectIdentity(project, probes);
  if (identity.kind !== 'remote') return null;
  const name = isLegacyDir ? keyedDocumentName(segments[1], branch) : `${branchStateKey(branch || 'main')}.md`;
  return path.join(identity.key, name);
}

// The path a local document is shared under: its own, or the keyed one for
// a document of the versions before the remote identity, so the other
// machines read it for their own checkouts; null when the keyed document
// that supersedes it exists locally, since that one carries the state.
export function sharedRelativePath(localStateDir: string, relativePath: string, plaintext: string, probes: PathProbes = memoizedProbes()): string | null {
  const shared = legacySharedPath(relativePath, plaintext, probes);
  if (shared === null) return relativePath;
  return keyedDocumentExists(localStateDir, shared) ? null : shared;
}

// A keyed document counts as present only as a regular file reached through
// real directories: a link planted at that path, or above it, is not state
// and must not silence the legacy document.
function keyedDocumentExists(localStateDir: string, shared: string): boolean {
  const keyedFile = path.join(localStateDir, shared);
  if (isLink(keyedFile) || hasLinkedAncestor(keyedFile, localStateDir)) return false;
  try {
    return fs.lstatSync(keyedFile).isFile();
  } catch {
    return false;
  }
}

// The documents of the versions before the remote identity, by the path
// they are shared under, so a keyed document arriving from another machine
// merges with the local legacy one instead of shadowing it unread. Two
// legacy documents of one repository (two checkouts) are merged into one.
function indexLegacyDocuments(localStateDir: string, personalKey: Buffer, probes: PathProbes): Map<string, LegacyDocument> {
  const index = new Map<string, LegacyDocument>();
  if (!fs.existsSync(localStateDir)) return index;
  for (const file of walkEntries(localStateDir).files) {
    if (!isStateDocument(file)) continue;
    let content: string;
    try {
      content = readStateFile(file, personalKey);
    } catch {
      continue;
    }
    const shared = legacySharedPath(path.relative(localStateDir, file), content, probes);
    if (shared === null) continue;
    const previous = index.get(shared);
    index.set(shared, { file, content: previous ? mergeStateDocuments(previous.content, content) : content });
  }
  return index;
}

// Local state leaves the machine only as sealed envelopes; a local file that
// cannot be decrypted is left out rather than shipped opaque.
// `keep` holds the relative paths the merge could not open: this machine
// never writes its own state over an envelope it cannot read, so those
// paths are left as they are and not staged.
// The bytes a push already carries: one ledger across the trees staged for
// the same push, so the cap of a push holds for all of them together.
export interface StagingLedger { stagedBytes: number }
type StageContext = { localStateDir: string; syncStateDir: string; teamKey: Buffer; personalKey: Buffer; keep: ReadonlySet<string>; refused: StagingRefusal[]; limits: StagingLimits; ledger: StagingLedger; probes: PathProbes };

// Why a document may not leave: a secret shape in it, a size above the cap
// of one document, or a push already at its cap. Null when it may leave.
function refusalFor(plaintext: string, bytes: number, stagedBytes: number, limits: StagingLimits): string | null {
  const shape = secretShapeIn(plaintext);
  if (shape) return `holds what looks like ${shape}`;
  if (bytes > limits.documentBytes) return `is ${bytes} bytes, above the ${limits.documentBytes} bytes one document may carry`;
  if (stagedBytes + bytes > limits.pushBytes) return `would take this push past the ${limits.pushBytes} bytes one push may carry`;
  return null;
}

// The first pass: every local document by the path it is shared under. Two
// legacy documents of one repository (two checkouts of it on this machine)
// share one path, and what leaves is their merge, section by section. The
// merge is judged whole in the second pass, so a refusal leaves nothing of
// either copy in the sync tree.
function collectDocuments(context: StageContext): Map<string, string> {
  const byPath = new Map<string, string>();
  for (const localFile of walkEntries(context.localStateDir).files) {
    if (!isStateDocument(localFile) || isHiddenEntry(localFile, context.localStateDir)) continue;
    let plaintext: string;
    try {
      plaintext = readStateFile(localFile, context.personalKey);
    } catch {
      continue;
    }
    const sharedPath = sharedRelativePath(context.localStateDir, path.relative(context.localStateDir, localFile), plaintext, context.probes);
    if (sharedPath === null || context.keep.has(sharedPath)) continue;
    const already = byPath.get(sharedPath);
    byPath.set(sharedPath, already === undefined ? plaintext : mergeStateDocuments(already, plaintext));
  }
  return byPath;
}

// Whether the envelope already in the sync tree opens to this very text:
// the document is on the remote as it is, so it is neither written again
// nor counted against the push. A state larger than one push may carry
// therefore goes out over several pushes instead of refusing the same
// documents every time.
function alreadySealed(target: string, plaintext: string, context: StageContext, sharedPath: string): boolean {
  if (!fs.existsSync(target) || isLink(target)) return false;
  try {
    return openEnvelope(fs.readFileSync(target, 'utf-8'), context.teamKey, sharedPath) === plaintext;
  } catch {
    return false;
  }
}

// The second pass: each document is judged whole and sealed into the sync
// tree at the path it is shared under. Returns how many documents the tree
// holds for this machine, written now or already there as they are.
function sealDocuments(byPath: ReadonlyMap<string, string>, context: StageContext): number {
  const { ledger } = context;
  let staged = 0;
  for (const [sharedPath, plaintext] of byPath) {
    const target = path.join(context.syncStateDir, sharedPath);
    if (hasLinkedAncestor(target, context.syncStateDir)) throw new Error(`the sync state tree has a linked directory above ${sharedPath} and is not written`);
    if (alreadySealed(target, plaintext, context, sharedPath)) {
      staged += 1;
      continue;
    }
    const bytes = Buffer.byteLength(plaintext, 'utf-8');
    const refusal = refusalFor(plaintext, bytes, ledger.stagedBytes, context.limits);
    if (refusal !== null) {
      context.refused.push({ path: sharedPath, reason: refusal });
      continue;
    }
    if (isLink(target)) removeSyncFile(target);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, sealEnvelope(plaintext, context.teamKey, sharedPath), 'utf-8');
    ledger.stagedBytes += bytes;
    staged += 1;
  }
  return staged;
}

// `ledger` carries the bytes already staged for the same push by another
// tree; a caller that stages one tree alone starts a ledger of its own.
export function stageTeamState(localStateDir: string, syncStateDir: string, teamKey: Buffer, personalKey: Buffer, keep: ReadonlySet<string> = new Set(), refusals: StagingRefusal[] = [], limits: StagingLimits = DEFAULT_LIMITS, ledger: StagingLedger = { stagedBytes: 0 }): number {
  const linkedLocal = linkedDirectoryTowards(localStateDir);
  if (linkedLocal) throw new Error(`the local state tree is a link at ${linkedLocal} and is not staged`);
  const linkedSync = linkedDirectoryTowards(syncStateDir);
  if (linkedSync) throw new Error(`the sync state tree is a link at ${linkedSync} and is not written`);
  if (!fs.existsSync(localStateDir)) return 0;

  // One memo of the filesystem lookups for the whole pass (memoizedProbes).
  const context: StageContext = { localStateDir, syncStateDir, teamKey, personalKey, keep, refused: refusals, limits, ledger, probes: memoizedProbes() };
  return sealDocuments(collectDocuments(context), context);
}

// A state document is a Markdown file. What else sits in a state tree (the
// lock beside a document while update_state writes it, the backup of a
// document that did not open) belongs to its machine: it is neither shared
// nor merged, and a file of that kind already in the shared tree is left
// where it is.
function isStateDocument(filePath: string): boolean {
  return filePath.endsWith('.md');
}

// A hidden entry under the state tree is not a state document: the hooks
// keep their markers there (the save-prompt throttle of the Claude Code
// stop hook), and those belong to one machine. A hidden directory hides
// everything below it.
function isHiddenEntry(filePath: string, root: string): boolean {
  return path.relative(root, filePath).split(path.sep).some(segment => segment.startsWith('.'));
}
