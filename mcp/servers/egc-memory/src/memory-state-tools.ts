import { Database } from 'sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { McpError, ErrorCode } from '@modelcontextprotocol/sdk/types.js';
import { log, ensurePrivateDir, hideEgcRootOnWindows } from './memory-logging';
import { writeArbitrator, getMaintenanceState, setMaintenanceState, clearStaleMigrationLock, acquireMigrationLock } from './memory-db';
import { resolveProjectPath } from './memory-project-path';
import { flatStateFile, forkOwnStateFiles, resolveHeadState, resolveStateRead, resolveStateWrite } from './branch-state';
import { mergeStateDocuments } from './sync/merge-sections';
import { GLOBAL_APPENDIX_SECTIONS, buildGlobalAppendix, globalStateFilePath } from './global-state';
import { resolveHome } from './home';
import { BUS_SESSION_ID, announcePresenceBestEffort } from './memory-session-bus';
import { notifyMemoryChanged } from './memory-notify';
import { loadOrCreateKey, writeHmac, verifyHmac } from './integrity';
import { loadOrCreateEncKey, readStateFile, writeStateFile, quarantineUndecryptableStateFile } from './encryption';
import { clearStateMirrors, propagateStateToTools } from './propagate';
import type { PropagateResult } from './propagate';
import { sweepExpired } from './working-memory';
import { sanitizeStateFields, scrubPresentedLines, scrubStateFields } from './sanitize.js';
import { runLessonDecaySweep } from './memory-lessons';
import { buildStateDocument, buildTombstone, deletedTime, headerValue, isTombstone, parseStateDocument, serializeStateDocument, updatedTime, withoutRetiredLine } from './state-doc';
import type { StateDocument } from './state-doc';
import { machineLabel } from './sync/records';

function getIntegrityKey(): Buffer {
  return loadOrCreateKey();
}
function getEncKey(): Buffer {
  return loadOrCreateEncKey();
}

export function getStateDir(): string {
  const dir = path.join(resolveHome(), '.egc', 'state');
  ensurePrivateDir(dir);
  hideEgcRootOnWindows();
  return dir;
}

export function getGlobalStateFile(): string {
  const file = globalStateFilePath();
  ensurePrivateDir(path.dirname(file));
  return file;
}

async function withStateMergeLock<T>(stateFile: string, fn: () => T | Promise<T>): Promise<T> {
  const lockFile = `${stateFile}.merge.lock`;
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  clearStaleMigrationLock(lockFile);
  await acquireMigrationLock(lockFile);
  try {
    return await fn();
  } finally {
    try { fs.unlinkSync(lockFile); } catch (_) { /* NOSONAR: already cleared by a stale sweep */ }
  }
}

function readStateDoc(filePath: string): StateDocument {
  if (!fs.existsSync(filePath)) return parseStateDocument('');
  return parseStateDocument(readStateFile(filePath, getEncKey()));
}

// The document is built and laid out by state-doc, the module the team sync
// merge reads and writes with, so a document written here and a document
// merged there have the same shape.
function writeStateDoc(filePath: string, projectPath: string, data: {
  context?: string;
  decisions?: {what: string; why?: string}[];
  avoid?: {what: string; why?: string}[];
  preferences?: string[];
  next?: string[];
}, existing: StateDocument, branch: string | null = null) {
  const author = process.env.USER || process.env.USERNAME || 'unknown';
  const doc = buildStateDocument({
    projectPath,
    branch,
    author,
    machine: machineLabel(),
    updated: laterThan(existing),
    context: data.context,
    decisions: data.decisions,
    avoid: data.avoid,
    preferences: data.preferences,
    next: data.next,
  }, existing);
  writeStateFile(filePath, serializeStateDocument(doc), getEncKey());
}

// The last moment a date can hold. A document stamped there (which no clock
// does: it takes a damaged or forged header) has no moment after it, so what
// replaces it is stamped there too, and the merge lets the mark lead the tie.
const LAST_DATE_MS = 8_640_000_000_000_000;

// The moment of a write or a forget: now, and always after the moment of the
// document it replaces, so a write in the same millisecond as the forget
// before it, or a document that came from a machine whose clock runs ahead,
// never ties with or outranks what replaces it when the copies are merged.
function laterThan(...replaced: StateDocument[]): string {
  const floor = Math.max(...replaced.map(doc => updatedTime(doc))) + 1;
  return new Date(Math.min(LAST_DATE_MS, Math.max(Date.now(), floor))).toISOString();
}

export const GetStateSchema = z.object({
  project_path: z.string().optional()
});

export const UpdateStateSchema = z.object({
  project_path: z.string().optional(),
  context: z.string().max(2000).optional(),
  decisions: z.array(z.object({
    what: z.string().max(500),
    why: z.string().max(500).optional()
  })).max(20).optional(),
  avoid: z.array(z.object({
    what: z.string().max(500),
    why: z.string().max(500).optional()
  })).max(20).optional(),
  preferences: z.array(z.string().max(300)).max(20).optional(),
  next: z.array(z.string().max(500)).max(10).optional(),
  force: z.boolean().optional(),
  scope: z.enum(['project', 'global']).optional().default('project')
});

// Sweep expired working memory entries throttled to once per hour, and run
// the confidence decay sweep throttled to once per day. Neither may block a
// memory read.
async function runThrottledMaintenance(db: Database): Promise<void> {
  try {
    const lastWmSweep = await getMaintenanceState(db, 'last_working_memory_sweep');
    const wmSweepDue = !lastWmSweep || Date.now() - new Date(lastWmSweep).getTime() > 60 * 60 * 1000;
    if (wmSweepDue) {
      const swept = await sweepExpired(db);
      await setMaintenanceState(db, 'last_working_memory_sweep', new Date().toISOString());
      if (swept > 0) log('INFO', 'Swept expired working memory entries', { count: swept });
    }
  } catch (e) {
    log('WARN', 'Working memory sweep failed, continuing', { error: String(e) });
  }

  try {
    const lastDecay = await getMaintenanceState(db, 'last_decay_sweep');
    const decayDue = !lastDecay || Date.now() - new Date(lastDecay).getTime() > 24 * 60 * 60 * 1000;
    if (decayDue) {
      const affected = await runLessonDecaySweep(db);
      await setMaintenanceState(db, 'last_decay_sweep', new Date().toISOString());
      if (affected > 0) log('INFO', 'Lesson decay sweep ran', { affected });
    }
  } catch (e) {
    log('WARN', 'Lesson decay sweep failed, continuing', { error: String(e) });
  }
}

// Open a session record for time-aware session tracking.
async function openSessionRecordBestEffort(db: Database, projPath: string): Promise<void> {
  try {
    const sessionId = `session-${Date.now()}-${randomUUID().slice(0, 8)}`;
    await writeArbitrator.enqueue(async () => {
      await db.run(
        'INSERT INTO sessions (id, project_path, tool, started_at) VALUES (?, ?, ?, ?)',
        [sessionId, projPath, 'get_state', new Date().toISOString()]
      );
      await db.run('INSERT OR REPLACE INTO operational_state (id, value) VALUES (?, ?)', ['current_session_id', sessionId]);
    });
  } catch (_) { /* non-fatal */ } // NOSONAR: session id persistence is best-effort
}

export async function handleGetState(db: Database, toolArgs: unknown) {
  const { project_path } = GetStateSchema.parse(toolArgs || {});
  const projPath = resolveProjectPath(project_path);
  const { branch, detachedCommit } = resolveHeadState(projPath);
  const resolved = resolveStateRead(getStateDir(), projPath, branch, detachedCommit);

  await announcePresenceBestEffort(db, projPath);
  await runThrottledMaintenance(db);
  await openSessionRecordBestEffort(db, projPath);

  if (resolved.source === 'none') {
    const branchLine = branch ? `Branch: ${branch}\n` : '';
    const emptyStateText = `No state found for this project yet.\n${branchLine}Path: ${resolved.filePath}\n\nCall update_state at the end of this session to start building project memory.`;
    const appendix = readGlobalAppendix('');
    return { content: [{ type: "text", text: appendix ? `${emptyStateText}\n${appendix}` : emptyStateText }] };
  }

  let content: string;
  try {
    content = readStateFile(resolved.filePath, getEncKey());
  } catch (err) {
    log('ERROR', '[EGC encryption] Failed to decrypt state file', { file: resolved.filePath, error: String(err) });
    return { content: [{ type: "text", text: `State file exists but could not be decrypted. The encryption key may have changed.\nPath: ${resolved.filePath}` }] };
  }
  const verify = verifyHmac(resolved.filePath, content, getIntegrityKey());
  if (!verify.ok) {
    log('WARN', '[EGC integrity] State file integrity check failed', { file: resolved.filePath, reason: (verify as { ok: false; reason: string }).reason });
    log('INFO', 'Project state retrieved', { project: projPath, branch: branch || 'none', source: resolved.source, integrity: (verify as { ok: false; reason: string }).reason });
  } else {
    log('INFO', 'Project state retrieved', { project: projPath, branch: branch || 'none', source: resolved.source, integrity: 'ok' });
  }
  // A document the person forgot reads as no state, until a write starts it anew.
  const document = parseStateDocument(content);
  if (isTombstone(document)) {
    const branchLine = branch ? `Branch: ${branch}\n` : '';
    const forgottenText = `No state for this project: its memory was forgotten on ${new Date(deletedTime(document)).toISOString()} (forget_state), on this machine or on another of the team.\n${branchLine}Path: ${resolved.filePath}\n\nCall update_state at the end of this session to start building it again.`;
    const appendix = readGlobalAppendix('');
    return { content: [{ type: "text", text: appendix ? `${forgottenText}\n${appendix}` : forgottenText }] };
  }
  // The retired marks of the merge stay in the file and out of what is read.
  const presented = withoutRetiredLine(content);
  const appendix = readGlobalAppendix(presented);
  return { content: [{ type: "text", text: appendix ? `${presented}\n${appendix}` : presented }] };
}

function readGlobalAppendix(projectContent: string): string | null {
  try {
    const globalFile = getGlobalStateFile();
    if (!fs.existsSync(globalFile)) return null;
    const globalDocument = readStateDoc(globalFile);
    // A user-wide memory the person forgot adds nothing.
    if (isTombstone(globalDocument)) return null;
    const globalDoc = globalDocument.sections;
    const presented: Record<string, string[]> = {};
    for (const { heading } of GLOBAL_APPENDIX_SECTIONS) {
      const lines = globalDoc[heading];
      if (Array.isArray(lines)) presented[heading] = lines;
    }
    const scrubbed = scrubPresentedLines(presented);
    if (scrubbed.reasons.length > 0) {
      log('WARN', 'get_state: suspicious global entries withheld from the appendix', { reasons: scrubbed.reasons });
    }
    return buildGlobalAppendix({ ...globalDoc, ...scrubbed.sections }, projectContent);
  } catch (err) {
    log('WARN', 'Failed to read global state, returning project state only', { error: String(err) });
    return null;
  }
}

function readExistingStateOrRecover(filePath: string, force: boolean | undefined, label: 'global' | 'project'): StateDocument {
  try {
    return readStateDoc(filePath);
  } catch (err) {
    if (force && fs.existsSync(filePath)) {
      const backupPath = quarantineUndecryptableStateFile(filePath);
      log('WARN', `update_state: force=true, undecryptable ${label} state backed up and replaced`, { file: filePath, backup: backupPath, error: String(err) });
      return parseStateDocument('');
    }
    log('ERROR', `[EGC encryption] Cannot read existing ${label} state, aborting update to prevent data loss`, { file: filePath, error: String(err) });
    throw new McpError(ErrorCode.InternalError, `Failed to decrypt existing ${label === 'global' ? 'global ' : ''}state file. The encryption key may have changed. Path: ${filePath}. Retry with force: true to back up the unreadable file and start fresh -- only do this after confirming the failure is persistent, not a transient lock from another process writing at the same moment.`);
  }
}

// The user-wide memory: one document for every project, told to every
// session of the bus and to the other machines once written.
async function updateGlobalState(db: Database, args: z.infer<typeof UpdateStateSchema>) {
  const globalFile = getGlobalStateFile();
  const written = await withStateMergeLock(globalFile, () => {
    const existingGlobal = readExistingStateOrRecover(globalFile, args.force, 'global');
    writeStateDoc(globalFile, 'global', args, existingGlobal, null);
    const writtenGlobal = readStateFile(globalFile, getEncKey());
    writeHmac(globalFile, writtenGlobal, getIntegrityKey());
    log('INFO', 'Global state updated', { decisions: args.decisions?.length || 0 });
    return { content: [{ type: "text", text: `Global memory updated (shared across all projects).\nFile: ${globalFile}\nDecisions saved: ${args.decisions?.length || 0}` }] };
  });
  await notifyMemoryChanged(db, BUS_SESSION_ID, { kind: 'state', projectPath: null, scope: 'global' });
  return written;
}

export const ForgetStateSchema = z.object({
  project_path: z.string().optional(),
  scope: z.enum(['project', 'global']).optional().default('project'),
  confirm: z.boolean().optional(),
});

const FORGET_NEEDS_CONFIRM = 'Nothing forgotten: forget_state needs confirm: true. It erases the memory of the project (or the user-wide memory, with scope global) on this machine and, through the team sync, on your other machines; a write after it starts the memory anew.';

// The memory of a project (or the user-wide memory) forgotten: the document
// becomes the mark of its deletion, a header with the moment, the retired
// marks of its entries and five empty sections, which the sessions of the
// machine are told about like any write and the team sync carries to the
// other machines like any document, where the merge takes it as the newer
// copy. A write after it starts the memory anew; the mark stays. Nothing is
// forgotten without confirm: true.
export async function handleForgetState(db: Database, toolArgs: unknown) {
  const args = ForgetStateSchema.parse(toolArgs || {});
  if (args.confirm !== true) return { content: [{ type: "text", text: FORGET_NEEDS_CONFIRM }] };
  if (args.scope === 'global') {
    const globalFile = getGlobalStateFile();
    if (!fs.existsSync(globalFile) || !(await writeTombstone(globalFile, 'global', null))) return { content: [{ type: "text", text: 'Nothing to forget: there is no user-wide memory.' }] };
    await notifyMemoryChanged(db, BUS_SESSION_ID, { kind: 'state', projectPath: null, scope: 'global' });
    log('INFO', 'Global state forgotten');
    return { content: [{ type: "text", text: `User-wide memory forgotten.\nFile: ${globalFile}\nThe team sync carries the deletion to your other machines; a write with scope global starts it anew; the mark stays.` }] };
  }
  const projPath = resolveProjectPath(args.project_path);
  const { branch, detachedCommit } = resolveHeadState(projPath);
  const resolved = resolveStateRead(getStateDir(), projPath, branch, detachedCommit);
  const where = branch ? ` on branch ${branch}` : '';
  const nothing = `Nothing to forget: no state for this project${where}.`;
  if (resolved.source === 'none') return { content: [{ type: "text", text: nothing }] };
  const filePath = resolveStateWrite(getStateDir(), projPath, branch, detachedCommit);
  // The document of the older layout, keyed by the path, is forgotten with
  // the document of this branch whenever it is there: its entries are retired
  // in the mark and it becomes a mark itself, so what was forgotten neither
  // stays on disk under another name nor comes back on a branch without a
  // document of its own.
  // A detached checkout keeps a document of its own and never reads the one
  // of the older layout, so it never forgets it either.
  const written = await forgetProjectDocuments(projPath, branch, detachedCommit, resolved, filePath);
  if (written) await notifyMemoryChanged(db, BUS_SESSION_ID, { kind: 'state', projectPath: projPath, branch, scope: 'project' });
  const mirrors = await clearMirrorsOfForgotten(projPath, branch, detachedCommit);
  if (!written) return { content: [{ type: "text", text: `${nothing}${mirrors}` }] };
  log('INFO', 'Project state forgotten', { project: projPath, branch: branch || 'none' });
  const branchLine = branch ? `Branch: ${branch}\n` : '';
  return { content: [{ type: "text", text: `Project memory forgotten.\n${branchLine}File: ${filePath}\nThe team sync carries the deletion to your other machines; a write after it starts the memory anew; the mark stays.${mirrors}` }] };
}

interface OwnDocument {
  file: string;
  text: string;
}

type ProjectWrite = Parameters<typeof writeStateDoc>[2] & { force?: boolean };

// How many times the write looks again for the files of the fork before it
// goes ahead with the ones it holds.
const OWN_FILES_ATTEMPTS = 3;

// The document of a project written under the locks of every file it
// touches: the file of the branch and, for a fork named by the repository it
// was forked from, the files the fork wrote for the branch as a project of
// its own (under its former address or the older layouts). Those join the
// document of the original, each from its own text, marks included, and the
// document written goes to them too, so a clone of the fork that has not
// named the upstream, here or on another machine, reads the same memory,
// nothing is folded twice, and what one of them forgot stays forgotten. A
// file of the fork that appears while the locks are waited for (a clone
// without the upstream, a pull of the team) is taken too, by looking again
// under the locks.
async function writeProjectDocument(args: ProjectWrite, projPath: string, branch: string | null, detachedCommit: Parameters<typeof resolveStateRead>[3], filePath: string, attempt = 1): Promise<void> {
  const ownNow = () => forkOwnStateFiles(getStateDir(), projPath, branch, detachedCommit).filter(file => file !== filePath && fs.existsSync(file));
  const ownFiles = ownNow();
  const written = await withStateMergeLocks([filePath, ...ownFiles], () => {
    if (attempt < OWN_FILES_ATTEMPTS && ownNow().some(file => !ownFiles.includes(file))) return false;
    const resolved = resolveStateRead(getStateDir(), projPath, branch, detachedCommit);
    const found = readExistingStateOrRecover(resolved.filePath, args.force, 'project');
    const own = ownDocuments(ownFiles.filter(file => fs.existsSync(file)), branch);
    // A document found for the branch under the sanitized name of another
    // branch (its header tells) is not the document of this branch: the write
    // starts from none, and that document is left as it is. The document of
    // the default branch, or of the oldest layout, is read by any branch
    // without a document of its own and is the one the write starts from.
    const existing = resolved.source !== 'branch' || isOfBranch(found, branch) ? foldInto(found, resolved.filePath, own) : foldInto(parseStateDocument(''), null, own);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeStateDoc(filePath, projPath, args, existing, branch);
    const writtenContent = readStateFile(filePath, getEncKey());
    writeHmac(filePath, writtenContent, getIntegrityKey());
    mirrorTo(own.map(doc => doc.file), writtenContent);
    return true;
  });
  if (!written) await writeProjectDocument(args, projPath, branch, detachedCommit, filePath, attempt + 1);
}

// The documents among the files a fork wrote as a project of its own that
// can be read and belong to the branch (a file named by the sanitized name
// of a branch may belong to another branch with the same name once
// sanitized: its header tells), each with its own text. One that cannot be
// read is named in the log and left as it is.
function ownDocuments(files: readonly string[], branch: string | null): OwnDocument[] {
  const documents: OwnDocument[] = [];
  for (const file of files) {
    const text = readTextIfAny(file);
    if (text === null) {
      log('WARN', 'update_state: a document of the fork could not be read and is left as it is', { file });
      continue;
    }
    const ownBranch = headerValue(parseStateDocument(text), 'branch');
    if (branch && ownBranch && ownBranch !== branch) continue;
    // Integrity is told, as get_state tells it, and the document is folded
    // as it is: the write signs the result, as it signs any document it
    // starts from.
    const verify = verifyHmac(file, text, getIntegrityKey());
    if (!verify.ok) log('WARN', '[EGC integrity] a document of the fork failed its integrity check and is folded as it is', { file, reason: (verify as { ok: false; reason: string }).reason });
    documents.push({ file, text });
  }
  return documents;
}

// The document a write starts from: the one found, with every other document
// of the fork merged into it from its own text, marks included, so what a
// clone of the fork forgot stays forgotten. The text of the one found is read
// as it is; when it cannot be (a document recovered under force), the
// recovered document is the base.
function foldInto(found: StateDocument, resolvedFile: string | null, own: readonly OwnDocument[]): StateDocument {
  const others = own.filter(doc => doc.file !== resolvedFile);
  if (others.length === 0) return found;
  const base = (resolvedFile === null ? null : readTextIfAny(resolvedFile)) ?? serializeStateDocument(found);
  return parseStateDocument(others.reduce((merged, doc) => mergeStateDocuments(merged, doc.text), base));
}

// Whether the document is one of the branch: it names no branch, or names
// this one. A document of the older layout named by the sanitized name of a
// branch may belong to another branch with the same name once sanitized.
function isOfBranch(doc: StateDocument, branch: string | null): boolean {
  const ownBranch = headerValue(doc, 'branch');
  return !branch || !ownBranch || ownBranch === branch;
}

// The document just written under the address of the original, written as
// it is under every address the fork had as a project of its own (their
// locks held by the caller): the documents stay one, and a clone of the fork
// that has not named the upstream reads it through the team sync. An address
// that cannot be written keeps its document and is named in the log; it
// joins again at the next write.
function mirrorTo(files: readonly string[], text: string): void {
  for (const file of files) {
    try {
      fs.chmodSync(file, 0o600);
    } catch {
      // a file that cannot be made writable fails below, with its reason
    }
    try {
      writeStateFile(file, text, getEncKey());
      writeHmac(file, readStateFile(file, getEncKey()), getIntegrityKey());
    } catch (error) {
      log('WARN', 'update_state: an address of the fork could not be written and keeps its document', { file, error: String(error) });
    }
  }
}

// The locks of several documents, taken one inside the other in one order
// (the order of their paths by code unit, the same in every process whatever
// its locale), so two writers that need the same documents never wait on
// each other, and released in the reverse order.
function withStateMergeLocks<T>(files: readonly string[], fn: () => T | Promise<T>): Promise<T> {
  const [first, ...rest] = [...new Set(files)].sort(byCodeUnit);
  if (first === undefined) return Promise.resolve(fn());
  return withStateMergeLock(first, () => withStateMergeLocks(rest, fn));
}

// The order of two paths by code unit: the same in every process, whatever
// its locale, which is what an order of locks needs.
function byCodeUnit(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

// The text of the document at the path, or null when there is none or it
// cannot be read.
function readTextIfAny(filePath: string): string | null {
  try {
    return fs.existsSync(filePath) ? readStateFile(filePath, getEncKey()) : null;
  } catch {
    return null;
  }
}

// The files among the candidates that exist and are none of the excluded
// ones, each once, in order.
function existingOthers(candidates: readonly (string | null)[], ...excluded: readonly (string | null)[]): string[] {
  return [...new Set(candidates)].filter((file): file is string => file !== null && !excluded.includes(file) && fs.existsSync(file));
}

// The document at the path, or an empty one when there is none or it cannot
// be read: a document that cannot be read is forgotten all the same.
function readIfAny(filePath: string): StateDocument {
  try {
    return readStateDoc(filePath);
  } catch {
    return parseStateDocument('');
  }
}

// The mark written in place of the document at the path, at a moment after
// that document and after the others forgotten with it (the one read in its
// place, which may be a document of an older layout at another path, and the
// other addresses of a fork), whose entries it retires; the caller holds the
// lock of the path and read every document before any mark was written.
function writeMark(filePath: string, projectPath: string, branch: string | null, current: StateDocument, others: readonly StateDocument[]): void {
  const author = process.env.USER || process.env.USERNAME || 'unknown';
  const doc = buildTombstone({ projectPath, branch, author, machine: machineLabel(), at: laterThan(current, ...others) }, current, ...others);
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  writeStateFile(filePath, serializeStateDocument(doc), getEncKey());
  writeHmac(filePath, readStateFile(filePath, getEncKey()), getIntegrityKey());
}

// The mark written under the lock of the path, as a write takes it; nothing
// when the path holds the mark already, or nothing: a second forget changes
// nothing.
function writeTombstone(filePath: string, projectPath: string, branch: string | null): Promise<boolean> {
  return withStateMergeLock(filePath, () => {
    if (!fs.existsSync(filePath)) return false;
    const current = readIfAny(filePath);
    if (isTombstone(current)) return false;
    writeMark(filePath, projectPath, branch, current, []);
    return true;
  });
}

type ResolvedRead = ReturnType<typeof resolveStateRead>;

// The marks of a project forgotten: the document of the branch, the document
// read in its place when it is one of this branch under another name (an
// older layout), the document of the oldest layout keyed by the path, and
// the addresses a fork had as a project of its own (so a clone of the fork
// that has not named the upstream forgets with it), written under the locks
// of all of them taken together, so a write that runs meanwhile finds either
// none or all of them marked. Each mark retires the entries of the document
// of the branch and of the documents replaced, so a write that starts from
// any of them keeps those entries out of a copy that arrives late. The
// document of the default branch, read by a branch without a document of its
// own, has its entries retired in the mark of that branch and keeps its own
// memory. Returns whether any memory was forgotten.
async function forgetProjectDocuments(projPath: string, branch: string | null, detachedCommit: Parameters<typeof resolveStateRead>[3], resolved: ResolvedRead, filePath: string, attempt = 1): Promise<boolean> {
  const flat = detachedCommit ? null : flatStateFile(getStateDir(), projPath);
  const read = resolved.source === 'branch' ? resolved.filePath : null;
  const inherited = resolved.source === 'default-branch' ? [resolved.filePath] : [];
  // The documents of this branch are told apart under the locks, by the
  // header they hold then; one that appears while the locks are waited for
  // is taken too, by looking again.
  const candidates = () => existingOthers([flat, read, ...forkOwnStateFiles(getStateDir(), projPath, branch, detachedCommit)], filePath);
  const others = candidates();
  // The document of the default branch is locked too while its entries are read for the mark.
  const marked = await withStateMergeLocks([filePath, ...others, ...inherited], () => {
    if (attempt < OWN_FILES_ATTEMPTS && candidates().some(file => !others.includes(file))) return null;
    // Only what is locked is marked: a file that appeared on the last look
    // is left for the next forget. The document of the oldest layout is read
    // by every branch without a document of its own and is forgotten
    // whatever branch its header names; a document named by the sanitized
    // name of a branch may be of another branch with the same name once
    // sanitized, and is left alone then.
    const targets = others.filter(file => file === flat || isDocumentOfBranch(file, branch));
    // Every document is read before any mark is written, so each mark
    // carries the entries of all of them, a mark already there written again
    // with the new retired marks. Nothing is written when none of them holds
    // a memory (each is a mark, or nothing): a second forget, from this
    // session, another or another branch, changes nothing.
    const documents = new Map<string, StateDocument | null>([filePath, ...targets, ...inherited].map(file => [file, fs.existsSync(file) ? readIfAny(file) : null]));
    if (![...documents.values()].some(doc => doc !== null && !isTombstone(doc))) return false;
    const docOf = (file: string) => documents.get(file) ?? parseStateDocument('');
    const othersOf = (file: string) => [...documents.keys()].filter(other => other !== file).map(docOf);
    writeMark(filePath, projPath, branch, docOf(filePath), othersOf(filePath));
    for (const file of targets) markOrTell(file, () => writeMark(file, projPath, branch, docOf(file), othersOf(file)));
    return true;
  });
  return marked ?? forgetProjectDocuments(projPath, branch, detachedCommit, resolved, filePath, attempt + 1);
}

// Whether the document at the path is one of the branch by its header; one
// that cannot be read is left as it is and named in the log.
function isDocumentOfBranch(file: string, branch: string | null): boolean {
  const text = readTextIfAny(file);
  if (text === null) {
    log('WARN', 'forget_state: a document could not be read and is left as it is', { file });
    return false;
  }
  return isOfBranch(parseStateDocument(text), branch);
}

// The mark of an address of the fork, or of an older layout, written where
// it can be; an address that cannot be written keeps its document and is
// named in the log, and the others are marked all the same.
function markOrTell(file: string, mark: () => void): void {
  try {
    mark();
  } catch (error) {
    log('WARN', 'forget_state: an address of the fork could not be marked and keeps its document', { file, error: String(error) });
  }
}

// The mirrors in the context files of the tools, emptied under the lock of
// the document a reader gets and only while that document is the mark: a
// write that ran since gave the reader another document, with mirrors of its
// own. A context file that could not be written is named in the answer; the
// memory is forgotten all the same.
async function clearMirrorsOfForgotten(projectPath: string, branch: string | null, detachedCommit: Parameters<typeof resolveStateRead>[3]): Promise<string> {
  const writePath = resolveStateWrite(getStateDir(), projectPath, branch, detachedCommit);
  const read = resolveStateRead(getStateDir(), projectPath, branch, detachedCommit);
  if (read.source === 'none') return '';
  let failure = '';
  const clear = () => {
    const now = resolveStateRead(getStateDir(), projectPath, branch, detachedCommit);
    if (now.source === 'none' || now.filePath !== read.filePath || !isTombstone(readIfAny(now.filePath))) return;
    try {
      clearStateMirrors(projectPath);
    } catch (error) {
      failure = error instanceof Error ? error.message : String(error);
    }
  };
  // Under the lock a write on this branch takes and, when the reader gets
  // another file (the document of the older layout), under the lock of that
  // file too: a write that ran since has mirrors of its own, and keeps them.
  await withStateMergeLock(writePath, () => (read.filePath === writePath ? clear() : withStateMergeLock(read.filePath, clear)));
  return failure ? `\nA context file could not be emptied: ${failure}` : '';
}

export async function handleUpdateState(db: Database, toolArgs: unknown) {
  const args = UpdateStateSchema.parse(toolArgs || {});
  const check = sanitizeStateFields(args);
  if (check.flagged) {
    log('WARN', 'update_state: suspicious content blocked', { reasons: check.reasons });
    return { content: [{ type: "text", text: `Blocked: ${check.reasons.join('; ')}` }] };
  }
  const projPath = resolveProjectPath(args.project_path);
  const { branch, detachedCommit } = resolveHeadState(projPath);

  await announcePresenceBestEffort(db, projPath);

  try {
    const sessionId = await getMaintenanceState(db, 'current_session_id');
    if (sessionId) {
      await writeArbitrator.enqueue(async () => {
        await db.run('UPDATE sessions SET ended_at = ? WHERE id = ?', [new Date().toISOString(), sessionId]);
        await db.run('DELETE FROM operational_state WHERE id = ?', ['current_session_id']);
      });
    }
  } catch (_) { /* non-fatal */ } // NOSONAR: legacy flat-state merge is best-effort

  if (args.scope === 'global') return updateGlobalState(db, args);

  const filePath = resolveStateWrite(getStateDir(), projPath, branch, detachedCommit);

  await writeProjectDocument(args, projPath, branch, detachedCommit, filePath);
  // Told as soon as the document is written: a propagation that fails on a
  // context file of a tool must not keep the sessions and the team from it.
  await notifyMemoryChanged(db, BUS_SESSION_ID, { kind: 'state', projectPath: projPath, branch, scope: 'project' });
  // The mirrors are written under the lock of the document, from the
  // document as it is then: a forget that ran since leaves them empty, and a
  // write that ran since leaves them its own.
  let propagated: PropagateResult | null = null;
  await withStateMergeLock(filePath, () => {
    const mergedForPropagation = readStateDoc(filePath).sections;
    const scrubbed = scrubStateFields({
      context: (mergedForPropagation['Context'] ?? []).join('\n') || undefined,
      decisions: (mergedForPropagation['Active Decisions'] || []).map(what => ({ what })),
      next: mergedForPropagation['Next Session'] || undefined,
    });
    if (scrubbed.reasons.length > 0) {
      log('WARN', 'update_state: suspicious stored entries withheld from propagation', { reasons: scrubbed.reasons });
    }
    propagated = propagateStateToTools({ projectPath: projPath, ...scrubbed.fields });
  });
  const propagatedTools = Object.entries(propagated ?? {})
    .filter(([, p]) => p !== null)
    .map(([tool]) => tool);

  log('INFO', 'Project state updated', { project: projPath, branch: branch || 'none', decisions: args.decisions?.length || 0, propagated: propagatedTools });
  const branchLine = branch ? `Branch: ${branch}\n` : '';
  const toolsLine = propagatedTools.length > 0 ? `Tools updated: ${propagatedTools.join(', ')}\n` : '';
  return { content: [{ type: "text", text: `Project memory updated.\n${branchLine}${toolsLine}File: ${filePath}\nDecisions saved: ${args.decisions?.length || 0}\nNext session items: ${args.next?.length || 0}` }] };
}
